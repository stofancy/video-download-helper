import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  delay, launchExtensionBrowser, openPage, openPopup, findTabId, getJobs, getSettings, waitFor, waitForNewJob, waitForTerminalJob,
  waitForBadge, ffprobe, streamSummary,
} from './harness.mjs';
import { createFixtureServer } from './server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const EXTENSION = path.join(ROOT, 'extension');
// Tests must not dirty tracked docs screenshots. They write to a temp dir by
// default; set VDH_SCREENSHOT_DIR=$PWD/docs/screenshots only when deliberately
// refreshing the curated documentation images.
const SHOTS = process.env.VDH_SCREENSHOT_DIR || path.join(os.tmpdir(), 'vdh-e2e-screenshots');
fs.mkdirSync(SHOTS, { recursive: true });
if (process.env.VDH_SCREENSHOT_DIR) console.log('Screenshots:', SHOTS);

let server; let app; let sw;
const pageErrors = []; const swErrors = [];
const observedPages = [];

async function targetPage(route, name) {
  const page = await openPage(app.context, `${server.origin}/${route}`);
  page.on('pageerror', (error) => pageErrors.push({ page: name, message: error.message }));
  observedPages.push(page); return page;
}
async function popupFor(tabId, { colorScheme = 'light', track = true } = {}) {
  const page = await openPopup(app.context, app, tabId, { colorScheme });
  if (track) page.on('pageerror', (error) => pageErrors.push({ page: 'popup', message: error.message }));
  observedPages.push(page); return page;
}
async function closePage(page) { await page.close().catch(() => {}); }
async function clipShot(page, filename) {
  await page.screenshot({ path: path.join(SHOTS, filename), clip: { x: 0, y: 0, width: 420, height: 600 }, animations: 'disabled', timeout: 10_000 });
}
function idsOf(jobs) { return new Set(jobs.map((job) => job.id)); }
function assertFile(probe, { width, height, duration = 3, streamCount = 2 } = {}) {
  const summary = streamSummary(probe);
  assert.equal(summary.length, streamCount, JSON.stringify(summary));
  const video = summary.find((item) => item.type === 'video'); const audio = summary.find((item) => item.type === 'audio');
  assert.ok(video && audio, JSON.stringify(summary));
  assert.equal(video.codec, 'h264'); assert.equal(audio.codec, 'aac');
  assert.equal(video.width, width); assert.equal(video.height, height);
  const actualDuration = Number(probe.format.duration);
  assert.ok(Math.abs(actualDuration - duration) < 0.08, `duration ${actualDuration}`);
}

before(async () => {
  server = await createFixtureServer();
  app = await launchExtensionBrowser({ extensionPath: EXTENSION });
  sw = app.sw;
  sw.on('console', (message) => { if (message.type() === 'error') swErrors.push(message.text()); });
});
after(async () => {
  for (const page of observedPages) await page.close({ runBeforeUnload: false }).catch(() => {});
  await app?.close(); await server?.close();
  if (pageErrors.length) console.error('PAGE_ERRORS', JSON.stringify(pageErrors, null, 2));
  if (swErrors.length) console.error('SW_ERRORS', JSON.stringify(swErrors, null, 2));
});

