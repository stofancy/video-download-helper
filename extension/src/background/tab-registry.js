import { MAX_TAB_NETWORK_CANDIDATES, MEDIA_KIND, STORAGE_KEYS } from '../shared/constants.js';
import { classifyMediaUrl, hostnameOf, isFilteredMediaHost, normalizeHttpUrl } from '../shared/media.js';
import { extensionFromUrl, parseContentDisposition, resolveVideoTitle, sanitizeFilename } from '../shared/naming.js';
import { detectProvider, providerPageKey, resolveProviderPage } from './providers.js';

const tabs = new Map();
const loading = new Map();
const persistTimers = new Map();
const changeTimers = new Map();
const sniffPending = new Map();
const hlsProbes = new Map();
const providerCache = new Map();
const providerPlans = new Map();
let changeHandler = null;

function now() { return Date.now(); }
function emptyState() {
  return { domFrames: {}, network: [], dismissed: [], inspect: {}, hlsInfo: {}, pageUrl: '', updatedAt: now() };
}
function storageKey(tabId) { return `${STORAGE_KEYS.tabPrefix}${tabId}`; }
function normalizePageKey(value) {
  try { const url = new URL(value); return `${url.origin}${url.pathname}${url.search}`; } catch { return String(value || ''); }
}
function sanitizeState(raw) {
  if (!raw || typeof raw !== 'object') return emptyState();
  return {
    domFrames: raw.domFrames && typeof raw.domFrames === 'object' ? raw.domFrames : {},
    network: Array.isArray(raw.network) ? raw.network.filter((item) => item && normalizeHttpUrl(item.url)).slice(-MAX_TAB_NETWORK_CANDIDATES) : [],
    dismissed: Array.isArray(raw.dismissed) ? raw.dismissed.filter((url) => normalizeHttpUrl(url)).slice(-200) : [],
    inspect: raw.inspect && typeof raw.inspect === 'object' ? raw.inspect : {},
    hlsInfo: raw.hlsInfo && typeof raw.hlsInfo === 'object' ? raw.hlsInfo : {},
    pageUrl: normalizeHttpUrl(raw.pageUrl) || '',
    updatedAt: Number(raw.updatedAt) || now(),
  };
}

function providerPlanKey(tabId, url) { return `${tabId}:${url}`; }

async function resolveProviderForTab(tabId, pageUrl, { force = false, allowRemote = false } = {}) {
  const normalized = normalizeHttpUrl(pageUrl);
  if (!normalized) return null;
  const provider = detectProvider(normalized);
  const remoteKey = allowRemote && provider === 'youtube' ? ':meetube' : '';
  const key = (providerPageKey(normalized) || normalizePageKey(normalized)) + remoteKey;
  if (!provider) { if (providerCache.get(tabId)?.key === key) providerCache.delete(tabId); return null; }
  const cached = providerCache.get(tabId);
  if (!force && cached?.key === key) {
    if (cached.promise) return cached.promise;
    const ttl = cached.result?.ok ? 20_000 : 5_000;
    if (cached.result && now() - cached.at < ttl) return cached.result;
  }
  const promise = (async () => {
    const result = await resolveProviderPage(normalized, { allowRemote: remoteKey !== '' });
    const entry = { key, at: now(), promise: null, result };
    if (providerCache.get(tabId)?.key === key) providerCache.set(tabId, entry);
    if (result?.ok && (result.plan || result.mediaUrl) && result.candidate?.url) {
      providerPlans.set(providerPlanKey(tabId, result.candidate.url), { at: now(), result });
    }
    return result;
  })();
  providerCache.set(tabId, { key, at: now(), promise, result: null });
  try { return await promise; } catch { return { ok: false, code: 'SITE_RESOLVE_FAILED', message: '读取站点播放信息失败。' }; }
}

