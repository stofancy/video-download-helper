import { ACTIVE_STATUSES, MEDIA_KIND, TERMINAL_STATUSES } from '../shared/constants.js';
import { normalizeSettings } from '../shared/settings.js';
import { chooseExtension, pickDefaultVariant } from '../shared/media.js';
import { estimateBytes, formatBitrate, formatBytes, formatDuration, formatJobTime } from '../shared/format.js';

const $ = (id) => document.getElementById(id);
const ui = {
  pageTitle: $('page-title'), pageHost: $('page-host'), favicon: $('favicon'), faviconFallback: $('favicon-fallback'),
  refreshBtn: $('refresh-btn'), settingsBtn: $('settings-btn'),
  tabMedia: $('tab-media'), tabJobs: $('tab-jobs'), mediaCount: $('media-count'), jobsCount: $('jobs-count'),
  mediaView: $('media-view'), jobsView: $('jobs-view'), mediaSummary: $('media-summary'), summaryTitle: $('summary-title'), summarySub: $('summary-sub'),
  loading: $('loading-state'), empty: $('empty-state'), emptyTitle: $('empty-title'), emptyDesc: $('empty-desc'), emptySteps: $('empty-steps'), emptyNote: $('empty-note'), emptyRefresh: $('empty-refresh'),
  mediaList: $('media-list'), jobsList: $('jobs-list'), jobsEmpty: $('jobs-empty'), jobsSummary: $('jobs-summary'), clearFinished: $('clear-finished'),
  toast: $('toast'), version: $('version-label'),
};

const state = {
  tabId: null, supported: true, page: null, candidates: [], opaqueCount: 0, notice: '', jobs: [], settings: normalizeSettings({}),
  view: 'media', loading: true, error: null, openTrayUrl: null, inspecting: new Set(), trayErrors: new Map(),
  busy: new Set(), jobsRenderPending: false, pointerDown: false,
};

const ICONS = {
  download: '<path d="M12 3.5v11m0 0 4.2-4.2M12 14.5l-4.2-4.2M5 19.2h14"/>',
  chevron: '<path d="m8 10 4 4 4-4"/>',
  copy: '<rect x="8" y="8" width="11" height="11" rx="2.5"/><path d="M16 8V6.5A2.5 2.5 0 0 0 13.5 4h-7A2.5 2.5 0 0 0 4 6.5v7A2.5 2.5 0 0 0 6.5 16H8"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  play: '<path d="M8.2 5.8 18 12l-9.8 6.2z" fill="currentColor" stroke="none"/>',
  film: '<rect x="3" y="5" width="18" height="14" rx="3"/><path d="M8 5v14M16 5v14M3 10h5M16 10h5M3 14h5M16 14h5"/>',
  check: '<circle cx="12" cy="12" r="8.5"/><path d="m8.2 12.3 2.5 2.5 5.2-5.2"/>',
  alert: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5v5.2M12 16.5h.01"/>',
  folder: '<path d="M3.5 7.5A2 2 0 0 1 5.5 5.5h4l2 2h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>',
  open: '<path d="M13 5h6v6M19 5l-8 8M10 6H6.5A2.5 2.5 0 0 0 4 8.5v9A2.5 2.5 0 0 0 6.5 20h9a2.5 2.5 0 0 0 2.5-2.5V14"/>',
  retry: '<path d="M19 8.2A8 8 0 1 0 19.6 14M19 4v4.2h-4.2"/>',
};

function make(tag, className = '', text = null) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== null && text !== undefined) node.textContent = text;
  return node;
}

function icon(name, size = 14) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('width', String(size)); svg.setAttribute('height', String(size));
  svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('fill', 'none'); svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.9'); svg.setAttribute('stroke-linecap', 'round'); svg.setAttribute('stroke-linejoin', 'round');
  svg.innerHTML = ICONS[name] || '';
  return svg;
}

function button({ className = 'btn btn-secondary', action, testId, label, iconName, title, ariaLabel, small = false }) {
  const node = make('button', `${className}${small ? ' btn-small' : ''}`);
  node.type = 'button';
  if (action) node.dataset.action = action;
  if (testId) node.dataset.testid = testId;
  if (title) node.title = title;
  if (ariaLabel) node.setAttribute('aria-label', ariaLabel);
  if (iconName) {
    const slot = make('span', 'btn-icon-slot'); slot.style.display = 'inline-grid'; slot.style.placeItems = 'center';
    slot.append(icon(iconName, 14));
    if (!label && !className.includes('btn-icon')) { node.append(slot); } else if (className.includes('btn-icon')) { node.append(icon(iconName, 15)); } else { node.append(slot); }
  }
  if (label) { const text = make('span', 'btn-label', label); node.append(text); }
  return node;
}

function send(message) {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message || '扩展后台不可用'));
        else if (response === undefined) reject(new Error('扩展后台没有响应，请重新打开弹窗'));
        else resolve(response);
      });
    } catch (error) { reject(error); }
  });
}

