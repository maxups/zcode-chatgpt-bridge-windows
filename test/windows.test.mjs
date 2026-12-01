import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadStore, defaultDataDir } from '../src/store.mjs';
import { AuthManager } from '../src/auth.mjs';
import { Upstream } from '../src/upstream.mjs';
import { startBridge } from '../src/server.mjs';
import { createNetwork } from '../src/network.mjs';
import { evaluateClientBinding } from '../src/client-binding.mjs';
import { installPaths, taskRegisterScript, taskUnregisterScript } from '../scripts/win-install-lib.mjs';

const scopes = 'openid resource.invoke chatgpt.tokens.use.direct';
const tokens = () => ({ access_token: 'fake-access', refresh_token: 'fake-refresh', id_token: 'fake-id', expires_in: 3600, scope: scopes });
function connected(store) {
  store.state.activeAccount = 'a';
  store.state.accounts.a = { clientId: 'issued', subject: 'u', accessToken: 'fake-access', refreshToken: 'fake-refresh', scopes: scopes.split(' '), expiresAt: Date.now() + 3600_000 };
}
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'zcode-win-test-'));
  const store = await loadStore(dir);
  t.after(() => rm(dir, { recursive: true, force: true }));
  return { dir, store };
}
async function serverFixture(t, network) {
  const { dir, store } = await fixture(t);
  connected(store); store.state.consentBackground = true; store.state.clientBinding = { mode: 'off', allow: [] };
  const app = await startBridge({ store, network, port: 0 });
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  return { app, store, dir };
}

test('Windows data directory uses LOCALAPPDATA and honours the env override', () => {
  const saved = process.env.ZCODE_BRIDGE_DATA_DIR;
  try {
    delete process.env.ZCODE_BRIDGE_DATA_DIR;
    if (process.platform === 'win32') {
      const dir = defaultDataDir();
      assert.ok(dir.includes('ZCode ChatGPT Bridge'));
      assert.ok(!dir.includes('Library'));
    }
    process.env.ZCODE_BRIDGE_DATA_DIR = 'C:/tmp/bridge-data';
    assert.equal(defaultDataDir(), 'C:/tmp/bridge-data');
  } finally {
    if (saved === undefined) delete process.env.ZCODE_BRIDGE_DATA_DIR; else process.env.ZCODE_BRIDGE_DATA_DIR = saved;
  }
});

test('DPAPI seals credentials at rest and migrates a plaintext v0.1.1 state', { skip: process.platform !== 'win32' }, async t => {
  const { dir, store } = await fixture(t);
  connected(store); await store.save();
  const raw = await readFile(join(dir, 'state.json'), 'utf8');
  assert.ok(raw.includes('dpapi:v1:'), 'state must be DPAPI-sealed');
  assert.ok(!raw.includes('fake-access') && !raw.includes('fake-refresh'), 'no plaintext tokens');
  assert.ok(!raw.includes('managementKey') && !raw.includes('localApiKey'), 'keys sealed too');
  const reloaded = await loadStore(dir);
  assert.equal(reloaded.state.accounts.a.accessToken, 'fake-access');

  const dir2 = await mkdtemp(join(tmpdir(), 'zcode-win-migrate-'));
  t.after(() => rm(dir2, { recursive: true, force: true }));
  const plaintext = {
    version: 1, hostId: 'urn:uuid:fixed', port: 19781,
    managementKey: 'plain-management', localApiKey: 'plain-local',
    accounts: { a: { clientId: 'issued', subject: 'u', accessToken: 'plain-access', refreshToken: 'plain-refresh', scopes: scopes.split(' '), expiresAt: Date.now() + 1000 } },
    activeAccount: 'a', consentBackground: true,
  };
  await writeFile(join(dir2, 'state.json'), JSON.stringify(plaintext));
  const migrated = await loadStore(dir2);
  const raw2 = await readFile(join(dir2, 'state.json'), 'utf8');
  assert.ok(raw2.includes('dpapi:v1:'));
  assert.ok(!raw2.includes('plain-access') && !raw2.includes('plain-management'));
  assert.equal(migrated.state.accounts.a.accessToken, 'plain-access');
  // No plaintext copy may survive migration (backups included).
  for (const file of await readdir(dir2)) {
    const text = await readFile(join(dir2, file), 'utf8');
    assert.ok(!text.includes('plain-access') && !text.includes('plain-management'), `${file} leaked plaintext credentials`);
  }
});

test('login requires explicit background consent and stores the plan type', async t => {
  const { store } = await fixture(t);
  const auth = new AuthManager(store, async () => Response.json(tokens()), {
    verifyIdentity: async () => ({ sub: 'user-1', email: 'u@example.test', 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } }),
  });
  const url = new URL(auth.begin(undefined, 'http://127.0.0.1:1'));
  const callback = () => new URLSearchParams({ state: url.searchParams.get('state'), code: 'c', client_id: 'issued' });
  await assert.rejects(auth.callback(callback()), { code: 'consent_required' });
  store.state.consentBackground = true;
  const id = await auth.callback(callback());
  assert.equal(store.state.accounts[id].planType, 'plus');
});