test('直链页面：悬浮按钮、真实下载、正确命名并可播放', { timeout: 45_000 }, async () => {
  const page = await targetPage('direct.html', 'direct-overlay');
  const tabId = await findTabId(sw, '/direct.html');
  await waitForBadge(sw, tabId, '1');
  await page.locator('#hero').hover({ position: { x: 300, y: 120 } });
  await waitFor(async () => await page.locator('.vdh-save').isVisible(), { label: '悬浮保存按钮显现' });
  assert.equal(await page.locator('.vdh-quality').isVisible(), false, '直链浮窗不应显示无意义的清晰度选择');
  await page.screenshot({ path: path.join(SHOTS, 'overlay-hover.png'), timeout: 10_000 });
  const before = idsOf(await getJobs(sw));
  await page.locator('.vdh-save').click({ force: true });
  await waitFor(async () => (await page.locator('.vdh-label').textContent()) === '已加入下载', { label: '悬浮按钮进入已加入状态' });
  await page.screenshot({ path: path.join(SHOTS, 'overlay-saved.png'), timeout: 10_000 });
  const job = await waitForNewJob(sw, before);
  const done = await waitForTerminalJob(sw, job.id);
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.kind, 'direct'); assert.equal(done.error, null);
  assert.equal(done.filename, 'Video Download Helper/山野与落日 · 第一集.mp4');
  assert.ok(done.savedPath && fs.existsSync(done.savedPath), '实际文件应存在');
  assert.equal(done.bytesReceived, 775369);
  assertFile(ffprobe(done.savedPath), { width: 640, height: 360, duration: 3 });
  const downloads = await sw.evaluate(async () => await chrome.downloads.search({}));
  const item = downloads.find((entry) => entry.id === done.downloadId);
  assert.equal(item?.state, 'complete'); assert.equal(item?.mime, 'video/mp4');
  await closePage(page);
});

test('弹窗：展示当前页、真实元数据，并保存第二条直链', { timeout: 45_000 }, async () => {
  const page = await targetPage('direct.html', 'direct-popup');
  const tabId = await findTabId(sw, '/direct.html'); await waitForBadge(sw, tabId, '1');
  const popup = await popupFor(tabId);
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 1, { label: '直链卡片出现' });
  assert.match(await popup.locator('#page-title').textContent(), /山野与落日/);
  assert.match(await popup.locator('#page-host').textContent(), /^127\.0\.0\.1/);
  const cardText = await popup.locator('[data-testid=candidate-card]').innerText();
  for (const snippet of ['山野与落日 · 第一集', 'MP4', '640×360', '0:03', '757 KB', '保存视频']) assert.ok(cardText.includes(snippet), `卡片应包含 ${snippet}: ${cardText}`);
  await clipShot(popup, 'popup-media-light.png');
  const before = idsOf(await getJobs(sw));
  await popup.locator('[data-testid=download-best]').click();
  const job = await waitForNewJob(sw, before); const done = await waitForTerminalJob(sw, job.id);
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(await popup.locator('#tab-jobs').getAttribute('aria-selected'), 'true');
  await waitFor(async () => (await popup.locator(`[data-job-id="${done.id}"][data-status="completed"]`).count()) === 1, { label: '任务卡切换为已完成' });
  const jobText = await popup.locator(`[data-job-id="${done.id}"]`).innerText();
  assert.match(jobText, /已保存到 Chrome 下载目录/);
  await clipShot(popup, 'popup-jobs-light.png');
  await closePage(popup); await closePage(page);
});

test('HLS：折叠重复清单、读取两种画质，只下载并合并选中的 180p', { timeout: 60_000 }, async () => {
  const page = await targetPage('hls.html', 'hls-low');
  await page.waitForFunction(() => document.documentElement.dataset.fixtureReady === 'hls', undefined, { polling: 100, timeout: 10_000 });
  const tabId = await findTabId(sw, '/hls.html'); await waitForBadge(sw, tabId, '1');
  const popup = await popupFor(tabId);
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 1, { label: 'HLS 卡片出现' });
  assert.equal(await popup.locator('[data-testid=candidate-card]').getAttribute('data-kind'), 'hls');
  assert.ok((await popup.locator('[data-testid=candidate-card]').innerText()).includes('HLS'), '卡片应用 HLS 标识');
  await popup.locator('[data-testid=toggle-variants]').click();
  await waitFor(async () => (await popup.locator('[data-testid=variant-row]').count()) === 2, { timeout: 15_000, label: '两个 HLS 画质出现' });
  const trayText = await popup.locator('[data-testid=variant-panel]').innerText();
  for (const snippet of ['360p', '180p', '2.1 Mbps', '310 Kbps', 'H.264 + AAC']) assert.ok(trayText.includes(snippet), `画质面板缺少 ${snippet}: ${trayText}`);
  await clipShot(popup, 'popup-quality-tray.png');
  const before = idsOf(await getJobs(sw));
  const lowRow = popup.locator('[data-testid=variant-row][data-variant-id="hls:2"] [data-testid=download-variant]');
  await lowRow.click();
  const job = await waitForNewJob(sw, before); const done = await waitForTerminalJob(sw, job.id, { timeout: 35_000 });
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.source.variantId, 'hls:2');
  assert.match(done.source.variantLabel, /^180p/);
  assert.equal(done.filename, 'Video Download Helper/HLS 多画质示例 · 海边小镇.mp4');
  assert.ok(done.savedPath && fs.existsSync(done.savedPath));
  const probe = ffprobe(done.savedPath); assertFile(probe, { width: 320, height: 180, duration: 3 });
  assert.ok(Number(probe.format.size) < 150_000, `低画质输出应较小，实际 ${probe.format.size}`);
  assert.equal(server.requests.filter((entry) => entry.path === '/media/hls/hi/seg_001.ts').length, 0, '不应下载 360p 的后续分片');
  assert.ok(server.requests.filter((entry) => entry.path === '/media/hls/lo/seg_001.ts').length >= 1, '应下载 180p 分片');
  await closePage(popup); await closePage(page);
});