let toastTimer = null;
function showToast(text, type = 'info') {
  clearTimeout(toastTimer);
  ui.toast.textContent = String(text || ''); ui.toast.dataset.type = type; ui.toast.hidden = false;
  requestAnimationFrame(() => ui.toast.classList.add('show'));
  toastTimer = setTimeout(() => {
    ui.toast.classList.remove('show');
    setTimeout(() => { if (!ui.toast.classList.contains('show')) ui.toast.hidden = true; }, 190);
  }, type === 'error' ? 3600 : 2700);
}

function updateCounts() {
  const mediaCount = state.candidates.length; ui.mediaCount.textContent = String(mediaCount); ui.mediaCount.hidden = mediaCount === 0;
  const totalJobs = state.jobs.length; const active = state.jobs.filter((job) => ACTIVE_STATUSES.includes(job.status)).length;
  ui.jobsCount.textContent = String(totalJobs); ui.jobsCount.hidden = totalJobs === 0; ui.jobsCount.classList.toggle('active', active > 0);
  ui.jobsCount.title = active > 0 ? `${active} 个任务进行中` : '';
}

function renderPageStrip() {
  const page = state.page;
  if (!page) { ui.pageTitle.textContent = state.loading ? '正在读取当前页面…' : '当前页面不可用'; ui.pageHost.textContent = ''; return; }
  ui.pageTitle.textContent = page.title || '当前页面';
  ui.pageHost.textContent = state.supported ? (page.host || '') : '浏览器内部页面';
  if (page.favIconUrl) { ui.favicon.src = page.favIconUrl; ui.favicon.hidden = false; ui.faviconFallback.hidden = true; }
  else { ui.favicon.hidden = true; ui.faviconFallback.hidden = false; }
}

function renderAll() { renderPageStrip(); updateCounts(); renderMedia(); if (state.view === 'jobs') renderJobs(); updateTabs(); }

function updateTabs() {
  const mediaActive = state.view === 'media';
  ui.tabMedia.setAttribute('aria-selected', String(mediaActive)); ui.tabMedia.tabIndex = mediaActive ? 0 : -1;
  ui.tabJobs.setAttribute('aria-selected', String(!mediaActive)); ui.tabJobs.tabIndex = mediaActive ? -1 : 0;
  ui.mediaView.hidden = !mediaActive; ui.jobsView.hidden = mediaActive;
  updateCounts();
}

function switchView(view, { focusTab = false } = {}) {
  state.view = view === 'jobs' ? 'jobs' : 'media';
  updateTabs();
  if (state.view === 'jobs') renderJobs();
  if (focusTab) (state.view === 'jobs' ? ui.tabJobs : ui.tabMedia).focus();
}

function applyPageResponse(response) {
  if (!response?.ok) throw new Error(response?.error?.message || '无法读取当前页面');
  state.supported = response.supported !== false;
  state.page = response.page || state.page;
  if (state.page?.id) state.tabId = state.page.id;
  state.candidates = Array.isArray(response.candidates) ? response.candidates : [];
  state.opaqueCount = Number(response.opaqueCount) || 0;
  state.notice = String(response.notice || '');
  if (response.settings) state.settings = normalizeSettings(response.settings);
  state.loading = false; state.error = null;
  if (state.openTrayUrl && !state.candidates.some((candidate) => candidate.url === state.openTrayUrl)) state.openTrayUrl = null;
}

async function refreshPage({ rescan = false, silent = false } = {}) {
  if (!silent || !state.page) { state.loading = true; if (!silent) renderAll(); }
  try {
    const message = rescan ? { type: 'page.rescan' } : { type: 'page.getState' };
    if (state.tabId !== null) message.tabId = state.tabId;
    const response = await send(message);
    applyPageResponse(response);
  } catch (error) {
    state.loading = false; state.error = String(error?.message || '无法读取当前页面');
    state.supported = true; state.candidates = [];
  }
  renderAll();
}

function renderEmpty() {
  let title = '还没有找到可保存的视频';
  let desc = '先让视频播放几秒钟。扩展会识别页面正在加载的直链、HLS 和 DASH。';
  let showSteps = true; let showAction = true; let note = '';
  if (state.error) { title = '读取当前页面失败'; desc = state.error; showSteps = false; showAction = true; }
  else if (!state.supported) { title = '这个页面不受支持'; desc = '请在以 http:// 或 https:// 开头的普通网页中使用。浏览器内部页面、扩展页面或本地文件无法读取。'; showSteps = false; showAction = false; }
  else if (state.notice) {
    showSteps = false;
    title = '当前视频暂时无法保存';
    desc = state.notice;
    note = state.opaqueCount > 0 ? `检测到 ${state.opaqueCount} 个 blob: 视频；当前未找到可用的媒体清单。` : '当前未找到可用的媒体清单。';
  }
  else if (state.opaqueCount > 0) {
    showSteps = false;
    title = '检测到视频，但还没有可保存的流';
    desc = '这个视频以 blob: 方式播放，常见于 MSE 分片、DRM 或受保护的播放器。让它继续播放，或刷新页面后再扫描。';
    note = `检测到 ${state.opaqueCount} 个 blob: 视频。若稍后仍未出现可用项，说明当前版本无法读取它的清单或密钥。`;
  }
  ui.emptyTitle.textContent = title; ui.emptyDesc.textContent = desc; ui.emptySteps.hidden = !showSteps;
  ui.emptyNote.hidden = !note; ui.emptyNote.textContent = note; ui.emptyRefresh.hidden = !showAction;
  ui.emptyRefresh.textContent = state.error ? '重试' : '重新扫描'; ui.emptyRefresh.disabled = false;
}

