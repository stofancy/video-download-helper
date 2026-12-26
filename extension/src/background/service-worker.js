import {
  ACTIVE_STATUSES, DEFAULT_SETTINGS, MEDIA_KIND, STORAGE_KEYS, TERMINAL_STATUSES,
} from '../shared/constants.js';
import { normalizeSettings } from '../shared/settings.js';
import {
  chooseExtension, hostnameOf, isValidVariantId, normalizeHttpUrl, sortVariants, variantLabel as makeVariantLabel,
} from '../shared/media.js';
import { buildDownloadPath, resolveVideoTitle, sanitizeFilename } from '../shared/naming.js';
import { buildMeTubeAddPayload, buildNetscapeCookieText, findMeTubeItem, meetubeErrorMessage, meetubeProgress, meetubeVariants } from '../shared/meetube.js';
import { meetubeAdd, meetubeCookieStatus, meetubeDelete, meetubeHistory, meetubeUploadCookies, meetubeVersion } from './metube.js';
import {
  ACTIVE_BADGE_COLOR, DEFAULT_ACTION_TITLE, FAILURE_BADGE_COLOR, IDLE_BADGE_COLOR, SUCCESS_BADGE_COLOR, summarizeToolbar,
} from '../shared/toolbar.js';
import {
  closeOffscreenIfIdle, engineBudgetCheck, engineCancel, engineGetState, engineInspect, engineRelease, engineStart, hasOffscreenDocument,
} from './engine-bridge.js';
import {
  dismissCandidate, getInspectResult, getMergedCandidates, getOpaqueCount, handleTabRemoved,
  getProviderNotice, getProviderResolution, invalidateProvider, registerWebRequestListeners, setDomSnapshot, setInspectResult, setRegistryChangeHandler,
} from './tab-registry.js';
import {
  addJob, clearFinishedJobs, flushJobStore, getJob, getJobsInternal, initJobStore, listPublicJobs, newJobId, publicJob,
  removeJob, updateJob,
} from './job-store.js';
import { clearBilibiliRefererRules, installBilibiliRefererRules } from './providers.js';
import { configureLogger, initLoggerFromStorage, logError, logInfo, logWarn, logSafeUrl as safeLogUrl } from '../shared/logger.js';

const ready = initJobStore().then(async () => { await initLoggerFromStorage(); await reconcileJobsOnStartup(); });
let inspectingCount = 0;
let offscreenCloseTimer = null;
let jobsBroadcastTimer = null;
let toolbarRender = Promise.resolve();
let toolbarNotice = null;
let toolbarNoticeTimer = null;
const tabChangeTimers = new Map();
const syncingDownloads = new Set();
const pendingDownloadSyncs = new Set();
const adoptingEngineOutput = new Set();
const metubePollers = new Map();

function delay(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }
function emitJobsSoon() {
  if (jobsBroadcastTimer) return;
  jobsBroadcastTimer = setTimeout(() => {
    jobsBroadcastTimer = null;
    chrome.runtime.sendMessage({ type: 'background.jobsChanged', jobs: listPublicJobs() }).catch(() => {});
    refreshToolbarStatus();
  }, 70);
}
function emitJobsNow() {
  if (jobsBroadcastTimer) { clearTimeout(jobsBroadcastTimer); jobsBroadcastTimer = null; }
  chrome.runtime.sendMessage({ type: 'background.jobsChanged', jobs: listPublicJobs() }).catch(() => {});
  refreshToolbarStatus();
}
function scheduleTabChange(tabId) {
  if (tabChangeTimers.has(tabId)) return;
  tabChangeTimers.set(tabId, setTimeout(async () => {
    tabChangeTimers.delete(tabId);
    try {
      await refreshToolbarStatus();
      chrome.runtime.sendMessage({ type: 'background.tabChanged', tabId }).catch(() => {});
    } catch { /* tab may be gone */ }
  }, 150));
}
setRegistryChangeHandler((tabId) => scheduleTabChange(tabId));
registerWebRequestListeners();

// One serialized renderer owns every toolbar write. Active work always wins
// over the idle per-page candidate count, so progress cannot be overwritten by
// tab events or by stale asynchronous renders.
function refreshToolbarStatus() {
  toolbarRender = toolbarRender.catch(() => {}).then(async () => {
    let summary = summarizeToolbar(getJobsInternal(), toolbarNotice);
    let candidateCount = 0;
    if (summary.state === 'idle') {
      try {
        const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
        if (tab?.id && normalizeHttpUrl(tab.url)) {
          const candidates = await getMergedCandidates(tab.id, { url: tab.url, title: tab.title || '' });
          candidateCount = candidates.length;
        }
      } catch { candidateCount = 0; }
      // Work may have started while candidates were being merged.
      summary = summarizeToolbar(getJobsInternal(), toolbarNotice);
    }
    if (chrome.action.setBadgeTextColor) await chrome.action.setBadgeTextColor({ color: '#ffffff' });
    if (summary.state === 'active') {
      await chrome.action.setBadgeBackgroundColor({ color: ACTIVE_BADGE_COLOR });
      await chrome.action.setTitle({ title: summary.title });
      await chrome.action.setBadgeText({ text: summary.badgeText });
      return;
    }
    if (summary.state === 'completed' || summary.state === 'failed') {
      await chrome.action.setBadgeBackgroundColor({ color: summary.state === 'completed' ? SUCCESS_BADGE_COLOR : FAILURE_BADGE_COLOR });
      await chrome.action.setTitle({ title: summary.title });
      await chrome.action.setBadgeText({ text: summary.badgeText });
      return;
    }
    await chrome.action.setBadgeBackgroundColor({ color: candidateCount ? IDLE_BADGE_COLOR : ACTIVE_BADGE_COLOR });
    await chrome.action.setTitle({ title: candidateCount ? `${DEFAULT_ACTION_TITLE} · 发现 ${candidateCount} 个可保存的视频` : DEFAULT_ACTION_TITLE });
    await chrome.action.setBadgeText({ text: candidateCount ? (candidateCount > 99 ? '99+' : String(candidateCount)) : '' });
  }).catch(() => {});
  return toolbarRender;
}

function clearToolbarNotice(refresh = true) {
  if (toolbarNoticeTimer) { clearTimeout(toolbarNoticeTimer); toolbarNoticeTimer = null; }
  const had = toolbarNotice !== null;
  toolbarNotice = null;
  if (refresh && had) refreshToolbarStatus();
}

function setToolbarNotice(type, job) {
  if (toolbarNoticeTimer) { clearTimeout(toolbarNoticeTimer); toolbarNoticeTimer = null; }
  toolbarNotice = { type, jobId: job?.id || null, title: String(job?.title || '视频').slice(0, 120) };
  if (type === 'completed') {
    const jobId = toolbarNotice.jobId;
    toolbarNoticeTimer = setTimeout(() => {
      if (toolbarNotice?.jobId === jobId && toolbarNotice?.type === 'completed') { toolbarNotice = null; refreshToolbarStatus(); }
    }, 5000);
  }
  refreshToolbarStatus();
}

async function getSettings() {
  try {
    const raw = await chrome.storage.local.get(STORAGE_KEYS.settings);
    return normalizeSettings(raw?.[STORAGE_KEYS.settings] || {});
  } catch { return normalizeSettings({}); }
}
async function saveSettings(input) {
  const settings = normalizeSettings(input);
  await chrome.storage.local.set({ [STORAGE_KEYS.settings]: settings });
  configureLogger({ level: settings.logLevel });
  return settings;
}

function isExtensionPage(url) { return String(url || '').startsWith(chrome.runtime.getURL('')); }

