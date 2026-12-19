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
  const popupToast = await waitFor(async () => {
    const el = popup.locator('#toast'); const type = await el.getAttribute('data-type');
    const text = await el.innerText(); const hidden = await el.evaluate((node) => node.hidden);
    return !hidden && type ? { type, text } : null;
  }, { timeout: 5000, label: 'popup 启动失败显示错误 toast 而非成功提示' });
  assert.equal(popupToast.type, 'error', JSON.stringify(popupToast));
  assert.match(popupToast.text, /预计输出约|超过|SIZE_BUDGET/);
  assert.ok(!/已开始下载|已加入下载/.test(popupToast.text), '预算拒绝不得显示成功文案: ' + popupToast.text);
  await waitFor(async () => Number(await popup.locator(`[data-job-id="${failed.id}"][data-status="failed"]`).count()) === 1, { timeout: 5000, label: 'popup 失败记录自动进入下载记录视图' });
  assert.equal(await popup.locator(`[data-job-id="${failed.id}"] [data-testid="retry-job"]`).count(), 1, '失败记录保留重试入口');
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
  // The in-video overlay uses the same launch receipt: budget rejection must
  // show an error message, reset the button, and leave a retryable record.
  const overlayPage = await openPage(context, `${server.origin}/oversize-overlay.html`);
  await overlayPage.waitForFunction(() => document.documentElement.dataset.fixtureReady === 'oversize-overlay', { timeout: 10_000 });
  await findTabId(sw, '/oversize-overlay.html');
  const overlayBox = await overlayPage.locator('video').boundingBox(); assert.ok(overlayBox);
  await overlayPage.mouse.move(Math.round(overlayBox.x + overlayBox.width / 2), Math.round(overlayBox.y + overlayBox.height / 2));
  await waitFor(async () => await overlayPage.evaluate(() => document.querySelector('[data-vdh-overlay-host]')?.classList.contains('visible') === true), { timeout: 8000, label: '超大码率浮窗按钮出现' });
  const beforeOverlay = new Set((await getJobs(sw)).map((job) => job.id));
  await overlayPage.locator('.vdh-save').click({ force: true });
  const overlayFailed = await waitForNewJob(sw, beforeOverlay, { timeout: 10_000 });
  const overlayDone = await waitForTerminalJob(sw, overlayFailed.id, { timeout: 20_000 });
  assert.equal(overlayDone.status, 'failed', JSON.stringify(overlayDone));
  assert.equal(overlayDone.error?.code, 'SIZE_BUDGET_EXCEEDED');
  const overlayToast = await waitFor(async () => {
    const value = await overlayPage.evaluate(() => {
      const toast = document.querySelector('[data-vdh-overlay-host]')?.shadowRoot?.querySelector('.vdh-toast');
      const label = document.querySelector('[data-vdh-overlay-host]')?.shadowRoot?.querySelector('.vdh-label');
      return toast ? { hidden: toast.hidden, type: toast.dataset.type, text: toast.textContent, label: label?.textContent } : null;
    });
    return value && !value.hidden && value.type === 'error' && value.label === '保存视频' ? value : null;
  }, { timeout: 5000, label: '浮窗预算拒绝显示错误 toast 并复位按钮' });
  assert.match(overlayToast.text, /预计输出约|超过|SIZE_BUDGET/);
  assert.ok(!/已加入下载|已开始保存|保存成功/.test(overlayToast.text), '浮窗预算拒绝不得显示成功文案: ' + overlayToast.text);
  assert.equal(server.requests.filter((r) => /\.ts$/.test(r.path)).length, segmentsBefore, '浮窗预算拒绝也不得请求任何媒体分片');
  assert.equal(fs.readdirSync(app.downloadDir).length, 0, '浮窗预算拒绝不得写入文件');
  await waitFor(async () => (await getJobs(sw)).some((job) => job.id === overlayFailed.id && job.status === 'failed'), { label: '浮窗预算失败任务保留在任务记录' });
  await overlayPage.close();
  // Retrying while the budget still rejects must also surface the error, not a
  // success toast; the failed record keeps its retry button for later.
  const beforeRejectedRetry = new Set((await getJobs(sw)).map((job) => job.id));
  await popup.locator(`[data-job-id="${failed.id}"] [data-testid="retry-job"]`).click();
  const rejectedRetry = await waitForNewJob(sw, beforeRejectedRetry, { timeout: 10_000 });
  const rejectedRetryDone = await waitForTerminalJob(sw, rejectedRetry.id, { timeout: 20_000 });
  assert.equal(rejectedRetryDone.status, 'failed', JSON.stringify(rejectedRetryDone));
  assert.equal(rejectedRetryDone.error?.code, 'SIZE_BUDGET_EXCEEDED');
  const retryToast = await waitFor(async () => {
    const el = popup.locator('#toast'); const type = await el.getAttribute('data-type');
    const text = await el.innerText(); const hidden = await el.evaluate((node) => node.hidden);
    return !hidden && type === 'error' ? { type, text } : null;
  }, { timeout: 5000, label: '预算仍超限时重试显示错误 toast' });
  assert.match(retryToast.text, /预计输出约|超过|SIZE_BUDGET/);
  assert.ok(!/已重新开始|已开始下载|已加入下载|已开始保存/.test(retryToast.text), '重试拒绝不得显示成功文案: ' + retryToast.text);
  await waitFor(async () => Number(await popup.locator(`[data-job-id="${failed.id}"][data-status="failed"]`).count()) === 1, { label: '原失败记录仍保留' });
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
