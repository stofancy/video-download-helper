import { MEDIA_KIND } from '../shared/constants.js';
import { normalizeHttpUrl } from '../shared/media.js';

const PROVIDER_FETCH_TIMEOUT_MS = 8_000;
export const BILIBILI_REFERER = 'https://www.bilibili.com/';
const BILIBILI_REFERER_HOSTS = new Set();
const BILIBILI_RULE_IDS = new Set();
let nextRefererRuleId = 1;
let refererRulesReady = null;

class ProviderError extends Error {
  constructor(code, message) { super(message || code); this.name = 'ProviderError'; this.code = code; }
}

async function fetchText(url, { signal, timeoutMs = PROVIDER_FETCH_TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
  const abortOuter = () => controller.abort();
  signal?.addEventListener('abort', abortOuter, { once: true });
  try {
    const response = await fetch(url, { credentials: 'include', cache: 'no-store', signal: controller.signal });
    const text = await response.text();
    return { response, text };
  } catch (error) {
    if (signal?.aborted) throw new ProviderError('CANCELED', '已取消');
    if (timedOut) throw new ProviderError('SITE_TIMEOUT', '读取站点播放信息超时，请检查网络后重试。');
    throw new ProviderError('SITE_NETWORK', '读取站点播放信息失败，请检查网络后重试。');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abortOuter);
  }
}

async function fetchBilibiliJson(url, options) {
  const { response, text } = await fetchText(url, options);
  if (!response.ok) throw new ProviderError('SITE_HTTP', `Bilibili 接口返回 HTTP ${response.status}，请稍后重试。`);
  let payload;
  try { payload = JSON.parse(text); } catch { throw new ProviderError('SITE_BAD_RESPONSE', 'Bilibili 返回了无法识别的播放信息。'); }
  if (Number(payload?.code) !== 0) {
    const code = Number(payload?.code);
    const detail = String(payload?.message || '').slice(0, 80);
    if (code === -101) throw new ProviderError('SITE_LOGIN_REQUIRED', 'Bilibili 要求登录后才能读取这个视频；当前会话未返回可保存的播放信息。');
    if (code === -352) throw new ProviderError('SITE_BOT_CHECK', 'Bilibili 暂时要求浏览器验证（风控），请先在原页面正常播放后再试。');
    if (code === -404 || code === 62002 || code === 62004 || code === 62012) throw new ProviderError('SITE_NOT_AVAILABLE', 'Bilibili 无法读取这个视频（可能已删除、不可见或受地区限制）。');
    throw new ProviderError('SITE_API_ERROR', `Bilibili 接口返回错误${detail ? `：${detail}` : `（代码 ${code}）`}。`);
  }
  return payload.data;
}

export function parseBilibiliVideoUrl(pageUrl) {
  let url; try { url = new URL(pageUrl); } catch { return null; }
  if (!/(^|\.)bilibili\.com$/i.test(url.hostname)) return null;
  const match = /^\/video\/(BV[0-9A-Za-z]{6,}|av\d+)(?:\/|$)/i.exec(url.pathname);
  if (!match) return null;
  const rawId = match[1];
  const idKey = /^BV/i.test(rawId) ? 'bvid' : 'aid';
  const idValue = idKey === 'bvid' ? rawId : rawId.slice(2);
  const requestedPage = Number.parseInt(url.searchParams.get('p') || '1', 10);
  return { idKey, idValue, page: Number.isFinite(requestedPage) && requestedPage > 0 ? requestedPage : 1 };
}

export function parseYouTubeVideoId(pageUrl) {
  let url; try { url = new URL(pageUrl); } catch { return null; }
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  let id = '';
  if (host === 'youtu.be') {
    id = url.pathname.split('/').filter(Boolean)[0] || '';
  } else if (/(^|\.)(youtube\.com|youtube-nocookie\.com)$/.test(host)) {
    if (url.pathname === '/watch') id = url.searchParams.get('v') || '';
    else {
      const match = /^\/(shorts|embed|live|v)\/([A-Za-z0-9_-]+)/.exec(url.pathname);
      if (match) id = match[2];
    }
  }
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(id)) return null;
  return { videoId: id, canonical: `https://www.youtube.com/watch?v=${id}` };
}

