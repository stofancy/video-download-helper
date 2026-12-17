// Optional post-install smoke test for a real, headed Chrome that is already
// running with this unpacked extension. It uses raw CDP (not Playwright) so
// Chrome's download manager is not instrumented or intercepted.
//
// 1. Load extension/ in Chrome (Developer mode -> Load unpacked), start it with
//    --remote-debugging-port=9336 in a disposable profile, and allow localhost.
// 2. VDH_CDP=http://127.0.0.1:9336 node tests/e2e/installed-chrome-smoke.mjs
// Optional: VDH_DOWNLOAD_DIR_WSL=<absolute test-only downloads dir> clears that
// directory before running; VDH_RESULT_PATH=<json path> saves the result JSON.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { delay, ffprobe, streamSummary } from './harness.mjs';
import { createFixtureServer } from './server.mjs';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const CDP = process.env.VDH_CDP || 'http://127.0.0.1:9336';
const DOWNLOAD_DIR = process.env.VDH_DOWNLOAD_DIR_WSL || '';
const RESULT_PATH = process.env.VDH_RESULT_PATH || '';
const SHOTS = process.env.VDH_SCREENSHOT_DIR || path.join(os.tmpdir(), 'vdh-installed-screenshots');
fs.mkdirSync(SHOTS, { recursive: true });
if (DOWNLOAD_DIR) {
  // Explicit opt-in: only the disposable directory supplied by the caller is cleared.
  if (path.resolve(DOWNLOAD_DIR) === '/' || !path.isAbsolute(DOWNLOAD_DIR)) throw new Error('VDH_DOWNLOAD_DIR_WSL must be an absolute test-only directory');
  for (const name of fs.readdirSync(DOWNLOAD_DIR)) fs.rmSync(path.join(DOWNLOAD_DIR, name), { recursive: true, force: true });
} else {
  console.warn('VDH_DOWNLOAD_DIR_WSL not set: existing files may be uniquified by Chrome.');
}
async function connect(url) {
  const ws = new WebSocket(url);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let seq = 0; const pending = new Map();
  ws.onmessage = (event) => { const msg = JSON.parse(event.data); if (msg.method === 'Runtime.consoleAPICalled' && ['error','warning'].includes(msg.params.type)) console.log('CONSOLE', msg.params.type, (msg.params.args || []).map((a) => a.value ?? a.description ?? '').join(' ').slice(0, 1400)); if (!msg.id || !pending.has(msg.id)) return; const p = pending.get(msg.id); pending.delete(msg.id); if (msg.error) p.reject(new Error(JSON.stringify(msg.error))); else p.resolve(msg.result); };
  ws.onclose = () => { for (const p of pending.values()) p.reject(new Error('CDP closed')); pending.clear(); };
  return { ws, send(method, params = {}) { return new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); }); } };
}
async function evaluate(client, expression) {
  const out = await client.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true, userGesture: true });
  if (out.exceptionDetails) throw new Error('Evaluate failed: ' + JSON.stringify(out.exceptionDetails.exception?.description || out.exceptionDetails.text));
  return out.result.value;
}
async function targets() { return await (await fetch(CDP + '/json/list')).json(); }
async function waitText(urlPart, timeout = 10000) {
  const start = Date.now();
  while (Date.now() - start < timeout) { try { return await (await fetch(CDP + '/json/list')).json(); } catch {} await delay(150); }
  throw new Error('waitText timeout ' + urlPart);
}
const poll = async (label, fn, timeout = 20000, interval = 150) => {
  const start = Date.now(); let last;
  while (Date.now() - start < timeout) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await delay(interval); }
  throw new Error('poll timeout: ' + label + ' last=' + (last?.message || JSON.stringify(last)));
};
function toWsl(p) { if (/^[A-Za-z]:[\\/]/.test(p)) return '/mnt/' + p[0].toLowerCase() + '/' + p.slice(3).replace(/\\/g, '/'); return p; }
function walk(dir) { return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)]); }
const results = {};
const server = await createFixtureServer();
const version = await (await fetch(CDP + '/json/version')).json();
const browser = await connect(version.webSocketDebuggerUrl);
for (const t of (await browser.send('Target.getTargets')).targetInfos) { if (t.type === 'page' && t.url !== 'about:blank') await browser.send('Target.closeTarget', { targetId: t.targetId }); }
console.log('BROWSER', version.Browser);
// An extension whose worker was idle/reloaded needs an event before its SW target exists.
if (!(await targets()).some((t) => t.url.includes('/src/background/service-worker.js'))) {
  await browser.send('Target.createTarget', { url: server.origin + '/empty.html' });
  await delay(1000);
}
let swClient = null; let swUrl = null;
async function sw() {
  if (swClient && swUrl) { try { await evaluate(swClient, '1'); return swClient; } catch { swClient = null; } }
  const target = await poll('service worker', async () => (await targets()).find((t) => t.url.includes('/src/background/service-worker.js')));
  swUrl = target.url; swClient = await connect(target.webSocketDebuggerUrl); await swClient.send('Runtime.enable');
  return swClient;
}
// Wait for the extension's own SW target.
const swTarget = await poll('VDH service worker', async () => (await targets()).find((t) => t.url.includes('/src/background/service-worker.js')));
const extensionId = new URL(swTarget.url).host;
console.log('EXTENSION', extensionId, await evaluate(await sw(), `chrome.runtime.getManifest().name + ' v' + chrome.runtime.getManifest().version`));
// 1) chrome://extensions shows the installed extension.
const extTarget = await browser.send('Target.createTarget', { url: 'chrome://extensions/' });
const extList = await poll('extensions page', async () => (await targets()).find((t) => t.id === extTarget.targetId));
const extPage = await connect(extList.webSocketDebuggerUrl); await extPage.send('Runtime.enable'); await delay(1400);
const extInfo = await evaluate(extPage, `(async()=>{ const info = await chrome.developerPrivate.getExtensionsInfo({includeDisabled:true,includeTerminated:true}); return info.map(e=>({name:e.manifest?.name||e.name,id:e.id,version:e.manifest?.version,state:e.state,location:e.location,disableReasons:e.disableReasons,manifestErrors:e.manifestErrors?.length||0,runtimeErrors:e.runtimeErrors?.length||0})); })()`);
console.log('EXTENSIONS_PAGE', JSON.stringify(extInfo));
results.extensionsPage = extInfo.find((e) => e.id === extensionId);
assert.equal(results.extensionsPage.name, 'Video Download Helper'); assert.equal(results.extensionsPage.state, 'ENABLED');
const shotExt = await extPage.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(SHOTS, 'chrome-windows-extensions-installed.png'), Buffer.from(shotExt.data, 'base64'));
await extPage.ws.close(); await browser.send('Target.closeTarget', { targetId: extTarget.targetId });
// Helper to create a normal page and wait for load.
async function newPage(url) {
  const { targetId } = await browser.send('Target.createTarget', { url });
  const target = await poll('page ' + url, async () => (await targets()).find((t) => t.id === targetId));
  const page = await connect(target.webSocketDebuggerUrl); await page.send('Page.enable'); await page.send('Runtime.enable');
  await poll('page ready', async () => (await evaluate(page, 'document.readyState')) === 'complete', 15000);
  return { page, targetId };
}
const jobs = async () => await evaluate(await sw(), `(async()=>{const s=await chrome.storage.local.get('vdh.jobs.v1');return s['vdh.jobs.v1']||[]})()`);
const waitJob = async (predicate, label, timeout = 25000) => await poll(label, async () => { const list = await jobs(); return list.find(predicate); }, timeout, 150);
// 2) Direct file via real overlay click.
const direct = await newPage(server.origin + '/direct.html');
await poll('overlay button', async () => await evaluate(direct.page, `(() => { const b=document.querySelector('[data-vdh-overlay-host]')?.shadowRoot?.querySelector('.vdh-save'); return !!b; })()`), 10000);
const tabs = await evaluate(await sw(), `(async()=> (await chrome.tabs.query({})).map(t=>({id:t.id,url:t.url||'',title:t.title||''})))()`);
const directTab = tabs.find((t) => t.url.includes('/direct.html')); assert.ok(directTab);
await poll('badge direct', async () => (await evaluate(await sw(), `chrome.action.getBadgeText({tabId:${directTab.id}})`)) === '1', 8000);
const before = new Set((await jobs()).map((j) => j.id));
assert.equal(await evaluate(direct.page, `(() => { const b=document.querySelector('[data-vdh-overlay-host]')?.shadowRoot?.querySelector('.vdh-save'); if(!b) return false; b.click(); return true; })()`), true);
const directJob = await waitJob((j) => !before.has(j.id), 'direct job create');
let directDone = await waitJob((j) => j.id === directJob.id && ['completed','failed','canceled'].includes(j.status), 'direct job terminal', 15000);
console.log('DIRECT first attempt', JSON.stringify({status:directDone.status,filename:directDone.filename,savedPath:directDone.savedPath,bytes:directDone.bytesReceived,downloadId:directDone.downloadId,error:directDone.error}));
let coldRetry = null;
if (directDone.status === 'failed' && directDone.error?.code === 'DOWNLOAD_START_TIMEOUT') {
  // Fresh Chrome for Testing on Windows sometimes drops its first downloads.download request. The watchdog must turn that into a usable failed job; retrying through the popup must recover.
  coldRetry = { firstJobId: directJob.id, firstError: directDone.error };
  const retryTarget = await browser.send('Target.createTarget', { url: `chrome-extension://${extensionId}/src/popup/popup.html?tabId=${directTab.id}` });
  const retryInfo = await poll('retry popup', async () => (await targets()).find((t) => t.id === retryTarget.targetId));
  const retryPopup = await connect(retryInfo.webSocketDebuggerUrl); await retryPopup.send('Runtime.enable'); await retryPopup.send('Page.enable'); await retryPopup.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 600, deviceScaleFactor: 1, mobile: false });
  await poll('failed job rendered', async () => (await evaluate(retryPopup, `document.readyState`)) === 'complete', 8000);
  await evaluate(retryPopup, `document.querySelector('#tab-jobs').click(); true`);
  await poll('retry button on failed cold job', async () => Number(await evaluate(retryPopup, `document.querySelectorAll('[data-job-id="${directJob.id}"][data-status="failed"] [data-testid="retry-job"]').length`)) === 1, 8000);
  const failText = await evaluate(retryPopup, `document.querySelector('[data-job-id="${directJob.id}"]').innerText`); console.log('COLD_FAIL_CARD', JSON.stringify(failText));
  assert.match(failText, /浏览器未接受下载请求，请重试/); assert.match(failText, /DOWNLOAD_START_TIMEOUT/);
  const fs1 = await retryPopup.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(os.tmpdir(), 'vdh-cold-first-attempt.png'), Buffer.from(fs1.data, 'base64'));
  assert.equal(await evaluate(retryPopup, `(() => { const b=document.querySelector('[data-job-id="${directJob.id}"] [data-testid="retry-job"]'); if(!b) return false; b.click(); return true; })()`), true);
  const retried = await waitJob((j) => j.id !== directJob.id && !before.has(j.id), 'retry creates a new direct job', 12000);
  coldRetry.retryJobId = retried.id;
  directDone = await waitJob((j) => j.id === retried.id && ['completed','failed','canceled'].includes(j.status), 'retried direct job terminal', 15000);
  coldRetry.retriedStatus = directDone.status; coldRetry.retriedError = directDone.error;
  await retryPopup.ws.close(); await browser.send('Target.closeTarget', { targetId: retryTarget.targetId });
}
console.log('DIRECT final', JSON.stringify({status:directDone.status,filename:directDone.filename,savedPath:directDone.savedPath,bytes:directDone.bytesReceived,downloadId:directDone.downloadId,error:directDone.error,coldRetry}));
assert.equal(directDone.status, 'completed', JSON.stringify(directDone.error)); assert.equal(directDone.filename, 'Video Download Helper/山野与落日 · 第一集.mp4');
const directFile = toWsl(directDone.savedPath); assert.ok(fs.existsSync(directFile), directFile);
const directProbe = ffprobe(directFile); assert.deepEqual(streamSummary(directProbe), [{codec:'h264',type:'video',width:640,height:360},{codec:'aac',type:'audio',width:null,height:null}]); assert.ok(Math.abs(Number(directProbe.format.duration)-3)<0.08);
results.direct = { status: directDone.status, filename: directDone.filename, savedPath: directDone.savedPath, bytes: directDone.bytesReceived, streams: streamSummary(directProbe), coldRetry };
await direct.page.ws.close(); await browser.send('Target.closeTarget', { targetId: direct.targetId });
// 3) HLS from popup, choose 180p.
const hls = await newPage(server.origin + '/hls.html');
await poll('hls fixture ready', async () => (await evaluate(hls.page, `document.documentElement.dataset.fixtureReady||''`)) === 'hls', 12000);
const hlsTab = (await evaluate(await sw(), `(async()=> (await chrome.tabs.query({})).map(t=>({id:t.id,url:t.url||''})))()`)).find((t) => t.url.includes('/hls.html')); assert.ok(hlsTab);
await poll('badge hls', async () => (await evaluate(await sw(), `chrome.action.getBadgeText({tabId:${hlsTab.id}})`)) === '1', 9000);
const popupTarget = await browser.send('Target.createTarget', { url: `chrome-extension://${extensionId}/src/popup/popup.html?tabId=${hlsTab.id}` });
const popupInfo = await poll('popup target', async () => (await targets()).find((t) => t.id === popupTarget.targetId));
const popup = await connect(popupInfo.webSocketDebuggerUrl); await popup.send('Page.enable'); await popup.send('Runtime.enable'); await popup.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 600, deviceScaleFactor: 1, mobile: false });
await poll('popup candidate', async () => Number(await evaluate(popup, `document.querySelectorAll('[data-testid=candidate-card]').length`)) === 1, 12000);
assert.equal(await evaluate(popup, `document.querySelector('[data-testid=candidate-card]').dataset.kind`), 'hls');
assert.equal(await evaluate(popup, `document.querySelector('[data-testid=toggle-variants]').click(); true`), true);
await poll('variants', async () => Number(await evaluate(popup, `document.querySelectorAll('[data-testid=variant-row]').length`)) === 2, 15000);
const trayText = await evaluate(popup, `document.querySelector('[data-testid=variant-panel]').innerText`); assert.match(trayText,/360p/); assert.match(trayText,/180p/);
const shotPopup = await popup.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(SHOTS, 'chrome-windows-popup-hls.png'), Buffer.from(shotPopup.data, 'base64'));
const beforeHls = new Set((await jobs()).map((j) => j.id));
assert.equal(await evaluate(popup, `(() => { const b=document.querySelector('[data-testid="variant-row"][data-variant-id="hls:2"] [data-testid="download-variant"]'); if(!b) return false; b.click(); return true; })()`), true);
const hlsJob = await waitJob((j) => !beforeHls.has(j.id), 'hls job create');
const hlsProgress = []; let stopSampling = false; (async()=>{while(!stopSampling){try{const j=(await jobs()).find(x=>x.id===hlsJob.id);if(j){hlsProgress.push(j.status);}}catch{}await delay(300);}})();
const hlsDone = await waitJob((j) => j.id === hlsJob.id && ['completed','failed','canceled'].includes(j.status), 'hls job terminal', 40000); stopSampling = true;
console.log('HLS', JSON.stringify({status:hlsDone.status,filename:hlsDone.filename,label:hlsDone.source.variantLabel,variantId:hlsDone.source.variantId,bytes:hlsDone.bytesReceived,error:hlsDone.error,seen:[...new Set(hlsProgress)]}));
assert.equal(hlsDone.status, 'completed', JSON.stringify(hlsDone.error)); assert.equal(hlsDone.source.variantId, 'hls:2'); assert.match(hlsDone.source.variantLabel,/^180p/); assert.equal(hlsDone.filename, 'Video Download Helper/HLS 多画质示例 · 海边小镇.mp4');
const hlsFile = toWsl(hlsDone.savedPath); assert.ok(fs.existsSync(hlsFile), hlsFile); const hlsProbe = ffprobe(hlsFile); assert.deepEqual(streamSummary(hlsProbe), [{codec:'h264',type:'video',width:320,height:180},{codec:'aac',type:'audio',width:null,height:null}]); assert.ok(Math.abs(Number(hlsProbe.format.duration)-3)<0.08);
assert.equal(server.requests.filter((r) => r.path === '/media/hls/hi/seg_001.ts').length, 0); assert.ok(server.requests.filter((r) => r.path === '/media/hls/lo/seg_001.ts').length >= 1);
results.hls = { status: hlsDone.status, filename: hlsDone.filename, savedPath: hlsDone.savedPath, bytes: hlsDone.bytesReceived, variantId: hlsDone.source.variantId, variantLabel: hlsDone.source.variantLabel, streams: streamSummary(hlsProbe) };
// Capture completed job card in popup.
await poll('popup completed card', async () => Number(await evaluate(popup, `document.querySelectorAll('[data-job-id="${hlsDone.id}"][data-status="completed"]').length`)) === 1, 10000);
await poll('toast dismissed', async () => await evaluate(popup, `document.getElementById('toast').hidden === true`), 5000);
const shotJobs = await popup.send('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(SHOTS, 'chrome-windows-popup-jobs.png'), Buffer.from(shotJobs.data, 'base64'));
await popup.ws.close(); await browser.send('Target.closeTarget', { targetId: popupTarget.targetId });
await hls.page.ws.close(); await browser.send('Target.closeTarget', { targetId: hls.targetId });
// 4) DASH from popup, merge separate audio+video.
const dash = await newPage(server.origin + '/dash.html');
await poll('dash fixture ready', async () => (await evaluate(dash.page, `document.documentElement.dataset.fixtureReady||''`)) === 'dash', 12000);
const dashTab = (await evaluate(await sw(), `(async()=> (await chrome.tabs.query({})).map(t=>({id:t.id,url:t.url||''})))()`)).find((t) => t.url.includes('/dash.html')); assert.ok(dashTab);
await poll('badge dash', async () => (await evaluate(await sw(), `chrome.action.getBadgeText({tabId:${dashTab.id}})`)) === '1', 9000);
const dashPopupTarget = await browser.send('Target.createTarget', { url: `chrome-extension://${extensionId}/src/popup/popup.html?tabId=${dashTab.id}` });
const dashPopupInfo = await poll('dash popup', async () => (await targets()).find((t) => t.id === dashPopupTarget.targetId));
const dashPopup = await connect(dashPopupInfo.webSocketDebuggerUrl); await dashPopup.send('Runtime.enable'); await dashPopup.send('Emulation.setDeviceMetricsOverride', { width: 420, height: 600, deviceScaleFactor: 1, mobile: false });
await poll('dash candidate', async () => Number(await evaluate(dashPopup, `document.querySelectorAll('[data-testid=candidate-card]').length`)) === 1, 12000);
const beforeDash = new Set((await jobs()).map((j) => j.id));
assert.equal(await evaluate(dashPopup, `document.querySelector('[data-testid=download-best]').click(); true`), true);
const dashJob = await waitJob((j) => !beforeDash.has(j.id), 'dash job create');
const dashDone = await waitJob((j) => j.id === dashJob.id && ['completed','failed','canceled'].includes(j.status), 'dash job terminal', 40000);
console.log('DASH', JSON.stringify({status:dashDone.status,filename:dashDone.filename,bytes:dashDone.bytesReceived,error:dashDone.error}));
assert.equal(dashDone.status, 'completed', JSON.stringify(dashDone.error)); assert.equal(dashDone.filename, 'Video Download Helper/DASH 分离轨示例 · 夏夜列车.mp4');
const dashFile = toWsl(dashDone.savedPath); assert.ok(fs.existsSync(dashFile), dashFile); const dashProbe = ffprobe(dashFile); assert.deepEqual(streamSummary(dashProbe), [{codec:'h264',type:'video',width:640,height:360},{codec:'aac',type:'audio',width:null,height:null}]); assert.ok(Math.abs(Number(dashProbe.format.duration)-3)<0.08);
results.dash = { status: dashDone.status, filename: dashDone.filename, savedPath: dashDone.savedPath, bytes: dashDone.bytesReceived, streams: streamSummary(dashProbe) };
await dashPopup.ws.close(); await browser.send('Target.closeTarget', { targetId: dashPopupTarget.targetId }); await dash.page.ws.close(); await browser.send('Target.closeTarget', { targetId: dash.targetId });
if (DOWNLOAD_DIR) console.log('FILES', JSON.stringify(walk(DOWNLOAD_DIR).map((f) => path.relative(DOWNLOAD_DIR, f))));
console.log('RESULT', JSON.stringify(results, null, 2));
if (RESULT_PATH) fs.writeFileSync(RESULT_PATH, JSON.stringify(results, null, 2));
await server.close(); process.exit(0);