function chipsFor(candidate) {
  const chips = [];
  if (candidate.kind === MEDIA_KIND.DIRECT) {
    if (candidate.width && candidate.height) chips.push(`${Math.round(candidate.width)}×${Math.round(candidate.height)}`);
    if (candidate.duration) chips.push(formatDuration(candidate.duration));
    if (candidate.size) chips.push(formatBytes(candidate.size));
    if (!chips.length) chips.push('原始文件');
  } else if (candidate.inspect?.ok) {
    const variants = Array.isArray(candidate.inspect.variants) ? candidate.inspect.variants : [];
    const preferred = pickDefaultVariant(variants, state.settings.preferredQuality);
    if (preferred) {
      const qualityLabel = preferred.height ? `${preferred.height}p` : String(preferred.label || '画质').replace(/^MeTube\s*/, '');
      chips.push({ text: `${state.settings.preferredQuality === 'smallest' ? '最小' : '最佳'} ${qualityLabel}`, accent: true });
      const size = estimateBytes(preferred, candidate.inspect.duration || candidate.duration); if (size) chips.push(`≈ ${formatBytes(size)}`);
    }
    if (variants.length > 1) chips.push(`${variants.length} 个画质`);
    const duration = preferred?.duration || candidate.inspect.duration || candidate.duration; if (duration) chips.push(formatDuration(duration));
    if (!chips.length) chips.push('没有可用画质');
  } else {
    const providerLabel = candidate.provider === 'bilibili' ? 'Bilibili' : candidate.provider === 'youtube' ? 'YouTube' : '';
    if (candidate.backend === 'meetube') chips.push('MeTube · yt-dlp');
    else chips.push(candidate.kind === MEDIA_KIND.HLS ? (providerLabel ? `${providerLabel} · HLS` : 'HLS 流') : (providerLabel ? `${providerLabel} · DASH` : 'DASH 流'));
    if (candidate.width && candidate.height) chips.push(`${Math.round(candidate.width)}×${Math.round(candidate.height)}`);
    if (candidate.duration) chips.push(formatDuration(candidate.duration));
    if (chips.length === 1) chips.push('点击选择画质');
  }
  return chips.slice(0, 4).map((item) => typeof item === 'string' ? { text: item, accent: false } : item);
}

function prettyCodecs(value) {
  const names = { avc: 'H.264', avc1: 'H.264', avc3: 'H.264', hvc1: 'HEVC', hev1: 'HEVC', mp4a: 'AAC', av01: 'AV1', vp09: 'VP9', vp9: 'VP9', opus: 'Opus', 'ac-3': 'AC-3', 'ec-3': 'E-AC-3' };
  const parts = String(value || '').split(/\s*\+\s*/).filter(Boolean).map((part) => {
    const prefix = part.toLowerCase().split('.')[0]; return names[prefix] || part.toUpperCase();
  });
  return [...new Set(parts)].join(' + ');
}

function kindBadge(candidate) {
  if (candidate.kind === MEDIA_KIND.HLS) return 'HLS';
  if (candidate.kind === MEDIA_KIND.DASH) return 'DASH';
  return String(chooseExtension({ kind: candidate.kind, url: candidate.url, mimeType: candidate.mimeType, fileName: candidate.fileName }) || 'FILE').toUpperCase();
}

function createThumb(candidate) {
  const thumb = make('div', 'thumb');
  const placeholder = make('span', 'thumb-placeholder'); placeholder.append(icon('play', 13)); thumb.append(placeholder);
  placeholder.hidden = Boolean(candidate.poster);
  if (candidate.poster) {
    const img = make('img', 'thumb-img'); img.alt = ''; img.referrerPolicy = 'no-referrer'; img.loading = 'lazy';
    img.addEventListener('error', () => { img.remove(); placeholder.hidden = false; });
    img.src = candidate.poster; thumb.append(img);
  }
  thumb.append(make('span', 'thumb-kind', kindBadge(candidate)));
  return thumb;
}

