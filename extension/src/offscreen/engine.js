import {
  ALL_FORMATS, BlobSource, BufferTarget, Conversion, HLS_FORMATS, Input, Mp4OutputFormat, Output, UrlSource,
} from '../../vendor/mediabunny.mjs';
import { MEDIA_KIND } from '../shared/constants.js';
import { normalizeHttpUrl, pickDefaultVariant, sortVariants } from '../shared/media.js';
import { parseMpd } from '../shared/mpd.js';
import { chooseBudgetVariant, evaluateStreamBudget } from '../shared/budget.js';
import { initLoggerFromStorage, logError, logInfo, logSafeUrl } from '../shared/logger.js';

initLoggerFromStorage();

const FETCH_TIMEOUT_MS = 30_000;
const INSPECT_TIMEOUT_MS = 25_000;
const SEGMENT_CONCURRENCY = 4;
const SINGLE_RANGE_CHUNK_BYTES = 4 * 1024 * 1024;
const BLOB_TTL_MS = 15 * 60_000;

class EngineError extends Error {
  constructor(code, message) { super(message || code); this.name = 'EngineError'; this.code = code; }
}

const queue = [];
const jobs = new Map();
const blobs = new Map();
let active = null;
let draining = false;

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') return undefined;
  // Only extension contexts (background service worker) may drive the engine;
  // content scripts carry sender.tab and page origins, so reject them.
  const senderUrl = String(sender?.url || '');
  if (!sender || sender.id !== chrome.runtime.id || sender.tab || !senderUrl.startsWith(chrome.runtime.getURL(''))) return undefined;
  if (message.type === 'engine.ping') { sendResponse({ ok: true }); return false; }
  if (message.type === 'engine.inspect') {
    inspectStream(message.url, message.kind, message.plan).then(sendResponse, (error) => sendResponse({ ok: false, error: publicError(error) }));
    return true;
  }
  if (message.type === 'engine.budget') {
    checkStreamBudget(message).then(sendResponse, (error) => sendResponse({ ok: false, error: publicError(error) }));
    return true;
  }
  if (message.type === 'engine.start') {
    const accepted = enqueue(message.job);
    sendResponse({ ok: accepted.ok, code: accepted.code, error: accepted.error });
    return false;
  }
  if (message.type === 'engine.cancel') {
    cancelJob(message.jobId).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (message.type === 'engine.release') {
    releaseBlob(message.jobId);
    sendResponse({ ok: true });
    return false;
  }
  if (message.type === 'engine.state') {
    // Describe ready blobs without transferring their bytes. If the service
    // worker restarts after conversion but before Chrome accepts the download,
    // these fields are enough to resume handing the existing Blob URL over.
    const readyBlobs = [...blobs.entries()].map(([jobId, item]) => ({
      jobId, url: item.url, byteLength: item.blob.size, mimeType: item.blob.type || 'video/mp4',
      duration: item.duration ?? null, quality: item.quality || null,
    }));
    sendResponse({ ok: true, state: { active: active?.id || null, queued: [...queue], blobs: readyBlobs } });
    return false;
  }
  return undefined;
});

function notify(message) {
  return chrome.runtime.sendMessage({ target: 'background', ...message }).catch(() => {});
}

function enqueue(job) {
  if (!job || !job.id || !job.url || !job.kind) return { ok: false, code: 'INVALID_JOB', error: '下载任务缺少必要参数' };
  if (!normalizeHttpUrl(job.url) || ![MEDIA_KIND.HLS, MEDIA_KIND.DASH].includes(job.kind)) {
    return { ok: false, code: 'INVALID_JOB', error: '不支持的流媒体任务' };
  }
  if (jobs.has(job.id)) return { ok: true };
  const entry = {
    spec: job, controller: new AbortController(), cancelRequested: false, state: 'queued', cancel: null,
  };
  jobs.set(job.id, entry);
  queue.push(job.id);
  drainQueue().catch((error) => console.error('[VDH engine] queue failure', error));
  return { ok: true };
}

async function drainQueue() {
  if (draining) return;
  draining = true;
  try {
    while (queue.length) {
      const id = queue.shift();
      const entry = jobs.get(id);
      if (!entry || entry.cancelRequested) continue;
      active = entry; entry.state = 'running';
      const jobStarted = performance.now();
      logInfo('engine', 'job start', { jobId: id, kind: entry.spec.kind, variantId: entry.spec.variantId || null, preference: entry.spec.preference || 'best', url: logSafeUrl(entry.spec.url) });
      notify({ type: 'engine.progress', jobId: id, progress: 0.01, stage: 'preparing' });
      const context = createContext(entry);
      try {
        const result = await runJob(entry.spec, context);
        if (entry.cancelRequested || entry.controller.signal.aborted) throw new EngineError('CANCELED', '下载已取消');
        const blob = new Blob([result.bytes], { type: result.mimeType || 'video/mp4' });
        if (!blob.size) throw new EngineError('EMPTY_OUTPUT', '合并后的文件为空');
        const blobUrl = URL.createObjectURL(blob);
        const previous = blobs.get(id); if (previous) releaseBlob(id);
        const timer = setTimeout(() => releaseBlob(id), BLOB_TTL_MS);
        blobs.set(id, { url: blobUrl, blob, timer, duration: result.duration ?? null, quality: result.quality || null });
        logInfo('engine', 'job completed', { jobId: id, kind: entry.spec.kind, bytes: blob.size, elapsedMs: Math.round(performance.now() - jobStarted), quality: result.quality || null });
        notify({ type: 'engine.completed', jobId: id, blobUrl, byteLength: blob.size, mimeType: blob.type, duration: result.duration ?? null, quality: result.quality || null });
      } catch (error) {
        if (entry.cancelRequested || entry.controller.signal.aborted || error?.code === 'CANCELED') {
          notify({ type: 'engine.canceled', jobId: id });
        } else {
          console.error('[VDH engine] job failed', id, error);
          logError('engine', 'job failed', { jobId: id, kind: entry.spec.kind, code: error?.code || 'ENGINE_ERROR', error: String(error?.message || error).slice(0, 220), elapsedMs: Math.round(performance.now() - jobStarted) });
          notify({ type: 'engine.failed', jobId: id, error: publicError(error), debug: String(error?.stack || error).slice(0, 3000) });
        }
      } finally {
        active = null;
        jobs.delete(id);
      }
    }
  } finally {
    draining = false;
  }
}