// Cache/notice identity for a supported site video, independent of incidental
// page query parameters or trailing slashes. Both a tab URL and a canonical
// provider URL resolve to the same key.
export function providerPageKey(pageUrl) {
  const bili = parseBilibiliVideoUrl(pageUrl);
  if (bili) return `bilibili:${bili.idKey}:${bili.idValue}:${bili.page}`;
  const youtube = parseYouTubeVideoId(pageUrl);
  if (youtube) return `youtube:${youtube.videoId}`;
  return '';
}

export function detectProvider(pageUrl) {
  if (parseBilibiliVideoUrl(pageUrl)) return 'bilibili';
  if (parseYouTubeVideoId(pageUrl)) return 'youtube';
  try {
    const url = new URL(pageUrl);
    if (/(^|\.)bilibili\.com$/i.test(url.hostname) && /^\/(bangumi\/play|cheese\/play)\//.test(url.pathname)) return 'bilibili-restricted';
  } catch { /* not a provider page */ }
  return null;
}

function isUsableHttpUrl(value) {
  try { const url = new URL(value); return url.protocol === 'http:' || url.protocol === 'https:'; } catch { return false; }
}

function cleanTitle(value, fallback) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 240) || fallback;
}

function normalizePoster(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  const absolute = raw.startsWith('//') ? `https:${raw}` : raw.replace(/^http:\/\//i, 'https://');
  return normalizeHttpUrl(absolute) || '';
}

function bilibiliMirrorRank(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (/(^|\.)bilivideo\.com$/.test(host) && !/^mcdn\./.test(host)) return 2;
    if (/(^|\.)bilivideo\.(com|cn)$/.test(host)) return 1;
    return 0;
  } catch { return 0; }
}

function collectBilibiliUrls(raw) {
  const candidates = [raw?.baseUrl, ...(Array.isArray(raw?.backupUrl) ? raw.backupUrl : []), raw?.base_url];
  const seen = new Set(); const urls = [];
  for (const candidate of candidates) {
    const normalized = normalizeHttpUrl(candidate);
    if (normalized && !seen.has(normalized)) { seen.add(normalized); urls.push(normalized); }
  }
  // Some PCDN edge hosts stall in Chrome; official bilivideo mirrors are tried first.
  return urls.sort((a, b) => bilibiliMirrorRank(b) - bilibiliMirrorRank(a));
}

function isH264(codecs, codecid) { return /^avc1/i.test(String(codecs || '')) || Number(codecid) === 7; }

// A plan's array order follows whatever order the upstream API happened to use.
// Persisted selections therefore use this stable, human-readable identity instead
// of an array index: re-resolving after a retry/refresh must find the same track
// or refuse the selections, never silently bind the old label to another quality.
function codecFamily(codecs, codecid) {
  const text = String(codecs || '').toLowerCase();
  if (isH264(codecs, codecid)) return 'avc';
  if (/^hev|^hvc/.test(text)) return 'hevc';
  if (/^av01/.test(text)) return 'av1';
  if (/^vp0?9/.test(text)) return 'vp9';
  if (text) return text.split('.')[0].replace(/[^a-z0-9_-]/g, '').slice(0, 16) || 'other';
  return `codecid${Number(codecid) || 0}`;
}

export function bilibiliTrackKey(raw, width, height) {
  const qualityId = String(raw?.id ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24) || 'q';
  return `bili:${qualityId}:${width}x${height}:${codecFamily(raw?.codecs, raw?.codecid)}`;
}

export function youtubeTrackKey(field, height, parsed) {
  const itag = String(field?.itag ?? '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 24);
  if (itag) return `yt:${itag}`;
  const label = String(field?.qualityLabel || '').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 16);
  return `yt:${height}:${codecFamily(parsed?.codecs, null)}${label ? `:${label}` : ''}`;
}

