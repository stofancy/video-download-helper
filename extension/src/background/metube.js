import { normalizeMeTubeUrl } from '../shared/meetube.js';

export class MeTubeError extends Error {
  constructor(code, message) { super(message || code); this.name = 'MeTubeError'; this.code = code; }
}

async function meetubeRequest(baseUrl, path, { method = 'GET', body, timeoutMs = 12_000 } = {}) {
  const base = normalizeMeTubeUrl(baseUrl);
  if (!base) throw new MeTubeError('MEETUBE_BAD_URL', 'MeTube 地址无效，请在设置中填写 http(s)://host:port。');
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  try {
    const response = await fetch(`${base}/${path.replace(/^\/+/, '')}`, {
      method, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      credentials: 'omit', cache: 'no-store', signal: controller.signal,
    });
    const text = await response.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!response.ok) {
      const detail = data && typeof data === 'object' ? (data.msg || data.error || data.message) : text;
      throw new MeTubeError('MEETUBE_HTTP', `HTTP ${response.status}${detail ? `：${String(detail).slice(0, 160)}` : ''}`);
    }
    if (data === null) throw new MeTubeError('MEETUBE_BAD_RESPONSE', 'MeTube 返回的不是 JSON');
    return data;
  } catch (error) {
    if (error instanceof MeTubeError) throw error;
    if (timedOut) throw new MeTubeError('MEETUBE_TIMEOUT', '连接 MeTube 超时');
    throw new MeTubeError('MEETUBE_UNREACHABLE', String(error?.message || '无法连接 MeTube'));
  } finally { clearTimeout(timer); }
}

export async function meetubeVersion(baseUrl) {
  const data = await meetubeRequest(baseUrl, 'version', { timeoutMs: 5000 });
  return { version: String(data?.version || ''), ytdlp: String(data?.['yt-dlp'] || '') };
}

export async function meetubeHistory(baseUrl) {
  const data = await meetubeRequest(baseUrl, 'history', { timeoutMs: 8000 });
  if (!data || !Array.isArray(data.queue) || !Array.isArray(data.done)) throw new MeTubeError('MEETUBE_BAD_RESPONSE', 'MeTube history 格式不正确');
  return { queue: data.queue, done: data.done, pending: Array.isArray(data.pending) ? data.pending : [] };
}

export async function meetubeAdd(baseUrl, payload) {
  const data = await meetubeRequest(baseUrl, 'add', { method: 'POST', body: payload, timeoutMs: 120_000 });
  if (!data || typeof data !== 'object' || typeof data.status !== 'string') throw new MeTubeError('MEETUBE_BAD_RESPONSE', 'MeTube /add 响应格式不正确');
  return data;
}

export async function meetubeDelete(baseUrl, where, ids) {
  return meetubeRequest(baseUrl, 'delete', { method: 'POST', body: { where, ids }, timeoutMs: 8000 });
}

export async function meetubeCookieStatus(baseUrl) {
  const data = await meetubeRequest(baseUrl, 'cookie-status', { timeoutMs: 5000 });
  return { hasCookies: data?.has_cookies === true };
}

export async function meetubeUploadCookies(baseUrl, cookiesText) {
  const base = normalizeMeTubeUrl(baseUrl);
  if (!base) throw new MeTubeError('MEETUBE_BAD_URL', 'MeTube 地址无效');
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 20_000);
  try {
    const form = new FormData();
    form.append('cookies', new Blob([cookiesText], { type: 'text/plain' }), 'cookies.txt');
    const response = await fetch(`${base}/upload-cookies`, { method: 'POST', body: form, credentials: 'omit', cache: 'no-store', signal: controller.signal });
    const text = await response.text();
    let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!response.ok || !data || data.status !== 'ok') {
      throw new MeTubeError('MEETUBE_COOKIE_FAILED', String(data?.msg || data?.error || `HTTP ${response.status}`).slice(0, 180));
    }
    return data;
  } catch (error) {
    if (error instanceof MeTubeError) throw error;
    if (timedOut) throw new MeTubeError('MEETUBE_TIMEOUT', '上传 Cookie 到 MeTube 超时');
    throw new MeTubeError('MEETUBE_UNREACHABLE', String(error?.message || '无法连接 MeTube'));
  } finally { clearTimeout(timer); }
}