function createContext(entry) {
  let lastAt = 0; let lastValue = -1; let lastStage = '';
  return {
    signal: entry.controller.signal,
    isCanceled: () => entry.cancelRequested || entry.controller.signal.aborted,
    checkAbort() { if (this.isCanceled()) throw new EngineError('CANCELED', '下载已取消'); },
    onCancel(fn) { entry.cancel = fn; },
    reportProgress(progress, stage = 'processing') {
      if (this.isCanceled()) return;
      const clamped = Math.max(0, Math.min(1, progress)); const at = performance.now();
      if (stage === lastStage && at - lastAt < 120 && Math.abs(clamped - lastValue) < 0.008) return;
      lastAt = at; lastValue = clamped; lastStage = stage;
      notify({ type: 'engine.progress', jobId: entry.spec.id, progress: clamped, stage });
    },
  };
}

async function cancelJob(jobId) {
  const entry = jobs.get(jobId);
  if (!entry) return;
  entry.cancelRequested = true;
  entry.controller.abort();
  if (entry.state === 'queued') {
    entry.state = 'canceled';
    notify({ type: 'engine.canceled', jobId });
    jobs.delete(jobId);
  } else if (active?.spec.id === jobId) {
    try { await entry.cancel?.(); } catch { /* cancellation races are expected */ }
  }
}

function releaseBlob(jobId) {
  const item = blobs.get(jobId);
  if (!item) return;
  clearTimeout(item.timer);
  try { URL.revokeObjectURL(item.url); } catch { /* already revoked */ }
  blobs.delete(jobId);
}

async function inspectStream(url, kind, plan = null) {
  const safeUrl = normalizeHttpUrl(url);
  if (!safeUrl) throw new EngineError('INVALID_URL', '视频链接无效');
  if (kind === MEDIA_KIND.HLS) return inspectHls(safeUrl);
  if (kind === MEDIA_KIND.DASH) return inspectDash(safeUrl, plan);
  throw new EngineError('UNSUPPORTED_KIND', '该视频无需分析画质');
}

async function runJob(spec, context) {
  if (!normalizeHttpUrl(spec.url)) throw new EngineError('INVALID_URL', '视频链接无效');
  if (spec.kind === MEDIA_KIND.HLS) return convertHls(spec, context);
  if (spec.kind === MEDIA_KIND.DASH) return convertDash(spec, context);
  throw new EngineError('UNSUPPORTED_KIND', '不支持的任务类型');
}

function hlsSource(url) {
  return {
    source: new UrlSource(url, {
      requestInit: { credentials: 'include', cache: 'no-store' },
      maxCacheSize: 64 * 1024 * 1024,
      parallelism: 3,
      // MediaBunny interprets getRetryDelay as SECONDS (it waits 1e3 * delay).
      // Allow at most two short retries; a value of 400 here stalled for 800s.
      getRetryDelay: (previousAttempts) => previousAttempts < 3 ? 0.4 * previousAttempts : null,
    }),
    formats: HLS_FORMATS,
  };
}

async function readHlsTracks(input) {
  const tracks = await input.getTracks();
  const videos = [];
  const audios = [];
  for (const track of tracks) {
    if (track.isVideoTrack()) {
      if (!(await track.hasOnlyKeyPackets().catch(() => false))) videos.push(track);
    } else if (track.isAudioTrack()) audios.push(track);
  }
  return { videos, audios };
}

// Manifest-only planning for the preflight budget. Unlike full track inspection
// this never fetches media init/segment bytes, so an oversized job is rejected
// before any video payload is requested.
function parseHlsAttributes(line) {
  const attrs = {}; const source = line.slice(line.indexOf(':') + 1);
  for (const match of source.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g)) attrs[match[1]] = match[2].replace(/^"|"$/g, '');
  return attrs;
}

