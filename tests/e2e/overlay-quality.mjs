// Real-Chrome acceptance for the in-video overlay clarity selector:
// a stream candidate must expose its detected variants, default to the highest
// one even when the popup preference is "smallest", and save an explicitly
// selected lower variant when the user changes the dropdown.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  launchExtensionBrowser, openPage, findTabId, getJobs, getSettings, waitFor, waitForNewJob, waitForTerminalJob, ffprobe, streamSummary,
} from './harness.mjs';
import { createFixtureServer } from './server.mjs';

const EXTENSION = process.env.VDH_EXTENSION ? path.resolve(process.env.VDH_EXTENSION) : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../extension');
const server = await createFixtureServer(); let app;
const idsOf = (jobs) => new Set(jobs.map((job) => job.id));
const selectedText = async (page) => await page.locator('.vdh-quality').evaluate((select) => select.selectedOptions?.[0]?.textContent || '');
function assertFile(probe, { width, height, duration = 3, maxBytes = Infinity } = {}) {
  const summary = streamSummary(probe);
  assert.deepEqual(summary, [{ codec: 'h264', type: 'video', width, height }, { codec: 'aac', type: 'audio', width: null, height: null }]);
  assert.ok(Math.abs(Number(probe.format.duration) - duration) < 0.08, `duration ${probe.format.duration}`);
  assert.ok(Number(probe.format.size) < maxBytes, `size ${probe.format.size}`);
}
async function hoverVideo(page) {
  const box = await page.locator('video').boundingBox(); assert.ok(box, 'video box');
  await page.mouse.move(Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2));
  await waitFor(async () => await page.evaluate(() => document.querySelector('[data-vdh-overlay-host]')?.classList.contains('visible') === true), { timeout: 6000, label: '悬浮按钮显现' });
  await waitFor(async () => await page.locator('.vdh-quality').isVisible(), { timeout: 8000, label: '浮窗清晰度下拉显现' });
}
async function tabState(tabId) {
  return await app.sw.evaluate(async (id) => {
    const key = 'vdh.tab.v1:' + id; const stored = await chrome.storage.session.get(key);
    return stored?.[key] || null;
  }, tabId);
}