export function buildBilibiliPlan(play, fallbackDuration = null) {
  const dash = play?.dash;
  if (!dash || !Array.isArray(dash.video) || !dash.video.length) {
    throw new ProviderError('SITE_NO_DASH', 'Bilibili 没有返回可保存的 DASH 流（可能是旧格式、试看或受保护内容）。');
  }
  const groups = new Map();
  for (const raw of dash.video) {
    const urls = collectBilibiliUrls(raw);
    const width = Number(raw?.width) || 0; const height = Number(raw?.height) || 0;
    if (!urls.length || (!width && !height)) continue;
    const item = {
      raw, urls, width, height,
      codecs: String(raw.codecs || ''),
      rank: isH264(raw.codecs, raw.codecid) ? 0 : 1,
      trackKey: bilibiliTrackKey(raw, width, height),
    };
    const key = `${raw.id ?? ''}:${width}x${height}`;
    const previous = groups.get(key);
    const better = !previous || item.rank < previous.rank
      || (item.rank === previous.rank && (Number(raw.bandwidth) || 0) > (Number(previous.raw.bandwidth) || 0));
    if (better) groups.set(key, item);
  }
  const video = [...groups.values()].map((item) => ({
    single: true, singleUrl: item.urls[0], urls: item.urls,
    trackKey: item.trackKey,
    width: item.width, height: item.height,
    bandwidth: Number(item.raw.bandwidth) || 0,
    codecs: item.codecs, mimeType: 'video/mp4',
    frameRate: Number(item.raw.frameRate) || null,
  }));
  if (!video.length) throw new ProviderError('SITE_NO_VIDEO', 'Bilibili 返回的视频轨道缺少可用地址。');

  const audioCandidates = [];
  for (const raw of Array.isArray(dash.audio) ? dash.audio : []) {
    const urls = collectBilibiliUrls(raw);
    if (!urls.length) continue;
    audioCandidates.push({
      urls, bandwidth: Number(raw.bandwidth) || 0, codecs: String(raw.codecs || ''),
      aac: /^mp4a/i.test(String(raw.codecs || '')) ? 0 : 1,
      mimeType: String(raw.mimeType || 'audio/mp4'),
    });
  }
  if (!audioCandidates.length) throw new ProviderError('SITE_NO_AUDIO', 'Bilibili 返回的播放信息里没有可合并的音频轨道。');
  audioCandidates.sort((a, b) => a.aac - b.aac || b.bandwidth - a.bandwidth);
  const bestAudio = audioCandidates[0];
  const audio = [{
    single: true, singleUrl: bestAudio.urls[0], urls: bestAudio.urls,
    bandwidth: bestAudio.bandwidth, codecs: bestAudio.codecs, mimeType: bestAudio.mimeType,
  }];
  const durationMs = Number(play?.timelength);
  const duration = Number.isFinite(durationMs) && durationMs > 0 ? durationMs / 1000 : (Number(fallbackDuration) > 0 ? Number(fallbackDuration) : null);
  return { provider: 'bilibili', duration, video, audio };
}