async function planHlsBudget(url, { preference = 'best', targetHeight = null } = {}) {
  const text = await withFetchTimeout(url, { credentials: 'include', cache: 'no-store' }, undefined, FETCH_TIMEOUT_MS, async (response, resetTimeout) => {
    if (!response.ok) throw new EngineError('MANIFEST_HTTP', `读取 HLS 清单失败（HTTP ${response.status}）`);
    return readBodyText(response, resetTimeout);
  });
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const variants = []; let selectedUri = null;
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue;
    const attrs = parseHlsAttributes(lines[i]);
    let next = ''; for (let j = i + 1; j < lines.length; j += 1) { if (lines[j] && !lines[j].startsWith('#')) { next = lines[j]; break; } }
    if (!next) continue;
    const match = /^(\d+)x(\d+)$/i.exec(attrs.RESOLUTION || '');
    const height = match ? Number(match[2]) : 0; const bandwidth = Number(attrs['AVERAGE-BANDWIDTH'] || attrs.BANDWIDTH) || 0;
    variants.push({ id: `plan:${variants.length}`, height, width: match ? Number(match[1]) : 0, bandwidth, bitrate: bandwidth, uri: next });
  }
  let chosen = null;
  if (variants.length) {
    const thumb = chooseBudgetVariant(variants, { preference, targetHeight });
    if (thumb) chosen = thumb; else return { variants: [], duration: null };
    selectedUri = new URL(chosen.uri, url).href;
    const media = await withFetchTimeout(selectedUri, { credentials: 'include', cache: 'no-store' }, undefined, FETCH_TIMEOUT_MS, async (response, resetTimeout) => {
      if (!response.ok) throw new EngineError('MANIFEST_HTTP', `读取 HLS 媒体清单失败（HTTP ${response.status}）`);
      return readBodyText(response, resetTimeout);
    });
    let duration = 0; for (const line of media.split(/\r?\n/)) { const m = /^#EXTINF:([0-9.]+)/.exec(line.trim()); if (m) duration += Number(m[1]); }
    return { variants: [{ ...chosen, id: 'plan:0', duration: duration > 0 ? duration : null }], duration: duration > 0 ? duration : null };
  }
  let duration = 0; for (const line of lines) { const m = /^#EXTINF:([0-9.]+)/.exec(line); if (m) duration += Number(m[1]); }
  return { variants: [], duration: duration > 0 ? duration : null };
}

async function checkStreamBudget(message) {
  const maxMegabytes = Number(message.maxMegabytes) || 0;
  if (maxMegabytes <= 0) return { ok: true, allowed: true, expectedBytes: null, limitBytes: null, message: '' };
  let planned;
  if (message.kind === MEDIA_KIND.HLS) planned = await planHlsBudget(message.url, { preference: message.preference, targetHeight: message.targetHeight });
  else if (message.plan) { const period = planPeriod(message.plan); planned = { variants: period.video.map((rep) => dashVariant(period, rep)), duration: period.duration }; }
  else { const { period } = await loadMpd(message.url, undefined); planned = { variants: period.video.map((rep) => dashVariant(period, rep)), duration: period.duration }; }
  return { ok: true, ...evaluateStreamBudget({ variants: planned.variants, duration: planned.duration, targetHeight: message.targetHeight, preference: message.preference || 'best', maxMegabytes }) };
}

async function inspectHls(url) {
  const started = performance.now();
  logInfo('hls', 'inspect start', { url: logSafeUrl(url) });
  const input = new Input(hlsSource(url));
  const timer = setTimeout(() => { try { input.dispose(); } catch { /* noop */ } }, INSPECT_TIMEOUT_MS);
  try {
    const { videos } = await readHlsTracks(input);
    if (!videos.length) throw new EngineError('HLS_NO_VIDEO', 'HLS 清单中没有视频轨道');
    const variants = [];
    let sawLive = false;
    for (const track of videos) {
      const live = await track.isLive().catch(() => false);
      if (live) { sawLive = true; continue; }
      const [width, height, bitrate, codec, duration] = await Promise.all([
        track.getDisplayWidth().catch(() => 0), track.getDisplayHeight().catch(() => 0),
        track.getBitrate().catch(() => 0), track.getCodecParameterString().catch(() => null),
        track.getDurationFromMetadata().catch(() => null),
      ]);
      const audio = await track.getPrimaryPairableAudioTrack().catch(() => null);
      const audioCodec = audio ? await audio.getCodecParameterString().catch(() => null) : null;
      // HLS BANDWIDTH already covers every track in the variant; do not add the paired audio track's bitrate again.
      const totalBitrate = Number(bitrate) || 0;
      variants.push({
        id: `hls:${track.number}`, height, width, bandwidth: totalBitrate, bitrate: totalBitrate,
        codec: codec || '', audioCodec: audioCodec || '', codecs: [codec, audioCodec].filter(Boolean).join(' + '),
        duration: Number.isFinite(duration) ? duration : null,
        estimatedBytes: totalBitrate && Number.isFinite(duration) && duration > 0 ? (totalBitrate * duration) / 8 : null,
        live: false,
      });
    }
    if (!variants.length) {
      throw new EngineError('LIVE_UNSUPPORTED', sawLive ? '这是直播流。当前版本只保存点播或回放。' : '没有可用的点播画质');
    }
    const sorted = sortVariants(variants);
    const duration = sorted.find((item) => Number.isFinite(item.duration) && item.duration > 0)?.duration ?? null;
    logInfo('hls', 'inspect done', { ms: Math.round(performance.now() - started), variants: sorted.length, top: sorted.slice(0, 4).map((item) => `${item.width}x${item.height}@${Math.round(item.bandwidth / 1000)}kbps`), duration });
    return { ok: true, kind: MEDIA_KIND.HLS, variants: sorted, duration };
  } catch (error) {
    logError('hls', 'inspect failed', { ms: Math.round(performance.now() - started), code: error?.code || 'INSPECT_FAILED', error: String(error?.message || error).slice(0, 180) });
    if (input.disposed) throw new EngineError('NETWORK_ERROR', '读取 HLS 清单超时或链接已失效');
    throw error;
  } finally {
    clearTimeout(timer);
    try { input.dispose(); } catch { /* noop */ }
  }
}

async function convertHls(spec, context) {
  const started = performance.now();
  const input = new Input(hlsSource(spec.url));
  let conversion = null;
  logInfo('hls', 'convert start', { jobId: spec.id, request: spec.variantId || spec.preference || 'best', url: logSafeUrl(spec.url) });
  context.onCancel(async () => { try { input.dispose(); } catch { /* noop */ } try { await conversion?.cancel(); } catch { /* noop */ } });
  try {
    const { videos, audios } = await readHlsTracks(input);
    logInfo('hls', 'tracks loaded', { jobId: spec.id, ms: Math.round(performance.now() - started), videos: videos.length, audios: audios.length });
    context.checkAbort();
    if (!videos.length) throw new EngineError('HLS_NO_VIDEO', 'HLS 清单中没有视频轨道');
    let chosen = null;
    const requested = /^hls:(\d+)$/.exec(String(spec.variantId || ''));
    if (requested) chosen = videos.find((track) => track.number === Number(requested[1])) || null;
    if (spec.variantId && !chosen) throw new EngineError('VARIANT_GONE', '所选画质已不在清单中，请重新扫描后选择');
    if (!chosen) {
      const candidates = [];
      for (const track of videos) {
        if (await track.isLive().catch(() => false)) continue;
        const [height, bitrate] = await Promise.all([track.getDisplayHeight().catch(() => 0), track.getBitrate().catch(() => 0)]);
        candidates.push({ track, variant: { id: `hls:${track.number}`, height, width: await track.getDisplayWidth().catch(() => 0), bandwidth: Number(bitrate) || 0, live: false } });
      }
      const best = pickDefaultVariant(candidates.map((item) => item.variant), spec.preference || 'best');
      if (!best) throw new EngineError('LIVE_UNSUPPORTED', '这是直播流。当前版本只保存点播或回放。');
      chosen = candidates.find((item) => item.variant.id === best.id)?.track || null;
      if (chosen && await chosen.isLive().catch(() => false)) throw new EngineError('LIVE_UNSUPPORTED', '这是直播流。当前版本只保存点播或回放。');
    }
    if (!chosen) throw new EngineError('VARIANT_GONE', '没有可用的视频轨道');
    if (await chosen.isLive().catch(() => false)) throw new EngineError('LIVE_UNSUPPORTED', '这是直播流。当前版本只保存点播或回放。');
    context.checkAbort();
    let audioTrack = await chosen.getPrimaryPairableAudioTrack().catch(() => null);
    if (!audioTrack && audios.length === 1 && chosen.canBePairedWith(audios[0])) audioTrack = audios[0];
    const duration = await chosen.getDurationFromMetadata().catch(() => null);
    const [chosenWidth, chosenHeight, chosenCodec, audioCodec] = await Promise.all([
      chosen.getDisplayWidth().catch(() => 0), chosen.getDisplayHeight().catch(() => 0), chosen.getCodecParameterString().catch(() => null),
      audioTrack ? audioTrack.getCodecParameterString().catch(() => null) : Promise.resolve(null),
    ]);
    logInfo('hls', 'track selected', { jobId: spec.id, width: chosenWidth, height: chosenHeight, videoCodec: chosenCodec || '', audioCodec: audioCodec || '', durationSec: Number.isFinite(duration) ? Math.round(duration * 10) / 10 : null, ms: Math.round(performance.now() - started) });
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
    conversion = await Conversion.init({
      input, output, tracks: 'all',
      video: async (track) => track.number === chosen.number ? {} : { discard: true },
      audio: async (track) => audioTrack && track.number === audioTrack.number ? {} : { discard: true },
      showWarnings: false,
    });
    if (!conversion.isValid || !conversion.utilizedTracks.some((track) => track.id === chosen.id)) {
      throw new EngineError('UNSUPPORTED_FORMAT', '当前浏览器无法将这种 HLS 编码合并为 MP4');
    }
    logInfo('hls', 'conversion ready', { jobId: spec.id, ms: Math.round(performance.now() - started), utilized: conversion.utilizedTracks.length, discarded: conversion.discardedTracks.length });
    let loggedStep = 0;
    conversion.onProgress = (value) => {
      const clamped = Math.max(0, Math.min(1, value));
      context.reportProgress(0.02 + clamped * 0.92, 'processing');
      const step = Math.floor(clamped * 4);
      if (step > loggedStep || (clamped >= 1 && loggedStep < 4)) {
        loggedStep = Math.max(step, 1);
        logInfo('hls', 'convert progress', { jobId: spec.id, percent: Math.round(clamped * 1000) / 10, elapsedMs: Math.round(performance.now() - started) });
      }
    };
    await conversion.execute();
    context.checkAbort();
    if (!output.target.buffer || output.target.buffer.byteLength === 0) throw new EngineError('EMPTY_OUTPUT', '合并后的文件为空');
    context.reportProgress(0.98, 'processing');
    const [finalWidth, finalHeight, chosenBitrate] = await Promise.all([
      chosen.getDisplayWidth().catch(() => 0), chosen.getDisplayHeight().catch(() => 0), chosen.getBitrate().catch(() => 0),
    ]);
    logInfo('hls', 'convert done', { jobId: spec.id, bytes: output.target.buffer.byteLength, width: finalWidth, height: finalHeight, elapsedMs: Math.round(performance.now() - started) });
    return {
      bytes: output.target.buffer, mimeType: 'video/mp4', duration: Number.isFinite(duration) ? duration : null,
      quality: { id: `hls:${chosen.number}`, width: finalWidth, height: finalHeight, bandwidth: Number(chosenBitrate) || 0 },
    };
  } catch (error) {
    logError('hls', 'convert failed', { jobId: spec.id, code: error?.code || 'CONVERT_FAILED', error: String(error?.message || error).slice(0, 200), elapsedMs: Math.round(performance.now() - started) });
    throw error;
  } finally {
    try { input.dispose(); } catch { /* noop */ }
  }
}

async function loadMpd(url, signal) {
  return withFetchTimeout(url, { credentials: 'include', cache: 'no-store' }, signal, FETCH_TIMEOUT_MS, async (response, resetTimeout) => {
    if (!response.ok) throw new EngineError('MANIFEST_HTTP', `读取 DASH 清单失败（HTTP ${response.status}）`);
    const text = await readBodyText(response, resetTimeout);
    // Redirected manifests resolve relative SegmentTemplate/BaseURL entries
    // against the final response URL, not the original request URL.
    const baseUrl = response.url || url;
    let mpd;
    try { mpd = parseMpd(text, baseUrl); } catch (error) { throw new EngineError('DASH_INVALID', String(error?.message || 'DASH 清单解析失败')); }
    if (mpd.type === 'dynamic') throw new EngineError('LIVE_UNSUPPORTED', '这是直播流。当前版本只保存点播或回放。');
    if (mpd.periodCount > 1) throw new EngineError('DASH_MULTI_PERIOD', '这份 DASH 清单包含多个 Period（广告或拼接片段），当前版本暂不支持。');
    const period = mpd.periods[0];
    if (!period || !period.video.length) throw new EngineError('DASH_NO_VIDEO', 'DASH 清单中没有可保存的视频轨道');
    return { mpd, period };
  });
}

function pickBestAudio(audioRepresentations = []) {
  if (!audioRepresentations.length) return null;
  return [...audioRepresentations].sort((a, b) => (Number(b.bandwidth) || 0) - (Number(a.bandwidth) || 0))[0];
}

function dashVariant(period, videoRep) {
  const audioRep = pickBestAudio(period.audio);
  const videoBitrate = Number(videoRep.bandwidth) || 0; const audioBitrate = audioRep ? Number(audioRep.bandwidth) || 0 : 0;
  const duration = Number.isFinite(period.duration) && period.duration > 0 ? period.duration : null;
  const audioCodec = audioRep?.codecs || videoRep.audioCodec || '';
  const codecs = [videoRep.codecs, audioCodec].filter(Boolean).join(' + ') || videoRep.codecs || '';
  return {
    id: videoRep.trackKey ? `dash:${videoRep.trackKey}` : `dash:${period.video.indexOf(videoRep)}`,
    width: videoRep.width, height: videoRep.height, bandwidth: videoBitrate + audioBitrate,
    bitrate: videoBitrate + audioBitrate, codec: videoRep.codecs || '', audioCodec,
    codecs, duration, fps: videoRep.frameRate,
    estimatedBytes: (videoBitrate + audioBitrate) && duration ? ((videoBitrate + audioBitrate) * duration) / 8 : null,
    live: false,
  };
}

async function inspectDash(url, plan = null) {
  const started = performance.now();
  logInfo('dash', 'inspect start', { url: plan ? '(inline plan)' : logSafeUrl(url) });
  const { period } = plan ? { period: planPeriod(plan) } : await loadMpd(url, undefined);
  const variants = period.video.map((rep) => dashVariant(period, rep));
  const sorted = sortVariants(variants);
  logInfo('dash', 'inspect done', { ms: Math.round(performance.now() - started), variants: sorted.length, top: sorted.slice(0, 4).map((item) => `${item.width}x${item.height}@${Math.round(item.bandwidth / 1000)}kbps`), duration: Number.isFinite(period.duration) ? period.duration : null });
  return { ok: true, kind: MEDIA_KIND.DASH, variants: sorted, duration: Number.isFinite(period.duration) ? period.duration : null };
}

function planPeriod(plan) {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.video) || !plan.video.length) {
    throw new EngineError('DASH_NO_VIDEO', '站点播放信息中没有可保存的视频轨道');
  }
  const video = plan.video.filter((rep) => rep && rep.single && Array.isArray(rep.urls) && rep.urls.length);
  const audio = (Array.isArray(plan.audio) ? plan.audio : []).filter((rep) => rep && rep.single && Array.isArray(rep.urls) && rep.urls.length);
  if (!video.length) throw new EngineError('DASH_NO_VIDEO', '站点播放信息中没有可保存的视频轨道');
  const duration = Number(plan.duration);
  return { duration: Number.isFinite(duration) && duration > 0 ? duration : null, video, audio };
}

