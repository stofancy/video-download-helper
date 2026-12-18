const OFFSCREEN_PATH = 'src/offscreen/offscreen.html';
let creating = null;

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

export async function hasOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_PATH)],
  });
  return contexts.length > 0;
}

async function pingOffscreen() {
  try { const response = await chrome.runtime.sendMessage({ target: 'offscreen', type: 'engine.ping' }); return response?.ok === true; } catch { return false; }
}

export async function ensureOffscreen() {
  if (await hasOffscreenDocument() && await pingOffscreen()) return;
  if (!creating) {
    creating = chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: ['BLOBS'],
      justification: '在本机内存中合并 HLS/DASH 视频与音频，并交给 Chrome 下载。',
    }).catch((error) => {
      if (!/single offscreen|only a single/i.test(String(error?.message || error))) throw error;
    }).finally(() => { creating = null; });
  }
  await creating;
  for (let attempt = 0; attempt < 30; attempt += 1) { if (await pingOffscreen()) return; await delay(100); }
  throw Object.assign(new Error('本地处理组件启动失败，请重试。'), { code: 'OFFSCREEN_NOT_READY' });
}

export async function engineRequest(type, payload = {}, { timeoutMs = 35_000, retries = 5 } = {}) {
  await ensureOffscreen();
  let lastError = null;
  for (let attempt = 0; attempt < retries; attempt += 1) {
    try {
      const response = await Promise.race([
        chrome.runtime.sendMessage({ target: 'offscreen', type, ...payload }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('OFFSCREEN_TIMEOUT')), timeoutMs)),
      ]);
      if (response !== undefined) return response;
      lastError = new Error('OFFSCREEN_NO_RESPONSE');
    } catch (error) { lastError = error; }
    await delay(120 * (attempt + 1));
    if (!(await hasOffscreenDocument())) await ensureOffscreen();
  }
  throw lastError || new Error('OFFSCREEN_NO_RESPONSE');
}

export async function engineInspect(url, kind, plan = null) {
  const payload = { url, kind }; if (plan) payload.plan = plan;
  const response = await engineRequest('engine.inspect', payload, { timeoutMs: 38_000, retries: 4 });
  if (!response) throw Object.assign(new Error('本地处理组件未响应'), { code: 'ENGINE_UNAVAILABLE' });
  if (!response.ok) throw Object.assign(new Error(response.error?.message || '无法读取视频清单'), { code: response.error?.code || 'INSPECT_FAILED' });
  return response;
}

export async function engineBudgetCheck(plan) {
  const response = await engineRequest('engine.budget', plan, { timeoutMs: 38_000, retries: 4 });
  if (!response?.ok) throw Object.assign(new Error(response?.error?.message || '无法估算视频体积'), { code: response?.error?.code || 'BUDGET_PLAN_FAILED' });
  return response;
}

export async function engineStart(job) {
  const response = await engineRequest('engine.start', { job }, { timeoutMs: 10_000, retries: 4 });
  if (!response?.ok) throw Object.assign(new Error(response?.error || '无法启动本地合并'), { code: response?.code || 'ENGINE_START_FAILED' });
  return response;
}

export async function engineCancel(jobId) {
  return engineRequest('engine.cancel', { jobId }, { timeoutMs: 8_000, retries: 1 }).catch(() => ({ ok: false }));
}

export async function engineRelease(jobId) {
  if (!(await hasOffscreenDocument())) return;
  await engineRequest('engine.release', { jobId }, { timeoutMs: 5_000, retries: 1 }).catch(() => {});
}

export async function engineGetState() {
  if (!(await hasOffscreenDocument())) return null;
  try {
    const response = await engineRequest('engine.state', {}, { timeoutMs: 5_000, retries: 1 });
    return response?.ok ? response.state : null;
  } catch { return null; }
}

export async function closeOffscreenIfIdle() {
  if (!(await hasOffscreenDocument())) return;
  const state = await engineGetState();
  if (state && (state.active || (state.queued && state.queued.length) || (state.blobs && state.blobs.length))) return;
  try { await chrome.offscreen.closeDocument(); } catch { /* already closed */ }
}