export async function resolveBilibili(pageUrl, { signal } = {}) {
  const parsed = parseBilibiliVideoUrl(pageUrl);
  if (!parsed) throw new ProviderError('SITE_UNSUPPORTED_URL', '无法识别这个 Bilibili 视频地址。');
  const viewUrl = `https://api.bilibili.com/x/web-interface/view?${parsed.idKey}=${encodeURIComponent(parsed.idValue)}`;
  const view = await fetchBilibiliJson(viewUrl, { signal });
  const pages = Array.isArray(view?.pages) && view.pages.length ? view.pages : [];
  const page = pages[parsed.page - 1];
  if (pages.length && !page) throw new ProviderError('SITE_INVALID_PAGE', `这个 Bilibili 视频没有第 ${parsed.page} 个分 P。`);
  const cid = page?.cid || view?.cid;
  if (!cid) throw new ProviderError('SITE_NO_CID', 'Bilibili 没有返回这个视频的分集信息（cid）。');
  const bvid = view?.bvid || (parsed.idKey === 'bvid' ? parsed.idValue : '');
  const playParams = new URLSearchParams();
  if (bvid) playParams.set('bvid', bvid); else playParams.set('aid', parsed.idValue);
  playParams.set('cid', String(cid)); playParams.set('fnval', '4048'); playParams.set('fnver', '0');
  playParams.set('fourk', '1'); playParams.set('qn', '127');
  const playUrl = `https://api.bilibili.com/x/player/playurl?${playParams.toString()}`;
  const play = await fetchBilibiliJson(playUrl, { signal });
  if (Number(play?.is_preview) === 1 || play?.is_drm === true || Number(play?.is_drm) === 1) {
    throw new ProviderError('SITE_RESTRICTED', 'Bilibili 只返回了试看片段或受 DRM 保护的内容；扩展不会把试看片段当作正片保存，也未创建候选或任务。');
  }
  const plan = buildBilibiliPlan(play, view?.duration);
  const expectedDuration = Number(page?.duration) || Number(view?.duration) || 0;
  const plannedDuration = Number(plan.duration) || 0;
  if (expectedDuration > 0 && plannedDuration > 0 && plannedDuration + 2 < expectedDuration) {
    throw new ProviderError('SITE_RESTRICTED', 'Bilibili 只返回了短于正片的试看内容；扩展不会把试看片段当作正片保存，也未创建候选或任务。');
  }
  const titleBase = cleanTitle(view?.title, 'Bilibili 视频');
  const title = pages.length > 1 && page?.part ? `${titleBase} · ${cleanTitle(page.part, '')}`.slice(0, 240) : titleBase;
  const canonical = `https://www.bilibili.com/video/${bvid || (parsed.idKey === 'aid' ? `av${parsed.idValue}` : parsed.idValue)}${pages.length > 1 ? `?p=${parsed.page}` : ''}`;
  const topVideo = [...plan.video].sort((a, b) => b.height - a.height)[0];
  const candidate = {
    url: canonical, kind: MEDIA_KIND.DASH, source: 'site', provider: 'bilibili',
    title, poster: normalizePoster(view?.pic), duration: plan.duration,
    width: topVideo?.width || Number(view?.dimension?.width) || null,
    height: topVideo?.height || Number(view?.dimension?.height) || null,
    mimeType: '', size: null, fileName: '', isCurrent: false, pageUrl: canonical,
  };
  return { ok: true, provider: 'bilibili', candidate, plan, mediaUrl: canonical };
}

async function ensureRefererRulesReady() {
  if (refererRulesReady) return refererRulesReady;
  refererRulesReady = (async () => {
    if (!globalThis.chrome?.declarativeNetRequest?.getSessionRules) return;
    try {
      const existing = await chrome.declarativeNetRequest.getSessionRules();
      for (const rule of existing) {
        if (Number(rule?.id) >= nextRefererRuleId) nextRefererRuleId = Number(rule.id) + 1;
        const domains = rule?.condition?.requestDomains;
        const headers = rule?.action?.requestHeaders || [];
        if (rule?.action?.type === 'modifyHeaders' && Array.isArray(domains) && domains.length === 1
          && headers.some((item) => item.header === 'Referer' && item.value === BILIBILI_REFERER)) {
          BILIBILI_REFERER_HOSTS.add(String(domains[0]).toLowerCase());
          BILIBILI_RULE_IDS.add(Number(rule.id));
        }
      }
    } catch { /* rules can still be attempted below */ }
  })();
  return refererRulesReady;
}

function hostsFromBilibiliPlan(plan) {
  const hosts = new Set();
  for (const rep of [...(plan?.video || []), ...(plan?.audio || [])]) {
    for (const value of Array.isArray(rep?.urls) && rep.urls.length ? rep.urls : [rep?.singleUrl]) {
      try {
        const host = new URL(value).hostname.toLowerCase();
        if (host && !/^[0-9.]+$/.test(host) && !host.includes(':')) hosts.add(host);
      } catch { /* skip malformed */ }
    }
  }
  return [...hosts];
}

// Bilibili's CDN checks Referer. A session-scoped declarativeNetRequest rule
// adds the site's own Referer only for extension fetches to hosts returned by
// the public playurl API. `tabIds: [TAB_ID_NONE]` is essential: it matches only
// requests that do not originate from a tab, so page/tab traffic is untouched.
function refererRule(host, id) {
  return {
    id, priority: 1,
    action: { type: 'modifyHeaders', requestHeaders: [{ header: 'Referer', operation: 'set', value: BILIBILI_REFERER }] },
    condition: {
      requestDomains: [host], tabIds: [chrome.tabs.TAB_ID_NONE], resourceTypes: ['xmlhttprequest'],
    },
  };
}

