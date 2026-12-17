// Fault injection: stop the MV3 service worker after the offscreen engine has
// produced a ready Blob but before Chrome accepts the download. The next worker
// must adopt the existing Blob, finish saving the same job, and produce exactly
// one playable file. Uses only local fixtures and a temporary Chrome profile.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { launchExtensionBrowser, openPage, openPopup, findTabId, getJobs, waitFor, delay, ffprobe, streamSummary } from './harness.mjs';
import { createFixtureServer } from './server.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const EXTENSION = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../extension');
const server = await createFixtureServer(); let app;
try {
  app = await launchExtensionBrowser({ extensionPath: EXTENSION });
  const { context, browser } = app; let sw = app.sw; const swErrors = [];
  sw.on('console', (message) => { if (message.type() === 'error') swErrors.push(message.text()); });
  const page = await openPage(context, `${server.origin}/dash.html`);
  await page.waitForFunction(() => document.documentElement.dataset.fixtureReady === 'dash', { timeout: 10_000 });
  const tabId = await findTabId(sw, '/dash.html');
  // Readiness is the actual candidate card below; the idle candidate badge is
  // presentation state and may lag behind asynchronous tab/title events.
  const popup = await openPopup(context, app, tabId);
  // Cold Playwright + Chrome for Testing on a shared CI runner can take longer
  // to wake the offscreen engine and inspect the MPD for the first time.
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 1, { timeout: 30_000, label: 'DASH 候选出现' });
  // Hold the browser boundary: the handler persists `saving` + Blob metadata,
  // then calls this stub. Stopping the worker here makes the handoff disappear
  // while the offscreen document and its Blob URL remain alive.
  const wrapped = await sw.evaluate(() => {
    const original = chrome.downloads.download.bind(chrome.downloads);
    globalThis.__vdhOriginalDownload = original; globalThis.__vdhHeld = [];
    chrome.downloads.download = (...args) => { globalThis.__vdhHeld.push({ filename: args[0]?.filename, urlPrefix: String(args[0]?.url || '').slice(0, 28) }); return undefined; };
    return true;
  });
  assert.equal(wrapped, true);
  const before = new Set((await getJobs(sw)).map((job) => job.id));
  await popup.locator('[data-testid=download-best]').click();
  const readyJob = await waitFor(async () => {
    const configured = await sw.evaluate(() => globalThis.__vdhHeld || []);
    if (!configured.length) return null;
    const list = await getJobs(sw); return list.find((job) => !before.has(job.id) && job.status === 'saving' && job.downloadId == null) || null;
  }, { timeout: 25_000, label: '任务停在 saving 且尚未交给 Chrome' });
  assert.equal(readyJob.kind, 'dash'); assert.equal(readyJob.totalBytes, 773643); assert.equal(readyJob.filename, 'Video Download Helper/DASH 分离轨示例 · 夏夜列车.mp4');
  const held = await sw.evaluate(() => globalThis.__vdhHeld || []); assert.equal(held.length, 1); assert.match(held[0].urlPrefix, /^blob:chrome-extension:\/\//);
  // Ambient toolbar progress must be visible while the popup is not the active tab.
  const activeBadge = await waitFor(async () => {
    const value = await sw.evaluate(async () => ({ text: await chrome.action.getBadgeText({}), title: await chrome.action.getTitle({}), color: await chrome.action.getBadgeBackgroundColor({}) }));
    return /^\d+%$/.test(value.text) && /正在写入文件|正在本机合并/.test(value.title) ? value : null;
  }, { timeout: 5000, label: '工具栏图标显示下载进度角标' });
  assert.ok(Number.parseInt(activeBadge.text, 10) >= 1 && Number.parseInt(activeBadge.text, 10) <= 99);
  assert.match(activeBadge.title, /正在写入文件|正在本机合并/);
  assert.match(activeBadge.title, /DASH 分离轨示例/);
  assert.equal(activeBadge.color[0], 26); assert.equal(activeBadge.color[1], 115); assert.equal(activeBadge.color[2], 232);
  // Terminate ONLY the service worker through the page-level CDP ServiceWorker domain.
  const cdp = await context.newCDPSession(page); const versions = new Map();
  cdp.on('ServiceWorker.workerVersionUpdated', ({ versions: list }) => { for (const version of list) versions.set(version.versionId, version); });
  await cdp.send('ServiceWorker.enable'); await delay(300);
  const ours = [...versions.values()].filter((version) => version.scriptURL.includes('/src/background/service-worker.js') && version.runningStatus === 'running');
  assert.ok(ours.length >= 1, '应能通过 CDP 找到扩展 service worker');
  for (const version of ours) await cdp.send('ServiceWorker.stopWorker', { versionId: version.versionId });
  await waitFor(() => ours.every((version) => versions.get(version.versionId)?.runningStatus === 'stopped'), { timeout: 5000, label: '旧 service worker 已停止' });
  await cdp.detach().catch(() => {});
  // Opening an extension page sends a runtime message, which starts a fresh worker.
  const wake = await context.newPage();
  await wake.goto(`chrome-extension://${app.extensionId}/src/popup/popup.html?tabId=${tabId}`, { waitUntil: 'domcontentloaded' });
  let recovered = null;
  for (let attempt = 0; attempt < 240 && !recovered; attempt += 1) {
    for (const worker of context.serviceWorkers().filter((candidate) => candidate.url().includes('/src/background/service-worker.js'))) {
      try {
        const list = await worker.evaluate(async () => { const stored = await chrome.storage.local.get('vdh.jobs.v1'); return stored['vdh.jobs.v1'] || []; });
        const found = list.find((job) => job.id === readyJob.id);
        if (found && ['completed', 'failed', 'canceled'].includes(found.status)) { recovered = found; break; }
      } catch { /* old worker handle is expected to reject until replaced */ }
    }
    if (!recovered) await delay(125);
  }
  assert.ok(recovered, '恢复后的 worker 应把原任务带到终态');
  await delay(700);
  const recoveredSw = context.serviceWorkers().find((worker) => worker.url().includes('/src/background/service-worker.js'));
  let finalJobs = []; try { finalJobs = await recoveredSw.evaluate(async () => { const stored = await chrome.storage.local.get('vdh.jobs.v1'); return stored['vdh.jobs.v1'] || []; }); } catch { finalJobs = [recovered]; }
  const finalJob = finalJobs.find((job) => job.id === readyJob.id) || recovered;
  assert.equal(finalJob.status, 'completed', JSON.stringify(finalJob.error)); assert.equal(finalJob.error, null); assert.ok(Number.isInteger(finalJob.downloadId));
  assert.equal(finalJob.filename, 'Video Download Helper/DASH 分离轨示例 · 夏夜列车.mp4');
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
  const files = await waitFor(() => { const found = walk(app.downloadDir); return found.length === 1 && fs.statSync(found[0]).size === 773643 ? found : null; }, { timeout: 8000, label: '恰好一个已保存的恢复产物' });
  assert.equal(walk(app.downloadDir).length, 1, '重复的 engine.completed 不应生成第二个文件');
  const probe = ffprobe(files[0]); assert.deepEqual(streamSummary(probe), [{ codec: 'h264', type: 'video', width: 640, height: 360 }, { codec: 'aac', type: 'audio', width: null, height: null }]); assert.ok(Math.abs(Number(probe.format.duration) - 3) < 0.08);
  assert.deepEqual(swErrors.filter((line) => !/Execution context was destroyed|Target closed/.test(line)), []);
  console.log('PASS service-worker restart adopted ready Blob and saved one playable file:', `${finalJob.filename} (${probe.format.size} bytes, ${probe.format.duration}s)`);
  await wake.close(); await popup.close(); await page.close();
} finally { await app?.close(); await server.close(); }