function createVariantsPanel(candidate) {
  const panel = make('div', 'variants-panel'); panel.dataset.testid = 'variant-panel';
  const errorText = state.trayErrors.get(candidate.url) || (candidate.inspect && !candidate.inspect.ok ? candidate.inspect.error?.message : '');
  if (state.inspecting.has(candidate.url)) {
    const row = make('div', 'variants-state'); row.append(make('span', 'spinner')); row.append(make('span', '', '正在读取视频清单、画质与预估大小…'));
    panel.append(row); return panel;
  }
  if (errorText) {
    const row = make('div', 'variants-error'); row.append(make('span', '', errorText));
    const retry = button({ className: 'btn btn-secondary', action: 'retry-inspect', testId: 'retry-inspect', label: '重试', iconName: 'retry', small: true });
    row.append(retry); panel.append(row); return panel;
  }
  const variants = candidate.inspect?.ok && Array.isArray(candidate.inspect.variants) ? candidate.inspect.variants : null;
  if (!variants) { const row = make('div', 'variants-state'); row.append(make('span', '', '正在准备画质列表…')); panel.append(row); return panel; }
  if (!variants.length) { panel.append(make('div', 'variants-state', '清单中没有可保存的画质。')); return panel; }
  const head = make('div', 'variants-head'); head.append(make('strong', '', `可用画质 · ${variants.length} 个`)); head.append(make('span', '', '≈ 为估算大小')); panel.append(head);
  for (const variant of variants) {
    const row = make('div', 'variant-row'); row.dataset.testid = 'variant-row'; row.dataset.variantId = variant.id;
    const copy = make('div', 'variant-copy');
    const name = variant.height ? `${variant.height}p` : (variant.label || '自适应画质');
    copy.append(make('div', 'variant-name', name));
    const details = [];
    if (variant.bandwidth) details.push(formatBitrate(variant.bandwidth));
    if (variant.codecs) details.push(prettyCodecs(variant.codecs)); else if (variant.codec) details.push(prettyCodecs(variant.codec));
    if (Number(variant.fps) > 30) details.push(`${Math.round(Number(variant.fps))} fps`);
    copy.append(make('div', 'variant-detail', details.join(' · ') || '原始码流'));
    const side = make('div', 'variant-side');
    const size = estimateBytes(variant, candidate.inspect.duration || candidate.duration);
    if (size) side.append(make('div', 'variant-size', `≈ ${formatBytes(size)}`));
    const save = button({ className: 'btn btn-primary variant-download', action: 'download-variant', testId: 'download-variant', label: '保存', ariaLabel: `保存 ${name} 画质`, small: true });
    save.dataset.variantId = variant.id; side.append(save);
    row.append(copy, side); panel.append(row);
  }
  return panel;
}

function createMediaCard(candidate, index) {
  const card = make('article', 'media-card'); card.dataset.testid = 'candidate-card'; card.dataset.index = String(index);
  card.dataset.kind = candidate.kind; card.dataset.url = candidate.url;
  const body = make('div', 'card-body');
  const main = make('div', 'card-main');
  const title = make('h3', 'card-title', candidate.title || '未命名视频'); title.title = candidate.title || ''; main.append(title);
  const tools = make('div', 'card-tools');
  const copy = button({ className: 'btn btn-ghost btn-icon', action: 'copy-url', testId: 'copy-url', iconName: 'copy', title: '复制源地址', ariaLabel: '复制源地址' });
  const dismiss = button({ className: 'btn btn-ghost btn-icon', action: 'dismiss-candidate', testId: 'dismiss-candidate', iconName: 'close', title: '从列表移除', ariaLabel: '从列表移除' });
  tools.append(copy, dismiss); main.append(tools);
  const chips = make('div', 'chips');
  for (const chip of chipsFor(candidate)) chips.append(make('span', `chip${chip.accent ? ' accent' : ''}`, chip.text));
  main.append(chips);
  const actions = make('div', 'card-actions');
  const primaryLabel = candidate.kind === MEDIA_KIND.DIRECT ? '保存视频' : (state.settings.preferredQuality === 'smallest' ? '下载最小画质' : '下载最佳画质');
  const primary = button({ className: 'btn btn-primary', action: 'download-best', testId: 'download-best', label: primaryLabel, iconName: 'download' });
  const key = `${candidate.url}|`;
  if (state.busy.has(key)) { primary.disabled = true; primary.classList.add('loading'); }
  actions.append(primary);
  if (candidate.kind !== MEDIA_KIND.DIRECT) {
    const toggle = button({ className: 'btn btn-secondary', action: 'toggle-variants', testId: 'toggle-variants', label: '选择画质', iconName: 'chevron' });
    toggle.setAttribute('aria-expanded', String(state.openTrayUrl === candidate.url));
    actions.append(toggle);
  }
  main.append(actions);
  body.append(createThumb(candidate), main); card.append(body);
  if (state.openTrayUrl === candidate.url) card.append(createVariantsPanel(candidate));
  return card;
}

