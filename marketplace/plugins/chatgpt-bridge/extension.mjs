// Composer badge + quota view for the local ChatGPT bridge.
// Reads only the bridge's non-secret plugin-status.json; never OAuth tokens.

import { readFile, writeFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';

const ITEM_ID = 'plan';
const STATUS_STALE_MS = 90_000;
const DATA_DIR = process.env.ZCODE_BRIDGE_DATA_DIR || (process.platform === 'win32'
  ? join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'ZCode ChatGPT Bridge', 'data')
  : join(homedir(), 'Library', 'Application Support', 'ZCode ChatGPT Bridge', 'data'));
const STATUS_FILE = join(DATA_DIR, 'plugin-status.json');
const SUMMARY_FILE = join(DATA_DIR, 'usage-summary.json');

let timer;
let sequence = 0;
let currentStatus = null;

function planLabel(planType) {
  const known = { plus: 'Plus', pro: 'Pro', team: 'Team', business: 'Business', enterprise: 'Enterprise', free: 'Free' };
  const key = String(planType || '').toLowerCase();
  return known[key] || (planType ? String(planType).slice(0, 20) : null);
}

async function readStatus() {
  try {
    const status = JSON.parse(await readFile(STATUS_FILE, 'utf8'));
    const updatedAt = Date.parse(status.updatedAt);
    if (!Number.isFinite(updatedAt) || Date.now() - updatedAt > STATUS_STALE_MS) return null;
    if (status.authorized !== true || typeof status.providerId !== 'string') return null;
    return status;
  } catch {
    return null;
  }
}

async function readUsageSummary() {
  try {
    const summary = JSON.parse(await readFile(SUMMARY_FILE, 'utf8'));
    return summary && typeof summary === 'object' ? summary : null;
  } catch {
    return null;
  }
}

function hide(ctx) {
  ctx.slots.update(ITEM_ID, { visible: false });
}

function show(ctx, status) {
  const plan = planLabel(status.planType);
  const text = plan ? `Используется ChatGPT ${plan}` : 'Используется ChatGPT';
  ctx.slots.update(ITEM_ID, {
    text,
    tooltip: 'Локальная статистика токенов не является остатком подписочной квоты. Нажмите, чтобы открыть управление квотой.',
    visible: true,
    badge: 'dot'
  });
}

function isBridgeModel(model, status) {
  return !!status && model?.providerId === status.providerId;
}

function applyModel(ctx, model, status) {
  if (isBridgeModel(model, status)) show(ctx, status);
  else hide(ctx);
}

async function resolveSession(ctx, sessionId, status, token) {
  if (!status || !sessionId) return hide(ctx);
  try {
    const composition = await ctx.context.get({ sessionId });
    if (token !== sequence) return;
    applyModel(ctx, composition?.model ?? null, status);
  } catch {
    if (token === sequence) hide(ctx);
  }
}

async function refresh(ctx) {
  const token = ++sequence;
  const status = await readStatus();
  currentStatus = status;
  if (token !== sequence) return;
  if (!status) return hide(ctx);
  try {
    const sessions = await ctx.workbench.visibleSessions();
    if (token !== sequence) return;
    const focused = sessions.find((session) => session.focused) ?? sessions[0];
    if (!focused) return hide(ctx);
    if (focused.draftModel) return applyModel(ctx, focused.draftModel, status);
    return await resolveSession(ctx, focused.sessionId, status, token);
  } catch {
    if (token === sequence) hide(ctx);
  }
}

async function openUsage(ctx) {
  await refresh(ctx);
  try {
    const template = await readFile(join(ctx.extension.path, 'usage.template.html'), 'utf8');
    const summary = await readUsageSummary();
    const json = JSON.stringify(summary ?? { windows: [] }).replace(/</g, '\\u003c');
    const target = join(ctx.extension.path, 'usage.html');
    const temporary = `${target}.tmp`;
    await writeFile(temporary, template.replace('<!--USAGE_DATA-->', `<script>window.__USAGE_DATA__ = ${json};</script>`));
    await rename(temporary, target);
  } catch { /* keep the previous snapshot if the plugin directory is read-only */ }
  try { await ctx.views.open('usage'); } catch { /* host may be unavailable */ }
}

export async function activate(ctx) {
  ctx.views.register('usage', { entry: './usage.html' });
  ctx.commands.register('plan-status', async () => { await openUsage(ctx); });

  ctx.workbench.onDidChange(() => { refresh(ctx).catch(() => {}); });
  ctx.context.onDidChange(() => { refresh(ctx).catch(() => {}); });
  ctx.models.onDidGenerate((metrics) => {
    if (currentStatus) applyModel(ctx, metrics.model, currentStatus);
    else refresh(ctx).catch(() => {});
  });

  timer = setInterval(() => { refresh(ctx).catch(() => {}); }, 30_000);
  timer.unref?.();
  await refresh(ctx);
}

export function deactivate() {
  clearInterval(timer);
}