test('HLS：默认下载最佳画质，主按钮直接保存最高变体并写回真实画质', { timeout: 60_000 }, async () => {
  const page = await targetPage('hls.html', 'hls-best');
  await page.waitForFunction(() => document.documentElement.dataset.fixtureReady === 'hls', undefined, { polling: 100, timeout: 10_000 });
  const tabId = await findTabId(sw, '/hls.html'); await waitForBadge(sw, tabId, '1');
  const popup = await popupFor(tabId);
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 1, { label: 'HLS 卡片出现' });
  assert.ok((await popup.locator('[data-testid=download-best]').innerText()).includes('下载最佳画质'));
  const before = idsOf(await getJobs(sw)); await popup.locator('[data-testid=download-best]').click();
  const job = await waitForNewJob(sw, before); const done = await waitForTerminalJob(sw, job.id, { timeout: 35_000 });
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.source.variantId, 'hls:1'); assert.equal(done.source.variantLabel, '360p');
  assert.equal(done.filename, 'Video Download Helper/HLS 多画质示例 · 海边小镇.mp4');
  assertFile(ffprobe(done.savedPath), { width: 640, height: 360, duration: 3 });
  assert.ok(server.requests.filter((entry) => entry.path === '/media/hls/hi/seg_001.ts').length >= 1, '应下载 360p 分片');
  await closePage(popup); await closePage(page);
});

test('HLS 独立音轨：折叠 master、视频清单与音频清单，配对后合并两条流', { timeout: 60_000 }, async () => {
  const page = await targetPage('alt.html', 'hls-alt');
  await page.waitForFunction(() => document.documentElement.dataset.fixtureReady === 'alt', undefined, { polling: 100, timeout: 10_000 });
  const tabId = await findTabId(sw, '/alt.html'); await waitForBadge(sw, tabId, '1');
  const popup = await popupFor(tabId);
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 1, { label: '独立音轨 HLS 卡片出现' });
  await popup.locator('[data-testid=toggle-variants]').click();
  await waitFor(async () => (await popup.locator('[data-testid=variant-row]').count()) === 1, { timeout: 15_000, label: '独立音轨 HLS 画质读取完成' });
  assert.match(await popup.locator('[data-testid=variant-panel]').innerText(), /360p/);
  const before = idsOf(await getJobs(sw)); await popup.locator('[data-testid=download-variant]').first().click();
  const job = await waitForNewJob(sw, before); const done = await waitForTerminalJob(sw, job.id, { timeout: 35_000 });
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.filename, 'Video Download Helper/HLS 独立音轨示例 · 晨雾电台.mp4');
  assertFile(ffprobe(done.savedPath), { width: 640, height: 360, duration: 3 });
  assert.ok(server.requests.some((entry) => entry.path === '/media/hls-alt/video/seg_001.ts'), '应下载视频分片');
  assert.ok(server.requests.some((entry) => entry.path === '/media/hls-alt/audio/seg_001.ts'), '应下载独立音频分片');
  await closePage(popup); await closePage(page);
});