function renderMedia() {
  const hasCandidates = state.candidates.length > 0;
  ui.loading.hidden = !(state.loading && !hasCandidates);
  ui.empty.hidden = state.loading || hasCandidates;
  ui.mediaList.hidden = !hasCandidates;
  ui.mediaSummary.hidden = !hasCandidates;
  if (!hasCandidates) { renderEmpty(); ui.mediaList.replaceChildren(); return; }
  const active = document.activeElement; let focusInfo = null;
  if (active && ui.mediaList.contains(active)) {
    const card = active.closest('[data-url]'); if (card && active.dataset.action) focusInfo = { url: card.dataset.url, action: active.dataset.action, variantId: active.dataset.variantId || '' };
  }
  const scrollTop = ui.mediaList.scrollTop;
  ui.summaryTitle.textContent = `发现 ${state.candidates.length} 个可保存的视频`;
  const kinds = new Set(state.candidates.map((candidate) => candidate.kind));
  ui.summarySub.textContent = kinds.has(MEDIA_KIND.HLS) || kinds.has(MEDIA_KIND.DASH) ? '直链直接保存 · HLS / DASH 在本机合并为 MP4' : '选择后直接保存到本机，文件进入 Chrome 下载';
  const fragment = document.createDocumentFragment();
  state.candidates.forEach((candidate, index) => fragment.append(createMediaCard(candidate, index)));
  ui.mediaList.replaceChildren(fragment); ui.mediaList.scrollTop = scrollTop;
  if (focusInfo) {
    const card = [...ui.mediaList.querySelectorAll('[data-url]')].find((node) => node.dataset.url === focusInfo.url);
    const target = card ? [...card.querySelectorAll('[data-action]')].find((node) => node.dataset.action === focusInfo.action && (node.dataset.variantId || '') === focusInfo.variantId) : null;
    target?.focus({ preventScroll: true });
  }
}

async function inspectCandidate(candidate, { force = false } = {}) {
  if (!candidate || state.inspecting.has(candidate.url)) return;
  const url = candidate.url;
  state.inspecting.add(url); state.trayErrors.delete(url); renderMedia();
  try {
    const response = await send({ type: 'media.inspect', tabId: state.tabId, url, forceInspect: force === true });
    const current = state.candidates.find((item) => item.url === url);
    if (response?.ok) {
      if (current) current.inspect = { ok: true, variants: response.variants || [], duration: response.duration ?? null };
      state.trayErrors.delete(url);
    } else { state.trayErrors.set(url, response?.error?.message || '无法读取可用画质'); }
  } catch (error) { state.trayErrors.set(url, String(error?.message || '无法读取可用画质')); }
  finally { state.inspecting.delete(url); renderMedia(); }
}

function toggleVariants(candidate) {
  if (state.openTrayUrl === candidate.url) { state.openTrayUrl = null; renderMedia(); return; }
  state.openTrayUrl = candidate.url; state.trayErrors.delete(candidate.url); renderMedia();
  if (!candidate.inspect) inspectCandidate(candidate);
}

async function startDownload(candidate, variant, trigger) {
  const key = `${candidate.url}|${variant?.id || ''}`;
  if (state.busy.has(key)) return;
  state.busy.add(key); if (trigger) { trigger.disabled = true; trigger.classList.add('loading'); }
  try {
    const response = await send({ type: 'download.start', tabId: state.tabId, url: candidate.url, variantId: variant?.id || null });
    if (response.job) upsertJob(response.job);
    if (!response?.ok || response?.accepted === false) {
      if (response?.job?.id) { state.openTrayUrl = null; switchView('jobs'); renderJobs(); }
      throw new Error(response?.error?.message || response?.job?.error?.message || '无法开始下载');
    }
    state.openTrayUrl = null;
    switchView('jobs'); renderJobs();
    showToast('已加入下载队列，进度会显示在“下载记录”中。', 'success');
    setTimeout(() => { refreshJobs().catch(() => {}); }, 220);
  } catch (error) {
    showToast(String(error?.message || '无法开始下载'), 'error');
    if (trigger?.isConnected) { trigger.disabled = false; trigger.classList.remove('loading'); }
  } finally { state.busy.delete(key); }
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    try {
      const area = make('textarea'); area.value = text; area.style.position = 'fixed'; area.style.opacity = '0';
      document.body.append(area); area.select(); const ok = document.execCommand('copy'); area.remove(); return ok;
    } catch { return false; }
  }
}

async function handleMediaAction(action, candidate, buttonNode) {
  if (!candidate) return;
  if (action === 'download-best') return startDownload(candidate, null, buttonNode);
  if (action === 'toggle-variants') return toggleVariants(candidate);
  if (action === 'retry-inspect') return inspectCandidate(candidate, { force: true });
  if (action === 'download-variant') {
    const variantId = buttonNode.dataset.variantId;
    const variant = (candidate.inspect?.variants || []).find((item) => item.id === variantId);
    if (!variant) { showToast('所选画质已失效，请重新打开画质列表。', 'error'); return; }
    return startDownload(candidate, variant, buttonNode);
  }
  if (action === 'copy-url') {
    const ok = await copyText(candidate.url); showToast(ok ? '已复制源地址。' : '复制失败，请手动复制。', ok ? 'success' : 'error'); return;
  }
  if (action === 'dismiss-candidate') {
    try {
      const response = await send({ type: 'candidate.dismiss', tabId: state.tabId, url: candidate.url });
      applyPageResponse(response); if (state.openTrayUrl === candidate.url) state.openTrayUrl = null;
      renderAll(); showToast('已从当前页面隐藏，刷新页面后会重新检测。');
    } catch (error) { showToast(String(error?.message || '移除失败'), 'error'); }
  }
}