export async function getProviderResolution(tabId, url, { provider = null } = {}) {
  const safeUrl = normalizeHttpUrl(url);
  if (!safeUrl) return { ok: false, code: 'INVALID_URL', message: '视频链接无效。' };
  const key = providerPlanKey(tabId, safeUrl);
  const cached = providerPlans.get(key);
  if (cached && now() - cached.at < 60_000 && cached.result?.ok && (cached.result.plan || cached.result.mediaUrl)) return cached.result;
  const detected = provider || detectProvider(safeUrl);
  if (!detected) return { ok: false, code: 'SITE_NOT_SUPPORTED', message: '此视频没有可解析的站点播放计划。' };
  if (Number.isInteger(tabId) && tabId > 0) {
    const viaTab = await resolveProviderForTab(Number(tabId), safeUrl, { force: !cached });
    if (viaTab?.ok && (viaTab.plan || viaTab.mediaUrl)) return viaTab;
    if (viaTab && !viaTab.ok && !viaTab.notApplicable) return viaTab;
  }
  // Tab may already be closed or its cache may have expired; the canonical
  // page URL is enough to resolve fresh playable URLs for a retry.
  const fresh = await resolveProviderPage(safeUrl);
  if (fresh?.ok && (fresh.plan || fresh.mediaUrl)) {
    providerPlans.set(key, { at: now(), result: fresh });
    return fresh;
  }
  return fresh;
}

export function getProviderNotice(tabId, pageUrl) {
  const normalized = normalizeHttpUrl(pageUrl);
  if (!normalized) return '';
  const cached = providerCache.get(tabId);
  if (!cached || cached.key.replace(/:meetube$/, '') !== (providerPageKey(normalized) || normalizePageKey(normalized))) return '';
  if (cached.result && !cached.result.ok && !cached.result.notApplicable) return String(cached.result.message || '').slice(0, 260);
  return '';
}

export function invalidateProvider(tabId) {
  providerCache.delete(tabId);
  const prefix = `${tabId}:`;
  for (const key of providerPlans.keys()) if (key.startsWith(prefix)) providerPlans.delete(key);
}

async function loadTab(tabId) {
  const key = Number(tabId);
  if (!Number.isFinite(key)) return emptyState();
  if (tabs.has(key)) return tabs.get(key);
  if (loading.has(key)) return loading.get(key);
  const promise = (async () => {
    let state = emptyState();
    try {
      const storageKeyName = storageKey(key);
      const stored = await chrome.storage.session.get(storageKeyName);
      if (stored?.[storageKeyName]) state = sanitizeState(stored[storageKeyName]);
    } catch { /* a fresh ephemeral state is still usable */ }
    tabs.set(key, state);
    return state;
  })();
  loading.set(key, promise);
  try { return await promise; } finally { loading.delete(key); }
}

function schedulePersist(tabId) {
  if (persistTimers.has(tabId)) return;
  persistTimers.set(tabId, setTimeout(async () => {
    persistTimers.delete(tabId);
    const state = tabs.get(tabId);
    if (!state) return;
    try { await chrome.storage.session.set({ [storageKey(tabId)]: state }); } catch { /* quota/transient */ }
  }, 160));
}

function scheduleChange(tabId) {
  if (changeTimers.has(tabId)) return;
  changeTimers.set(tabId, setTimeout(() => {
    changeTimers.delete(tabId);
    try { changeHandler?.(tabId); } catch { /* noop */ }
  }, 140));
}

export function setRegistryChangeHandler(handler) { changeHandler = handler; }

export async function syncTabUrl(tabId, url) {
  const state = await loadTab(tabId);
  const normalized = normalizeHttpUrl(url);
  if (!normalized) return state;
  if (state.pageUrl && normalizePageKey(state.pageUrl) !== normalizePageKey(normalized)) {
    Object.assign(state, emptyState());
    state.pageUrl = normalized;
    schedulePersist(tabId); scheduleChange(tabId);
  } else if (!state.pageUrl) {
    state.pageUrl = normalized; schedulePersist(tabId);
  }
  return state;
}

async function resetTabForNavigation(tabId, url) {
  const state = await loadTab(tabId);
  Object.assign(state, emptyState());
  state.pageUrl = normalizeHttpUrl(url) || '';
  for (const [requestId, item] of sniffPending) if (item.tabId === tabId) sniffPending.delete(requestId);
  schedulePersist(tabId); scheduleChange(tabId);
}

