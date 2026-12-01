import { BridgeError, upstreamError } from './network.mjs';

export class Upstream {
  constructor(auth, network) { this.auth = auth; this.network = network; this.catalogs = new Map(); }
  async request(path, options = {}) {
    const accountId = this.auth.store.state.activeAccount;
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.auth.token(attempt === 1);
      if (accountId !== this.auth.store.state.activeAccount) throw new BridgeError(409, 'account_changed', '账号已切换，请重试。');
      const response = await this.network(`https://api.openai.com/v1${path}`, { ...options, headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, ...options.headers } });
      if (response.status === 401 && attempt === 0) { await response.body?.cancel(); continue; }
      if (!response.ok) throw await upstreamError(response);
      return response;
    }
  }
  async models(force = false) {
    const id = this.auth.store.state.activeAccount;
    if (!this.auth.account()?.accessToken) throw new BridgeError(401, 'login_required', '请先登录 ChatGPT。');
    const cached = this.catalogs.get(id);
    if (!force && cached && cached.at > Date.now() - 300_000) return cached.models;
    const response = await this.request('/models', { signal: AbortSignal.timeout(30_000) });
    const body = await response.json();
    if (!Array.isArray(body.models)) throw new BridgeError(502, 'catalog_invalid', '账号模型目录格式与当前官方文档不符。');
    const models = body.models.filter(m => m.visibility === 'list' && typeof m.slug === 'string').map(m => ({ id: m.slug, name: m.display_name || m.slug, contextWindow: Number.isFinite(m.context_window) ? m.context_window : undefined, reasoningLevels: Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels.map(x => typeof x === 'string' ? x : x.effort).filter(Boolean) : undefined }));
    if (id !== this.auth.store.state.activeAccount) throw new BridgeError(409, 'account_changed', '账号已切换，请刷新模型目录。');
    this.catalogs.set(id, { at: Date.now(), models }); return models;
  }
}