function upsertJob(job) {
  if (!job?.id) return;
  const index = state.jobs.findIndex((item) => item.id === job.id);
  if (index >= 0) state.jobs[index] = job; else state.jobs.unshift(job);
  updateCounts();
}

function applyJobs(jobs) {
  state.jobs = Array.isArray(jobs) ? jobs : []; updateCounts();
  if (state.view !== 'jobs') return;
  if (state.pointerDown) { state.jobsRenderPending = true; return; }
  renderJobs();
}

async function refreshJobs() {
  try { const response = await send({ type: 'jobs.list' }); if (response?.ok) applyJobs(response.jobs || []); } catch { /* popup can retry through events */ }
}

const JOB_STATUS_TEXT = {
  queued: '等待处理', preparing: '读取清单与分片', downloading: '正在下载', processing: '正在本机合并', saving: '正在写入文件',
  completed: '保存完成', failed: '下载失败', canceled: '已取消',
};

function createJobCard(job) {
  const card = make('article', 'job-card'); card.dataset.testid = 'job-card'; card.dataset.jobId = job.id; card.dataset.status = job.status;
  const active = ACTIVE_STATUSES.includes(job.status);
  const main = make('div', 'job-main');
  let iconName = 'download'; if (job.status === 'completed') iconName = 'check'; else if (job.status === 'failed') iconName = 'alert'; else if (job.status === 'canceled') iconName = 'close'; else if (job.status === 'processing' || job.status === 'preparing') iconName = 'film';
  const iconBox = make('div', `job-icon ${job.status}`); iconBox.append(icon(iconName, 17));
  const copy = make('div', 'job-copy'); const title = make('h3', 'job-title', job.title || '未命名视频'); title.title = job.title || ''; copy.append(title);
  const meta = make('div', 'job-meta');
  const kindName = job.source?.backend === 'meetube' ? 'MeTube' : job.kind === MEDIA_KIND.HLS ? 'HLS' : job.kind === MEDIA_KIND.DASH ? 'DASH' : '直链';
  const variantShort = job.source?.variantLabel ? String(job.source.variantLabel).split(' · ')[0] : '';
  [kindName, variantShort, formatJobTime(job.createdAt)].filter(Boolean).forEach((text) => meta.append(make('span', '', text)));
  copy.append(meta); main.append(iconBox, copy); card.append(main);

  if (active) {
    const progress = make('div', 'job-progress'); const track = make('div', 'progress'); track.setAttribute('role', 'progressbar');
    const percent = Math.max(0, Math.min(100, Math.round((Number(job.progress) || 0) * 100)));
    track.setAttribute('aria-valuemin', '0'); track.setAttribute('aria-valuemax', '100'); track.setAttribute('aria-valuenow', String(percent));
    const bar = make('div', 'progress-bar'); bar.style.width = `${percent}%`; track.append(bar); progress.append(track);
    const metaRow = make('div', 'progress-meta');
    const left = make('span', 'progress-state accent', JOB_STATUS_TEXT[job.status] || '处理中'); metaRow.append(left);
    let rightText = ''; const received = Number(job.bytesReceived) || 0; const total = Number(job.totalBytes) || 0;
    if ((job.status === 'downloading' || job.status === 'saving') && received > 0 && total > 0) rightText = `${formatBytes(received)} / ${formatBytes(total)} · ${percent}%`;
    else if (job.status === 'processing' && percent > 0) rightText = `${percent}%`;
    else if (job.status === 'saving') rightText = `正在完成 · ${percent}%`;
    else if (received > 0) rightText = formatBytes(received);
    metaRow.append(make('span', '', rightText || '请稍候')); progress.append(metaRow); card.append(progress);
  } else if (job.status === 'completed') {
    const done = make('div', 'job-carried status-completed'); done.append(icon('check', 14));
    const size = Number(job.bytesReceived) || 0;
    if (job.source?.backend === 'meetube') {
      const savedFile = String(job.savedPath || job.filename || '').split(/[\\/]/).pop();
      done.append(make('span', '', `已由本机 MeTube 保存${savedFile ? ` · ${savedFile}` : ''}${size ? ` · ${formatBytes(size)}` : ''}`));
    } else done.append(make('span', '', `已保存到 Chrome 下载目录${size ? ` · ${formatBytes(size)}` : ''}`));
    card.append(done);
  } else if (job.status === 'failed') {
    const error = make('div', 'job-carried status-failed'); error.append(make('strong', '', job.error?.message || '下载失败，请重试。'));
    if (job.error?.code) error.append(make('span', '', `错误代码：${job.error.code}`)); card.append(error);
  } else if (job.status === 'canceled') {
    const canceled = make('div', 'job-carried status-canceled'); canceled.append(icon('close', 13)); canceled.append(make('span', '', '任务已取消，可重新下载。')); card.append(canceled);
  }

  const actions = make('div', 'job-actions');
  if (active) {
    actions.append(make('span', 'spacer'));
    actions.append(button({ className: 'btn btn-danger-ghost', action: 'cancel-job', testId: 'cancel-job', label: '取消', iconName: 'close' }));
  } else if (job.status === 'completed') {
    if (job.downloadId) {
      actions.append(button({ className: 'btn btn-secondary', action: 'open-job', testId: 'open-job', label: '打开文件', iconName: 'open' }));
      actions.append(button({ className: 'btn btn-ghost', action: 'show-job', testId: 'show-job', label: '位置', iconName: 'folder' }));
    }
    actions.append(make('span', 'spacer'));
    actions.append(button({ className: 'btn btn-ghost btn-icon', action: 'retry-job', testId: 'retry-job', iconName: 'retry', title: '再次下载', ariaLabel: '再次下载' }));
    actions.append(button({ className: 'btn btn-ghost btn-icon', action: 'remove-job', testId: 'remove-job', iconName: 'close', title: '移除记录', ariaLabel: '移除记录' }));
  } else if (job.status === 'failed') {
    actions.append(button({ className: 'btn btn-primary', action: 'retry-job', testId: 'retry-job', label: '重试', iconName: 'retry' }));
    actions.append(make('span', 'spacer'));
    actions.append(button({ className: 'btn btn-ghost btn-icon', action: 'remove-job', testId: 'remove-job', iconName: 'close', title: '移除记录', ariaLabel: '移除记录' }));
  } else {
    actions.append(button({ className: 'btn btn-secondary', action: 'retry-job', testId: 'retry-job', label: '重新下载', iconName: 'retry' }));
    actions.append(make('span', 'spacer'));
    actions.append(button({ className: 'btn btn-ghost btn-icon', action: 'remove-job', testId: 'remove-job', iconName: 'close', title: '移除记录', ariaLabel: '移除记录' }));
  }
  card.append(actions); return card;
}