function headersToMap(headers = []) {
  const map = {};
  for (const header of headers) {
    if (!header?.name) continue;
    map[String(header.name).toLowerCase()] = String(header.value ?? '').trim();
  }
  return map;
}

function parseTotalSize(headers) {
  const contentRange = headers['content-range'];
  if (contentRange) {
    const match = /bytes\s+(?:\d+-\d+|\*)\/(\d+)/i.exec(contentRange);
    if (match) { const total = Number(match[1]); if (Number.isFinite(total) && total > 0) return total; }
  }
  const length = Number(headers['content-length']);
  return Number.isFinite(length) && length > 0 ? length : null;
}

async function registerNetwork(tabId, raw) {
  const url = normalizeHttpUrl(raw.url);
  if (!url) return;
  const state = await loadTab(tabId);
  if (state.dismissed.includes(url)) return;
  const timestamp = Number(raw.at) || now();
  const existing = state.network.find((item) => item.url === url);
  if (existing) {
    existing.lastSeen = Math.max(existing.lastSeen || 0, timestamp);
    if (raw.kind && (raw.kind !== MEDIA_KIND.DIRECT || existing.kind === MEDIA_KIND.DIRECT)) existing.kind = raw.kind;
    if (raw.mimeType) existing.mimeType = String(raw.mimeType).slice(0, 120);
    if (raw.resourceType) existing.resourceType = raw.resourceType;
    if (raw.size && Number.isFinite(Number(raw.size))) existing.size = Number(raw.size);
    if (raw.fileName) existing.fileName = sanitizeFilename(raw.fileName, 'video', 140);
    const idx = state.network.indexOf(existing); state.network.splice(idx, 1); state.network.push(existing);
  } else {
    state.network.push({
      url, kind: raw.kind || MEDIA_KIND.DIRECT, mimeType: raw.mimeType ? String(raw.mimeType).slice(0, 120) : '',
      size: raw.size && Number.isFinite(Number(raw.size)) ? Number(raw.size) : null,
      fileName: raw.fileName ? sanitizeFilename(raw.fileName, 'video', 140) : '',
      resourceType: raw.resourceType || '', frameId: Number.isInteger(raw.frameId) ? raw.frameId : 0,
      firstSeen: timestamp, lastSeen: timestamp, source: 'network',
    });
    if (state.network.length > MAX_TAB_NETWORK_CANDIDATES) state.network.splice(0, state.network.length - MAX_TAB_NETWORK_CANDIDATES);
  }
  if ((raw.kind || existing?.kind) === MEDIA_KIND.HLS && !state.hlsInfo[url] && !hlsProbes.has(url)) {
    probeHlsPlaylist(tabId, url).catch(() => {});
  }
  state.updatedAt = now();
  schedulePersist(tabId); scheduleChange(tabId);
}

async function probeHlsPlaylist(tabId, url) {
  if (hlsProbes.has(url)) return hlsProbes.get(url);
  const promise = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    let info = { master: false, refs: [], failed: true, at: now() };
    try {
      const response = await fetch(url, { credentials: 'include', cache: 'no-store', signal: controller.signal });
      if (response.ok) {
        const text = await response.text();
        if (text.length < 2_000_000) {
          const refs = new Set(); let master = false;
          const lines = text.split(/\r?\n/);
          for (let index = 0; index < lines.length; index += 1) {
            const line = lines[index].trim();
            if (!line) continue;
            if (line.startsWith('#EXT-X-STREAM-INF')) {
              master = true;
              for (let next = index + 1; next < lines.length; next += 1) {
                const candidate = lines[next].trim();
                if (!candidate) continue;
                if (candidate.startsWith('#')) break;
                try { refs.add(new URL(candidate, url).href); } catch { /* noop */ }
                break;
              }
            } else if (line.startsWith('#EXT-X-MEDIA:')) {
              master = true;
              const match = /URI="([^"]+)"/.exec(line);
              if (match) { try { refs.add(new URL(match[1], url).href); } catch { /* noop */ } }
            }
          }
          info = { master, refs: [...refs], failed: false, at: now() };
        }
      }
    } catch { /* keep failed marker */ } finally { clearTimeout(timer); }
    const state = await loadTab(tabId);
    state.hlsInfo[url] = info;
    const keys = Object.keys(state.hlsInfo); if (keys.length > 64) delete state.hlsInfo[keys[0]];
    hlsProbes.delete(url);
    schedulePersist(tabId); scheduleChange(tabId);
    return info;
  })();
  hlsProbes.set(url, promise);
  return promise;
}