async function resolveTargetTab(message, sender) {
  if (Number.isInteger(message?.tabId)) { try { return await chrome.tabs.get(message.tabId); } catch { return null; } }
  if (sender?.tab && !isExtensionPage(sender.tab.url)) return sender.tab;
  const [focused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (focused && !isExtensionPage(focused.url)) return focused;
  // Previewing the popup as a normal tab: pick the most recently used web tab.
  if (sender?.tab && isExtensionPage(sender.tab.url)) {
    const tabs = (await chrome.tabs.query({ currentWindow: true })).filter((tab) => normalizeHttpUrl(tab.url));
    tabs.sort((a, b) => (Number(b.lastAccessed) || 0) - (Number(a.lastAccessed) || 0));
    if (tabs[0]) return tabs[0];
  }
  return focused || null;
}

async function getStateForTab(tabId) {
  let tab;
  try { tab = await chrome.tabs.get(tabId); } catch { return { ok: false, error: { code: 'NO_TAB', message: '当前标签页已关闭或不可用。' } }; }
  const settings = await getSettings();
  const page = {
    id: tab.id, title: tab.title || '当前页面', url: tab.url || '', host: hostnameOf(tab.url || ''),
    favIconUrl: /^https?:/i.test(tab.favIconUrl || '') ? tab.favIconUrl : null,
  };
  if (!normalizeHttpUrl(tab.url)) return { ok: true, supported: false, page, candidates: [], settings };
  const candidates = await getMergedCandidates(tabId, { url: tab.url, title: tab.title || '' }, { resolveProvider: true, allowRemote: settings.meetubeEnabled === true });
  const opaqueCount = await getOpaqueCount(tabId);
  return { ok: true, supported: true, page, candidates, opaqueCount, notice: getProviderNotice(tabId, tab.url), settings };
}

async function rescanTab(tabId) {
  invalidateProvider(tabId);
  try { await chrome.tabs.sendMessage(tabId, { type: 'content.rescan' }); } catch { /* page may be restricted */ }
  await delay(160);
}

async function inspectMedia(tabId, url, { retryFailure = false } = {}) {
  const safeUrl = normalizeHttpUrl(url);
  if (!safeUrl) return { ok: false, error: { code: 'INVALID_URL', message: '视频链接无效。' } };
  const tab = await chrome.tabs.get(tabId);
  const settings = await getSettings();
  const candidates = await getMergedCandidates(tabId, { url: tab.url, title: tab.title || '' }, { resolveProvider: true, allowRemote: settings.meetubeEnabled === true });
  const candidate = candidates.find((item) => item.url === safeUrl);
  if (!candidate) return { ok: false, error: { code: 'NOT_FOUND', message: '此视频已不在当前页面。' } };
  if (candidate.backend === 'meetube') {
    const result = { ok: true, kind: candidate.kind, variants: meetubeVariants(), duration: candidate.duration ?? null, backend: 'meetube' };
    await setInspectResult(tabId, safeUrl, result);
    return result;
  }
  if (candidate.kind === MEDIA_KIND.DIRECT) return { ok: false, error: { code: 'NOT_STREAM', message: '直链视频无需分析画质。' } };
  const cached = await getInspectResult(tabId, safeUrl);
  if (cached?.ok && cached.backend !== 'meetube') return { ok: true, cached: true, variants: cached.variants || [], duration: cached.duration ?? null };
  if (cached && !cached.ok && !retryFailure && Date.now() - (cached.at || 0) < 12_000) return { ok: false, error: cached.error || { code: 'INSPECT_FAILED', message: '无法读取画质。' } };
  keepEngineAlive(); inspectingCount += 1;
  let result;
  try {
    let plan = null;
    let mediaUrl = safeUrl;
    if (candidate.provider) {
      const resolved = await getProviderResolution(tabId, candidate.url, { provider: candidate.provider });
      if (!resolved?.ok) {
        result = { ok: false, error: { code: resolved?.code || 'SITE_RESOLVE_FAILED', message: resolved?.message || '无法读取站点播放信息。' } };
      } else if (candidate.kind === MEDIA_KIND.DASH) {
        if (!resolved.plan) result = { ok: false, error: { code: 'SITE_RESOLVE_FAILED', message: '无法读取站点播放信息。' } };
        else plan = resolved.plan;
      } else if (candidate.kind === MEDIA_KIND.HLS) {
        if (!resolved.mediaUrl) result = { ok: false, error: { code: 'SITE_RESOLVE_FAILED', message: '无法读取站点播放信息。' } };
        else mediaUrl = resolved.mediaUrl;
      } else {
        result = { ok: false, error: { code: 'SITE_RESOLVE_FAILED', message: '无法识别站点播放信息。' } };
      }
    }
    if (!result) {
      const response = await engineInspect(mediaUrl, candidate.kind, plan);
      result = { ok: true, kind: response.kind || candidate.kind, variants: Array.isArray(response.variants) ? response.variants : [], duration: response.duration ?? null };
    }
  } catch (error) {
    result = { ok: false, error: { code: error?.code || 'INSPECT_FAILED', message: publicErrorMessage(error, '无法读取可用画质。') } };
  } finally { inspectingCount -= 1; }
  await setInspectResult(tabId, safeUrl, result);
  if (result.ok) {
    // Refresh the tab so popup and other frames see the new quality list.
    scheduleTabChange(tabId);
  }
  scheduleEngineClose(1800);
  return result;
}

function keepEngineAlive() {
  if (offscreenCloseTimer) { clearTimeout(offscreenCloseTimer); offscreenCloseTimer = null; }
}
function scheduleEngineClose(delayMs = 1800) {
  keepEngineAlive();
  offscreenCloseTimer = setTimeout(async () => {
    offscreenCloseTimer = null;
    if (inspectingCount > 0) return;
    if (getJobsInternal().some((job) => ACTIVE_STATUSES.includes(job.status) && job.kind !== MEDIA_KIND.DIRECT)) return;
    await closeOffscreenIfIdle().catch(() => {});
  }, delayMs);
}

function publicErrorMessage(error, fallback) {
  const message = String(error?.message || '').trim();
  if (!message || message === 'OFFSCREEN_TIMEOUT' || message === 'OFFSCREEN_NO_RESPONSE') return fallback;
  return message.slice(0, 220);
}

function qualityShort(variant, preference = 'best') {
  if (variant?.height) return `${Math.round(Number(variant.height))}p`;
  if (variant?.label) return String(variant.label).slice(0, 24);
  return preference === 'smallest' ? 'small' : 'best';
}

function createJobFromParams(params) {
  const settings = params.settings;
  const preference = params.preference || settings.preferredQuality || 'best';
  const timestamp = Date.now();
  const resolvedTitle = resolveVideoTitle({ title: params.title || '', pageUrl: params.pageUrl || params.url, now: new Date(timestamp) });
  const safeTitle = sanitizeFilename(resolvedTitle || 'video', 'video', 140);
  const ext = params.ext || chooseExtension({ kind: params.kind, url: params.url, mimeType: params.mimeType, fileName: params.fileName });
  const domain = hostnameOf(params.pageUrl || params.url);
  const q = params.qualityShort || (preference === 'smallest' ? 'small' : 'best');
  const filename = buildDownloadPath({ title: safeTitle, ext, template: settings.filenameTemplate, folder: settings.downloadFolder, quality: q, domain });
  const pageUrl = params.pageUrl || null;
  // Provider media locators are short-lived and are re-resolved for every
  // start/retry. Persist only the canonical page identity in the job record.
  const sourceUrl = params.provider && pageUrl ? pageUrl : params.url;
  const backend = params.backend === 'meetube' ? 'meetube' : null;
  return {
    id: newJobId(), createdAt: timestamp, updatedAt: timestamp, title: safeTitle, kind: params.kind,
    status: 'queued', progress: 0, bytesReceived: 0, totalBytes: Number(params.size) || 0, filename, savedPath: null,
    ext, mimeType: params.kind === MEDIA_KIND.DIRECT ? (params.mimeType || null) : 'video/mp4',
    source: {
      url: sourceUrl, variantId: params.variantId || null, variantLabel: params.variantLabel || null,
      pageUrl, provider: params.provider || null, backend,
    },
    siteHost: domain, tabId: Number.isInteger(params.tabId) ? params.tabId : null,
    preference, askWhereToSave: settings.askWhereToSave === true, template: settings.filenameTemplate, folder: settings.downloadFolder, downloadId: null, blobUrl: null,
    engineAccepted: false, cancelRequested: false, completedAt: null,
    error: null,
  };
}

async function enqueueJob(params) {
  const job = createJobFromParams(params);
  logInfo('job', 'created', { id: job.id, kind: job.kind, provider: job.source.provider, backend: job.source.backend, variant: job.source.variantLabel, title: job.title });
  clearToolbarNotice(false);
  addJob(job); emitJobsSoon(); await flushJobStore();
  try {
    // Keep the message event alive until Chrome has accepted the download (or
    // the offscreen engine has accepted the job), so the response describes the
    // real initial state instead of an orphaned "queued" snapshot.
    if (job.kind === MEDIA_KIND.DIRECT) await startDirectJob(job);
    else if (job.source?.backend === 'meetube') await startMeTubeJob(job);
    else await startStreamJob(job);
  } catch (error) {
    await failJob(job.id, normalizeDownloadException(error));
  }
  return publicJob(getJob(job.id) || job);
}

// A launch receipt distinguishes "the request was processed" from "the job was
// accepted". A known startup rejection still leaves its failed, retryable job
// in the store, so callers must show the reason instead of a success notice.
function launchReceipt(job) {
  const rejected = !job || job.status === 'failed' || job.status === 'canceled';
  if (!rejected) return { ok: true, accepted: true, job, error: null };
  return {
    ok: false, accepted: false, job: job || null,
    error: job?.error || { code: 'LAUNCH_REJECTED', message: job?.status === 'canceled' ? '任务已取消，请重试。' : '下载未能开始，请重试。' },
  };
}

async function startDownloadFromCandidate(tabId, url, variantId) {
  const safeUrl = normalizeHttpUrl(url);
  if (!safeUrl) return { ok: false, error: { code: 'INVALID_URL', message: '视频链接无效。' } };
  const tab = await chrome.tabs.get(tabId);
  const settings = await getSettings();
  const candidates = await getMergedCandidates(tabId, { url: tab.url, title: tab.title || '' }, { resolveProvider: true, allowRemote: settings.meetubeEnabled === true });
  const candidate = candidates.find((item) => item.url === safeUrl);
  if (!candidate) return { ok: false, error: { code: 'NOT_FOUND', message: '此视频已不在当前页面，可能页面已刷新。' } };
  let variant = null;
  if (variantId) {
    if (candidate.kind === MEDIA_KIND.DIRECT) return { ok: false, error: { code: 'NOT_STREAM', message: '直链视频没有可选画质。' } };
    if (!isValidVariantId(candidate.kind, variantId)) return { ok: false, error: { code: 'INVALID_VARIANT', message: '所选画质无效，请重新分析后再试。' } };
    if (candidate.inspect?.ok) {
      variant = (candidate.inspect.variants || []).find((item) => item.id === variantId) || null;
      if (!variant) return { ok: false, error: { code: 'VARIANT_GONE', message: '所选画质已失效，请重新打开画质列表。' } };
    } else {
      variant = { id: variantId };
    }
  }
  const job = await enqueueJob({
    tabId, kind: candidate.kind, url: candidate.url, title: candidate.title || tab.title || '视频',
    pageUrl: candidate.pageUrl || tab.url, mimeType: candidate.mimeType, fileName: candidate.fileName, size: candidate.size,
    provider: candidate.provider || null, backend: candidate.backend || null,
    variantId: variant?.id || null, variantLabel: variant ? makeVariantLabel(variant) : null,
    qualityShort: variant ? qualityShort(variant, settings.preferredQuality) : undefined,
    preference: settings.preferredQuality, settings,
  });
  return launchReceipt(job);
}

function chromeDownload(options) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };
    // A headed, freshly created Chrome profile was observed occasionally never
    // invoking the callback for its first downloads.download call (the item did
    // not appear in chrome.downloads.search either). Do not leave a persisted
    // job spinning forever if the browser drops that request. saveAs may wait
    // indefinitely for a human decision, so only guard non-interactive calls.
    const timer = options.saveAs === true ? null : setTimeout(() => {
      finish(reject, Object.assign(new Error('浏览器未接受下载请求，请重试。'), { code: 'DOWNLOAD_START_TIMEOUT' }));
    }, 8000);
    try {
      chrome.downloads.download(options, (id) => {
        const error = chrome.runtime.lastError;
        if (error || !Number.isInteger(id)) finish(reject, new Error(error?.message || 'Chrome 无法开始下载'));
        else finish(resolve, id);
      });
    } catch (error) { finish(reject, error); }
  });
}
function chromeCancelDownload(id) {
  return new Promise((resolve, reject) => {
    try { chrome.downloads.cancel(id, () => { const error = chrome.runtime.lastError; if (error) reject(new Error(error.message)); else resolve(); }); } catch (error) { reject(error); }
  });
}

