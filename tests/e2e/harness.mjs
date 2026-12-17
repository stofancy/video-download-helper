import { chromium } from 'playwright-core';
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function findChromium() {
  // Resolve the browser matching the installed playwright-core first. This
  // keeps CI correct as Playwright's pinned Chrome for Testing revision moves,
  // while still allowing local caches from other revisions as fallbacks.
  let managedChrome = null;
  try { managedChrome = chromium.executablePath(); } catch { /* no managed browser yet */ }
  const candidates = [
    process.env.CHROMIUM_PATH,
    managedChrome,
    path.join(os.homedir(), '.cache/ms-playwright/chromium-1255/chrome-linux64/chrome'),
    path.join(os.homedir(), '.cache/ms-playwright/chromium-1254/chrome-linux64/chrome'),
    '/usr/bin/chromium', '/usr/bin/google-chrome',
  ].filter(Boolean);
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error('找不到 Chromium。请设置 CHROMIUM_PATH 指向 Chrome/Chromium 可执行文件。');
  return found;
}

export async function waitFor(check, { timeout = 15000, interval = 100, label = 'condition' } = {}) {
  const started = Date.now(); let lastError = null;
  while (Date.now() - started < timeout) {
    try { const value = await check(); if (value) return value; } catch (error) { lastError = error; }
    await delay(interval);
  }
  throw new Error(`等待超时：${label}${lastError ? `（${lastError.message}）` : ''}`);
}

/**
 * Launch Chrome ourselves instead of using launchPersistentContext: Playwright's
 * managed headless launcher stalled on screenshots in this environment, while a
 * real `--headless=new` Chrome connected over CDP keeps screenshots and
 * extension service workers working. No external browser is ever touched.
 */
export async function launchExtensionBrowser({ extensionPath, downloadsDir }) {
  const chromePath = findChromium();
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vdh-e2e-profile-'));
  const downloadDir = downloadsDir || fs.mkdtempSync(path.join(os.tmpdir(), 'vdh-e2e-downloads-'));
  fs.mkdirSync(downloadDir, { recursive: true });
  const args = [
    '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`, '--window-size=1120,900', '--no-first-run', '--no-default-browser-check',
    `--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`, 'about:blank',
  ];
  const child = spawn(chromePath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = ''; let browser = null;
  try {
    const ws = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Chrome 启动超时：${stderr.slice(-800)}`)), 15_000);
      child.stderr.on('data', (chunk) => {
        stderr += chunk.toString(); if (stderr.length > 60_000) stderr = stderr.slice(-60_000);
        const match = /DevTools listening on (ws:\/\/[^\s]+)/.exec(stderr);
        if (match) { clearTimeout(timer); resolve(match[1]); }
      });
      child.once('exit', (code) => { clearTimeout(timer); reject(new Error(`Chrome 提前退出（${code}）：${stderr.slice(-800)}`)); });
    });
    browser = await chromium.connectOverCDP(ws);
    const context = browser.contexts()[0];
    const sw = await waitFor(() => context.serviceWorkers().find((worker) => worker.url().includes('/src/background/service-worker.js')), { timeout: 12_000, label: '扩展 Service Worker' });
    const extensionId = new URL(sw.url()).host;
    // Playwright routes downloads to GUID artifacts on connect; point them at a known temporary directory for assertions.
    const browserCdp = await browser.newBrowserCDPSession();
    await browserCdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloadDir, eventsEnabled: true });
    return {
      chromePath, profileDir, downloadDir, context, browser, sw, extensionId, stderr: () => stderr,
      async close() {
        try { await Promise.race([browser.close(), delay(2500)]); } catch { /* already closed */ }
        try { child.kill('SIGKILL'); } catch { /* noop */ }
        await delay(150);
        try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* noop */ }
      },
    };
  } catch (error) {
    try { child.kill('SIGKILL'); } catch { /* noop */ }
    try { await browser?.close(); } catch { /* noop */ }
    throw error;
  }
}

export async function openPage(context, url, { width = 1120, height = 820 } = {}) {
  const page = await context.newPage();
  await page.setViewportSize({ width, height });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 20_000 });
  return page;
}

export async function openPopup(context, browserEnv, tabId, { colorScheme = 'light', width = 1120, height = 820 } = {}) {
  const page = await context.newPage();
  await page.setViewportSize({ width, height });
  await page.emulateMedia({ colorScheme });
  const query = Number.isInteger(tabId) ? `?tabId=${tabId}` : '';
  await page.goto(`chrome-extension://${browserEnv.extensionId}/src/popup/popup.html${query}`, { waitUntil: 'domcontentloaded', timeout: 20_000 });
  await waitFor(async () => await page.locator('#loading-state').isHidden(), { timeout: 15_000, label: 'popup 完成初次扫描' });
  return page;
}

export async function getTabs(sw) {
  return await sw.evaluate(async () => (await chrome.tabs.query({})).map((tab) => ({ id: tab.id, url: tab.url || '', title: tab.title || '', active: tab.active })));
}
export async function findTabId(sw, urlFragment) {
  const tabs = await getTabs(sw);
  const tab = tabs.find((item) => item.url.includes(urlFragment));
  if (!tab) throw new Error(`找不到标签页：${urlFragment}，当前：${JSON.stringify(tabs)}`);
  return tab.id;
}
export async function getJobs(sw) {
  return await sw.evaluate(async () => { const stored = await chrome.storage.local.get('vdh.jobs.v1'); return Array.isArray(stored['vdh.jobs.v1']) ? stored['vdh.jobs.v1'] : []; });
}
export async function getSettings(sw) {
  return await sw.evaluate(async () => { const stored = await chrome.storage.local.get('vdh.settings.v1'); return stored['vdh.settings.v1'] || null; });
}
export async function waitForNewJob(sw, beforeIds, { timeout = 25_000 } = {}) {
  return await waitFor(async () => {
    const jobs = await getJobs(sw); return jobs.find((job) => !beforeIds.has(job.id)) || null;
  }, { timeout, interval: 100, label: '新下载任务出现' });
}
export async function waitForTerminalJob(sw, jobId, { timeout = 30_000 } = {}) {
  return await waitFor(async () => {
    const jobs = await getJobs(sw); const job = jobs.find((item) => item.id === jobId);
    return job && ['completed', 'failed', 'canceled'].includes(job.status) ? job : null;
  }, { timeout, interval: 120, label: `任务 ${jobId} 结束` });
}
export async function waitForBadge(sw, tabId, expected, { timeout = 12_000 } = {}) {
  return await waitFor(async () => (await sw.evaluate(async (id) => await chrome.action.getBadgeText({ tabId: id }), tabId)) === expected, { timeout, label: `角标为 ${expected}` });
}
export function ffprobe(filePath) {
  const raw = execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath], { encoding: 'utf8', timeout: 15_000 });
  return JSON.parse(raw);
}
export function streamSummary(probe) {
  return (probe.streams || []).map((stream) => ({ codec: stream.codec_name, type: stream.codec_type, width: stream.width || null, height: stream.height || null }));
}