async function readBodyBytes(response, resetTimeout) {
  resetTimeout();
  if (!response.body || typeof response.body.getReader !== 'function') {
    const buffer = new Uint8Array(await response.arrayBuffer()); resetTimeout(); return buffer;
  }
  const reader = response.body.getReader();
  const chunks = []; let length = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.byteLength) { chunks.push(value); length += value.byteLength; resetTimeout(); }
    }
  } finally { try { reader.releaseLock(); } catch { /* already released */ } }
  const bytes = new Uint8Array(length); let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

async function readBodyText(response, resetTimeout) {
  return new TextDecoder().decode(await readBodyBytes(response, resetTimeout));
}

// timeoutMs is an idle deadline: it covers waiting for response headers and is
// re-armed whenever a body chunk arrives. A large-but-progressing single-file
// stream is therefore not killed by an arbitrary total-duration limit.
async function withFetchTimeout(url, options, outerSignal, timeoutMs, onResponse) {
  if (outerSignal?.aborted) throw new EngineError('CANCELED', '下载已取消');
  const controller = new AbortController();
  let timedOut = false;
  let timer = null;
  const resetTimeout = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  };
  const abortOuter = () => controller.abort();
  outerSignal?.addEventListener('abort', abortOuter, { once: true });
  try {
    resetTimeout();
    const response = await fetch(url, { ...options, signal: controller.signal });
    resetTimeout();
    return await onResponse(response, resetTimeout);
  } catch (error) {
    if (error instanceof EngineError) throw error;
    if (outerSignal?.aborted) throw new EngineError('CANCELED', '下载已取消');
    if (timedOut) throw new EngineError('NETWORK_ERROR', '请求超时');
    throw new EngineError('NETWORK_ERROR', '网络请求失败');
  } finally {
    if (timer) clearTimeout(timer);
    outerSignal?.removeEventListener('abort', abortOuter);
  }
}

