import { fetch, EnvHttpProxyAgent, ProxyAgent, Agent } from 'undici';

export function createNetwork(proxy = process.env.ZCODE_BRIDGE_PROXY) {
  const dispatcher = proxy ? new ProxyAgent(proxy) : (process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.https_proxy || process.env.http_proxy) ? new EnvHttpProxyAgent() : new Agent();
  return async (url, options = {}) => {
    const u = new URL(url);
    if (u.protocol !== 'https:' || !['auth.openai.com', 'api.openai.com'].includes(u.hostname) || u.port || u.username || u.password) throw new Error('拒绝非 OpenAI 官方上游地址。');
    const response = await fetch(u, { ...options, dispatcher, redirect: 'error' });
    return response;
  };
}
export class BridgeError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
export function safeError(error) {
  if (error instanceof BridgeError) return { status: error.status, code: error.code, message: error.message };
  return { status: 502, code: 'bridge_error', message: '连接失败。请检查网络、代理设置与服务日志中的错误类别，然后重试。' };
}
export async function upstreamError(response) {
  let code = 'upstream_error';
  try { const body = await response.json(); code = body.error?.code || (typeof body.error === 'string' ? body.error : code); } catch {}
  // Never surface upstream bodies: they can contain request content or credentials.
  code = /^[a-zA-Z0-9_.-]{1,100}$/.test(code) ? code : 'upstream_error';
  const help = response.status === 401 ? '授权已失效，请重新登录。' : response.status === 403 ? '账号未获准使用此功能或模型，请在 ChatGPT 设置中检查应用授权。' : response.status === 429 ? '额度或速率限制，请稍后重试，并检查 ChatGPT 用量。' : 'OpenAI 拒绝了请求，请检查模型及兼容性。';
  return new BridgeError(response.status >= 400 && response.status < 600 ? response.status : 502, code, `${help}（${code}）`);
}
