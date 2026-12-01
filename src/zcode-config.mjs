import { readFile, mkdir, writeFile, open, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { atomicJson } from './store.mjs';
import { BridgeError } from './network.mjs';
import { PROVIDER_NAME } from './i18n.mjs';

export const PROVIDER_ID = 'custom:zcode-chatgpt-bridge';
export function withBridgeProvider(document, { baseUrl, apiKey, models }) {
  if (document?.schemaVersion !== 1 || !Array.isArray(document.config?.providerConfigRules?.providerRules) || !document.config?.modelConfigRules) throw new BridgeError(409, 'zcode_config_unsupported', 'ZCode 配置格式尚未适配，请按控制页信息手动添加供应商。');
  if (!models?.length) throw new BridgeError(400, 'models_required', '请先登录并加载可用模型。');
  const next = structuredClone(document); const ids = [...new Set(models.map(m => m.id))];
  const rule = { providerId: PROVIDER_ID, providerName: PROVIDER_NAME, enabled: true, config: { group: 'standard-personal', access: { type: 'api-key', apiKey }, api: { type: 'openai-responses', baseUrl }, personalModelIds: ids, modelOrder: ids, visibility: 'visible' } };
  const rules = next.config.providerConfigRules.providerRules;
  const index = rules.findIndex(r => r.providerId === PROVIDER_ID);
  if (index < 0) rules.push(rule); else rules[index] = rule;
  if (Array.isArray(next.config.providerOrder) && !next.config.providerOrder.includes(PROVIDER_ID)) next.config.providerOrder.push(PROVIDER_ID);
  if (Array.isArray(next.config.modelConfigRules.providerModelRules)) {
    next.config.modelConfigRules.providerModelRules = next.config.modelConfigRules.providerModelRules.filter(r => r.providerId !== PROVIDER_ID);
    for (const model of models) if (Number.isInteger(model.contextWindow) && model.contextWindow > 0) next.config.modelConfigRules.providerModelRules.push({ providerId: PROVIDER_ID, modelId: model.id, config: { properties: { contextWindow: model.contextWindow } } });
  }
  return next;
}
export async function configureZCode(store, connection, path = join(homedir(), '.zcode', 'v2', 'provider_config.json')) {
  const lockPath = `${path}.bridge-lock`; let lock;
  try { lock = await open(lockPath, 'wx', 0o600); }
  catch (e) { if (e.code === 'EEXIST') throw new BridgeError(409, 'zcode_config_busy', '另一个桥接配置操作正在运行，请稍后重试。'); throw e; }
  try {
    const before = await readFile(path, 'utf8');
    const next = withBridgeProvider(JSON.parse(before), connection);
    const backups = join(store.dir, 'backups'); await mkdir(backups, { recursive: true, mode: 0o700 });
    const backup = join(backups, `zcode-provider-${Date.now()}.json`);
    await writeFile(backup, before, { mode: 0o600, flag: 'wx' });
    if (await readFile(path, 'utf8') !== before) throw new BridgeError(409, 'zcode_config_changed', 'ZCode 配置刚被修改，请重新应用。');
    await atomicJson(path, next);
    return { ok: true, providerId: PROVIDER_ID, modelCount: connection.models.length, backupCreated: true };
  } catch (e) { if (e.code === 'ENOENT') throw new BridgeError(409, 'zcode_config_missing', '未找到本机 ZCode 配置，请先打开 ZCode，或手动添加供应商。'); throw e; }
  finally { await lock.close(); await rm(lockPath, { force: true }); }
}