export async function installBilibiliRefererRules(plan) {
  if (!globalThis.chrome?.declarativeNetRequest?.updateSessionRules) return 0;
  await ensureRefererRulesReady();
  const hosts = hostsFromBilibiliPlan(plan).filter((host) => !BILIBILI_REFERER_HOSTS.has(host));
  if (!hosts.length) return 0;
  const rules = hosts.map((host) => refererRule(host, nextRefererRuleId++));
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ addRules: rules });
    for (const host of hosts) BILIBILI_REFERER_HOSTS.add(host);
    for (const rule of rules) BILIBILI_RULE_IDS.add(rule.id);
    return hosts.length;
  } catch {
    // Retry once with IDs moved past any concurrently-added session rules.
    try {
      const existing = await chrome.declarativeNetRequest.getSessionRules();
      nextRefererRuleId = existing.reduce((max, rule) => Math.max(max, Number(rule?.id) || 0), 0) + 1;
      const retryRules = hosts.map((host) => refererRule(host, nextRefererRuleId++));
      await chrome.declarativeNetRequest.updateSessionRules({ addRules: retryRules });
      for (const host of hosts) BILIBILI_REFERER_HOSTS.add(host);
      for (const rule of retryRules) BILIBILI_RULE_IDS.add(rule.id);
      return hosts.length;
    } catch { return 0; }
  }
}

export async function clearBilibiliRefererRules() {
  await ensureRefererRulesReady();
  const ruleIds = [...BILIBILI_RULE_IDS];
  if (ruleIds.length && globalThis.chrome?.declarativeNetRequest?.updateSessionRules) {
    try { await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: ruleIds }); }
    catch { return; }
  }
  BILIBILI_RULE_IDS.clear();
  BILIBILI_REFERER_HOSTS.clear();
}

function readBalancedObject(text, start) {
  if (text[start] !== '{') return null;
  let depth = 0; let inString = false; let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; continue; }
    if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return null;
}

export function extractPlayerResponse(html) {
  const source = String(html || '');
  for (const marker of ['ytInitialPlayerResponse =', 'ytInitialPlayerResponse=']) {
    let from = 0;
    while (from < source.length) {
      const found = source.indexOf(marker, from);
      if (found < 0) break;
      let cursor = found + marker.length;
      while (cursor < source.length && /\s/.test(source[cursor])) cursor += 1;
      if (source[cursor] === '{') {
        const jsonText = readBalancedObject(source, cursor);
        if (jsonText) {
          try { return JSON.parse(jsonText); } catch { /* try the next marker occurrence */ }
        }
      }
      from = found + marker.length;
    }
  }
  return null;
}

function parseMimeType(value) {
  const raw = String(value || '');
  const base = raw.split(';')[0].trim().toLowerCase();
  const codecs = /codecs\s*=\s*"?([^";]+)"?/i.exec(raw)?.[1]?.trim() || '';
  return { base, codecs };
}

function youtubeCodecRank(field) {
  const { base, codecs } = parseMimeType(field?.mimeType);
  const codec = codecs.toLowerCase();
  const container = base.includes('mp4') ? 0 : 1;
  const videoRank = /^avc1/.test(codec) ? 0 : /^av01/.test(codec) ? 1 : /^vp0?9/.test(codec) ? 2 : 3;
  return videoRank * 2 + container;
}

function youtubeAudioRank(field) {
  const { base, codecs } = parseMimeType(field?.mimeType);
  const aac = /^mp4a/i.test(codecs) && base === 'audio/mp4' ? 0 : base === 'audio/mp4' ? 1 : 2;
  return aac;
}