test('HLS AES-128：在本机取公开密钥、解密分片并合并为可播放的 MP4', { timeout: 60_000 }, async () => {
  const page = await targetPage('enc.html', 'hls-enc');
  await page.waitForFunction(() => document.documentElement.dataset.fixtureReady === 'enc', undefined, { polling: 100, timeout: 10_000 });
  const tabId = await findTabId(sw, '/enc.html'); await waitForBadge(sw, tabId, '1');
  const popup = await popupFor(tabId);
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 1, { label: '加密 HLS 卡片出现' });
  assert.ok((await popup.locator('[data-testid=candidate-card]').innerText()).includes('AES-128 加密点播 · 山谷来信'));
  const before = idsOf(await getJobs(sw)); await popup.locator('[data-testid=download-best]').click();
  const job = await waitForNewJob(sw, before); const done = await waitForTerminalJob(sw, job.id, { timeout: 35_000 });
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.source.variantId, 'hls:1');
  assert.equal(done.filename, 'Video Download Helper/AES-128 加密点播 · 山谷来信.mp4');
  assertFile(ffprobe(done.savedPath), { width: 640, height: 360, duration: 3 });
  assert.ok(server.requests.some((entry) => entry.path === '/media/hls-enc/key.bin'), '应在本机读取 AES 密钥');
  assert.equal(server.requests.filter((entry) => entry.path.startsWith('/media/hls-enc/seg_')).length >= 3, true, '应解密并读取所有分片');
  await closePage(popup); await closePage(page);
});

test('DASH：解析 MPD 模板与时间线，分离音视频在本机合并成一个 MP4', { timeout: 60_000 }, async () => {
  const page = await targetPage('dash.html', 'dash-main');
  await page.waitForFunction(() => document.documentElement.dataset.fixtureReady === 'dash', undefined, { polling: 100, timeout: 10_000 });
  const tabId = await findTabId(sw, '/dash.html'); await waitForBadge(sw, tabId, '1');
  const popup = await popupFor(tabId);
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 1, { label: 'DASH 卡片出现' });
  assert.equal(await popup.locator('[data-testid=candidate-card]').getAttribute('data-kind'), 'dash');
  await popup.locator('[data-testid=toggle-variants]').click();
  await waitFor(async () => (await popup.locator('[data-testid=variant-row]').count()) === 1, { timeout: 15_000, label: 'DASH 画质读取完成' });
  const trayText = await popup.locator('[data-testid=variant-panel]').innerText();
  assert.match(trayText, /360p/); assert.match(trayText, /H\.264 \+ AAC/);
  await clipShot(popup, 'popup-dash-quality.png');
  const before = idsOf(await getJobs(sw));
  await popup.locator('[data-testid=download-variant]').first().click();
  const job = await waitForNewJob(sw, before); const done = await waitForTerminalJob(sw, job.id, { timeout: 35_000 });
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.source.variantId, 'dash:0');
  assert.equal(done.filename, 'Video Download Helper/DASH 分离轨示例 · 夏夜列车.mp4');
  const probe = ffprobe(done.savedPath); assertFile(probe, { width: 640, height: 360, duration: 3 });
  assert.ok(Number(probe.format.size) > 700_000, '合并后的文件应包含视频与音频');
  for (const name of ['init-stream0.m4s', 'init-stream1.m4s', 'chunk-stream0-00001.m4s', 'chunk-stream1-00001.m4s']) assert.ok(server.requests.some((entry) => entry.path.endsWith('/' + name)), `应请求 ${name}`);
  await closePage(popup); await closePage(page);
});