async function chromeDownloadsAction(method, id) {
  // chrome.downloads.show(downloadId) takes NO callback. Passing one fails
  // Chrome's signature binding with "No matching signature". chrome.downloads.open
  // is promise-based in MV3; never attach a legacy callback to either call.
  if (method === 'show') { chrome.downloads.show(id); return; }
  if (method === 'open') { await chrome.downloads.open(id); return; }
  throw new Error(`不支持的下载动作：${method}`);
}

async function startDirectJob(job) {
  const current = getJob(job.id);
  if (!current || TERMINAL_STATUSES.includes(current.status)) return;
  updateJob(job.id, { status: 'downloading', progress: 0, error: null });
  logInfo('job', 'direct download start', { id: job.id, filename: job.filename });
  emitJobsSoon();
  const downloadId = await chromeDownload({ url: job.source.url, filename: job.filename, saveAs: job.askWhereToSave === true, conflictAction: 'uniquify' });
  const latest = getJob(job.id);
  if (!latest || TERMINAL_STATUSES.includes(latest.status)) {
    try { await chromeCancelDownload(downloadId); } catch { /* noop */ }
    return;
  }
  updateJob(job.id, { downloadId, cancelRequested: false }); emitJobsSoon();
  if (latest.cancelRequested) { try { await chromeCancelDownload(downloadId); } catch { /* noop */ } }
  await syncDownloadItem(getJob(job.id));
}

function clearMeTubePoller(jobId) {
  const timer = metubePollers.get(jobId);
  if (timer) { clearTimeout(timer); metubePollers.delete(jobId); }
}

function scheduleMeTubePoll(jobId, baseUrl, afterTimestamp, attempt = 0) {
  clearMeTubePoller(jobId);
  const timer = setTimeout(() => {
    metubePollers.delete(jobId);
    pollMeTubeJob(jobId, baseUrl, afterTimestamp, attempt).catch(async (error) => {
      await failJob(jobId, { code: error?.code || 'MEETUBE_POLL_FAILED', message: meetubeErrorMessage(error, baseUrl) });
    });
  }, attempt === 0 ? 80 : 700);
  metubePollers.set(jobId, timer);
}

async function completeMeTubeJob(jobId, item) {
  const job = getJob(jobId); if (!job || TERMINAL_STATUSES.includes(job.status)) return;
  clearMeTubePoller(jobId);
  if (String(item?.status || '').toLowerCase() === 'error' || item?.error) {
    logError('meetube', 'download failed', { jobId, error: String(item.error || item.msg || 'unknown').slice(0, 220) });
    await failJob(jobId, { code: 'MEETUBE_DOWNLOAD_FAILED', message: String(item.error || item.msg || 'MeTube 下载失败').slice(0, 220) });
    return;
  }
  const size = Number(item.size) || Number(item.bytes) || Number(job.totalBytes) || 0;
  updateJob(jobId, {
    status: 'completed', progress: 1, bytesReceived: size, totalBytes: size,
    savedPath: String(item.filename || job.savedPath || job.filename || '').slice(0, 500),
    completedAt: Date.now(), error: null, cancelRequested: false, engineAccepted: false,
    source: { ...job.source, backend: 'meetube', meetubeKey: String(item.url || job.source.meetubeKey || job.source.url) },
  });
  logInfo('meetube', 'download completed', { jobId, size, filename: item.filename || job.savedPath, elapsedMs: Date.now() - Number(job.createdAt || Date.now()) });
  await flushJobStore().catch(() => {});
  setToolbarNotice('completed', getJob(jobId) || job); emitJobsNow();
}

async function pollMeTubeJob(jobId, baseUrl, afterTimestamp, attempt = 0) {
  const job = getJob(jobId); if (!job || TERMINAL_STATUSES.includes(job.status) || job.cancelRequested) return;
  try {
    const history = await meetubeHistory(baseUrl);
    const found = findMeTubeItem(history, job.source.url, Number(afterTimestamp) || 0);
    if (!found) {
      if (attempt >= 14) { await failJob(jobId, { code: 'MEETUBE_NOT_FOUND', message: 'MeTube 已接受请求，但队列中找不到该任务，请打开 MeTube 查看。' }); return; }
      scheduleMeTubePoll(jobId, baseUrl, afterTimestamp, attempt + 1); return;
    }
    if (found.phase === 'done') { await completeMeTubeJob(jobId, found.item); return; }
    const item = found.item;
    const mapped = meetubeProgress(item);
    if (mapped.status === 'failed') {
      clearMeTubePoller(jobId);
      await failJob(jobId, { code: 'MEETUBE_DOWNLOAD_FAILED', message: String(item.error || item.msg || 'MeTube 下载失败').slice(0, 220) }); return;
    }
    const total = Number(item.size) || 0;
    const percent = Math.max(0, Math.min(100, Number(item.percent) || 0));
    updateJob(jobId, {
      status: mapped.status, progress: mapped.progress ?? job.progress, totalBytes: total || job.totalBytes || 0,
      bytesReceived: total > 0 ? Math.round(total * percent / 100) : (job.bytesReceived || 0), error: null,
      source: { ...job.source, backend: 'meetube', meetubeKey: String(item.url || job.source.meetubeKey || job.source.url) },
    });
    emitJobsSoon();
    scheduleMeTubePoll(jobId, baseUrl, afterTimestamp, 0);
  } catch (error) {
    if (attempt === 0) logWarn('meetube', 'history poll failed; retrying', { jobId, code: error?.code || 'POLL_FAILED', error: String(error?.message || error).slice(0, 160) });
    if (attempt < 4) { scheduleMeTubePoll(jobId, baseUrl, afterTimestamp, attempt + 1); return; }
    await failJob(jobId, { code: error?.code || 'MEETUBE_POLL_FAILED', message: meetubeErrorMessage(error, baseUrl) });
  }
}