function sanitizeNumber(value, min, max) {
  const number = Number(value); return Number.isFinite(number) && number >= min && number <= max ? number : null;
}
function sanitizeMeta(raw) {
  if (!raw || typeof raw !== 'object') return {};
  return {
    title: String(raw.title || '').slice(0, 240).trim(),
    poster: normalizeHttpUrl(raw.poster) || '',
    duration: sanitizeNumber(raw.duration, 0.001, 31_536_000),
    width: sanitizeNumber(raw.width, 1, 20_000), height: sanitizeNumber(raw.height, 1, 20_000),
  };
}

export async function setDomSnapshot(tabId, frameId, payload) {
  const state = await loadTab(tabId);
  const safeFrame = Number.isInteger(frameId) && frameId >= 0 ? frameId : 0;
  const pageUrl = normalizeHttpUrl(payload?.pageUrl) || state.pageUrl;
  if (safeFrame === 0) {
    const previousPage = state.domFrames?.['0']?.pageUrl;
    if (previousPage && normalizePageKey(previousPage) !== normalizePageKey(pageUrl)) {
      Object.assign(state, emptyState());
    }
    state.pageUrl = pageUrl;
  }
  const media = [];
  const seen = new Set();
  for (const item of Array.isArray(payload?.media) ? payload.media.slice(0, 24) : []) {
    const url = normalizeHttpUrl(item?.url); if (!url || seen.has(url) || isFilteredMediaHost(url)) continue; seen.add(url);
    const mimeType = String(item.mimeType || '').slice(0, 120);
    media.push({
      url, kind: classifyMediaUrl(url, { resourceType: 'dom', contentType: mimeType }) || MEDIA_KIND.DIRECT,
      title: String(item.title || '').slice(0, 240).trim(), poster: normalizeHttpUrl(item.poster) || '',
      duration: sanitizeNumber(item.duration, 0.001, 31_536_000), width: sanitizeNumber(item.width, 1, 20_000),
      height: sanitizeNumber(item.height, 1, 20_000), mimeType, isCurrent: item.isCurrent === true,
    });
  }
  const opaqueVideos = [];
  for (const item of Array.isArray(payload?.opaqueVideos) ? payload.opaqueVideos.slice(0, 24) : []) {
    const id = String(item?.id || '').slice(0, 80);
    const title = String(item?.title || '').replace(/\s+/g, ' ').trim().slice(0, 240);
    if (!id || !title) continue;
    opaqueVideos.push({
      id, title, poster: normalizeHttpUrl(item?.poster) || '',
      duration: sanitizeNumber(item?.duration, 0.001, 31_536_000), width: sanitizeNumber(item?.width, 1, 20_000),
      height: sanitizeNumber(item?.height, 1, 20_000), playing: item?.playing === true,
    });
  }
  state.domFrames[String(safeFrame)] = {
    pageUrl, pageTitle: String(payload?.pageTitle || '').slice(0, 240).trim(), pageMeta: sanitizeMeta(payload?.pageMeta),
    media, opaqueVideos, opaqueCount: Math.max(0, Math.min(100, Number(payload?.opaqueCount) || 0)), updatedAt: now(),
  };
  const frameKeys = Object.keys(state.domFrames);
  for (const key of frameKeys) {
    if (key !== '0' && now() - (state.domFrames[key].updatedAt || 0) > 10 * 60_000) delete state.domFrames[key];
  }
  state.updatedAt = now();
  schedulePersist(tabId); scheduleChange(tabId);
}