async function fetchResource(url, range, signal, timeoutMs = FETCH_TIMEOUT_MS) {
  const target = Array.isArray(url) ? url[0] : url;
  const headers = {};
  if (range) headers.Range = `bytes=${range.start}-${range.end}`;
  return withFetchTimeout(target, { credentials: 'include', cache: 'no-store', headers }, signal, timeoutMs, async (response, resetTimeout) => {
    if (!response.ok) throw new EngineError('PART_HTTP', `读取视频分片失败（HTTP ${response.status}）`);
    if (range && response.status === 200) {
      const all = await readBodyBytes(response, resetTimeout);
      return all.slice(range.start, Math.min(all.byteLength, range.end + 1));
    }
    return readBodyBytes(response, resetTimeout);
  });
}

async function fetchResourceWithRetry(url, range, signal, attempts = 3) {
  const targets = (Array.isArray(url) ? url : [url]).filter((item) => normalizeHttpUrl(item));
  if (!targets.length) throw new EngineError('INVALID_URL', '视频分片缺少有效地址');
  const maxAttempts = Math.max(attempts, Math.min(targets.length, 6));
  let lastError = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const bytes = await fetchResource(targets[attempt % targets.length], range, signal);
      if (!bytes.byteLength) throw new EngineError('EMPTY_PART', '视频分片为空');
      return bytes;
    } catch (error) {
      if (error?.code === 'CANCELED' || signal?.aborted) throw error;
      lastError = error;
      if (attempt < maxAttempts - 1) await delay(350 * (attempt + 1), signal);
    }
  }
  throw lastError || new EngineError('PART_HTTP', '读取视频分片失败');
}