async function syncChromeYouTubeCookies(baseUrl) {
  if (!globalThis.chrome?.cookies?.getAll) throw Object.assign(new Error('扩展未获得 cookies 权限，请重新加载扩展'), { code: 'COOKIE_PERMISSION_MISSING' });
  const cookies = await chrome.cookies.getAll({ domain: 'youtube.com' });
  if (!cookies.length) throw Object.assign(new Error('Chrome 中没有找到 youtube.com 的 Cookie。请先登录 YouTube 并完成页面验证后再试。'), { code: 'NO_YOUTUBE_COOKIES' });
  const text = buildNetscapeCookieText(cookies);
  await meetubeUploadCookies(baseUrl, text);
  return { ok: true, count: cookies.length, bytes: text.length };
}

async function startMeTubeJob(job) {
  const current = getJob(job.id); if (!current || TERMINAL_STATUSES.includes(current.status)) return;
  const settings = await getSettings();
  const baseUrl = settings.meetubeUrl;
  updateJob(job.id, { status: 'preparing', progress: 0.01, error: null, engineAccepted: false }); emitJobsSoon();
  try {
    const before = await meetubeHistory(baseUrl);
    const afterTimestamp = Math.max(0, ...(before.done || []).filter((item) => String(item?.url || '') === current.source.url).map((item) => Number(item.timestamp) || 0));
    updateJob(job.id, { source: { ...current.source, backend: 'meetube', meetubeSince: afterTimestamp } });
    // Chrome rotates YouTube cookies frequently and a recreated MeTube
    // container starts without cookies. Refresh the local MeTube cookie jar
    // before every job/retry when Chrome has a YouTube session.
    try { await syncChromeYouTubeCookies(baseUrl); } catch (error) {
      // Public videos may still download without cookies.
      logWarn('meetube', 'automatic cookie sync skipped', { jobId: job.id, code: error?.code || 'COOKIE_SYNC_FAILED', error: String(error?.message || error).slice(0, 160) });
    }
    const payload = buildMeTubeAddPayload(current.source.url, { variantId: current.source.variantId || '', height: 0, preference: current.preference || 'best' });
    logInfo('meetube', 'submitting job', { jobId: job.id, quality: payload.quality, format: payload.format, url: current.source.url });
    const response = await meetubeAdd(baseUrl, payload);
    if (response.status !== 'ok') {
      await failJob(job.id, { code: 'MEETUBE_ADD_FAILED', message: String(response.msg || 'MeTube 拒绝了下载请求').slice(0, 220) }); return;
    }
    logInfo('meetube', 'job accepted', { jobId: job.id, quality: payload.quality });
    scheduleMeTubePoll(job.id, baseUrl, afterTimestamp, 0);
  } catch (error) {
    logError('meetube', 'start failed', { jobId: job.id, code: error?.code || 'MEETUBE_START_FAILED', error: String(error?.message || error).slice(0, 180) });
    await failJob(job.id, { code: error?.code || 'MEETUBE_START_FAILED', message: meetubeErrorMessage(error, baseUrl) });
  }
}

async function startStreamJob(job) {
  if (!getJob(job.id)) return;
  keepEngineAlive();
  logInfo('job', 'stream job start', { id: job.id, kind: job.kind, provider: job.source.provider, variantId: job.source.variantId, variantLabel: job.source.variantLabel, url: safeLogUrl(job.source.url) });
  updateJob(job.id, { status: 'preparing', progress: 0.01, error: null }); emitJobsSoon();
  try {
    let plan = null;
    let mediaUrl = job.source.url;
    if (job.source.provider) {
      const resolved = await getProviderResolution(job.tabId, job.source.url, { provider: job.source.provider });
      const current = getJob(job.id);
      if (!current || TERMINAL_STATUSES.includes(current.status)) return;
      if (!resolved?.ok) {
        await failJob(job.id, { code: resolved?.code || 'SITE_RESOLVE_FAILED', message: resolved?.message || '无法读取站点播放信息，请稍后重试。' });
        return;
      }
      if (job.kind === MEDIA_KIND.DASH) {
        if (!resolved.plan) { await failJob(job.id, { code: 'SITE_RESOLVE_FAILED', message: '无法读取站点播放信息，请稍后重试。' }); return; }
        plan = resolved.plan;
      } else if (job.kind === MEDIA_KIND.HLS) {
        if (!resolved.mediaUrl) { await failJob(job.id, { code: 'SITE_RESOLVE_FAILED', message: '无法读取站点播放信息，请稍后重试。' }); return; }
        mediaUrl = resolved.mediaUrl;
      }
    }
    const settings = await getSettings();
    if (Number(settings.maxStreamMegabytes) > 0) {
      // Manifest-only planning: refuse an oversized HLS/DASH job before any
      // media init or segment bytes are fetched. The explicit height comes from
      // the label the user actually selected; auto mode uses the preference.
      const heightMatch = /\b(\d{3,4})p\b/.exec(String(job.source.variantLabel || ''));
      const budgetRequest = {
        url: mediaUrl, kind: job.kind, preference: job.preference || 'best',
        targetHeight: job.source.variantId && heightMatch ? Number(heightMatch[1]) : null,
        maxMegabytes: settings.maxStreamMegabytes,
      };
      if (plan) budgetRequest.plan = plan;
      const verdict = await engineBudgetCheck(budgetRequest);
      const current = getJob(job.id);
      if (!current || TERMINAL_STATUSES.includes(current.status)) return;
      if (!verdict.allowed) {
        await failJob(job.id, { code: verdict.code, message: verdict.message });
        return;
      }
    }
    const engineJob = {
      id: job.id, kind: job.kind, url: mediaUrl, variantId: job.source.variantId || null,
      preference: job.preference || 'best', title: job.title,
    };
    if (plan) engineJob.plan = plan;
    if (plan && job.source.provider === 'bilibili') {
      // Install the Referer rule only when a task is actually about to run. It
      // is scoped to extension requests (no tab id) and removed when no
      // Bilibili job remains active.
      await installBilibiliRefererRules(plan);
    }
    await engineStart(engineJob);
    logInfo('job', 'engine accepted', { id: job.id, kind: job.kind });
    const current = getJob(job.id);
    if (!current || TERMINAL_STATUSES.includes(current.status)) { await engineCancel(job.id); return; }
    updateJob(job.id, { engineAccepted: true });
    if (current.cancelRequested) await engineCancel(job.id);
  } catch (error) {
    logError('job', 'stream start failed', { id: job.id, error: String(error?.message || error).slice(0, 180), code: error?.code || 'STREAM_START_FAILED' });
    await failJob(job.id, normalizeDownloadException(error));
  }
  await flushJobStore().catch(() => {});
}

function downloadErrorMessage(code) {
  const map = {
    FILE_NO_SPACE: '磁盘空间不足，无法保存文件。', FILE_ACCESS_DENIED: '无法写入下载目录，请在设置中检查保存位置或更换目录。',
    FILE_NAME_TOO_LONG: '文件名过长，请缩短文件名模板。', FILE_TOO_LARGE: '文件过大，Chrome 无法保存。',
    FILE_VIRUS_INFECTED: 'Chrome 安全扫描阻止了此文件。', FILE_TRANSIENT_ERROR: '写入文件时出现临时错误，请重试。',
    FILE_FAILED: 'Chrome 保存文件失败。', FILE_BLOCKED: 'Chrome 阻止了此下载。',
    NETWORK_FAILED: '网络错误，下载被中断。', NETWORK_TIMEOUT: '网络超时，下载被中断。', NETWORK_DISCONNECTED: '网络已断开，下载被中断。',
    SERVER_FAILED: '视频服务器返回错误，链接可能已过期。', SERVER_BAD_CONTENT: '服务器返回的内容不完整。',
    SERVER_FORBIDDEN: '站点拒绝访问（403），链接可能已过期，或需要从原页面重新播放。',
    SERVER_UNAUTHORIZED: '站点要求登录或授权，链接可能已过期。', SERVER_CERT_PROBLEM: '视频服务器的 HTTPS 证书有问题。',
    USER_SHUTDOWN: '浏览器关闭，下载中断。', CRASH: '下载过程崩溃，任务中断。',
  };
  return map[code] || `Chrome 下载中断（${String(code || 'UNKNOWN').slice(0, 48)}）`;
}

