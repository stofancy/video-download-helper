// Synthetic MeTube-compatible backend E2E: verifies settings, SABR-only YouTube routing,
// remote quality mapping, progress/completion, cancel, failure, and overlay quick-save.
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchExtensionBrowser, openPopup, findTabId, waitFor, waitForNewJob, waitForTerminalJob, getJobs, getSettings, delay } from './harness.mjs';

const EXTENSION = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../extension');
const state = { queue: [], done: [], adds: [], deletes: [], cookiesText: '', cookieUploads: 0, recoverFail: false };
const timers = new Set();
const schedule = (fn, ms) => { const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms); timers.add(timer); };
const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json', 'access-control-allow-origin': '*', 'access-control-allow-headers': 'Content-Type', 'access-control-allow-methods': 'GET,POST,OPTIONS' }); res.end(JSON.stringify(body)); };
const readBody = (req) => new Promise((resolve) => { let data = ''; req.on('data', (chunk) => { data += chunk; }); req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); } }); });
const removeActive = (url) => { state.queue = state.queue.filter((item) => item.url !== url); };
const moveToDone = (item, patch) => { removeActive(item.url); Object.assign(item, patch, { timestamp: Date.now() * 1e6 }); state.done.push(item); };
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'OPTIONS') { res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'Content-Type', 'access-control-allow-methods': 'GET,POST,OPTIONS' }); res.end(); return; }
  if (req.method === 'GET' && url.pathname === '/version') return json(res, 200, { version: 'test-1', 'yt-dlp': '2026.12.12' });
  if (req.method === 'GET' && url.pathname === '/cookie-status') return json(res, 200, { status: 'ok', has_cookies: state.cookiesText.length > 0 });
  if (req.method === 'GET' && url.pathname === '/history') return json(res, 200, { queue: state.queue, done: state.done, pending: [] });
  if (req.method === 'POST' && url.pathname === '/upload-cookies') {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    state.cookiesText = Buffer.concat(chunks).toString('utf8');
    state.cookieUploads += 1;
    return json(res, 200, { status: 'ok', msg: `Cookies uploaded (${state.cookiesText.length} bytes)` });
  }
  if (req.method === 'POST' && url.pathname === '/add') {
    const body = await readBody(req); state.adds.push(body);
    const videoId = new URL(body.url).searchParams.get('v') || body.url;
    if (state.queue.some((item) => item.url === body.url)) return json(res, 200, { status: 'ok', msg: 'Already in queue' });
    const title = videoId === 'CANCELME001' ? 'MeTube 取消测试' : videoId === 'YTFAIL00001' ? 'MeTube 失败测试' : videoId === 'YTOVERLAY01' ? 'MeTube 悬浮测试' : 'MeTube SABR 测试';
    const item = { id: videoId, title, url: body.url, status: 'preparing', percent: null, size: null, speed: null, eta: null, filename: null, error: null, msg: null, download_type: 'video', quality: body.quality, format: body.format, codec: body.codec, timestamp: Date.now() * 1e6 };
    state.queue.push(item); json(res, 200, { status: 'ok' });
    if (videoId === 'CANCELME001') { schedule(() => { if (state.queue.includes(item)) { item.status = 'downloading'; item.percent = 15; item.size = 5000000; } }, 150); return; }
    if (videoId === 'YTFAIL00001') { schedule(() => { if (state.queue.includes(item)) { item.status = 'downloading'; item.percent = 10; } }, 80); schedule(() => { if (!state.queue.includes(item)) return; if (state.recoverFail) moveToDone(item, { status: 'finished', percent: 100, size: 234567, filename: `${title}.mp4` }); else moveToDone(item, { status: 'error', percent: null, error: 'yt-dlp: 测试视频不可用', msg: 'yt-dlp: 测试视频不可用' }); }, 250); return; }
    schedule(() => { if (state.queue.includes(item)) { item.status = 'downloading'; item.percent = 25; item.size = 123456; item.speed = 100000; } }, 80);
    schedule(() => { if (state.queue.includes(item)) { item.status = 'downloading'; item.percent = 65; item.size = 123456; } }, 250);
    schedule(() => { if (state.queue.includes(item)) { item.status = 'processing'; item.percent = 92; item.size = 123456; } }, 420);
    schedule(() => { if (state.queue.includes(item)) moveToDone(item, { status: 'finished', percent: 100, size: 123456, filename: `${title}.mp4` }); }, 600);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/delete') {
    const body = await readBody(req); state.deletes.push(body); const ids = Array.isArray(body.ids) ? body.ids : [];
    if (body.where === 'queue') state.queue = state.queue.filter((item) => !ids.includes(item.url) && !ids.includes(item.id));
    return json(res, 200, { status: 'ok' });
  }
  json(res, 404, { status: 'error', msg: 'not found' });
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const meetubeUrl = `http://127.0.0.1:${server.address().port}`;
const app = await launchExtensionBrowser({ extensionPath: EXTENSION });
try {
  const ytPayload = (id, title) => ({ playabilityStatus: { status: 'OK' }, videoDetails: { videoId: id, title, lengthSeconds: '3' }, streamingData: { serverAbrStreamingUrl: 'https://rr1---sn-test.googlevideo.com/videoplayback?expire=1', adaptiveFormats: [{ itag: 137, mimeType: 'video/mp4; codecs="avc1.640028"', width: 1920, height: 1080, qualityLabel: '1080p' }] } });
  await app.context.route('https://www.youtube.com/**', (route) => {
    const id = new URL(route.request().url()).searchParams.get('v') || 'YTSABRMEET1';
    const titles = { YTSABRMEET1: 'MeTube SABR 测试', CANCELME001: 'MeTube 取消测试', YTFAIL00001: 'MeTube 失败测试', YTOVERLAY01: 'MeTube 悬浮测试' };
    const title = titles[id] || 'MeTube 测试'; const payload = ytPayload(id, title);
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><meta property="og:title" content="${title}"><link rel="icon" href="data:,"></head><body><main><h1>${title}</h1><video controls playsinline width="640" height="360" style="width:640px;height:360px"></video></main><script>var ytInitialPlayerResponse=${JSON.stringify(payload)};const v=document.querySelector('video');v.muted=true;v.src=URL.createObjectURL(new Blob([new Uint8Array([0,0,0,16,102,116,121,112])],{type:'video/mp4'}));</script></body></html>`;
    return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
  });
  const openYoutube = async (id) => {
    const page = await app.context.newPage(); await page.setViewportSize({ width: 1000, height: 800 });
    await page.goto(`https://www.youtube.com/watch?v=${id}`, { waitUntil: 'domcontentloaded' });
    await waitFor(() => page.evaluate(() => document.querySelector('video')?.currentSrc?.startsWith('blob:') === true), { timeout: 6000, label: id + ' blob ready' });
    return page;
  };

  // Settings UI: enable, point at the mock, save, and verify the connection test.
  const options = await app.context.newPage(); await options.setViewportSize({ width: 1100, height: 900 });
  await options.goto(`chrome-extension://${app.extensionId}/src/options/options.html`, { waitUntil: 'domcontentloaded' });
  await waitFor(async () => (await options.locator('#filenameTemplate').inputValue()) === '{title}', { timeout: 8000, label: 'options loaded' });
  const meetubeSwitch = options.locator('label.switch').filter({ has: options.locator('#meetubeEnabled') });
  await meetubeSwitch.scrollIntoViewIfNeeded(); await meetubeSwitch.click();
  assert.equal(await options.locator('#meetubeEnabled').isChecked(), true);
  await options.locator('#meetubeUrl').fill(meetubeUrl);
  await options.locator('#save-btn').click();
  await waitFor(async () => (await options.locator('#save-status').getAttribute('data-type')) === 'success', { timeout: 8000, label: 'MeTube settings saved' });
  assert.equal((await getSettings(app.sw)).meetubeEnabled, true); assert.equal((await getSettings(app.sw)).meetubeUrl, meetubeUrl);
  await options.locator('#meetube-test').click();
  await waitFor(async () => (await options.locator('#meetube-status').innerText()).includes('MeTube test-1'), { timeout: 5000, label: 'connection test shows MeTube version' });
  assert.match(await options.locator('#meetube-status').innerText(), /yt-dlp 2026\.12\.12/);
  assert.match(await options.locator('#meetube-status').innerText(), /尚未同步 YouTube Cookie/);
  await waitFor(async () => !(await options.locator('#meetube-test').isDisabled()), { timeout: 5000, label: 'connection test finished' });
  // Give the mock instance two HttpOnly YouTube cookies and verify the explicit sync button uploads Netscape format.
  const future = Math.floor(Date.now() / 1000) + 3600;
  await app.context.addCookies([
    { name: 'SID', value: 'test-sid-value', domain: '.youtube.com', path: '/', secure: true, httpOnly: true, sameSite: 'None', expires: future },
    { name: 'LOGIN_INFO', value: 'test-login-value', domain: '.youtube.com', path: '/', secure: true, httpOnly: true, sameSite: 'None', expires: future },
  ]);
  await options.locator('#meetube-sync-cookies').scrollIntoViewIfNeeded(); await options.locator('#meetube-sync-cookies').click();
  await waitFor(async () => (await options.locator('#meetube-status').innerText()).includes('已同步 2 个 YouTube Cookie'), { timeout: 5000, label: 'cookie sync succeeds' });
  assert.ok(state.cookiesText.includes('# Netscape HTTP Cookie File'), 'upload must be Netscape cookie text');
  assert.ok(state.cookiesText.includes('#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t'), 'HttpOnly domain/path/secure flags must be formatted');
  assert.ok(state.cookiesText.includes('\tSID\ttest-sid-value') && state.cookiesText.includes('\tLOGIN_INFO\ttest-login-value'), 'cookie names and values must be included');
  assert.equal(state.cookieUploads, 1);
  await options.locator('#meetube-test').click();
  await waitFor(async () => (await options.locator('#meetube-status').innerText()).includes('YouTube Cookie 已配置'), { timeout: 5000, label: 'connection test reports configured cookies' });
  await options.close();

  // 1) SABR-only YouTube page: local parser would reject it, but MeTube mode exposes it.
  const page = await openYoutube('YTSABRMEET1'); const tabId = await findTabId(app.sw, 'YTSABRMEET1');
  const popup = await openPopup(app.context, app, tabId);
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 1, { timeout: 12000, label: 'MeTube candidate appears for SABR page' });
  const cardText = await popup.locator('[data-testid=candidate-card]').first().innerText();
  assert.ok(cardText.includes('MeTube · yt-dlp') && cardText.includes('MeTube SABR 测试'), cardText);
  await popup.locator('[data-testid=toggle-variants]').click();
  await waitFor(async () => (await popup.locator('[data-testid=variant-row]').count()) === 8, { timeout: 10000, label: 'MeTube quality options appear' });
  const panelText = await popup.locator('[data-testid=variant-panel]').innerText();
  assert.ok(panelText.includes('MeTube 最高可用') && panelText.includes('MeTube ≤720p') && panelText.includes('MeTube ≤240p'), panelText);
  // Submitting a job must automatically refresh Chrome's YouTube cookies to MeTube before /add.
  state.cookiesText = '';
  const before = new Set((await getJobs(app.sw)).map((job) => job.id));
  await popup.locator('[data-testid=variant-row][data-variant-id="dash:meetube:720"] [data-testid=download-variant]').click();
  const job = await waitForNewJob(app.sw, before);
  await waitFor(() => state.cookieUploads === 2, { timeout: 6000, label: 'automatic cookie refresh before /add' });
  assert.ok(state.cookiesText.includes('\tSID\ttest-sid-value'), 'auto-upload must contain Chrome YouTube cookies');
  assert.equal(job.source.backend, 'meetube'); assert.equal(job.source.provider, 'youtube'); assert.match(job.source.variantLabel, /MeTube ≤720p/);
  const done = await waitForTerminalJob(app.sw, job.id, { timeout: 15000 });
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.source.backend, 'meetube'); assert.equal(done.savedPath, 'MeTube SABR 测试.mp4');
  assert.equal(done.bytesReceived, 123456);
  const add = state.adds.find((item) => item.url === 'https://www.youtube.com/watch?v=YTSABRMEET1');
  assert.ok(add, 'MeTube /add must receive the canonical YouTube URL');
  assert.deepEqual({ download_type: add.download_type, codec: add.codec, format: add.format, quality: add.quality, auto_start: add.auto_start, playlist_item_limit: add.playlist_item_limit }, { download_type: 'video', codec: 'auto', format: 'mp4', quality: '720', auto_start: true, playlist_item_limit: 1 });
  await waitFor(async () => (await popup.locator(`[data-job-id="${job.id}"]`).getAttribute('data-status')) === 'completed', { timeout: 8000, label: 'MeTube completed job appears in popup' });
  const jobCard = await popup.locator(`[data-job-id="${job.id}"]`).innerText();
  assert.ok(jobCard.includes('已由本机 MeTube 保存') && jobCard.includes('MeTube SABR 测试.mp4'), jobCard);
  await popup.close(); await page.close();

  // 2) Overlay quick-save without selecting a variant uses preference=best.
  const overlayPage = await openYoutube('YTOVERLAY01');
  const box = await overlayPage.locator('video').boundingBox();
  await overlayPage.mouse.move(Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2));
  await waitFor(() => overlayPage.evaluate(() => document.querySelector('[data-vdh-overlay-host]')?.classList.contains('visible') === true), { timeout: 5000, label: 'MeTube overlay visible' });
  const beforeOverlay = new Set((await getJobs(app.sw)).map((item) => item.id));
  await overlayPage.locator('.vdh-save').click({ force: true });
  const overlayJob = await waitForNewJob(app.sw, beforeOverlay); const overlayDone = await waitForTerminalJob(app.sw, overlayJob.id, { timeout: 15000 });
  assert.equal(overlayDone.status, 'completed', JSON.stringify(overlayDone.error));
  assert.equal(state.adds.find((item) => item.url.includes('YTOVERLAY01'))?.quality, 'best');
  await overlayPage.close();

  // 3) Cancel removes the item from MeTube queue and marks the job canceled.
  const cancelPage = await openYoutube('CANCELME001'); const cancelTab = await findTabId(app.sw, 'CANCELME001');
  const cancelPopup = await openPopup(app.context, app, cancelTab);
  await waitFor(async () => (await cancelPopup.locator('[data-testid=candidate-card]').count()) === 1, { timeout: 12000, label: 'cancel candidate' });
  const beforeCancel = new Set((await getJobs(app.sw)).map((item) => item.id));
  await cancelPopup.locator('[data-testid=download-best]').click();
  const cancelJob = await waitForNewJob(app.sw, beforeCancel);
  await waitFor(async () => (await cancelPopup.locator(`[data-job-id="${cancelJob.id}"] [data-testid=cancel-job]`).count()) === 1, { timeout: 5000, label: 'cancel button appears' });
  await cancelPopup.locator(`[data-job-id="${cancelJob.id}"] [data-testid=cancel-job]`).click();
  const canceled = await waitForTerminalJob(app.sw, cancelJob.id, { timeout: 8000 });
  assert.equal(canceled.status, 'canceled');
  assert.ok(state.deletes.some((body) => body.where === 'queue' && body.ids.includes('https://www.youtube.com/watch?v=CANCELME001')), JSON.stringify(state.deletes));
  assert.ok(!state.queue.some((item) => item.url.includes('CANCELME001')), 'canceled item must be removed from mock MeTube queue');
  await cancelPopup.close(); await cancelPage.close();

  // 4) MeTube failure is surfaced as a failed extension job with its message.
  const failPage = await openYoutube('YTFAIL00001'); const failTab = await findTabId(app.sw, 'YTFAIL00001');
  const failPopup = await openPopup(app.context, app, failTab);
  await waitFor(async () => (await failPopup.locator('[data-testid=candidate-card]').count()) === 1, { timeout: 12000, label: 'failure candidate' });
  const beforeFail = new Set((await getJobs(app.sw)).map((item) => item.id));
  await failPopup.locator('[data-testid=download-best]').click();
  const failJob = await waitForNewJob(app.sw, beforeFail); const failed = await waitForTerminalJob(app.sw, failJob.id, { timeout: 15000 });
  assert.equal(failed.status, 'failed'); assert.match(failed.error.message, /yt-dlp: 测试视频不可用/);
  // Retry the failed MeTube job after the upstream problem clears; it must create a new completed job
  // and automatically refresh cookies again before /add.
  state.recoverFail = true; state.cookiesText = '';
  const uploadsBeforeRetry = state.cookieUploads;
  const beforeFailRetry = new Set((await getJobs(app.sw)).map((item) => item.id));
  await failPopup.locator(`[data-job-id="${failJob.id}"] [data-testid="retry-job"]`).click();
  const retried = await waitForNewJob(app.sw, beforeFailRetry);
  const recovered = await waitForTerminalJob(app.sw, retried.id, { timeout: 15000 });
  assert.equal(recovered.status, 'completed', JSON.stringify(recovered.error));
  assert.equal(recovered.source.backend, 'meetube'); assert.equal(recovered.savedPath, 'MeTube 失败测试.mp4'); assert.equal(recovered.bytesReceived, 234567);
  await waitFor(() => state.cookieUploads === uploadsBeforeRetry + 1, { timeout: 6000, label: 'failed-job retry refreshes cookies automatically' });
  assert.ok(state.cookiesText.includes('\tSID\ttest-sid-value'));
  await failPopup.locator(`[data-job-id="${retried.id}"][data-status="completed"]`).waitFor({ state: 'visible', timeout: 6000 });
  await failPopup.close(); await failPage.close();
  console.log('PASS MeTube-compatible backend E2E: settings+connection test, SABR-only YouTube routed via /add with chosen quality, progress/completion, overlay best, cancel via /delete, upstream error propagated');
} finally {
  for (const timer of timers) clearTimeout(timer);
  await app.close(); await new Promise((resolve) => server.close(resolve));
}