export async function dismissCandidate(tabId, url) {
  const normalized = normalizeHttpUrl(url); if (!normalized) return;
  const state = await loadTab(tabId);
  if (!state.dismissed.includes(normalized)) state.dismissed.push(normalized);
  if (state.dismissed.length > 200) state.dismissed.shift();
  schedulePersist(tabId); scheduleChange(tabId);
}

export async function setInspectResult(tabId, url, result) {
  const normalized = normalizeHttpUrl(url); if (!normalized) return;
  const state = await loadTab(tabId);
  state.inspect[normalized] = { ...result, at: now() };
  const keys = Object.keys(state.inspect); if (keys.length > 64) delete state.inspect[keys[0]];
  schedulePersist(tabId); scheduleChange(tabId);
}

export async function getInspectResult(tabId, url) {
  const normalized = normalizeHttpUrl(url); if (!normalized) return null;
  const state = await loadTab(tabId);
  return state.inspect[normalized] || null;
}

export async function getMergedCandidates(tabId, tabInfo = {}, { forceProvider = false, resolveProvider = false, allowRemote = false } = {}) {
  if (tabInfo.url) await syncTabUrl(tabId, tabInfo.url);
  const state = await loadTab(tabId);
  const dismissed = new Set(state.dismissed);
  const frames = Object.entries(state.domFrames).sort(([a], [b]) => Number(a) - Number(b));
  const topFrame = state.domFrames?.['0'] || {};
  const pageMeta = topFrame.pageMeta || {};
  const topTitle = topFrame.pageTitle || tabInfo.title || '网页视频';
  const networkByUrl = new Map(state.network.map((item) => [item.url, item]));
  // A loaded master playlist makes its child media/audio playlists redundant.
  const childUrls = new Set();
  for (const info of Object.values(state.hlsInfo)) {
    if (info?.master && Array.isArray(info.refs)) for (const ref of info.refs) childUrls.add(ref);
  }
  // Blob-only players expose no URL in the DOM. Pair their visual-order local
  // contexts with network-only stream candidates so X-like timelines get a
  // distinct author/copy identity for each row instead of one page title.
  const opaqueContexts = frames.flatMap(([frameKey, frame]) => (frame.opaqueVideos || []).map((item) => ({
    ...item, frameId: Number(frameKey) || 0,
    pageUrl: normalizeHttpUrl(frame.pageUrl) || normalizeHttpUrl(tabInfo.url) || state.pageUrl || '',
  })));
  const providerPageUrl = normalizeHttpUrl(tabInfo.url) || state.pageUrl || '';
  // Provider adapters make active site API/page requests with the user's
  // session. Only explicit user actions (opening the popup, hovering the
  // overlay, clicking save) ask for that resolution; passive toolbar/content
  // refreshes must not generate provider traffic.
  const site = resolveProvider ? await resolveProviderForTab(tabId, providerPageUrl, { force: forceProvider, allowRemote }) : null;
  let opaqueIndex = 0;
  const map = new Map();
  for (const [frameKey, frame] of frames) {
    for (const item of frame.media || []) {
      if (dismissed.has(item.url)) continue;
      const network = networkByUrl.get(item.url);
      const kind = network && (network.kind === MEDIA_KIND.HLS || network.kind === MEDIA_KIND.DASH) ? network.kind : (item.kind || network?.kind || MEDIA_KIND.DIRECT);
      const existing = map.get(item.url);
      if (existing && !item.isCurrent) continue;
      const pageUrl = normalizeHttpUrl(frame.pageUrl) || normalizeHttpUrl(tabInfo.url) || state.pageUrl || '';
      map.set(item.url, {
        url: item.url, kind, source: network ? 'dom+network' : 'dom',
        mimeType: item.mimeType || network?.mimeType || '', size: network?.size || null, fileName: network?.fileName || '',
        width: item.width || null, height: item.height || null, duration: item.duration || null,
        poster: item.poster || pageMeta.poster || null,
        title: resolveVideoTitle({
          title: item.title || pageMeta.title || topTitle || '网页视频', pageUrl,
          now: new Date(network?.firstSeen || frame.updatedAt || Date.now()),
        }),
        isCurrent: item.isCurrent === true, frameId: Number(frameKey) || 0,
        firstSeen: network?.firstSeen || null, lastSeen: network?.lastSeen || null,
        pageUrl,
        inspect: state.inspect[item.url]?.backend === 'meetube' ? null : (state.inspect[item.url] || null),
      });
    }
  }
  for (const network of state.network) {
    if (dismissed.has(network.url)) continue;
    if (map.has(network.url)) continue;
    const isVisibleStream = (network.kind === MEDIA_KIND.HLS || network.kind === MEDIA_KIND.DASH)
      && !(network.kind === MEDIA_KIND.HLS && childUrls.has(network.url));
    // On an opaque-video page, network-only streams beyond the number of real
    // video elements are preloads/auxiliary manifests, not additional videos.
    // Do not offer them as fake rows with page-title placeholders.
    if (isVisibleStream && opaqueContexts.length && opaqueIndex >= opaqueContexts.length) continue;
    const context = isVisibleStream && opaqueContexts[opaqueIndex] ? opaqueContexts[opaqueIndex++] : null;
    const fileTitle = network.fileName ? network.fileName.replace(/\.[a-z0-9]{2,5}$/i, '') : '';
    const pageUrl = context?.pageUrl || normalizeHttpUrl(tabInfo.url) || state.pageUrl || '';
    map.set(network.url, {
      url: network.url, kind: network.kind, source: 'network', mimeType: network.mimeType || '', size: network.size || null,
      fileName: network.fileName || '', width: context?.width || pageMeta.width || null, height: context?.height || pageMeta.height || null,
      duration: context?.duration || pageMeta.duration || null, poster: context?.poster || pageMeta.poster || null,
      title: resolveVideoTitle({
        title: context?.title || fileTitle || pageMeta.title || topTitle || '网页视频', pageUrl,
        now: new Date(network.firstSeen || Date.now()),
      }), isCurrent: context?.playing === true,
      frameId: context?.frameId ?? (network.frameId || 0),
      contextId: context?.id || null,
      firstSeen: network.firstSeen || null, lastSeen: network.lastSeen || null,
      pageUrl, inspect: state.inspect[network.url]?.backend === 'meetube' ? null : (state.inspect[network.url] || null),
    });
  }
  if (site?.ok && site.candidate) {
    const providerUrl = normalizeHttpUrl(site.candidate.url);
    if (providerUrl && !dismissed.has(providerUrl)) {
      const primaryOpaque = opaqueContexts.find((item) => item.playing) || opaqueContexts[0] || null;
      const existing = map.get(providerUrl) || {};
      const merged = {
        ...existing, ...site.candidate, url: providerUrl, source: 'site', provider: site.candidate.provider || site.provider || null,
        contextId: primaryOpaque?.id || existing.contextId || null,
        pageUrl: normalizeHttpUrl(site.candidate.pageUrl) || providerPageUrl || providerUrl,
        isCurrent: existing.isCurrent === true || primaryOpaque?.playing === true,
        inspect: site.candidate.backend === 'meetube'
          ? (state.inspect[providerUrl]?.backend === 'meetube' ? state.inspect[providerUrl] : null)
          : ((state.inspect[providerUrl]?.backend === 'meetube' ? null : state.inspect[providerUrl]) || existing.inspect || null),
      };
      if (merged.backend === 'meetube') {
        // The provider fetch can be bot-blocked before it reads player metadata;
        // keep the richer title/poster/duration from the page's own DOM snapshot.
        if ((!merged.title || merged.title === 'YouTube 视频') && existing.title) merged.title = existing.title;
        if (!merged.poster) merged.poster = existing.poster || primaryOpaque?.poster || null;
        if (!merged.duration) merged.duration = existing.duration || primaryOpaque?.duration || null;
      }
      map.set(providerUrl, merged);
    }
  }
  const candidates = [...map.values()].filter((candidate) => !(candidate.kind === MEDIA_KIND.HLS && childUrls.has(candidate.url)));
  const rank = (candidate) => candidate.isCurrent ? 0
    : candidate.source === 'dom+network' ? 1
    : candidate.source === 'dom' ? 2
    : candidate.kind === MEDIA_KIND.HLS ? 3
    : candidate.kind === MEDIA_KIND.DASH ? 4 : 5;
  candidates.sort((a, b) => rank(a) - rank(b) || (a.firstSeen || 0) - (b.firstSeen || 0));
  return candidates;
}

