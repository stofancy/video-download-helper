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
  const forged = await popup.evaluate(() => new Promise((resolve) => {
    chrome.runtime.sendMessage({ target: 'background', type: 'engine.failed', jobId: 'forged', error: { code: 'FORGED', message: 'x' } }, (response) => {
      resolve(response || { lastError: chrome.runtime.lastError?.message || '' });
    });
  }));
  assert.equal(forged?.ok, false, 'extension UI sender cannot forge an offscreen engine event');
  assert.equal(forged?.error?.code, 'FORBIDDEN', JSON.stringify(forged));
  await popup.locator('#tab-jobs').click();
  const openButton = popup.locator(`[data-job-id="${done.id}"] [data-testid="open-job"]`);
  await openButton.waitFor({ state: 'visible', timeout: 8000 });
  // Wrap the NATIVE chrome.downloads.open instead of replacing it: the old spy
  // passed even though manifest.json lacked the required downloads.open permission.
  const permissions = await popup.evaluate(() => chrome.runtime.getManifest().permissions || []);
  assert.ok(permissions.includes('downloads.open'), 'manifest must request downloads.open for chrome.downloads.open()');
  await popup.evaluate(() => {
    window.__vdhOpenCalls = [];
    const realOpen = chrome.downloads.open.bind(chrome.downloads);
    chrome.downloads.open = (...args) => {
      window.__vdhOpenCalls.push({ id: args[0], userActive: navigator.userActivation?.isActive === true });
      let result;
      try { result = realOpen(...args); }
      catch (error) { window.__vdhOpenResult = 'rejected:' + String(error?.message || error); return Promise.reject(error); }
      return Promise.resolve(result).then(
        (value) => { window.__vdhOpenResult = 'resolved'; return value; },
        (error) => { window.__vdhOpenResult = 'rejected:' + String(error?.message || error); throw error; },
      );
    };
  });
  await openButton.click();
  const calls = await waitFor(async () => { const value = await popup.evaluate(() => window.__vdhOpenCalls); return value.length ? value : null; }, { timeout: 4000, label: '打开文件从 popup 用户手势内调用原生 chrome.downloads.open' });
  assert.deepEqual(calls, [{ id: done.downloadId, userActive: true }]);
  const result = await waitFor(async () => {
    const value = await popup.evaluate(() => ({ result: window.__vdhOpenResult || null, toast: document.getElementById('toast').textContent || '', hidden: document.getElementById('toast').hidden }));
    return value.result ? value : null;
  }, { timeout: 6000, label: '原生 chrome.downloads.open 返回结果' });
  assert.ok(!/downloads\.open|permission|权限/i.test(String(result.result) + ' ' + result.toast), 'native open must not fail on a missing downloads.open permission: ' + JSON.stringify(result));
  console.log('PASS open-file calls native chrome.downloads.open inside popup gesture; manifest permission present; native result:', result.result);
} finally { await app?.close(); await server?.close(); }