function normalizeDownloadException(error) {
  const raw = String(error?.message || error || '下载失败');
  if (/Invalid filename|filename/i.test(raw)) return { code: 'INVALID_FILENAME', message: '文件名或保存目录无效，请在设置中修改。' };
  if (/Invalid URL|url/i.test(raw) && /invalid/i.test(raw)) return { code: 'INVALID_URL', message: '视频链接无效。' };
  if (error?.code) return { code: error.code, message: publicErrorMessage(error, '下载失败') };
  if (/network|failed to fetch/i.test(raw)) return { code: 'NETWORK_ERROR', message: '网络请求失败，请检查网络后重试。' };
  return { code: 'DOWNLOAD_START_FAILED', message: `无法开始下载：${raw.slice(0, 120)}` };
}

async function failJob(jobId, error) {
  const job = getJob(jobId); if (!job || TERMINAL_STATUSES.includes(job.status)) return;
  clearMeTubePoller(jobId);
  const normalized = {
    code: String(error?.code || 'FAILED').slice(0, 64),
    message: String(error?.message || '下载失败').slice(0, 260),
  };
  logError('job', 'failed', { id: jobId, title: job.title, kind: job.kind, provider: job.source?.provider, backend: job.source?.backend, code: normalized.code, error: normalized.message });
  updateJob(jobId, { status: 'failed', error: normalized, cancelRequested: false });
  if (job.blobUrl) { await engineRelease(jobId); updateJob(jobId, { blobUrl: null }); }
  await flushJobStore().catch(() => {}); setToolbarNotice('failed', getJob(jobId) || job); emitJobsNow(); scheduleEngineClose(1600);
  maybeClearBilibiliRefererRules();
}

async function markJobCanceled(jobId) {
  const job = getJob(jobId); if (!job || TERMINAL_STATUSES.includes(job.status)) return;
  clearMeTubePoller(jobId);
  logInfo('job', 'canceled', { id: jobId, title: job.title, kind: job.kind });
  updateJob(jobId, { status: 'canceled', error: null, cancelRequested: false, engineAccepted: false });
  if (job.blobUrl) { await engineRelease(jobId); updateJob(jobId, { blobUrl: null }); }
  clearToolbarNotice(false); await flushJobStore().catch(() => {}); emitJobsNow(); scheduleEngineClose(1600);
  maybeClearBilibiliRefererRules();
}

let refererCleanupRunning = false;
function maybeClearBilibiliRefererRules() {
  if (refererCleanupRunning) return;
  if (getJobsInternal().some((job) => ACTIVE_STATUSES.includes(job.status) && job.source?.provider === 'bilibili')) return;
  refererCleanupRunning = true;
  clearBilibiliRefererRules().catch(() => {}).finally(() => { refererCleanupRunning = false; });
}

async function syncDownloadItem(job) {
  if (!job?.downloadId) return;
  if (syncingDownloads.has(job.id)) {
    // Coalesce events that arrive while a chrome.downloads.search is pending;
    // dropping a terminal state event would leave the job stuck in saving.
    pendingDownloadSyncs.add(job.id);
    return;
  }
  syncingDownloads.add(job.id);
  try {
    const [item] = await chrome.downloads.search({ id: job.downloadId });
    if (!item) { await failJob(job.id, { code: 'DOWNLOAD_MISSING', message: '找不到浏览器下载记录，可能已被移除。' }); return; }
    const current = getJob(job.id); if (!current || TERMINAL_STATUSES.includes(current.status)) return;
    const bytesReceived = Number(item.bytesReceived) || 0; const totalBytes = Number(item.totalBytes) || Number(item.fileSize) || 0;
    if (item.state === 'complete') {
      const fileSize = Number(item.fileSize) || Number(item.bytesReceived) || totalBytes;
      const completedAt = item.endTime ? Date.parse(item.endTime) || Date.now() : Date.now();
      updateJob(job.id, {
        status: 'completed', progress: 1, bytesReceived: fileSize || bytesReceived, totalBytes: fileSize || totalBytes,
        savedPath: item.filename || null, completedAt, error: null, cancelRequested: false, engineAccepted: false,
      });
      const updated = getJob(job.id);
      if (updated?.blobUrl) { updateJob(job.id, { blobUrl: null }); await engineRelease(job.id); }
      await flushJobStore().catch(() => {}); setToolbarNotice('completed', updated || job); emitJobsNow(); scheduleEngineClose(1600); maybeClearBilibiliRefererRules(); return;
    }
    if (item.state === 'interrupted') {
      const code = String(item.error || 'INTERRUPTED');
      if (code === 'USER_CANCELED') await markJobCanceled(job.id);
      else await failJob(job.id, { code, message: downloadErrorMessage(code) });
      return;
    }
    if (current.kind === MEDIA_KIND.DIRECT) {
      updateJob(job.id, { status: 'downloading', bytesReceived, totalBytes, progress: totalBytes > 0 ? Math.min(0.995, bytesReceived / totalBytes) : null });
    } else {
      updateJob(job.id, { status: 'saving', bytesReceived, totalBytes, progress: totalBytes > 0 ? 0.98 + 0.02 * Math.min(1, bytesReceived / totalBytes) : 0.985 });
    }
    emitJobsSoon();
  } catch (error) {
    await failJob(job.id, { code: 'DOWNLOAD_SYNC_FAILED', message: `无法读取下载进度：${String(error?.message || error).slice(0, 100)}` });
  } finally {
    syncingDownloads.delete(job.id);
    if (pendingDownloadSyncs.delete(job.id)) {
      const latest = getJob(job.id);
      if (latest?.downloadId && !TERMINAL_STATUSES.includes(latest.status)) {
        setTimeout(() => {
          const again = getJob(job.id);
          if (again?.downloadId && !TERMINAL_STATUSES.includes(again.status)) syncDownloadItem(again).catch(() => {});
        }, 0);
      }
    }
  }
}

async function handleEngineProgress(message) {
  const job = getJob(message.jobId); if (!job || TERMINAL_STATUSES.includes(job.status)) return;
  const stage = message.stage === 'downloading' ? 'downloading' : message.stage === 'preparing' ? 'preparing' : 'processing';
  const progress = Number.isFinite(Number(message.progress)) ? Math.max(0, Math.min(0.98, Number(message.progress))) : job.progress;
  if (job.status !== stage) logInfo('job', 'stage changed', { id: job.id, from: job.status, to: stage, progress: Math.round(progress * 1000) / 10, kind: job.kind });
  updateJob(job.id, { status: stage, progress, error: null });
  emitJobsSoon();
}

async function handleEngineCompleted(message) {
  const job = getJob(message.jobId);
  if (!job) return;
  if (TERMINAL_STATUSES.includes(job.status)) { await engineRelease(job.id); scheduleEngineClose(500); return; }
  // A ready blob may be announced twice around a worker restart: once by the
  // recovered startup state and once by the original engine.completed event.
  // Adopt it exactly once; duplicate downloads would create two files.
  if (job.downloadId || adoptingEngineOutput.has(job.id)) return;
  const safeBlobUrl = typeof message.blobUrl === 'string' && message.blobUrl.startsWith('blob:chrome-extension://') ? message.blobUrl : null;
  if (!safeBlobUrl) { await failJob(job.id, { code: 'ENGINE_BAD_OUTPUT', message: '本地合并未返回可保存的文件。' }); return; }
  adoptingEngineOutput.add(job.id);
  logInfo('job', 'engine blob ready; handing to Chrome', { id: job.id, kind: job.kind, bytes: Number(message.byteLength) || 0, mimeType: message.mimeType || job.mimeType, quality: message.quality || null, elapsedMs: Date.now() - Number(job.createdAt || Date.now()) });
  updateJob(job.id, { blobUrl: safeBlobUrl, status: 'saving', progress: 0.98, totalBytes: Number(message.byteLength) || Number(job.totalBytes) || 0, mimeType: message.mimeType || job.mimeType || 'video/mp4', engineAccepted: false });
  // Auto-selected stream jobs only learn their actual height here. Rewrite {quality} in the filename now, before Chrome sees it.
  const quality = message.quality && typeof message.quality === 'object' ? message.quality : null;
  const currentJob = getJob(job.id);
  if (quality?.id && currentJob && !currentJob.source.variantId) {
    const height = Number(quality.height) || 0;
    const patch = { source: { ...currentJob.source, variantId: String(quality.id), variantLabel: height > 0 ? `${Math.round(height)}p` : currentJob.source.variantLabel } };
    if (height > 0) patch.filename = buildDownloadPath({ title: currentJob.title, ext: currentJob.ext, template: currentJob.template, folder: currentJob.folder, quality: `${Math.round(height)}p`, domain: currentJob.siteHost, now: new Date(currentJob.createdAt) });
    updateJob(job.id, patch);
  }
  emitJobsSoon(); await flushJobStore().catch(() => {});
  try {
    const finalizedJob = getJob(job.id) || job;
    const downloadId = await chromeDownload({ url: safeBlobUrl, filename: finalizedJob.filename, saveAs: finalizedJob.askWhereToSave === true, conflictAction: 'uniquify' });
    const current = getJob(job.id);
    if (!current || TERMINAL_STATUSES.includes(current.status)) { try { await chromeCancelDownload(downloadId); } catch { /* noop */ } await engineRelease(job.id); return; }
    updateJob(job.id, { downloadId, status: 'saving', progress: 0.985 }); emitJobsSoon();
    // A cancel can arrive after the engine finished but before Chrome returned
    // the downloadId. Honor that request as soon as the id is known instead of
    // letting a "canceled" job keep writing its file in the background.
    if (current.cancelRequested) { try { await chromeCancelDownload(downloadId); } catch { /* sync below reflects terminal state */ } await delay(70); }
    await syncDownloadItem(getJob(job.id));
  } catch (error) {
    logError('job', 'handoff to Chrome failed', { id: job.id, code: error?.code || 'DOWNLOAD_START_FAILED', error: String(error?.message || error).slice(0, 180) });
    await engineRelease(job.id);
    await failJob(job.id, normalizeDownloadException(error));
  } finally { adoptingEngineOutput.delete(job.id); }
}