function planRepresentationUnits(rep) {
  if (rep.single) return 1;
  return (rep.init ? 1 : 0) + rep.segments.length;
}

async function fetchRangeChunkWithRetry(targets, start, end, signal, attempts = 3) {
  const maxAttempts = Math.max(attempts, Math.min(targets.length, 6));
  let lastError = null;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const result = await withFetchTimeout(targets[attempt % targets.length], {
        credentials: 'include', cache: 'no-store', headers: { Range: `bytes=${start}-${end}` },
      }, signal, FETCH_TIMEOUT_MS, async (response, resetTimeout) => {
        if (response.status === 416) {
          try { await response.body?.cancel?.(); } catch { /* noop */ }
          return { status: 416, bytes: new Uint8Array(0), total: null };
        }
        if (response.status !== 206 && response.status !== 200) {
          throw new EngineError('PART_HTTP', `读取视频分片失败（HTTP ${response.status}）`);
        }
        const contentRange = response.headers.get('content-range') || '';
        const match = /bytes\s+\d+-\d+\/(\d+)/i.exec(contentRange);
        const total = match ? Number(match[1]) : null;
        const bytes = await readBodyBytes(response, resetTimeout);
        return { status: response.status, bytes, total: Number.isFinite(total) && total > 0 ? total : null };
      });
      if (result.status === 416) {
        if (start > 0) return result;
        throw new EngineError('PART_HTTP', '读取视频分片失败（HTTP 416）');
      }
      if (!result.bytes.byteLength) throw new EngineError('EMPTY_PART', '视频分片为空');
      return result;
    } catch (error) {
      if (error?.code === 'CANCELED' || signal?.aborted) throw error;
      lastError = error;
      if (attempt < maxAttempts - 1) await delay(350 * (attempt + 1), signal);
    }
  }
  throw lastError || new EngineError('PART_HTTP', '读取视频分片失败');
}

// Site plans usually expose one complete fMP4 track per Representation. Fetch
// it in bounded byte ranges when the CDN supports Range, and accept a spec-
// ignoring 200 response as a single progress-reset stream instead of aborting a
// large transfer at an arbitrary 30-second total deadline.
async function downloadSingleRepresentation(rep, targets, signal) {
  const urls = targets.filter((item) => normalizeHttpUrl(item));
  if (!urls.length) throw new EngineError('DASH_INVALID', 'DASH 表示缺少媒体地址');
  const parts = []; let offset = 0; let total = null;
  for (let index = 0; index < 100_000; index += 1) {
    const end = total !== null ? Math.min(total - 1, offset + SINGLE_RANGE_CHUNK_BYTES - 1) : offset + SINGLE_RANGE_CHUNK_BYTES - 1;
    const requestedBytes = end - offset + 1;
    const result = await fetchRangeChunkWithRetry(urls, offset, end, signal);
    if (result.status === 416) { if (offset > 0) break; throw new EngineError('PART_HTTP', '读取视频分片失败（HTTP 416）'); }
    if (result.status === 200) {
      // Server ignored Range: this is the complete body from offset zero.
      return { bytes: result.bytes, parts: null };
    }
    parts.push(result.bytes); offset += result.bytes.byteLength;
    if (result.total !== null) total = result.total;
    if (total !== null && offset >= total) break;
    if (total === null && result.bytes.byteLength < requestedBytes) break;
  }
  return { bytes: null, parts };
}

async function downloadRepresentation(rep, signal, onUnit) {
  const totalUnits = planRepresentationUnits(rep);
  let doneUnits = 0;
  const tick = () => { doneUnits += 1; onUnit(doneUnits, totalUnits); };
  if (rep.single) {
    const targets = Array.isArray(rep.urls) && rep.urls.length ? rep.urls : [rep.singleUrl];
    if (!targets.filter(Boolean).length) throw new EngineError('DASH_INVALID', 'DASH 表示缺少媒体地址');
    const { bytes, parts } = await downloadSingleRepresentation(rep, targets, signal);
    tick();
    return bytes ? new Blob([bytes], { type: rep.mimeType || 'video/mp4' }) : new Blob(parts, { type: rep.mimeType || 'video/mp4' });
  }
  const parts = new Array(totalUnits);
  let cursor = 0; let initIndex = 0;
  if (rep.init) {
    parts[0] = await fetchResourceWithRetry(rep.init.url, rep.init.range || null, signal);
    initIndex = 1; tick();
  }
  const segments = rep.segments; let next = 0;
  const worker = async () => {
    while (true) {
      if (signal?.aborted) throw new EngineError('CANCELED', '下载已取消');
      const index = next; next += 1;
      if (index >= segments.length) return;
      const segment = segments[index];
      const bytes = await fetchResourceWithRetry(segment.url, segment.range || null, signal);
      parts[initIndex + index] = bytes; cursor += 1; tick();
    }
  };
  const workerCount = Math.min(SEGMENT_CONCURRENCY, Math.max(1, segments.length));
  const results = await Promise.allSettled(Array.from({ length: workerCount }, () => worker()));
  const rejected = results.find((item) => item.status === 'rejected');
  if (rejected) throw rejected.reason;
  return new Blob(parts, { type: rep.mimeType || 'video/mp4' });
}