test('client binding: allowlist, unknown client and enforce mode', () => {
  assert.deepEqual(evaluateClientBinding({ clientPath: 'C:/Program Files/ZCode/ZCode.exe', allow: ['ZCode.exe'], mode: 'enforce' }), { allowed: true, reason: 'allowlisted' });
  assert.equal(evaluateClientBinding({ clientPath: 'C:/tmp/evil.exe', allow: ['ZCode.exe'], mode: 'enforce' }).allowed, false);
  assert.equal(evaluateClientBinding({ clientPath: undefined, allow: ['ZCode.exe'], mode: 'enforce' }).allowed, false);
  assert.equal(evaluateClientBinding({ clientPath: undefined, allow: ['ZCode.exe'], mode: 'warn' }).allowed, true);
  assert.equal(evaluateClientBinding({ mode: 'off' }).allowed, true);
});

test('401 refresh never rotates accounts and never falls back to another provider', async t => {
  const { store } = await fixture(t);
  store.state.activeAccount = 'a';
  store.state.accounts.a = { clientId: 'issued', subject: 'a', accessToken: 'old-a', refreshToken: 'r-a', scopes: scopes.split(' '), expiresAt: 0 };
  store.state.accounts.b = { clientId: 'issued', subject: 'b', accessToken: 'token-b', refreshToken: 'r-b', scopes: scopes.split(' '), expiresAt: Date.now() + 3600_000 };
  const calls = [];
  const network = async (url) => {
    calls.push(String(url));
    if (String(url).includes('/oauth/token')) return new Response('{}', { status: 401 });
    return Response.json({ models: [] });
  };
  const upstream = new Upstream(new AuthManager(store, network), network);
  await assert.rejects(upstream.models(), (e) => e.status === 401);
  assert.equal(store.state.activeAccount, 'a', 'active account must not rotate');
  assert.equal(calls.length, 1, 'only one refresh attempt, no second provider/account');
  assert.ok(calls[0].includes('/oauth/token'));
});

test('network allowlist blocks non-OpenAI hosts (no paid API fallback)', async () => {
  const net = createNetwork();
  await assert.rejects(net('https://api.anthropic.com/v1/messages', {}), /OpenAI/);
  await assert.rejects(net('http://api.openai.com/v1/responses', {}), /OpenAI/);
  const dir = new URL('../src/', import.meta.url);
  for (const file of (await readdir(dir)).filter((f) => f.endsWith('.mjs'))) {
    const text = await readFile(new URL(file, dir), 'utf8');
    assert.ok(!text.includes('OPENAI_API_KEY'), `${file} must not use a paid API key fallback`);
  }
});

test('Windows installer plans a per-user logon task without admin rights', () => {
  const paths = installPaths({ LOCALAPPDATA: 'C:/Users/u/AppData/Local' });
  assert.ok(paths.root.includes('ZCode ChatGPT Bridge'));
  const script = taskRegisterScript({ nodeExe: 'C:/node.exe', appDir: paths.app, taskName: 'T' });
  assert.match(script, /New-ScheduledTaskTrigger -AtLogOn/);
  assert.match(script, /LogonType Interactive/);
  assert.match(script, /RunLevel Limited/);
  assert.match(script, /Register-ScheduledTask -TaskName 'T'/);
  assert.match(script, /bridge\.mjs/);
  assert.match(taskUnregisterScript('T'), /Unregister-ScheduledTask -TaskName 'T'/);
});

test('429 responses expose the SIWC usage-management URL', async t => {
  const { app, store } = await serverFixture(t, async () => new Response('{}', { status: 429 }));
  const res = await fetch(`${app.origin}/v1/responses`, {
    method: 'POST', headers: { authorization: `Bearer ${store.state.localApiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', input: 'x', stream: false }),
  });
  assert.equal(res.status, 429);
  const body = await res.json();
  assert.ok(body.error.manage_usage_url.includes('chatgpt.com/settings/usage'));
});

test('enforce binding rejects a non-allowlisted local client', async t => {
  const { app, store } = await serverFixture(t, async () => Response.json({ models: [] }));
  store.state.clientBinding = { mode: 'enforce', allow: ['DefinitelyNotThisProcess.exe'] };
  const res = await fetch(`${app.origin}/v1/responses`, {
    method: 'POST', headers: { authorization: `Bearer ${store.state.localApiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'm', input: 'x', stream: false }),
  });
  assert.equal(res.status, 403);
  assert.equal((await res.json()).error.code, 'client_not_allowed');
});