test('边界：仅 blob: 视频不虚构候选，明确解释为什么无法保存', { timeout: 40_000 }, async () => {
  const page = await targetPage('blob.html', 'blob-boundary');
  await page.waitForFunction(() => document.documentElement.dataset.fixtureReady === 'blob', undefined, { polling: 100, timeout: 10_000 });
  const tabId = await findTabId(sw, '/blob.html');
  await waitForBadge(sw, tabId, '');
  await page.waitForTimeout(500);
  await page.locator('#blob-video').hover({ position: { x: 200, y: 100 } }); await page.waitForTimeout(350);
  assert.equal(await page.locator('.vdh-save').isVisible(), false, '没有可读直链时不应显示悬浮按钮');
  const popup = await popupFor(tabId);
  await waitFor(async () => (await popup.locator('#empty-state').isVisible()) && (await popup.locator('#empty-title').textContent()).includes('检测到视频'), { label: 'blob 边界空状态' });
  assert.equal(await popup.locator('[data-testid=candidate-card]').count(), 0);
  assert.match(await popup.locator('#empty-note').textContent(), /1 个 blob: 视频/);
  await clipShot(popup, 'popup-blob-boundary.png');
  await closePage(popup); await closePage(page);
});

test('空状态：普通无视频页面与不支持页面都不产生误报', { timeout: 35_000 }, async () => {
  const page = await targetPage('empty.html', 'empty-page'); const tabId = await findTabId(sw, '/empty.html');
  await waitForBadge(sw, tabId, ''); const popup = await popupFor(tabId);
  await waitFor(async () => (await popup.locator('#empty-state').isVisible()) && (await popup.locator('#empty-title').textContent()) === '还没有找到可保存的视频', { label: '普通空状态' });
  assert.equal(await popup.locator('[data-testid=candidate-card]').count(), 0);
  assert.equal(await popup.locator('#empty-note').isVisible(), false);
  await clipShot(popup, 'popup-empty.png');
  await closePage(popup);
  const internal = await openPopup(app.context, app, 99999999, { width: 1120, height: 820 }).catch(() => null);
  if (internal) { await closePage(internal); }
  // An explicit missing tab should surface an error state instead of hanging.
  const errorPopup = await app.context.newPage(); await errorPopup.setViewportSize({ width: 1120, height: 820 });
  await errorPopup.goto(`chrome-extension://${app.extensionId}/src/popup/popup.html?tabId=99999999`, { waitUntil: 'domcontentloaded' });
  await waitFor(async () => (await errorPopup.locator('#empty-title').textContent()).length > 0, { label: '无效标签页错误状态' });
  assert.match(await errorPopup.locator('#empty-title').textContent(), /读取当前页面失败|不可用/);
  await closePage(errorPopup); await closePage(page);
});