async function convertDash(spec, context) {
  const started = performance.now();
  logInfo('dash', 'convert start', { jobId: spec.id, request: spec.variantId || spec.preference || 'best', url: spec.plan ? '(inline plan)' : logSafeUrl(spec.url) });
  const { period } = spec.plan ? { period: planPeriod(spec.plan) } : await loadMpd(spec.url, context.signal);
  context.checkAbort();
  let videoRep = null; let audioRep = null;
  if (spec.variantId) {
    const options = period.video.map((rep) => dashVariant(period, rep));
    const selected = options.find((item) => item.id === String(spec.variantId)) || null;
    videoRep = selected ? period.video[options.indexOf(selected)] : null;
    if (!videoRep) throw new EngineError('VARIANT_GONE', '所选画质已不在清单中，请重新扫描后选择');
  } else {
    const options = period.video.map((rep) => dashVariant(period, rep));
    const preferred = pickDefaultVariant(options, spec.preference || 'best');
    videoRep = preferred ? period.video[options.indexOf(preferred)] : period.video[0];
  }
  if (!videoRep) throw new EngineError('DASH_NO_VIDEO', 'DASH 清单中没有可保存的视频轨道');
  audioRep = pickBestAudio(period.audio);
  logInfo('dash', 'tracks selected', { jobId: spec.id, video: { id: dashVariant(period, videoRep).id, width: videoRep.width, height: videoRep.height, codecs: videoRep.codecs, bandwidth: videoRep.bandwidth }, audio: audioRep ? { codecs: audioRep.codecs, bandwidth: audioRep.bandwidth } : null, durationSec: Number.isFinite(period.duration) ? Math.round(period.duration * 10) / 10 : null, ms: Math.round(performance.now() - started) });
  const videoUnits = planRepresentationUnits(videoRep); const audioUnits = audioRep ? planRepresentationUnits(audioRep) : 0;
  const totalUnits = videoUnits + audioUnits;
  const contributions = { video: 0, audio: 0 };
  const reportDownload = () => {
    const progress = totalUnits ? (contributions.video + contributions.audio) / totalUnits : 0;
    context.reportProgress(0.02 + Math.min(1, progress) * 0.58, 'downloading');
  };
  context.reportProgress(0.02, 'downloading');
  const tasks = [downloadRepresentation(videoRep, context.signal, (done, total) => {
    contributions.video = (done / total) * videoUnits; reportDownload();
  })];
  if (audioRep) tasks.push(downloadRepresentation(audioRep, context.signal, (done, total) => {
    contributions.audio = (done / total) * audioUnits; reportDownload();
  }));
  // Fail fast if any track is canceled while its sibling is still fetching.
  const onAbort = () => { /* fetch signals reject each pending request */ };
  context.signal.addEventListener('abort', onAbort, { once: true });
  let videoBlob = null; let audioBlob = null;
  try {
    const [videoResult, audioResult] = await Promise.all(tasks);
    videoBlob = videoResult; audioBlob = audioResult || null;
  } finally { context.signal.removeEventListener('abort', onAbort); }
  context.checkAbort();
  logInfo('dash', 'tracks downloaded', { jobId: spec.id, videoBytes: videoBlob?.size || 0, audioBytes: audioBlob?.size || 0, elapsedMs: Math.round(performance.now() - started) });
  context.reportProgress(0.62, 'processing');
  const videoInput = new Input({ source: new BlobSource(videoBlob), formats: ALL_FORMATS });
  let audioInput = audioBlob ? new Input({ source: new BlobSource(audioBlob), formats: ALL_FORMATS }) : null;
  let vConv = null; let aConv = null;
  context.onCancel(async () => { try { await vConv?.cancel(); } catch { /* noop */ } try { await aConv?.cancel(); } catch { /* noop */ } try { videoInput.dispose(); } catch { /* noop */ } try { audioInput?.dispose(); } catch { /* noop */ } });
  try {
    const videoTracks = await videoInput.getVideoTracks();
    if (!videoTracks.length) throw new EngineError('DASH_NO_VIDEO', '下载到的 DASH 视频轨为空');
    const videoTrack = videoTracks[0];
    const embeddedAudioTracks = await videoInput.getAudioTracks();
    let audioTrackNumber = null;
    if (audioInput) {
      const audioTracks = await audioInput.getAudioTracks();
      if (!audioTracks.length) throw new EngineError('DASH_NO_AUDIO', '下载到的 DASH 音频轨为空');
      audioTrackNumber = audioTracks[0].number;
    } else if (embeddedAudioTracks.length) {
      audioTrackNumber = embeddedAudioTracks[0].number;
    }
    const [videoDuration, audioDuration] = await Promise.all([
      videoTrack.getDurationFromMetadata().catch(() => null),
      audioInput ? audioInput.getAudioTracks().then((tracks) => tracks[0]?.getDurationFromMetadata().catch(() => null)) : Promise.resolve(null),
    ]);
    const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
    const shared = { input: videoInput, output, composable: true, showWarnings: false };
    vConv = await Conversion.init({
      ...shared,
      video: async (track) => track.id === videoTrack.id ? {} : { discard: true },
      audio: async (track) => !audioInput && audioTrackNumber !== null && track.number === audioTrackNumber ? {} : { discard: true },
    });
    if (audioInput) {
      aConv = await Conversion.init({
        input: audioInput, output, composable: true, showWarnings: false,
        video: { discard: true },
        audio: async (track) => track.number === audioTrackNumber ? {} : { discard: true },
      });
    }
    if (!vConv.isValid || !vConv.utilizedTracks.some((track) => track.id === videoTrack.id)) {
      throw new EngineError('UNSUPPORTED_FORMAT', '当前浏览器无法将这种 DASH 视频编码合并为 MP4');
    }
    if (aConv && (!aConv.isValid || !aConv.utilizedTracks.length)) {
      throw new EngineError('UNSUPPORTED_FORMAT', '当前浏览器无法将这种 DASH 音频编码合并为 MP4');
    }
    logInfo('dash', 'conversion ready', { jobId: spec.id, videoUtilized: vConv.utilizedTracks.length, audioUtilized: aConv?.utilizedTracks.length || 0, elapsedMs: Math.round(performance.now() - started) });
    let vProgress = 0; let aProgress = 0;
    let loggedStep = 0;
    const updateMux = () => {
      let combined;
      if (aConv) {
        const vWeight = Number.isFinite(videoDuration) && videoDuration > 0 ? videoDuration : 1;
        const aWeight = Number.isFinite(audioDuration) && audioDuration > 0 ? audioDuration : 1;
        combined = (vProgress * vWeight + aProgress * aWeight) / (vWeight + aWeight);
      } else combined = vProgress;
      context.reportProgress(0.64 + Math.max(0, Math.min(1, combined)) * 0.33, 'processing');
      const step = Math.floor(combined * 4);
      if (step > loggedStep || (combined >= 0.995 && loggedStep < 4)) {
        loggedStep = Math.max(step, 1);
        logInfo('dash', 'mux progress', { jobId: spec.id, percent: Math.round(combined * 1000) / 10, elapsedMs: Math.round(performance.now() - started) });
      }
    };
    vConv.onProgress = (progress) => { vProgress = progress; updateMux(); };
    if (aConv) aConv.onProgress = (progress) => { aProgress = progress; updateMux(); };
    await output.start();
    await Promise.all([vConv.execute(), ...(aConv ? [aConv.execute()] : [])]);
    await output.finalize();
    context.checkAbort();
    if (!output.target.buffer || output.target.buffer.byteLength === 0) throw new EngineError('EMPTY_OUTPUT', '合并后的文件为空');
    context.reportProgress(0.98, 'processing');
    logInfo('dash', 'convert done', { jobId: spec.id, bytes: output.target.buffer.byteLength, elapsedMs: Math.round(performance.now() - started) });
    return {
      bytes: output.target.buffer, mimeType: 'video/mp4', duration: Number.isFinite(videoDuration) ? videoDuration : (Number.isFinite(period.duration) ? period.duration : null),
      quality: { id: dashVariant(period, videoRep).id, width: videoRep.width, height: videoRep.height, bandwidth: (Number(videoRep.bandwidth) || 0) + (Number(audioRep?.bandwidth) || 0) },
    };
  } catch (error) {
    logError('dash', 'convert failed', { jobId: spec.id, code: error?.code || 'CONVERT_FAILED', error: String(error?.message || error).slice(0, 200), elapsedMs: Math.round(performance.now() - started) });
    throw error;
  } finally {
    try { videoInput.dispose(); } catch { /* noop */ }
    try { audioInput?.dispose(); } catch { /* noop */ }
  }
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new EngineError('CANCELED', '下载已取消')); return; }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(timer); reject(new EngineError('CANCELED', '下载已取消')); };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function publicError(error) {
  const code = error?.code || 'ENGINE_ERROR';
  const raw = String(error?.message || error || '');
  if (code === 'CANCELED') return { code, message: '下载已取消' };
  const messages = {
    LIVE_UNSUPPORTED: '这是直播流。当前版本只保存点播或回放。',
    DASH_MULTI_PERIOD: '这份 DASH 清单包含多个 Period（广告或拼接片段），当前版本暂不支持。',
    DASH_INVALID: 'DASH 清单格式无法解析。',
    HLS_NO_VIDEO: 'HLS 清单中没有可保存的视频轨道。',
    DASH_NO_VIDEO: 'DASH 清单中没有可保存的视频轨道。',
    DASH_NO_AUDIO: 'DASH 音频轨无法读取。',
    VARIANT_GONE: '所选画质已不在清单中，请重新扫描后选择。',
    MANIFEST_HTTP: '读取视频清单失败，链接可能已过期或站点限制了访问。',
    PART_HTTP: '读取视频分片失败，链接可能已过期或站点限制了访问。',
    NETWORK_ERROR: '读取视频数据失败，请检查网络后重新播放页面再试。',
    UNSUPPORTED_FORMAT: '当前浏览器无法合并这种视频/音频编码。',
    EMPTY_OUTPUT: '合并后的文件为空，下载已停止。',
    EMPTY_PART: '视频分片为空，下载已停止。',
    INVALID_URL: '视频链接无效。',
  };
  if (messages[code]) return { code, message: messages[code] };
  const lower = raw.toLowerCase();
  if (/encrypt|widevine|fairplay|playready|drm|license|decrypt|\baes\b|key id|resolvekeyid/.test(lower)) {
    return { code: 'DRM_PROTECTED', message: '此视频受加密或 DRM 保护，无法在本机保存。' };
  }
  if (/live/.test(lower)) return { code: 'LIVE_UNSUPPORTED', message: '这是直播流。当前版本只保存点播或回放。' };
  if (/failed to fetch|networkerror|load failed|timed? ?out|network/.test(lower)) return { code: 'NETWORK_ERROR', message: '读取视频数据失败，请检查网络后重试。' };
  if (/codec|no track|invalid track|unsupported|discarded|conversion|format/.test(lower)) return { code: 'UNSUPPORTED_FORMAT', message: '当前浏览器无法合并这种视频/音频编码。' };
  return { code: 'ENGINE_ERROR', message: `本地处理失败：${raw.slice(0, 110) || '未知错误'}` };
}