async function handleEngineEvent(message) {
  await ready;
  if (message.type === 'engine.progress') return handleEngineProgress(message);
  if (message.type === 'engine.completed') return handleEngineCompleted(message);
  if (message.type === 'engine.failed') { if (message.debug) console.error('[VDH background] engine failure detail:', message.debug); logError('engine', 'engine job failed', { jobId: message.jobId, code: message.error?.code || 'ENGINE_ERROR', error: message.error?.message || '本地处理失败' }); return failJob(message.jobId, message.error || { code: 'ENGINE_ERROR', message: '本地处理失败。' }); }
  if (message.type === 'engine.canceled') return markJobCanceled(message.jobId);
}

async function cancelDownloadJob(jobId) {
  const job = getJob(jobId); if (!job) return { ok: false, error: { code: 'NOT_FOUND', message: '下载任务不存在。' } };
  if (TERMINAL_STATUSES.includes(job.status)) return { ok: true, job: publicJob(job) };
  if (job.source?.backend === 'meetube') {
    clearMeTubePoller(job.id);
    const settings = await getSettings();
    try {
      await meetubeDelete(settings.meetubeUrl, 'queue', [String(job.source.meetubeKey || job.source.url)]);
    } catch (error) {
      scheduleMeTubePoll(job.id, settings.meetubeUrl, Number(job.source.meetubeSince) || 0, 0);
      return { ok: false, error: { code: 'CANCEL_FAILED', message: meetubeErrorMessage(error, settings.meetubeUrl) } };
    }
    await markJobCanceled(job.id);
    return { ok: true, job: publicJob(getJob(jobId)) };
  }
  if (job.downloadId) {
    // Stream jobs are also backed by a Chrome download once their output Blob
    // has been handed over (status `saving`). Cancel Chrome's write regardless
    // of the original media kind; engineCancel cannot stop this phase.
    try { await chromeCancelDownload(job.downloadId); } catch (error) { return { ok: false, error: { code: 'CANCEL_FAILED', message: `取消失败：${String(error.message).slice(0, 100)}` } }; }
    await delay(70); await syncDownloadItem(getJob(job.id));
    const after = getJob(job.id); if (after && !TERMINAL_STATUSES.includes(after.status)) await markJobCanceled(job.id);
  } else if (job.kind === MEDIA_KIND.DIRECT) {
    updateJob(job.id, { cancelRequested: true }); await markJobCanceled(job.id);
  } else {
    updateJob(job.id, { cancelRequested: true });
    if (!job.engineAccepted) { await markJobCanceled(job.id); }
    else {
      await engineCancel(job.id);
      setTimeout(async () => { const later = getJob(job.id); if (later && !TERMINAL_STATUSES.includes(later.status) && later.cancelRequested) await markJobCanceled(job.id); }, 3500);
    }
  }
  return { ok: true, job: publicJob(getJob(jobId)) };
}

async function retryDownloadJob(jobId) {
  const old = getJob(jobId); if (!old) return { ok: false, error: { code: 'NOT_FOUND', message: '下载任务不存在。' } };
  if (!TERMINAL_STATUSES.includes(old.status)) return { ok: false, error: { code: 'STILL_ACTIVE', message: '任务仍在进行中。' } };
  const settings = await getSettings();
  const match = /\b(\d{3,4})p\b/.exec(String(old.source.variantLabel || ''));
  const q = match ? `${match[1]}p` : old.preference === 'smallest' ? 'small' : 'best';
  const job = await enqueueJob({
    tabId: old.tabId, kind: old.kind, url: old.source.url, title: old.title, pageUrl: old.source.pageUrl,
    provider: old.source.provider || null, backend: old.source.backend || null,
    mimeType: old.mimeType, ext: old.ext, variantId: old.source.variantId, variantLabel: old.source.variantLabel,
    qualityShort: q, preference: old.preference, settings,
  });
  return launchReceipt(job);
}

function isStreamKind(kind) { return kind === MEDIA_KIND.HLS || kind === MEDIA_KIND.DASH; }

function overlayBaseLabel(variant) {
  const height = Number(variant?.height);
  if (Number.isFinite(height) && height > 0) {
    const fps = Number(variant?.fps);
    return `${Math.round(height)}p${Number.isFinite(fps) && fps > 30 ? `${Math.round(fps)}` : ''}`;
  }
  return String(variant?.label || '自适应').trim().slice(0, 24) || '自适应';
}

function overlayCodecLabel(variant) {
  const raw = String(variant?.codec || variant?.codecs || '').toLowerCase();
  if (/avc|h264|h\.264/.test(raw)) return 'H.264';
  if (/hev|hvc|hevc|h\.265/.test(raw)) return 'HEVC';
  if (/av01|av1/.test(raw)) return 'AV1';
  if (/vp0?9/.test(raw)) return 'VP9';
  return '';
}

// The overlay selector is intentionally compact: one option per detected
// variant, highest resolution/bitrate first. Duplicate labels gain codec and
// bitrate before falling back to an ordinal suffix.
function overlayVariantOptions(variants = []) {
  const sorted = sortVariants((variants || []).filter((variant) => variant && !variant.live && !variant.disabled));
  const baseLabels = sorted.map(overlayBaseLabel);
  const labelCounts = new Map();
  for (const label of baseLabels) labelCounts.set(label, (labelCounts.get(label) || 0) + 1);
  const seen = new Map();
  return sorted.map((variant, index) => {
    let label = baseLabels[index];
    if (labelCounts.get(label) > 1) {
      const extras = [];
      const codec = overlayCodecLabel(variant);
      if (codec) extras.push(codec);
      const bandwidth = Number(variant.bandwidth ?? variant.bitrate) || 0;
      if (bandwidth > 0) extras.push(`${Math.round(bandwidth / 1000)} kbps`);
      if (extras.length) label = `${label} · ${extras.join(' · ')}`;
    }
    const occurrence = (seen.get(label) || 0) + 1; seen.set(label, occurrence);
    if (occurrence > 1) label = `${label} #${occurrence}`;
    return {
      id: String(variant.id), label,
      height: Number(variant.height) || null, width: Number(variant.width) || null,
      bandwidth: Number(variant.bandwidth ?? variant.bitrate) || 0,
    };
  });
}