export async function getOpaqueCount(tabId) {
  const state = await loadTab(tabId);
  return Math.max(0, Number(state.domFrames?.['0']?.opaqueCount) || 0);
}

export async function handleTabRemoved(tabId) {
  tabs.delete(tabId); loading.delete(tabId);
  invalidateProvider(tabId);
  for (const map of [persistTimers, changeTimers]) { if (map.has(tabId)) { clearTimeout(map.get(tabId)); map.delete(tabId); } }
  try { await chrome.storage.session.remove(storageKey(tabId)); } catch { /* noop */ }
}

export function registerWebRequestListeners() {
  const types = ['media', 'xmlhttprequest', 'object', 'other', 'main_frame'];
  chrome.webRequest.onBeforeRequest.addListener((details) => {
    if (details.tabId < 0) return;
    const requestId = details.requestId;
    if (details.type === 'main_frame') {
      resetTabForNavigation(details.tabId, details.url).then(async () => {
        const kind = classifyMediaUrl(details.url, { resourceType: 'main_frame' });
        if (kind) await registerNetwork(details.tabId, { url: details.url, kind, resourceType: 'main_frame', frameId: 0, at: details.timeStamp });
      }).catch(() => {});
      return;
    }
    const kind = classifyMediaUrl(details.url, { resourceType: details.type });
    if (kind) {
      registerNetwork(details.tabId, { url: details.url, kind, resourceType: details.type, frameId: details.frameId, at: details.timeStamp }).catch(() => {});
    }
    if (['media', 'object', 'xmlhttprequest', 'other'].includes(details.type)) {
      if (sniffPending.size > 400) { const oldest = sniffPending.keys().next().value; sniffPending.delete(oldest); }
      sniffPending.set(requestId, { tabId: details.tabId, frameId: details.frameId, type: details.type, url: details.url, kind, at: details.timeStamp });
    }
  }, { urls: ['http://*/*', 'https://*/*'], types });

  chrome.webRequest.onHeadersReceived.addListener((details) => {
    const pending = sniffPending.get(details.requestId);
    if (!pending || pending.tabId !== details.tabId) return;
    const headers = headersToMap(details.responseHeaders || []);
    const mimeType = String(headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    let kind = pending.kind || classifyMediaUrl(details.url, { resourceType: pending.type, contentType: mimeType });
    if (!kind && ['media', 'object'].includes(pending.type) && /^(video|audio)\//.test(mimeType) && mimeType !== 'video/mp2t' && mimeType !== 'video/iso.segment') {
      kind = MEDIA_KIND.DIRECT;
    }
    if (!kind) return;
    pending.kind = kind;
    registerNetwork(pending.tabId, {
      url: details.url, kind, resourceType: pending.type, frameId: pending.frameId, at: details.timeStamp || pending.at,
      mimeType, size: parseTotalSize(headers), fileName: parseContentDisposition(headers['content-disposition']) || '',
    }).catch(() => {});
  }, { urls: ['http://*/*', 'https://*/*'], types }, ['responseHeaders']);

  const cleanup = (details) => { sniffPending.delete(details.requestId); };
  chrome.webRequest.onCompleted.addListener(cleanup, { urls: ['http://*/*', 'https://*/*'], types });
  chrome.webRequest.onErrorOccurred.addListener(cleanup, { urls: ['http://*/*', 'https://*/*'], types });
}