function renderJobs() {
  const jobs = state.jobs;
  ui.jobsEmpty.hidden = jobs.length > 0; ui.jobsList.hidden = jobs.length === 0;
  if (!jobs.length) { ui.jobsList.replaceChildren(); ui.jobsSummary.textContent = '保存过的视频会出现在这里'; ui.clearFinished.hidden = true; return; }
  const active = jobs.filter((job) => ACTIVE_STATUSES.includes(job.status)).length;
  const finished = jobs.filter((job) => TERMINAL_STATUSES.includes(job.status)).length;
  ui.jobsSummary.textContent = active > 0 ? `${active} 个任务进行中 · 共 ${jobs.length} 条记录` : `共 ${jobs.length} 条记录 · 都已处理完毕`;
  ui.clearFinished.hidden = finished === 0;
  const activeElement = document.activeElement; let focusInfo = null;
  if (activeElement && ui.jobsList.contains(activeElement)) {
    const card = activeElement.closest('[data-job-id]'); if (card && activeElement.dataset.action) focusInfo = { jobId: card.dataset.jobId, action: activeElement.dataset.action };
  }
  const scrollTop = ui.jobsList.scrollTop; const fragment = document.createDocumentFragment();
  jobs.forEach((job) => fragment.append(createJobCard(job))); ui.jobsList.replaceChildren(fragment); ui.jobsList.scrollTop = scrollTop;
  if (focusInfo) {
    const card = [...ui.jobsList.children].find((node) => node.dataset.jobId === focusInfo.jobId);
    const target = card?.querySelector(`[data-action="${focusInfo.action}"]`); target?.focus({ preventScroll: true });
  }
}