export function buildYoutubePlan(playerResponse) {
  const streaming = playerResponse?.streamingData;
  if (!streaming || typeof streaming !== 'object') throw new ProviderError('SITE_NO_STREAM', 'YouTube 页面没有返回可用的播放信息。');
  const details = playerResponse?.videoDetails || {};
  const detailsDuration = Number(details.lengthSeconds) > 0 ? Number(details.lengthSeconds) : null;
  const adaptive = Array.isArray(streaming.adaptiveFormats) ? streaming.adaptiveFormats : [];
  const progressive = Array.isArray(streaming.formats) ? streaming.formats : [];
  const all = [...adaptive, ...progressive];
  const usable = (field) => field && typeof field.url === 'string' && isUsableHttpUrl(field.url) && !field.signatureCipher && !field.cipher;

  const directVideos = adaptive.filter((field) => usable(field) && parseMimeType(field.mimeType).base.startsWith('video/'));
  const directAudios = adaptive.filter((field) => usable(field) && parseMimeType(field.mimeType).base.startsWith('audio/'));
  const adaptiveVideos = adaptive.filter((field) => parseMimeType(field?.mimeType).base.startsWith('video/'));
  const adaptiveAudios = adaptive.filter((field) => parseMimeType(field?.mimeType).base.startsWith('audio/'));
  // A mixed response can expose only some adaptive formats directly. Keep the
  // complete flag so the resolver can fall back to HLS when it may contain the
  // missing high-resolution tracks, instead of silently reporting a subset.
  const adaptiveComplete = adaptiveVideos.length > 0 && directVideos.length === adaptiveVideos.length
    && directAudios.length === adaptiveAudios.length;

  const makeVideoGroups = (list) => {
    const groups = new Map();
    for (const field of list) {
      const parsed = parseMimeType(field?.mimeType); const url = normalizeHttpUrl(field.url);
      const height = Number(field.height) || Number(/^(\d+)p/.exec(String(field.qualityLabel || ''))?.[1]) || 0;
      const width = Number(field.width) || 0;
      if (!url || !height) continue;
      const rawCodecs = parsed.codecs.split(',').map((part) => part.trim()).filter(Boolean);
      const item = {
        field, url, width, height, codecs: rawCodecs[0] || parsed.codecs, audioCodec: rawCodecs.length > 1 ? rawCodecs.slice(1).join(' + ') : '',
        bandwidth: Number(field.bitrate || field.averageBitrate) || 0,
        rank: youtubeCodecRank(field),
        durationSeconds: Number(field.approxDurationMs) > 0 ? Number(field.approxDurationMs) / 1000 : null,
        trackKey: youtubeTrackKey(field, height, parsed),
      };
      const key = `${height}:${field.qualityLabel || ''}`;
      const previous = groups.get(key);
      if (!previous || item.rank < previous.rank || (item.rank === previous.rank && item.bandwidth > previous.bandwidth)) groups.set(key, item);
    }
    return [...groups.values()].map((item) => ({
      single: true, singleUrl: item.url, urls: [item.url],
      trackKey: item.trackKey,
      width: item.width, height: item.height, bandwidth: item.bandwidth,
      codecs: item.codecs, audioCodec: item.audioCodec, mimeType: parseMimeType(item.field.mimeType).base || 'video/mp4',
      frameRate: Number(item.field.fps) || null, durationSeconds: item.durationSeconds,
    }));
  };

  const durationOf = (field) => {
    const ms = Number(field?.approxDurationMs);
    return Number.isFinite(ms) && ms > 0 ? ms / 1000 : null;
  };

  let video = makeVideoGroups(directVideos);
  let audio = [];
  let duration = detailsDuration;
  let mode = '';
  if (video.length && directAudios.length) {
    const usableAudios = directAudios.map((field) => ({ field, url: normalizeHttpUrl(field.url), ...parseMimeType(field.mimeType), bandwidth: Number(field.bitrate || field.averageBitrate) || 0, rank: youtubeAudioRank(field) }))
      .filter((item) => item.url);
    usableAudios.sort((a, b) => a.rank - b.rank || b.bandwidth - a.bandwidth);
    const best = usableAudios[0];
    if (!best) throw new ProviderError('SITE_NO_AUDIO', 'YouTube 返回的音频轨道缺少可用地址。');
    audio = [{
      single: true, singleUrl: best.url, urls: [best.url],
      bandwidth: best.bandwidth, codecs: best.codecs, mimeType: best.base || 'audio/mp4',
    }];
    duration = Math.max(...video.map((rep) => rep.durationSeconds || 0), duration || 0, durationOf(best.field) || 0) || null;
    mode = 'adaptive';
  } else {
    const directProgressive = progressive.filter((field) => usable(field) && parseMimeType(field.mimeType).base.startsWith('video/'));
    video = makeVideoGroups(directProgressive);
    if (video.length) {
      duration = Math.max(...video.map((rep) => rep.durationSeconds || 0), duration || 0) || null;
      mode = 'progressive';
    }
  }
  if (video.length) {
    return { provider: 'youtube', duration, video, audio, mode, complete: mode === 'adaptive' ? adaptiveComplete : true };
  }

  // SABR is the truthful reason for the common modern web response: adaptive
  // entries exist but carry neither a direct URL nor a signatureCipher, while
  // a low-resolution progressive format may still advertise a cipher. Report
  // SABR first instead of mislabelling the whole response as signature-only.
  const hasServerAbr = Boolean(streaming.serverAbrStreamingUrl)
    || adaptive.some((field) => field && !usable(field) && !field.signatureCipher && !field.cipher);
  if (hasServerAbr) {
    throw new ProviderError('SITE_SABR_ONLY', 'YouTube 当前会话只提供 SABR 分片流，没有可直接保存的标准 HLS/自适应地址；当前版本尚未实现 SABR 客户端，未创建下载任务。');
  }
  const hasCipherOnly = all.some((field) => field && (field.signatureCipher || field.cipher) && !usable(field));
  if (hasCipherOnly) {
    throw new ProviderError('SITE_SIGNATURE_REQUIRED', 'YouTube 当前只提供需要签名解密的媒体地址；当前版本尚未实现签名求解，无法保存这个视频。');
  }
  if (adaptive.length) {
    throw new ProviderError('SITE_SABR_ONLY', 'YouTube 当前会话只提供 SABR 分片流，没有可直接保存的标准 HLS/自适应地址；当前版本尚未实现 SABR 客户端，未创建下载任务。');
  }
  throw new ProviderError('SITE_NO_STREAM', 'YouTube 页面没有提供可保存的媒体流。');
}

