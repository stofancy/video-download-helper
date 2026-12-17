// End-to-end acceptance for the HLS/DASH memory guardrail. No internal
// functions are imported: a real Chrome extension, popup and options UI drive
// the oversized manifest through rejection, ambient failure status and an
// explicit unlimited override that produces a playable file.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { launchExtensionBrowser, openPage, openPopup, findTabId, getJobs, waitFor, waitForNewJob, waitForTerminalJob, ffprobe, streamSummary } from './harness.mjs';
import { createFixtureServer } from './server.mjs';
import { fileURLToPath } from 'node:url';
const EXTENSION = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../extension');
const server = await createFixtureServer(); let app;
try {
  app = await launchExtensionBrowser({ extensionPath: EXTENSION }); const { sw, context } = app;
  const page = await openPage(context, `${server.origin}/oversize.html`);
  await page.waitForFunction(() => document.documentElement.dataset.fixtureReady === 'oversize', { timeout: 10_000 });
  const tabId = await findTabId(sw, '/oversize.html');
  const popup = await openPopup(context, app, tabId);
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 1, { timeout: 20_000, label: '超大码率 HLS 候选出现' });
  const candidateText = await popup.locator('[data-testid=candidate-card]').innerText();
  assert.match(candidateText, /超大码率示例|预算验收/);
  // Default budget is 1 GB; declared 4 Gbps × 3 s estimates 1.5 GB. No segment can have been requested yet.
  assert.equal(server.requests.filter((r) => /\.ts$/.test(r.path)).length, 0);
  const jobsBefore = new Set((await getJobs(sw)).map((job) => job.id));
  const segmentsBefore = server.requests.filter((r) => /\.ts$/.test(r.path)).length;
  await popup.locator('[data-testid=download-best]').click();
  const failed = await waitForNewJob(sw, jobsBefore, { timeout: 10_000 });
  const failedDone = await waitForTerminalJob(sw, failed.id, { timeout: 20_000 });
  assert.equal(failedDone.status, 'failed', JSON.stringify(failedDone));
  assert.equal(failedDone.error?.code, 'SIZE_BUDGET_EXCEEDED');
  assert.match(failedDone.error?.message || '', /预计输出约 .*超过当前 .*流媒体内存保护上限/);
  assert.equal(failedDone.downloadId, null);
  // The guard is before segment fetches: still zero TS requests and no file.
  assert.equal(server.requests.filter((r) => /\.ts$/.test(r.path)).length, segmentsBefore, '超预算任务不得请求任何媒体分片');
  assert.equal(fs.readdirSync(app.downloadDir).length, 0, '超预算任务不得写入文件');
  const notice = await waitFor(async () => { const value = await sw.evaluate(async () => ({ text: await chrome.action.getBadgeText({}), title: await chrome.action.getTitle({}), color: await chrome.action.getBadgeBackgroundColor({}) })); return value.text === '!' ? value : null; }, { timeout: 4000, label: '失败后工具栏显示红色 !' });
  assert.match(notice.title, /下载失败/); assert.match(notice.title, /超大码率/);
  assert.deepEqual(notice.color.slice(0, 3), [217, 48, 37]);
  // Opening/reloading popup pulls jobs.list, which acknowledges the failure notice.
  await popup.reload({ waitUntil: 'domcontentloaded' });
  await waitFor(async () => (await sw.evaluate(async () => chrome.action.getBadgeText({}))) !== '!', { timeout: 5000, label: '查看失败详情后清除 ! 提示' });
  await popup.locator('#tab-jobs').click();
  await waitFor(async () => Number(await popup.locator(`[data-job-id="${failed.id}"][data-status="failed"]`).count()) === 1, { label: '失败记录可见且带原因' });
  assert.match(await popup.locator(`[data-job-id="${failed.id}"]`).innerText(), /SIZE_BUDGET_EXCEEDED/);
  // End-to-end settings override through the real options form.
  const options = await context.newPage(); await options.goto(`chrome-extension://${app.extensionId}/src/options/options.html`, { waitUntil: 'domcontentloaded' });
  await waitFor(async () => await options.locator('#maxStreamMegabytes').inputValue() === '1024', { label: 'options shows default 1 GB budget' });
  await options.locator('#maxStreamMegabytes').selectOption('0');
  await options.locator('#save-btn').click();
  await waitFor(async () => /已保存/.test(await options.locator('#save-status').innerText()), { label: 'options saved unlimited budget' });
  assert.equal(await options.locator('#maxStreamMegabytes').inputValue(), '0');
  await options.close();
  // Retrying the same failed job with the explicit override delivers a real playable file.
  const beforeRetry = new Set((await getJobs(sw)).map((job) => job.id));
  await popup.locator(`[data-job-id="${failed.id}"] [data-testid="retry-job"]`).click();
  const retried = await waitForNewJob(sw, beforeRetry, { timeout: 10_000 });
  const completed = await waitForTerminalJob(sw, retried.id, { timeout: 35_000 });
  assert.equal(completed.status, 'completed', JSON.stringify(completed.error));
  assert.ok(server.requests.filter((r) => /\.ts$/.test(r.path)).length > segmentsBefore, '解除限制后应实际下载分片');
  const files = fs.readdirSync(app.downloadDir, { recursive: true }).map(String); assert.equal(files.filter((f) => f.endsWith('.mp4')).length, 1);
  const probe = ffprobe(path.join(app.downloadDir, files.find((f) => f.endsWith('.mp4'))));
  assert.deepEqual(streamSummary(probe), [{ codec: 'h264', type: 'video', width: 640, height: 360 }, { codec: 'aac', type: 'audio', width: null, height: null }]);
  assert.ok(Math.abs(Number(probe.format.duration) - 3) < 0.08);
  console.log('PASS oversized HLS rejected before segments; failure notice shown/acknowledged; unlimited override retry produced playable MP4');
} finally { await app?.close(); await server?.close(); }