async function onJobAction(action, jobId, trigger) {
  if (!jobId) return;
  if (trigger) trigger.disabled = true;
  try {
    if (action === 'cancel-job') {
      const response = await send({ type: 'jobs.cancel', jobId });
      if (!response?.ok) throw new Error(response?.error?.message || '取消失败');
      if (response.job) upsertJob(response.job); renderJobs(); showToast('已请求取消下载。');
    } else if (action === 'retry-job') {
      const response = await send({ type: 'jobs.retry', jobId });
      if (response.job) upsertJob(response.job);
      renderJobs();
      if (!response?.ok || response?.accepted === false) throw new Error(response?.error?.message || response?.job?.error?.message || '重试失败');
      showToast('已加入下载队列，正在重试。', 'success');
      setTimeout(() => { refreshJobs().catch(() => {}); }, 200);
    } else if (action === 'remove-job') {
      const response = await send({ type: 'jobs.remove', jobId });
      if (!response?.ok) throw new Error(response?.error?.message || '移除失败');
      state.jobs = response.jobs || state.jobs.filter((job) => job.id !== jobId); updateCounts(); renderJobs();
    } else if (action === 'open-job') {
      // chrome.downloads.open() must run inside the extension page that has
      // the user activation. Forwarding it through runtime.sendMessage to the
      // service worker loses the gesture and yields "User gesture required".
      // Call it synchronously from this click turn, before any await.
      const job = state.jobs.find((item) => item.id === jobId);
      if (!job?.downloadId) throw new Error('文件尚未保存完成，暂时无法打开。');
      await chrome.downloads.open(job.downloadId);
    } else if (action === 'show-job') {
      const response = await send({ type: 'jobs.show', jobId }); if (!response?.ok) throw new Error(response?.error?.message || '无法定位文件');
    }
  } catch (error) { showToast(String(error?.message || '操作失败'), 'error'); }
  finally { if (trigger?.isConnected) trigger.disabled = false; }
}

async function handleRefresh({ button = ui.refreshBtn, spin = true } = {}) {
  if (button) { button.disabled = true; if (spin) button.classList.add('spinning'); else button.textContent = '扫描中…'; }
  await refreshPage({ rescan: true });
  if (button?.isConnected) { button.disabled = false; button.classList.remove('spinning'); if (!spin) button.textContent = '重新扫描'; }
}

function wireEvents() {
  ui.settingsBtn.addEventListener('click', () => chrome.runtime.openOptionsPage());
  ui.refreshBtn.addEventListener('click', () => handleRefresh({ button: ui.refreshBtn, spin: true }));
  ui.emptyRefresh.addEventListener('click', () => handleRefresh({ button: ui.emptyRefresh, spin: false }));
  ui.tabMedia.addEventListener('click', () => switchView('media'));
  ui.tabJobs.addEventListener('click', () => switchView('jobs'));
  [ui.tabMedia, ui.tabJobs].forEach((tab) => tab.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft' || event.key === 'Home' || event.key === 'End') {
      event.preventDefault(); const next = (event.key === 'ArrowRight' || event.key === 'End') ? ui.tabJobs : ui.tabMedia; next.focus(); next.click();
    }
  }));
  ui.mediaList.addEventListener('click', (event) => {
    const control = event.target.closest('button[data-action]'); if (!control) return;
    const card = control.closest('[data-index]'); if (!card) return; const candidate = state.candidates[Number(card.dataset.index)];
    handleMediaAction(control.dataset.action, candidate, control);
  });
  ui.jobsList.addEventListener('click', (event) => {
    const control = event.target.closest('button[data-action]'); if (!control) return;
    const card = control.closest('[data-job-id]'); if (!card) return; onJobAction(control.dataset.action, card.dataset.jobId, control);
  });
  ui.jobsList.addEventListener('pointerdown', () => { state.pointerDown = true; });
  const releasePointer = () => { if (!state.pointerDown) return; state.pointerDown = false; rootWindow().setTimeout(() => { if (state.jobsRenderPending && !state.pointerDown) { state.jobsRenderPending = false; renderJobs(); } }, 80); };
  rootWindow().addEventListener('pointerup', releasePointer); rootWindow().addEventListener('pointercancel', releasePointer);
  ui.clearFinished.addEventListener('click', async () => {
    ui.clearFinished.disabled = true;
    try { const response = await send({ type: 'jobs.clearFinished' }); if (!response?.ok) throw new Error(response?.error?.message || '清除失败'); state.jobs = response.jobs || []; updateCounts(); renderJobs(); if (response.removed) showToast(`已清除 ${response.removed} 条已完成记录。`); }
    catch (error) { showToast(String(error?.message || '清除失败'), 'error'); }
    finally { ui.clearFinished.disabled = false; }
  });
  ui.favicon.addEventListener('error', () => { ui.favicon.hidden = true; ui.faviconFallback.hidden = false; });
  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === 'background.jobsChanged' && Array.isArray(message.jobs)) { applyJobs(message.jobs); return; }
    if (message?.type === 'background.tabChanged' && message.tabId === state.tabId) refreshPage({ silent: true }).catch(() => {});
  });
}
function rootWindow() { return window; }

async function init() {
  const params = new URLSearchParams(location.search); const requestedTab = Number(params.get('tabId'));
  if (Number.isInteger(requestedTab) && requestedTab > 0) state.tabId = requestedTab;
  try { ui.version.textContent = `v${chrome.runtime.getManifest().version}`; } catch { /* keep fallback */ }
  wireEvents();
  try { const response = await send({ type: 'settings.get' }); if (response?.ok) state.settings = normalizeSettings(response.settings); } catch { /* defaults are usable */ }
  await Promise.all([refreshJobs(), refreshPage({ rescan: true })]);
}

init().catch((error) => { state.loading = false; state.error = String(error?.message || '弹窗初始化失败'); renderAll(); });