async function resolveYouTube(pageUrl, { signal, allowRemote = false } = {}) {
  const parsed = parseYouTubeVideoId(pageUrl);
  if (!parsed) throw new ProviderError('SITE_UNSUPPORTED_URL', '无法识别这个 YouTube 视频地址。');
  const { response, text: html } = await fetchText(parsed.canonical, { signal });
  if (!response.ok) throw new ProviderError('SITE_HTTP', `YouTube 页面返回 HTTP ${response.status}，请稍后重试。`);
  const player = extractPlayerResponse(html);
  if (allowRemote) {
    // MeTube runs yt-dlp + ffmpeg in the local Docker container, so it can
    // handle SABR/signature-only/cookie-required pages without this extension
    // resolving any media URLs itself. Metadata may be absent on bot-check
    // HTML; the DOM snapshot supplies title/poster/duration in that case.
    const details = player?.videoDetails || {};
    const thumbnails = Array.isArray(details.thumbnail?.thumbnails) ? details.thumbnail.thumbnails : [];
    const candidate = {
      url: parsed.canonical, kind: MEDIA_KIND.DASH, source: 'site', provider: 'youtube', backend: 'meetube',
      title: cleanTitle(details.title, 'YouTube 视频'),
      poster: normalizePoster(thumbnails.length ? thumbnails[thumbnails.length - 1]?.url : ''),
      duration: Number(details.lengthSeconds) > 0 ? Number(details.lengthSeconds) : null,
      width: null, height: null, mimeType: '', size: null, fileName: '', isCurrent: false, pageUrl: parsed.canonical,
    };
    return { ok: true, provider: 'youtube', candidate, plan: null, mediaUrl: parsed.canonical, backend: 'meetube' };
  }
  if (!player) {
    if (/confirm you.re not a bot|not a robot|unusual traffic|captcha/i.test(html)) {
      throw new ProviderError('SITE_BOT_CHECK', 'YouTube 当前要求完成“确认不是机器人”验证；请先在原页面正常播放或完成验证后重试。');
    }
    throw new ProviderError('SITE_PLAYER_UNREADABLE', '无法从 YouTube 页面读取播放信息（可能需要验证、登录，或页面结构已变化）。');
  }
  const playability = player.playabilityStatus || {};
  const status = String(playability.status || '');
  if (status !== 'OK') {
    const reason = String(playability.reason || '').slice(0, 140);
    if (status === 'LOGIN_REQUIRED' && /bot|sign in to confirm/i.test(reason)) {
      throw new ProviderError('SITE_BOT_CHECK', 'YouTube 当前要求完成“确认不是机器人”验证；请先在原页面正常播放或完成验证后重试。');
    }
    if (status === 'LOGIN_REQUIRED') throw new ProviderError('SITE_LOGIN_REQUIRED', '这个 YouTube 视频要求登录后观看；当前会话未获得可播放信息。');
    if (status === 'CONTENT_CHECK_REQUIRED') throw new ProviderError('SITE_RESTRICTED', '这个 YouTube 视频要求年龄或内容确认；当前会话未获得可播放信息。');
    throw new ProviderError('SITE_NOT_PLAYABLE', `YouTube 无法播放这个视频${reason ? `：${reason}` : ''}。`);
  }
  const details = player.videoDetails || {};
  const thumbnails = Array.isArray(details.thumbnail?.thumbnails) ? details.thumbnail.thumbnails : [];
  const poster = normalizePoster(thumbnails.length ? thumbnails[thumbnails.length - 1]?.url : '');
  const title = cleanTitle(details.title, 'YouTube 视频');
  const duration = Number(details.lengthSeconds) > 0 ? Number(details.lengthSeconds) : null;

  const streaming = player.streamingData || {};
  const hlsUrl = normalizeHttpUrl(streaming.hlsManifestUrl);
  // The adaptive formats list is the complete quality inventory (including
  // 1440p/2160p when available). Prefer it over the HLS manifest: HLS can be
  // capped at a lower muxed quality and needs a separate manifest/transcode
  // path that is more fragile than direct ranged MP4/WebM tracks. Keep HLS as
  // the fallback when adaptive/progressive tracks are cipher-only or absent.
  let plan = null; let planError = null;
  try { plan = buildYoutubePlan(player); } catch (error) { planError = error; }
  if (plan && ((plan.mode === 'adaptive' && plan.complete !== false) || !hlsUrl)) {
    const topVideo = [...plan.video].sort((a, b) => b.height - a.height)[0];
    const candidate = {
      url: parsed.canonical, kind: MEDIA_KIND.DASH, source: 'site', provider: 'youtube',
      title, poster, duration: plan.duration || duration,
      width: topVideo?.width || null, height: topVideo?.height || null,
      mimeType: '', size: null, fileName: '', isCurrent: false, pageUrl: parsed.canonical,
    };
    return { ok: true, provider: 'youtube', candidate, plan, mediaUrl: parsed.canonical };
  }
  if (hlsUrl) {
    const candidate = {
      // The canonical page is the durable identity. hlsManifestUrl is a
      // short-lived locator returned by the page; it is handed to the engine
      // only for the current inspection/execution and never persisted.
      url: parsed.canonical, kind: MEDIA_KIND.HLS, source: 'site', provider: 'youtube',
      title, poster, duration, width: null, height: null, mimeType: 'application/vnd.apple.mpegurl',
      size: null, fileName: '', isCurrent: false, pageUrl: parsed.canonical,
    };
    return { ok: true, provider: 'youtube', candidate, plan: null, mediaUrl: hlsUrl };
  }
  throw planError || new ProviderError('SITE_NO_STREAM', 'YouTube 页面没有提供可保存的媒体流。');
}

export async function resolveProviderPage(pageUrl, options = {}) {
  const provider = detectProvider(pageUrl);
  if (!provider) return { ok: false, notApplicable: true, code: 'NOT_PROVIDER', message: '' };
  try {
    if (provider === 'bilibili') return await resolveBilibili(pageUrl, options);
    if (provider === 'youtube') return await resolveYouTube(pageUrl, options);
    return { ok: false, provider, code: 'SITE_RESTRICTED', message: '当前版本只适配 Bilibili 公开的普通投稿视频（/video/…）；番剧、付费或受保护内容不在支持范围内。' };
  } catch (error) {
    if (error instanceof ProviderError) return { ok: false, provider, code: error.code, message: error.message };
    return { ok: false, provider, code: 'SITE_RESOLVE_FAILED', message: `读取站点播放信息失败：${String(error?.message || error).slice(0, 120)}` };
  }
}