test('设置：预览、保存、关闭悬浮按钮、默认最小画质，并生成深浅主题截图', { timeout: 55_000 }, async () => {
  const options = await openPage(app.context, `chrome-extension://${app.extensionId}/src/options/options.html`, { width: 1120, height: 900 });
  await options.emulateMedia({ colorScheme: 'light' });
  await waitFor(async () => (await options.locator('#filenameTemplate').inputValue()) === '{title}', { label: '设置加载完成' });
  assert.equal(await options.locator('#logLevel').inputValue(), 'info', '默认日志级别应为 INFO');
  await waitFor(async () => !(await options.locator('#logs-status').innerText()).startsWith('共 0 条'), { timeout: 6000, label: '诊断日志可见' });
  const diagnosticText = await options.locator('#logs-view').innerText();
  assert.match(diagnosticText, /INFO/); assert.match(diagnosticText, /\[(job|engine|hls|dash)\]/);
  await options.screenshot({ path: path.join(SHOTS, 'options-light.png'), fullPage: true, animations: 'disabled', timeout: 12_000 });
  await options.locator('#downloadFolder').fill('Clips/2026');
  await options.locator('#filenameTemplate').fill('{title} · {quality}');
  assert.equal(await options.locator('#filename-preview').textContent(), 'Clips/2026/山野与落日 · 第一集 · 1080p.mp4');
  await options.locator('.token[data-token="{domain}"]').click();
  assert.ok((await options.locator('#filenameTemplate').inputValue()).includes('{domain}'), '点击变量按钮应插入模板');
  await options.locator('#filenameTemplate').fill('{title} · {quality}');
  const switches = options.locator('label.switch'); assert.equal(await switches.count(), 3);
  await switches.first().click(); // showOverlay -> false
  assert.equal(await options.locator('#showOverlay').isChecked(), false);
  await options.locator('input[name="preferredQuality"][value="smallest"]').check({ force: true });
  await options.locator('#maxStreamMegabytes').selectOption('512');
  await options.locator('#save-btn').click();
  await waitFor(async () => (await options.locator('#save-status').textContent()).includes('已保存'), { label: '设置保存成功' });
  const saved = await getSettings(sw);
  assert.deepEqual(saved, { downloadFolder: 'Clips/2026', filenameTemplate: '{title} · {quality}', askWhereToSave: false, showOverlay: false, preferredQuality: 'smallest', maxStreamMegabytes: 512, meetubeEnabled: false, meetubeUrl: 'http://127.0.0.1:8081', logLevel: 'info' });
  // Reload deterministically for the dark screenshot instead of depending on a
  // background tab's toast timer (Chrome throttles timers when many suites run).
  await options.reload({ waitUntil: 'domcontentloaded' });
  await waitFor(async () => (await options.locator('#downloadFolder').inputValue()) === 'Clips/2026', { timeout: 8000, label: '已保存的设置重新加载' });
  await options.emulateMedia({ colorScheme: 'dark' }); await options.waitForTimeout(150);
  await options.screenshot({ path: path.join(SHOTS, 'options-dark.png'), fullPage: true, animations: 'disabled', timeout: 12_000 });
  await closePage(options);
  // Overlay setting reaches already-open content scripts through storage.onChanged.
  const page = await targetPage('direct.html', 'direct-overlay-off');
  await waitForBadge(sw, await findTabId(sw, '/direct.html'), '1');
  await page.locator('#hero').hover({ position: { x: 300, y: 120 } }); await page.waitForTimeout(400);
  assert.equal(await page.locator('.vdh-save').isVisible(), false, '关闭后不应出现悬浮按钮');
  assert.equal(await page.locator('.vdh-save').isDisabled(), true, '关闭悬浮按钮后按钮应保持禁用');
  const jobsBeforeDisabledProbe = (await getJobs(sw)).length;
  await page.evaluate(() => document.querySelector('[data-vdh-overlay-host]').shadowRoot.querySelector('.vdh-save').click());
  await page.waitForTimeout(200);
  assert.equal((await getJobs(sw)).length, jobsBeforeDisabledProbe, '关闭悬浮按钮后页面脚本也不能触发下载');
  const hlsPage = await targetPage('hls.html', 'hls-pref');
  await hlsPage.waitForFunction(() => document.documentElement.dataset.fixtureReady === 'hls', undefined, { polling: 100, timeout: 10_000 });
  const hlsTab = await findTabId(sw, '/hls.html'); await waitForBadge(sw, hlsTab, '1');
  const popup = await popupFor(hlsTab);
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 1, { label: 'HLS 卡片出现' });
  assert.ok((await popup.locator('[data-testid=download-best]').innerText()).includes('下载最小画质'));
  await closePage(popup); await closePage(hlsPage); await closePage(page);
});