async function resolveQuickCandidate(tab, media) {
  if (!tab?.id || !normalizeHttpUrl(tab.url)) return { error: { code: 'NOT_SUPPORTED', message: '此页面无法检测视频。' } };
  const contextId = typeof media?.contextId === 'string' ? media.contextId.slice(0, 80) : '';
  const urls = Array.isArray(media?.urls) ? media.urls.map(normalizeHttpUrl).filter(Boolean) : [];
  const settings = await getSettings();
  const candidates = await getMergedCandidates(tab.id, { url: tab.url, title: tab.title || '' }, { resolveProvider: true, allowRemote: settings.meetubeEnabled === true });
  let chosen = null;
  // Blob/MSE videos have no URL in the DOM. The content script sends the id of
  // the exact element the user clicked; resolve only its attributed stream.
  if (contextId) chosen = candidates.find((item) => item.contextId === contextId) || null;
  for (const url of urls) { if (chosen) break; chosen = candidates.find((item) => item.url === url) || null; }
  if (contextId && !chosen) {
    return { error: media?.blob
      ? { code: 'BLOB_NOT_MAPPED', message: '这个视频目前只暴露 blob: 地址，还没发现可保存的清单。请让它播放几秒再点一次；如果仍失败，说明当前版本无法保存这个流。' }
      : { code: 'VIDEO_NOT_MAPPED', message: '还没把这个视频对应到可保存的流，请让它播放几秒后再点一次。' } };
  }
  if (!chosen && !contextId) {
    const streams = candidates.filter((item) => item.kind === MEDIA_KIND.HLS || item.kind === MEDIA_KIND.DASH);
    if (streams.length === 1) chosen = streams[0];
    else if (streams.length > 1) return { error: { code: 'AMBIGUOUS', message: '此页面有多个视频流，请点击工具栏图标选择。' } };
  }
  if (!chosen && !contextId) {
    const direct = candidates.filter((item) => item.kind === MEDIA_KIND.DIRECT);
    if (direct.length === 1) chosen = direct[0];
  }
  if (!chosen) return { error: { code: 'NO_MEDIA', message: '还没找到可保存的视频。请先播放几秒，或点击工具栏图标查看。' } };
  return { chosen };
}

async function canQuickSave(tab, media) {
  if (!tab?.id || !normalizeHttpUrl(tab.url)) return { ok: true, saveable: false, stream: false, mediaKey: null };
  const resolved = await resolveQuickCandidate(tab, media);
  if (resolved.error) return { ok: true, saveable: false, stream: false, mediaKey: null };
  const chosen = resolved.chosen;
  return { ok: true, saveable: true, stream: isStreamKind(chosen.kind), mediaKey: chosen.url };
}

async function handleQuickVariants(tab, media) {
  const resolved = await resolveQuickCandidate(tab, media);
  if (resolved.error) return { ok: false, stream: false, variants: [], error: resolved.error };
  const chosen = resolved.chosen;
  if (!isStreamKind(chosen.kind)) return { ok: true, stream: false, mediaKey: chosen.url, variants: [] };
  let inspected = null;
  // The overlay applies its own short retry cooldown. A previous short-lived
  // manifest failure must not pin the selector off for the popup's 12s cache.
  try { inspected = await inspectMedia(tab.id, chosen.url, { retryFailure: true }); }
  catch (error) { return { ok: false, stream: true, mediaKey: chosen.url, variants: [], error: { code: error?.code || 'INSPECT_FAILED', message: publicErrorMessage(error, '无法读取可用清晰度。') } }; }
  if (!inspected?.ok) return { ok: false, stream: true, mediaKey: chosen.url, variants: [], error: inspected?.error || { code: 'INSPECT_FAILED', message: '无法读取可用清晰度。' } };
  const variants = overlayVariantOptions(inspected.variants || []);
  if (!variants.length) return { ok: false, stream: true, mediaKey: chosen.url, variants: [], error: { code: 'NO_VARIANTS', message: '没有探测到可选清晰度。' } };
  return { ok: true, stream: true, mediaKey: chosen.url, variants, defaultVariantId: variants[0].id, duration: inspected.duration ?? null };
}

async function handleQuickDownload(tab, frameId, media) {
  const resolved = await resolveQuickCandidate(tab, media);
  if (resolved.error) return { ok: false, error: resolved.error };
  const chosen = resolved.chosen;
  let variant = null;
  const variantId = typeof media?.variantId === 'string' ? media.variantId.slice(0, 180) : '';
  if (variantId) {
    if (chosen.kind === MEDIA_KIND.DIRECT) return { ok: false, error: { code: 'NOT_STREAM', message: '直链视频没有可选清晰度。' } };
    if (!isValidVariantId(chosen.kind, variantId)) return { ok: false, error: { code: 'INVALID_VARIANT', message: '所选清晰度无效，请重新打开视频后再试。' } };
    const loadedMediaKey = typeof media?.mediaKey === 'string' ? media.mediaKey : '';
    if (!loadedMediaKey || loadedMediaKey !== chosen.url) {
      return { ok: false, error: { code: 'VARIANT_GONE', message: '视频映射已变化，请重新打开清晰度列表后再保存。' } };
    }
    let inspect = chosen.inspect?.ok ? chosen.inspect : null;
    if (!inspect) { const cached = await getInspectResult(tab.id, chosen.url); if (cached?.ok) inspect = cached; }
    variant = (inspect?.variants || []).find((item) => item.id === variantId) || null;
    if (!variant) return { ok: false, error: { code: 'VARIANT_GONE', message: '所选清晰度已失效，请重新打开视频后再试。' } };
  }
  const settings = await getSettings();
  const job = await enqueueJob({
    tabId: tab.id, kind: chosen.kind, url: chosen.url, title: chosen.title || tab.title || media?.title || '视频',
    pageUrl: chosen.pageUrl || tab.url, mimeType: chosen.mimeType, fileName: chosen.fileName, size: chosen.size,
    provider: chosen.provider || null, backend: chosen.backend || null,
    variantId: variant?.id || null, variantLabel: variant ? makeVariantLabel(variant) : null,
    qualityShort: variant ? qualityShort(variant, settings.preferredQuality) : undefined,
    // An untouched overlay placeholder follows the configured popup preference;
    // an explicit variantId still selects exactly what the user picked.
    preference: settings.preferredQuality || 'best', settings,
  });
  return launchReceipt(job);
}

async function reconcileJobsOnStartup() {
  let state = null;
  try { state = await engineGetState(); } catch { state = null; }
  const liveEngineIds = new Set();
  const readyBlobs = new Map();
  if (state) {
    if (state.active) liveEngineIds.add(state.active);
    for (const id of state.queued || []) liveEngineIds.add(id);
    for (const item of state.blobs || []) {
      const id = typeof item === 'string' ? item : item?.jobId;
      if (!id) continue;
      if (typeof item === 'object') readyBlobs.set(id, item);
    }
  }
  const settings = await getSettings();
  for (const job of [...getJobsInternal()]) {
    if (TERMINAL_STATUSES.includes(job.status)) continue;
    if (job.source?.backend === 'meetube') {
      scheduleMeTubePoll(job.id, settings.meetubeUrl, Number(job.source.meetubeSince) || 0, 0);
      continue;
    }
    if (job.downloadId) {
      await syncDownloadItem(job);
      continue;
    }
    if (job.kind === MEDIA_KIND.HLS || job.kind === MEDIA_KIND.DASH) {
      const ready = readyBlobs.get(job.id);
      if (ready?.url) {
        // The offscreen engine finished while the worker was restarting. Its
        // Blob and URL survived; adopt them as the output of this same job and
        // let handleEngineCompleted persist metadata and hand it to Chrome.
        await handleEngineCompleted({
          jobId: job.id, blobUrl: ready.url, byteLength: ready.byteLength, mimeType: ready.mimeType,
          duration: ready.duration ?? null, quality: ready.quality || null,
        });
        continue;
      }
      if (liveEngineIds.has(job.id)) {
        // The offscreen engine survived a service-worker restart and is still working on this job.
        updateJob(job.id, { engineAccepted: true });
        continue;
      }
    }
    await failJob(job.id, { code: 'INTERRUPTED', message: '浏览器后台被重新加载，任务已中断，请点击重试。' });
  }
  // A Blob with no active job can never be adopted; release it instead of
  // keeping the offscreen document (and its memory) alive until the TTL.
  const activeJobIds = new Set(getJobsInternal().filter((job) => !TERMINAL_STATUSES.includes(job.status)).map((job) => job.id));
  for (const id of readyBlobs.keys()) if (!activeJobIds.has(id)) await engineRelease(id);
  await flushJobStore().catch(() => {}); emitJobsSoon();
  maybeClearBilibiliRefererRules();
}

