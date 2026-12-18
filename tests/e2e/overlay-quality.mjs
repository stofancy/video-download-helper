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
  console.log('PASS overlay clarity selector lists detected variants, defaults to highest (360p) despite smallest popup preference, and saves chosen 180p');
} finally { await app?.close(); await server?.close(); }
