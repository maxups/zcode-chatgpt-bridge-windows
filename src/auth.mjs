import { randomBytes, createHash } from 'node:crypto';
import { createLocalJWKSet, jwtVerify } from 'jose';
import { BridgeError, upstreamError } from './network.mjs';

const AUTH = 'https://auth.openai.com';
const RESOURCE = 'https://api.openai.com/v1';
const SCOPE = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
export class AuthManager {
  constructor(store, network, { clock = () => Date.now(), verifyIdentity } = {}) {
    this.store = store; this.network = network; this.clock = clock; this.verifyIdentity = verifyIdentity;
    this.pending = null; this.refreshes = new Map(); this.generation = 0; this.signingOut = new Set();
  }
  account(id = this.store.state.activeAccount) { return this.store.state.accounts[id]; }
  list() { return Object.entries(this.store.state.accounts).map(([id, a]) => ({ id, label: a.email || a.subject, planType: a.planType ?? null, connected: !!a.accessToken, active: id === this.store.state.activeAccount })); }
  begin(accountId, origin) {
    const account = accountId ? this.account(accountId) : null;
    if (accountId && !account) throw new BridgeError(404, 'account_not_found', '账号记录不存在。');
    const verifier = randomBytes(32).toString('base64url');
    const state = randomBytes(32).toString('base64url');
    const nonce = randomBytes(32).toString('base64url');
    const redirectUri = `${origin}/auth/callback`;
    const url = new URL(`${AUTH}/api/accounts/authorize`);
    const params = { client_id: account?.clientId || 'dynamic_agent_client', ext_agent_host_id: this.store.state.hostId, response_type: 'code', redirect_uri: redirectUri, scope: SCOPE, resource: RESOURCE, state, nonce, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') };
    if (!account) params.agent_name_hint = 'ZCode ChatGPT Bridge';
    if (account?.idToken) params.id_token_hint = account.idToken;
    if (account?.email) params.login_hint = account.email;
    url.search = new URLSearchParams(params).toString();
    this.pending = { state, nonce, verifier, redirectUri, accountId, clientId: account?.clientId, expiresAt: this.clock() + 10 * 60_000 };
    // Returned only to the authenticated local client; never logged or persisted.
    return url.toString();
  }
  async identity(token, clientId, nonce) {
    if (this.verifyIdentity) return this.verifyIdentity(token, clientId, nonce);
    if (!this.jwks || this.jwks.expiresAt < this.clock()) {
      const res = await this.network(`${AUTH}/.well-known/jwks.json`, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw await upstreamError(res);
      this.jwks = { key: createLocalJWKSet(await res.json()), expiresAt: this.clock() + 300_000 };
    }
    const { payload } = await jwtVerify(token, this.jwks.key, { issuer: AUTH, audience: clientId, algorithms: ['RS256'], clockTolerance: 30 });
    if (!payload.sub || payload.nonce !== nonce || !payload.exp) throw new BridgeError(401, 'identity_invalid', '登录身份校验失败。');
    return payload;
  }
  async exchange(params) {
    const response = await this.network(`${AUTH}/api/accounts/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(params), signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw await upstreamError(response);
    return response.json();
  }
  async callback(query) {
    const pending = this.pending;
    if (!pending || pending.expiresAt < this.clock() || query.get('state') !== pending.state) throw new BridgeError(400, 'oauth_state_invalid', '登录请求已过期或不匹配，请重新开始登录。');
    // SIWC requires explicit consent before background (title/memory) requests
    // can use the plan. Keep pending so the user can consent and retry the callback.
    if (this.store.state.consentBackground !== true) throw new BridgeError(403, 'consent_required', '请先在控制台同意后台请求使用 ChatGPT 套餐，并阅读用量说明。');
    this.pending = null;
    if (query.has('error')) throw new BridgeError(400, 'oauth_denied', '授权未完成，请重新登录并允许使用 ChatGPT 套餐。');
    const clientId = query.get('client_id') || pending.clientId;
    if (!clientId || clientId === 'dynamic_agent_client' || !query.get('code') || (pending.clientId && clientId !== pending.clientId)) throw new BridgeError(400, 'oauth_client_invalid', 'OpenAI 没有返回匹配的客户端注册，请重试。');
    const token = await this.exchange({ grant_type: 'authorization_code', client_id: clientId, code: query.get('code'), code_verifier: pending.verifier, redirect_uri: pending.redirectUri, resource: RESOURCE });
    if (!token.access_token || !token.id_token || !token.refresh_token || !(token.expires_in > 0)) throw new BridgeError(401, 'oauth_tokens_missing', '授权返回的凭据不完整。');
    const identity = await this.identity(token.id_token, clientId, pending.nonce);
    const old = pending.accountId ? this.account(pending.accountId) : null;
    if (old && old.subject !== identity.sub) throw new BridgeError(401, 'account_mismatch', '返回的身份与所选账号不一致。');
    const scopes = String(token.scope || '').split(/\s+/);
    if (!scopes.includes('chatgpt.tokens.use.direct') || !scopes.includes('resource.invoke')) throw new BridgeError(403, 'plan_scope_missing', '未获得 ChatGPT 套餐调用权限；请重新授权。');
    const id = createHash('sha256').update(`${clientId}\0${identity.sub}`).digest('hex').slice(0, 24);
    const planType = identity['https://api.openai.com/auth']?.chatgpt_plan_type ?? null;
    this.store.state.accounts[id] = { clientId, subject: identity.sub, email: identity.email || '', planType, idToken: token.id_token, accessToken: token.access_token, refreshToken: token.refresh_token, scopes, expiresAt: this.clock() + Number(token.expires_in) * 1000 };
    this.store.state.activeAccount = id; this.generation++;
    await this.store.save();
    return id;
  }
  async token(force = false) {
    const id = this.store.state.activeAccount;
    const a = this.account(id);
    if (this.signingOut.has(id)) throw new BridgeError(409, 'signing_out', '正在退出账号，请稍后重试。');
    if (!a?.accessToken) throw new BridgeError(401, 'login_required', '请先在桥接控制页登录 ChatGPT。');
    if (!force && a.expiresAt > this.clock() + 60_000) return a.accessToken;
    if (!a.refreshToken) throw new BridgeError(401, 'login_required', '授权已过期，请重新登录。');
    if (!this.refreshes.has(id)) {
      const generation = this.generation;
      const job = (async () => {
        const t = await this.exchange({ grant_type: 'refresh_token', client_id: a.clientId, refresh_token: a.refreshToken, resource: RESOURCE });
        if (!t.access_token || !(t.expires_in > 0)) throw new BridgeError(401, 'refresh_invalid', '更新凭据失败，请重新登录。');
        if (generation !== this.generation || this.account(id) !== a) throw new BridgeError(409, 'account_changed', '账号已变更，请重新请求。');
        const scopes = t.scope ? String(t.scope).split(/\s+/) : a.scopes;
        if (!scopes.includes('chatgpt.tokens.use.direct') || !scopes.includes('resource.invoke')) throw new BridgeError(403, 'plan_scope_missing', '套餐授权已被撤回，请重新登录。');
        Object.assign(a, { accessToken: t.access_token, refreshToken: t.refresh_token || a.refreshToken, expiresAt: this.clock() + Number(t.expires_in) * 1000, scopes });
        await this.store.save();
        return a.accessToken;
      })().finally(() => this.refreshes.delete(id));
      this.refreshes.set(id, job);
    }
    return this.refreshes.get(id);
  }
  async select(id) {
    if (!this.account(id)?.accessToken) throw new BridgeError(400, 'login_required', '该账号需要重新登录。');
    this.store.state.activeAccount = id; this.generation++; this.pending = null; await this.store.save();
  }
  async logout(id = this.store.state.activeAccount) {
    this.pending = null; this.signingOut.add(id);
    try { await this.refreshes.get(id); } catch {}
    const a = this.account(id); this.generation++;
    if (!a) { this.signingOut.delete(id); return { revoked: true }; }
    let revoked = !a.refreshToken;
    if (a.refreshToken) {
      try {
        const response = await this.network(`${AUTH}/api/accounts/oauth/revoke`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: a.refreshToken, token_type_hint: 'refresh_token', client_id: a.clientId }), signal: AbortSignal.timeout(15_000) });
        revoked = response.ok;
      } catch {}
    }
    for (const key of ['accessToken', 'refreshToken', 'idToken', 'expiresAt', 'scopes']) delete a[key];
    if (this.store.state.activeAccount === id) this.store.state.activeAccount = null;
    await this.store.save(); this.signingOut.delete(id); return { revoked };
  }
}