test('取消、重试与真实画质文件名：慢 DASH 任务可中止，重试后成功合并', { timeout: 70_000 }, async () => {
  server.setDelay('/media/dash/', 650);
  const page = await targetPage('dash.html', 'dash-cancel');
  await page.waitForFunction(() => document.documentElement.dataset.fixtureReady === 'dash', undefined, { polling: 100, timeout: 12_000 });
  const tabId = await findTabId(sw, '/dash.html'); await waitForBadge(sw, tabId, '1');
  const popup = await popupFor(tabId);
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 1, { label: 'DASH 卡片出现' });
  const before = idsOf(await getJobs(sw)); await popup.locator('[data-testid=download-best]').click();
  const job = await waitForNewJob(sw, before);
  const cancelButton = popup.locator(`[data-job-id="${job.id}"] [data-testid=cancel-job]`);
  await waitFor(async () => await cancelButton.isVisible(), { label: '取消按钮出现' });
  await cancelButton.click();
  const canceled = await waitForTerminalJob(sw, job.id, { timeout: 12_000 });
  assert.equal(canceled.status, 'canceled', JSON.stringify(canceled.error));
  await waitFor(async () => (await popup.locator(`[data-job-id="${job.id}"]`).getAttribute('data-status')) === 'canceled', { label: '取消状态回显' });
  server.setDelay('/media/dash/', 0);
  const retryButton = popup.locator(`[data-job-id="${job.id}"] [data-testid=retry-job]`);
  await retryButton.click();
  const retried = await waitFor(async () => { const jobs = await getJobs(sw); return jobs.find((item) => !before.has(item.id) && item.id !== job.id) || null; }, { timeout: 10_000, label: '重试任务出现' });
  const done = await waitForTerminalJob(sw, retried.id, { timeout: 35_000 });
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.source.variantId, 'dash:0'); assert.equal(done.source.variantLabel, '360p');
  assert.equal(done.filename, 'Clips/2026/DASH 分离轨示例 · 夏夜列车 · 360p.mp4');
  assertFile(ffprobe(done.savedPath), { width: 640, height: 360, duration: 3 });
  await closePage(popup); await closePage(page);
});

test('恢复默认设置，并验证深色弹窗与清理历史不会删除文件', { timeout: 55_000 }, async () => {
  const options = await openPage(app.context, `chrome-extension://${app.extensionId}/src/options/options.html`, { width: 1120, height: 900 });
  await waitFor(async () => (await options.locator('#downloadFolder').inputValue()) === 'Clips/2026', { label: '已保存的设置加载' });
  await options.locator('#reset-btn').click();
  assert.equal(await options.locator('#downloadFolder').inputValue(), 'Video Download Helper');
  assert.equal(await options.locator('#filenameTemplate').inputValue(), '{title}');
  assert.equal(await options.locator('#filename-preview').textContent(), 'Video Download Helper/山野与落日 · 第一集.mp4');
  await options.locator('#save-btn').click();
  await waitFor(async () => (await options.locator('#save-status').textContent()).includes('已保存'), { label: '恢复默认并保存' });
  assert.deepEqual(await getSettings(sw), { downloadFolder: 'Video Download Helper', filenameTemplate: '{title}', askWhereToSave: false, showOverlay: true, preferredQuality: 'best', maxStreamMegabytes: 1024, meetubeEnabled: false, meetubeUrl: 'http://127.0.0.1:8081', logLevel: 'info' });
  await closePage(options);
  const page = await targetPage('direct.html', 'direct-dark'); const tabId = await findTabId(sw, '/direct.html'); await waitForBadge(sw, tabId, '1');
  const popup = await popupFor(tabId, { colorScheme: 'dark' });
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 1, { label: '深色弹窗卡片' });
  await clipShot(popup, 'popup-media-dark.png');
  const existing = await getJobs(sw);
  const finishedFile = existing.find((job) => job.status === 'completed' && job.savedPath && fs.existsSync(job.savedPath))?.savedPath;
  assert.ok(finishedFile, '需要一条已完成记录来验证清理不删文件');
  await popup.locator('#tab-jobs').click();
  await waitFor(async () => (await popup.locator('[data-testid=job-card]').count()) > 0, { label: '下载记录视图打开' });
  await popup.locator('#clear-finished').click();
  await waitFor(async () => (await popup.locator('#jobs-empty').isVisible()), { label: '清理后记录为空' });
  assert.equal((await getJobs(sw)).length, 0, '历史记录应已清除');
  assert.equal(fs.existsSync(finishedFile), true, '清理历史不应删除已下载文件');
  await closePage(popup); await closePage(page);
});

test('全程没有未捕获的扩展页面异常', () => {
  assert.deepEqual(pageErrors, []);
});