async function handleMessage(message, sender) {
  await ready;
  const type = message.type;
  if (!AUTHORIZED_MESSAGE_TYPES.has(type)) {
    return { ok: false, error: { code: 'UNKNOWN_MESSAGE', message: '不支持的请求。' } };
  }
  if (type.startsWith('content.')) {
    if (!isContentSender(sender)) return forbiddenSender();
  } else if (!isExtensionUiSender(sender)) {
    return forbiddenSender();
  }
  if (type === 'content.mediaSnapshot') {
    if (sender?.tab?.id) await setDomSnapshot(sender.tab.id, sender.frameId || 0, message);
    return { ok: true };
  }
  if (type === 'content.quickDownload') return handleQuickDownload(sender?.tab, sender?.frameId || 0, message.media);
  if (type === 'content.quickVariants') return handleQuickVariants(sender?.tab, message.media);
  if (type === 'content.canQuickSave') return canQuickSave(sender?.tab, message.media);
  if (type === 'jobs.list') {
    if (toolbarNotice?.type === 'failed') clearToolbarNotice();
    return { ok: true, jobs: listPublicJobs() };
  }
  if (type === 'settings.get') return { ok: true, settings: await getSettings() };
  if (type === 'settings.set') return { ok: true, settings: await saveSettings(message.settings || message.value || {}) };
  if (type === 'meetube.test') {
    try {
      const version = await meetubeVersion(message.url);
      let hasCookies = false;
      try { hasCookies = (await meetubeCookieStatus(message.url)).hasCookies; } catch { /* older MeTube builds may omit cookie-status */ }
      return { ok: true, version, hasCookies };
    } catch (error) {
      return { ok: false, error: { code: error?.code || 'MEETUBE_TEST_FAILED', message: meetubeErrorMessage(error, message.url) } };
    }
  }
  if (type === 'meetube.syncCookies') {
    let baseUrl = '';
    try {
      const settings = await getSettings();
      baseUrl = String(message.url || settings.meetubeUrl || '');
      return await syncChromeYouTubeCookies(baseUrl);
    } catch (error) {
      return { ok: false, error: { code: error?.code || 'COOKIE_SYNC_FAILED', message: meetubeErrorMessage(error, baseUrl) } };
    }
  }
  if (type === 'jobs.clearFinished') { const removed = clearFinishedJobs(); await flushJobStore().catch(() => {}); emitJobsNow(); return { ok: true, removed, jobs: listPublicJobs() }; }
  if (type === 'jobs.remove') {
    const job = getJob(message.jobId); if (!job) return { ok: false, error: { code: 'NOT_FOUND', message: '下载任务不存在。' } };
    if (!TERMINAL_STATUSES.includes(job.status)) return { ok: false, error: { code: 'STILL_ACTIVE', message: '请先取消正在进行的下载。' } };
    removeJob(job.id); await flushJobStore().catch(() => {}); emitJobsNow(); return { ok: true, jobs: listPublicJobs() };
  }
  if (type === 'jobs.cancel') return cancelDownloadJob(message.jobId);
  if (type === 'jobs.retry') return retryDownloadJob(message.jobId);
  if (type === 'jobs.show' || type === 'jobs.open') {
    const job = getJob(message.jobId); if (!job?.downloadId) return { ok: false, error: { code: 'NOT_AVAILABLE', message: '文件尚未保存完成。' } };
    const action = type === 'jobs.open' ? 'open' : 'show';
    try {
      await chromeDownloadsAction(action, job.downloadId);
      logInfo('job', 'download action ok', { jobId: job.id, action, downloadId: job.downloadId });
      return { ok: true };
    } catch (error) {
      logError('job', 'download action failed', { jobId: job.id, action, downloadId: job.downloadId, error: String(error?.message || error).slice(0, 160) });
      return { ok: false, error: { code: 'OPEN_FAILED', message: `${action === 'open' ? '无法打开文件' : '无法定位文件'}：${String(error?.message || error).slice(0, 100)}` } };
    }
  }
  if (type === 'page.rescan') {
    const tab = await resolveTargetTab(message, sender); if (!tab?.id) return { ok: false, error: { code: 'NO_TAB', message: '找不到当前标签页。' } };
    await rescanTab(tab.id); return getStateForTab(tab.id);
  }
  if (type === 'page.getState') {
    const tab = await resolveTargetTab(message, sender); if (!tab?.id) return { ok: false, error: { code: 'NO_TAB', message: '找不到当前标签页。' } };
    return getStateForTab(tab.id);
  }
  if (type === 'candidate.dismiss') {
    const tab = await resolveTargetTab(message, sender); if (!tab?.id) return { ok: false, error: { code: 'NO_TAB', message: '找不到当前标签页。' } };
    await dismissCandidate(tab.id, message.url); scheduleTabChange(tab.id); return getStateForTab(tab.id);
  }
  if (type === 'media.inspect') {
    const tab = await resolveTargetTab(message, sender); if (!tab?.id) return { ok: false, error: { code: 'NO_TAB', message: '找不到当前标签页。' } };
    return inspectMedia(tab.id, message.url, { retryFailure: message.forceInspect === true });
  }
  if (type === 'download.start') {
    const tab = await resolveTargetTab(message, sender); if (!tab?.id) return { ok: false, error: { code: 'NO_TAB', message: '找不到当前标签页。' } };
    return startDownloadFromCandidate(tab.id, message.url, message.variantId || null);
  }
  return { ok: false, error: { code: 'UNKNOWN_MESSAGE', message: '不支持的请求。' } };
}

const EXTENSION_ORIGIN = chrome.runtime.getURL('');
const OFFSCREEN_DOCUMENT_URL = chrome.runtime.getURL('src/offscreen/offscreen.html');
const AUTHORIZED_MESSAGE_TYPES = new Set([
  'content.mediaSnapshot', 'content.quickDownload', 'content.quickVariants', 'content.canQuickSave',
  'jobs.list', 'jobs.clearFinished', 'jobs.remove', 'jobs.cancel', 'jobs.retry', 'jobs.show', 'jobs.open',
  'settings.get', 'settings.set', 'page.rescan', 'page.getState', 'candidate.dismiss', 'media.inspect', 'download.start',
  'meetube.test',
  'meetube.syncCookies',
]);

function forbiddenSender() {
  return { ok: false, error: { code: 'FORBIDDEN', message: '无权访问该扩展消息。' } };
}

function isContentSender(sender) {
  return sender?.id === chrome.runtime.id && Boolean(sender?.tab?.id)
    && /^https?:/i.test(String(sender.url || sender.tab.url || ''));
}

function isExtensionUiSender(sender) {
  const url = String(sender?.url || '');
  // options/popup opened in a normal tab still carry sender.tab (extension URL).
  const tabUrl = String(sender?.tab?.url || '');
  return sender?.id === chrome.runtime.id && url.startsWith(EXTENSION_ORIGIN) && url !== OFFSCREEN_DOCUMENT_URL
    && (!sender?.tab || tabUrl.startsWith(EXTENSION_ORIGIN));
}

function isOffscreenSender(sender) {
  return sender?.id === chrome.runtime.id && !sender?.tab && String(sender?.url || '') === OFFSCREEN_DOCUMENT_URL;
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return undefined;
  if (message.target === 'offscreen') return undefined;
  if (message.target === 'background') {
    if (message.type?.startsWith('engine.')) {
      if (!isOffscreenSender(sender)) { sendResponse(forbiddenSender()); return false; }
      // Returning true keeps the MV3 message channel (and therefore this
      // worker) alive while the event handler persists output and calls the
      // downloads API. The offscreen sender awaits this response.
      handleEngineEvent(message).then(
        () => sendResponse({ ok: true }),
        (error) => {
          console.error('[VDH background] engine event error', error);
          sendResponse({ ok: false });
        },
      );
      return true;
    }
    return undefined;
  }
  handleMessage(message, sender).then((response) => sendResponse(response)).catch((error) => {
    const raw = String(error?.message || '');
    if (/No tab with id/i.test(raw)) {
      sendResponse({ ok: false, error: { code: 'NO_TAB', message: '当前标签页已关闭或不可用。' } });
      return;
    }
    console.error('[VDH background] message error', message?.type, error);
    sendResponse({ ok: false, error: { code: error?.code || 'BACKGROUND_ERROR', message: raw.slice(0, 220) || '后台处理失败' } });
  });
  return true;
});

chrome.downloads.onChanged.addListener((delta) => {
  ready.then(async () => {
    const job = getJobsInternal().find((item) => item.downloadId === delta.id);
    if (job) await syncDownloadItem(job);
  }).catch(() => {});
});

chrome.tabs.onRemoved.addListener((tabId) => {
  const timer = tabChangeTimers.get(tabId); if (timer) { clearTimeout(timer); tabChangeTimers.delete(tabId); }
  handleTabRemoved(tabId).catch(() => {});
});
chrome.tabs.onActivated.addListener(({ tabId }) => {
  // Seeing another page is an acknowledgement of the transient success mark.
  // Failures stay visible until the user opens the extension popup/jobs list.
  if (toolbarNotice?.type === 'completed') clearToolbarNotice(false);
  scheduleTabChange(tabId);
});
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.title || changeInfo.url || changeInfo.status === 'complete') scheduleTabChange(tabId);
});
chrome.runtime.onInstalled.addListener(() => {
  ready.then(async () => {
    const raw = await chrome.storage.local.get(STORAGE_KEYS.settings);
    if (!raw?.[STORAGE_KEYS.settings]) await saveSettings(DEFAULT_SETTINGS);
  }).catch(() => {});
});
chrome.runtime.onSuspend.addListener(() => { flushJobStore().catch(() => {}); });
