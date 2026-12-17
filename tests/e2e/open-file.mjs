// Regression: opening a completed download must happen inside the popup page's
// user gesture. The service worker cannot call chrome.downloads.open for us.
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchExtensionBrowser, openPage, openPopup, findTabId, getJobs, waitFor, waitForBadge, waitForNewJob, waitForTerminalJob } from './harness.mjs';
import { createFixtureServer } from './server.mjs';
const EXTENSION = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../extension');
const server = await createFixtureServer(); let app;
try {
  app = await launchExtensionBrowser({ extensionPath: EXTENSION }); const sw = app.sw;
  const page = await openPage(app.context, `${server.origin}/direct.html`);
  const tabId = await findTabId(sw, '/direct.html'); await waitForBadge(sw, tabId, '1');
  const before = new Set((await getJobs(sw)).map((job) => job.id));
  await page.locator('#hero').hover({ position: { x: 300, y: 120 } });
  await waitFor(async () => await page.locator('.vdh-save').isVisible(), { label: 'overlay button visible' });
  await page.locator('.vdh-save').click({ force: true });
  const created = await waitForNewJob(sw, before); const done = await waitForTerminalJob(sw, created.id);
  assert.equal(done.status, 'completed', JSON.stringify(done.error)); assert.ok(Number.isInteger(done.downloadId));
  const notice = await waitFor(async () => {
    const value = await sw.evaluate(async () => ({ text: await chrome.action.getBadgeText({}), title: await chrome.action.getTitle({}) }));
    return value.text === '✓' ? value : null;
  }, { timeout: 3000, label: '完成后工具栏短暂显示 ✓ 与已保存 tooltip' });
  assert.match(notice.title, /已保存到下载目录/);
  const popup = await openPopup(app.context, app, tabId);
  await waitFor(async () => (await popup.locator('#tab-jobs').innerText()).includes('下载记录'), { label: 'popup ready' });
  await popup.locator('#tab-jobs').click();
  const openButton = popup.locator(`[data-job-id="${done.id}"] [data-testid="open-job"]`);
  await openButton.waitFor({ state: 'visible', timeout: 8000 });
  // Spy in the popup's own JS realm. A native call here would launch an OS
  // viewer; the spy records that the real user-activation context was used.
  await popup.evaluate(() => { window.__vdhOpenSpy = []; chrome.downloads.open = async (...args) => { window.__vdhOpenSpy.push({ id: args[0], userActive: navigator.userActivation?.isActive === true }); }; });
  await openButton.click();
  const calls = await waitFor(async () => { const value = await popup.evaluate(() => window.__vdhOpenSpy); return value.length ? value : null; }, { timeout: 4000, label: '打开文件从 popup 用户手势内调用 chrome.downloads.open' });
  assert.deepEqual(calls, [{ id: done.downloadId, userActive: true }]);
  await waitFor(async () => await popup.locator('#toast').evaluate((el) => el.hidden) === true, { label: 'no error toast' });
  console.log('PASS open-file calls chrome.downloads.open inside popup user gesture with the saved downloadId');
} finally { await app?.close(); await server?.close(); }