try {
  app = await launchExtensionBrowser({ extensionPath: EXTENSION }); const { sw, context } = app;
  // The popup default is deliberately "smallest"; the overlay must still
  // default to the highest detected stream quality.
  const options = await context.newPage();
  await options.goto(`chrome-extension://${app.extensionId}/src/options/options.html`, { waitUntil: 'domcontentloaded' });
  await options.locator('input[name="preferredQuality"][value="smallest"]').check();
  await options.locator('#save-btn').click();
  await waitFor(async () => /已保存/.test(await options.locator('#save-status').innerText()), { timeout: 6000, label: 'options saved smallest preference' });
  await options.close();
  assert.equal((await getSettings(sw)).preferredQuality, 'smallest');

  // A. Default overlay action saves the highest detected variant (360p),
  // regardless of the popup's smallest preference.
  const page = await openPage(context, `${server.origin}/overlay-quality.html`);
  await page.waitForFunction(() => document.documentElement.dataset.fixtureReady === 'overlay-quality', { timeout: 10_000 });
  await findTabId(sw, '/overlay-quality.html');
  await hoverVideo(page);
  assert.deepEqual(await page.locator('.vdh-quality option').allTextContents(), ['360p', '180p']);
  assert.equal(await page.locator('.vdh-quality').inputValue(), 'hls:1');
  assert.equal(await selectedText(page), '360p');
  const hiSegmentsBefore = server.requests.filter((r) => r.path === '/media/hls/hi/seg_001.ts').length;
  const beforeHigh = idsOf(await getJobs(sw));
  await page.locator('.vdh-save').click({ force: true });
  const highJob = await waitForNewJob(sw, beforeHigh);
  const highDone = await waitForTerminalJob(sw, highJob.id, { timeout: 35_000 });
  assert.equal(highDone.status, 'completed', JSON.stringify(highDone.error));
  assert.equal(highDone.kind, 'hls'); assert.equal(highDone.source.variantId, 'hls:1'); assert.match(highDone.source.variantLabel, /^360p/);
  assert.equal(highDone.preference, 'best');
  assert.equal(highDone.filename, 'Video Download Helper/浮窗清晰度选择 · HLS 双画质.mp4');
  const highProbe = ffprobe(highDone.savedPath); assertFile(highProbe, { width: 640, height: 360 });
  assert.ok(server.requests.filter((r) => r.path === '/media/hls/hi/seg_001.ts').length > hiSegmentsBefore, '默认最高清晰度应下载 360p 视频分片');
  await page.close();

  // B. Choosing a lower variant in the overlay is honored by the real job.
  const lowPage = await openPage(context, `${server.origin}/overlay-quality.html`);
  await lowPage.waitForFunction(() => document.documentElement.dataset.fixtureReady === 'overlay-quality', { timeout: 10_000 });
  await findTabId(sw, '/overlay-quality.html');
  await hoverVideo(lowPage);
  assert.equal(await selectedText(lowPage), '360p', '每个新浮窗仍默认最高清晰度');
  await lowPage.locator('.vdh-quality').selectOption('hls:2');
  assert.equal(await lowPage.locator('.vdh-quality').inputValue(), 'hls:2');
  assert.equal(await selectedText(lowPage), '180p');
  const requestStart = server.requests.length;
  const hiSegmentsAtChoice = server.requests.filter((r) => r.path === '/media/hls/hi/seg_001.ts').length;
  const beforeLow = idsOf(await getJobs(sw));
  await lowPage.locator('.vdh-save').click({ force: true });
  const lowJob = await waitForNewJob(sw, beforeLow);
  const lowDone = await waitForTerminalJob(sw, lowJob.id, { timeout: 35_000 });
  assert.equal(lowDone.status, 'completed', JSON.stringify(lowDone.error));
  assert.equal(lowDone.kind, 'hls'); assert.equal(lowDone.source.variantId, 'hls:2'); assert.match(lowDone.source.variantLabel, /^180p/);
  assert.match(lowDone.filename, /^Video Download Helper\//);
  const lowProbe = ffprobe(lowDone.savedPath); assertFile(lowProbe, { width: 320, height: 180, maxBytes: 150_000 });
  const later = server.requests.slice(requestStart);
  assert.ok(later.some((r) => r.path === '/media/hls/lo/seg_001.ts'), '选择 180p 应下载低档分片');
  assert.equal(server.requests.filter((r) => r.path === '/media/hls/hi/seg_001.ts').length, hiSegmentsAtChoice, '选择 180p 后不得再请求 360p 后续分片');
  assert.equal((await getJobs(sw)).filter((job) => job.id === lowJob.id && job.downloadId).length, 1);
  await lowPage.close();

  // C. An HTTP(S) playback source keeps the instant save button, but the
  // background confirms it is a stream and fills the selector asynchronously.
  const httpPage = await openPage(context, `${server.origin}/overlay-http-hls.html`);
  const httpTabId = await findTabId(sw, '/overlay-http-hls.html');
  await waitFor(async () => {
    const state = await tabState(httpTabId);
    return state?.domFrames?.['0']?.media?.some((item) => item.url.endsWith('/media/hls/master.m3u8'));
  }, { timeout: 10_000, label: 'HTTP 清单源进入页面快照' });
  const httpBox = await httpPage.locator('video').boundingBox(); assert.ok(httpBox, 'http video box');
  await httpPage.mouse.move(Math.round(httpBox.x + httpBox.width / 2), Math.round(httpBox.y + httpBox.height / 2));
  await waitFor(async () => await httpPage.evaluate(() => document.querySelector('[data-vdh-overlay-host]')?.classList.contains('visible') === true), { timeout: 4000, label: 'HTTP 源悬浮按钮立即显现' });
  await waitFor(async () => await httpPage.locator('.vdh-quality').isVisible(), { timeout: 10_000, label: 'HTTP 流源异步填充清晰度下拉' });
  assert.deepEqual(await httpPage.locator('.vdh-quality option').allTextContents(), ['360p', '180p']);
  assert.equal(await httpPage.locator('.vdh-quality').inputValue(), 'hls:1');
  await httpPage.locator('.vdh-quality').selectOption('hls:2');
  const beforeHttp = idsOf(await getJobs(sw));
  await httpPage.locator('.vdh-save').click({ force: true });
  const httpJob = await waitForNewJob(sw, beforeHttp);
  const httpDone = await waitForTerminalJob(sw, httpJob.id, { timeout: 35_000 });
  assert.equal(httpDone.status, 'completed', JSON.stringify(httpDone.error));
  assert.equal(httpDone.kind, 'hls'); assert.equal(httpDone.source.variantId, 'hls:2'); assert.match(httpDone.source.variantLabel, /^180p/);
  assertFile(ffprobe(httpDone.savedPath), { width: 320, height: 180, maxBytes: 150_000 });
  await httpPage.close();

  // D. A transient manifest probe failure must not poison the selector for the
  // current player. The save button stays usable, and re-entering after the
  // service recovers retries with a rate-limited probe instead of caching false.
  server.clearFailures();
  const retryPage = await openPage(context, `${server.origin}/overlay-quality.html?retry-probe=1`);
  await retryPage.waitForFunction(() => document.documentElement.dataset.fixtureReady === 'overlay-quality', { timeout: 10_000 });
  const retryTabId = await findTabId(sw, 'retry-probe=1');
  const masterUrl = `${server.origin}/media/hls/master.m3u8`;
  await waitFor(async () => {
    const state = await tabState(retryTabId);
    return state?.network?.some((item) => item.url === masterUrl);
  }, { timeout: 10_000, label: '失败重试夹具的 HLS 候选已登记' });
  server.setFailure('/media/hls/master.m3u8', 503, true);
  const retryBox = await retryPage.locator('video').boundingBox(); assert.ok(retryBox, 'retry video box');
  const retryX = Math.round(retryBox.x + retryBox.width / 2); const retryY = Math.round(retryBox.y + retryBox.height / 2);
  await retryPage.mouse.move(retryX, retryY);
  await waitFor(async () => await retryPage.evaluate(() => document.querySelector('[data-vdh-overlay-host]')?.classList.contains('visible') === true), { timeout: 6000, label: '探测失败前悬浮按钮显现' });
  await waitFor(async () => {
    const state = await tabState(retryTabId); return state?.inspect?.[masterUrl]?.ok === false;
  }, { timeout: 12_000, label: '首次清单探测失败已记录' });
  assert.equal(await retryPage.locator('.vdh-quality').isVisible(), false, '一次探测失败不应显示空下拉');
  assert.equal(await retryPage.evaluate(() => document.querySelector('[data-vdh-overlay-host]')?.classList.contains('visible') === true), true, '探测失败时默认保存入口仍保留');
  server.setFailure('/media/hls/master.m3u8', 503, false);
  await retryPage.mouse.move(8, 8);
  await waitFor(async () => await retryPage.evaluate(() => document.querySelector('[data-vdh-overlay-host]')?.classList.contains('visible') === false), { timeout: 4000, label: '移出视频后浮窗隐藏' });
  await retryPage.mouse.move(retryX, retryY);
  await waitFor(async () => await retryPage.locator('.vdh-quality').isVisible(), { timeout: 10_000, label: '服务恢复后第二次进入重新探测出下拉' });
  assert.deepEqual(await retryPage.locator('.vdh-quality option').allTextContents(), ['360p', '180p']);
  assert.equal(await retryPage.locator('.vdh-quality').inputValue(), 'hls:1');
  await retryPage.locator('.vdh-quality').selectOption('hls:2');
  const beforeRetry = idsOf(await getJobs(sw));
  await retryPage.locator('.vdh-save').click({ force: true });
  const retryJob = await waitForNewJob(sw, beforeRetry);
  const retryDone = await waitForTerminalJob(sw, retryJob.id, { timeout: 35_000 });
  assert.equal(retryDone.status, 'completed', JSON.stringify(retryDone.error));
  assert.equal(retryDone.kind, 'hls'); assert.equal(retryDone.source.variantId, 'hls:2'); assert.match(retryDone.source.variantLabel, /^180p/);
  assertFile(ffprobe(retryDone.savedPath), { width: 320, height: 180, maxBytes: 150_000 });
  await retryPage.close();
  console.log('PASS overlay clarity selector lists detected variants, defaults to highest (360p) despite smallest popup preference, saves chosen 180p, handles HTTP HLS sources, and retries transient probe failures');
} finally { await app?.close(); await server?.close(); }
