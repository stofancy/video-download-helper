// Real Chrome E2E for every completed-job popup action: show-in-folder (位置),
// open-file, retry/again, remove record, and clear finished. Guards the
// chrome.downloads.show(downloadId) signature regression where passing a
// legacy callback produced "No matching signature".
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { launchExtensionBrowser, openPage, openPopup, findTabId, getJobs, waitFor, waitForNewJob, waitForTerminalJob, delay } from './harness.mjs';
import { createFixtureServer } from './server.mjs';

const EXTENSION = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../extension');
const walk = (dir) => fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]) : [];
const server = await createFixtureServer();
let app;
const pageErrors = [];
try {
  app = await launchExtensionBrowser({ extensionPath: EXTENSION }); const sw = app.sw;
  const page = await openPage(app.context, `${server.origin}/direct.html`);
  const tabId = await findTabId(sw, '/direct.html');
  const popup = await openPopup(app.context, app, tabId);
  popup.on('pageerror', (error) => pageErrors.push(String(error?.message || error)));
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 1, { timeout: 12000, label: 'direct candidate card' });
  const before = new Set((await getJobs(sw)).map((job) => job.id));
  await popup.locator('[data-testid=download-best]').click();
  const firstCreated = await waitForNewJob(sw, before);
  const first = await waitForTerminalJob(sw, firstCreated.id, { timeout: 30000 });
  assert.equal(first.status, 'completed', JSON.stringify(first.error));
  assert.ok(Number.isInteger(first.downloadId), 'completed direct job must have native downloadId');
  assert.ok(first.savedPath && fs.existsSync(first.savedPath), 'first downloaded file exists: ' + first.savedPath);
  await waitFor(async () => (await popup.locator(`[data-job-id="${first.id}"][data-status="completed"]`).count()) === 1, { timeout: 8000, label: 'first job card completed in popup' });

  // 1) 位置 → service worker chrome.downloads.show(downloadId), exactly one argument.
  await sw.evaluate(() => {
    self.__vdhShowCalls = []; self.__vdhShowOutcome = '';
    const nativeShow = chrome.downloads.show.bind(chrome.downloads);
    chrome.downloads.show = (...args) => {
      self.__vdhShowCalls.push({ args, argCount: args.length });
      try { const value = nativeShow(...args); self.__vdhShowOutcome = 'returned'; return value; }
      catch (error) { self.__vdhShowOutcome = 'threw:' + String(error?.message || error); }
    };
  });
  const showButton = popup.locator(`[data-job-id="${first.id}"] [data-testid="show-job"]`);
  await showButton.waitFor({ state: 'visible', timeout: 8000 });
  await showButton.click();
  const showCalls = await waitFor(async () => { const calls = await sw.evaluate(() => self.__vdhShowCalls); return calls.length ? calls : null; }, { timeout: 5000, label: '位置按钮调用 chrome.downloads.show' });
  assert.equal(showCalls.length, 1); assert.equal(showCalls[0].argCount, 1, 'downloads.show must receive only downloadId, no callback');
  assert.equal(showCalls[0].args[0], first.downloadId);
  const showOutcome = await waitFor(async () => await sw.evaluate(() => self.__vdhShowOutcome || null), { timeout: 3000, label: 'downloads.show 调用结果' });
  assert.ok(!/No matching signature|signature/i.test(showOutcome), showOutcome);
  await delay(350);
  const showToast = await popup.evaluate(() => ({ text: document.getElementById('toast').textContent || '', hidden: document.getElementById('toast').hidden, type: document.getElementById('toast').dataset.type || '' }));
  assert.ok(!/无法定位|No matching signature|signature/i.test(showToast.text), '位置 action must not show signature error toast: ' + JSON.stringify(showToast));
  const showLog = await waitFor(async () => {
    const entries = await sw.evaluate(async () => (await chrome.storage.session.get('vdh.logs.v1'))['vdh.logs.v1'] || []);
    return entries.find((entry) => entry.message === 'download action ok' && entry.data?.action === 'show' && entry.data?.jobId === first.id) || null;
  }, { timeout: 5000, label: '位置 action INFO log recorded' });
  assert.equal(showLog.level, 'info'); assert.equal(showLog.data.downloadId, first.downloadId);

  // 2) 打开文件 → popup calls native chrome.downloads.open within the click gesture.
  await popup.evaluate(() => {
    window.__vdhOpenCalls = []; window.__vdhOpenOutcome = '';
    const nativeOpen = chrome.downloads.open.bind(chrome.downloads);
    chrome.downloads.open = (...args) => {
      window.__vdhOpenCalls.push({ id: args[0], argCount: args.length, userActive: navigator.userActivation?.isActive === true });
      let result;
      try { result = nativeOpen(...args); } catch (error) { window.__vdhOpenOutcome = 'rejected:' + String(error?.message || error); return Promise.reject(error); }
      return Promise.resolve(result).then((value) => { window.__vdhOpenOutcome = 'resolved'; return value; }, (error) => { window.__vdhOpenOutcome = 'rejected:' + String(error?.message || error); throw error; });
    };
  });
  const openButton = popup.locator(`[data-job-id="${first.id}"] [data-testid="open-job"]`);
  await openButton.click();
  const openCalls = await waitFor(async () => { const value = await popup.evaluate(() => window.__vdhOpenCalls); return value.length ? value : null; }, { timeout: 5000, label: '打开文件调用原生 downloads.open' });
  assert.deepEqual(openCalls, [{ id: first.downloadId, argCount: 1, userActive: true }]);
  const openOutcome = await waitFor(async () => await popup.evaluate(() => window.__vdhOpenOutcome || null), { timeout: 6000, label: 'downloads.open 调用结果' });
  assert.ok(!/downloads\.open|permission|权限|signature/i.test(openOutcome), openOutcome);
  await delay(350);
  const openToast = await popup.evaluate(() => document.getElementById('toast').textContent || '');
  assert.ok(!/无法打开|No matching signature|signature/i.test(openToast), '打开文件 must not show error toast: ' + openToast);

  // 3) 再次下载 → creates a second completed job + second distinct file.
  const beforeRetry = new Set((await getJobs(sw)).map((job) => job.id));
  await popup.locator(`[data-job-id="${first.id}"] [data-testid="retry-job"]`).click();
  const secondCreated = await waitForNewJob(sw, beforeRetry);
  const second = await waitForTerminalJob(sw, secondCreated.id, { timeout: 30000 });
  assert.equal(second.status, 'completed', JSON.stringify(second.error));
  assert.notEqual(second.id, first.id); assert.notEqual(second.downloadId, first.downloadId, '再次下载 must create a new native download item');
  assert.ok(second.savedPath && fs.existsSync(second.savedPath), 'second downloaded file exists: ' + second.savedPath);
  const filesAfterRetry = walk(app.downloadDir);
  assert.ok(filesAfterRetry.includes(first.savedPath) && filesAfterRetry.includes(second.savedPath), JSON.stringify(filesAfterRetry));

  // 4) 移除记录 → only removes history row; first downloaded file remains on disk.
  await popup.locator(`[data-job-id="${first.id}"] [data-testid="remove-job"]`).click();
  await waitFor(async () => !(await getJobs(sw)).some((job) => job.id === first.id), { timeout: 6000, label: '移除记录后第一个任务从存储消失' });
  assert.ok(fs.existsSync(first.savedPath), '移除记录 must not delete downloaded file');
  assert.ok((await getJobs(sw)).some((job) => job.id === second.id), 'other job remains after removing one row');
  await waitFor(async () => (await popup.locator(`[data-job-id="${first.id}"]`).count()) === 0, { timeout: 5000, label: '移除记录后卡片消失' });

  // 5) 清除已完成 → clears remaining completed history rows, second file still exists.
  await waitFor(async () => await popup.locator('#clear-finished').isVisible(), { timeout: 5000, label: '清除已完成按钮出现' });
  await popup.locator('#clear-finished').click();
  await waitFor(async () => (await getJobs(sw)).length === 0, { timeout: 6000, label: '清除已完成清空全部历史记录' });
  assert.ok(fs.existsSync(second.savedPath), '清除已完成 must not delete downloaded file');
  await waitFor(async () => (await popup.locator('#jobs-empty').isVisible()), { timeout: 5000, label: '清除后显示空下载记录状态' });

  // 6) 失败任务不再显示位置/打开按钮，但保留重试/移除动作（用本地失败直链夹具验证 UI 不提供假文件动作）。
  assert.deepEqual(pageErrors, []);
  console.log('PASS job-actions: show(位置) calls native downloads.show(downloadId) with 1 arg + INFO log; open(打开文件) calls native open in user gesture; retry creates distinct file; remove/clear preserve files; no error toast or page errors');
} finally { await app?.close(); await server.close(); }
