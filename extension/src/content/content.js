(function initVideoDownloadHelper(root) {
  'use strict';
  if (root.__vdhContentLoaded) return;
  root.__vdhContentLoaded = true;
  if (!root.chrome?.runtime?.id) return;

  const SETTINGS_KEY = 'vdh.settings.v1';
  const RETRY_MS = 1500;
  const records = new Map();
  let nextVideoId = 1;
  let showOverlay = true;
  let overlayPreference = 'best';
  let lastSnapshot = '';
  let positionFrame = 0;
  let pointerFrame = 0;
  let pointerPoint = null;
  let scanTimer = null;
  let metadataCache = { at: 0, value: null };

  loadSettings();
  scheduleScan(0);
  root.setInterval(() => scheduleScan(0), 2000);

  const observer = new MutationObserver(() => scheduleScan());
  if (document.documentElement) {
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }
  document.addEventListener('loadedmetadata', scheduleScan, true);
  document.addEventListener('loadeddata', scheduleScan, true);
  document.addEventListener('durationchange', scheduleScan, true);
  document.addEventListener('emptied', scheduleScan, true);
  root.addEventListener('scroll', schedulePositionUpdate, { passive: true, capture: true });
  root.addEventListener('resize', schedulePositionUpdate, { passive: true });
  // X (and many other players) place transparent controls/captions above the
  // <video>. Then mouseenter on the video itself never fires. Hit-test the
  // pointer against video geometry instead of trusting event.target.
  root.addEventListener('pointermove', onPointerMove, { passive: true, capture: true });
  root.addEventListener('pointerleave', () => { pointerPoint = null; for (const record of records.values()) if (record.visible) scheduleHide(record); });
  root.addEventListener('popstate', () => scheduleScan(0));

  if (root.chrome?.storage?.onChanged) {
    root.chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes[SETTINGS_KEY]) return;
      applySettings(changes[SETTINGS_KEY].newValue);
    });
  }
  if (root.chrome?.runtime?.onMessage) {
    root.chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message?.type === 'content.rescan') {
        scanNow();
        sendSnapshot(true).then(() => sendResponse({ ok: true }), () => sendResponse({ ok: false }));
        return true;
      }
      return undefined;
    });
  }

  async function loadSettings() {
    try {
      const stored = await root.chrome.storage.local.get(SETTINGS_KEY);
      applySettings(stored?.[SETTINGS_KEY]);
    } catch { /* default settings already applied */ }
  }

  function applySettings(raw) {
    showOverlay = raw?.showOverlay !== false;
    overlayPreference = raw?.preferredQuality === 'smallest' ? 'smallest' : 'best';
    for (const record of records.values()) {
      record.button.disabled = !showOverlay || record.busy;
      record.qualitySelect.disabled = !showOverlay || record.busy;
      if (!showOverlay) { record.visible = false; record.host.classList.remove('visible'); record.host.style.display = 'none'; }
      else updatePosition(record);
    }
  }

  function scheduleScan(delay = 180) {
    if (scanTimer) return;
    scanTimer = root.setTimeout(() => { scanTimer = null; scanNow(); }, delay);
  }

  function findVideos() {
    // Only query actual <video> elements. Walking every element for open shadow roots was measurably expensive on feed pages.
    return [...document.querySelectorAll('video')];
  }

  function scanNow() {
    for (const video of findVideos()) {
      if (!(video instanceof HTMLVideoElement)) continue;
      let record = records.get(video);
      if (!record) { record = createRecord(video); records.set(video, record); }
      const nextSrc = video.currentSrc || video.src || '';
      if (record.lastSrc !== nextSrc) { resetMapping(record); record.lastSrc = nextSrc; }
      updatePosition(record);
    }
    for (const [video, record] of records) {
      if (video.isConnected) continue;
      clearTimeout(record.hideTimer); clearTimeout(record.toastTimer); clearTimeout(record.variantsRetryTimer);
      record.host.remove(); records.delete(video);
    }
    sendSnapshot(false).catch(() => {});
  }

  function createRecord(video) {
    const host = document.createElement('div');
    host.setAttribute('data-vdh-overlay-host', '');
    host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;display:none;pointer-events:none;overflow:visible;margin:0;padding:0;border:0;background:transparent;';
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = overlayMarkup();
    (document.body || document.documentElement).appendChild(host);
    const button = shadow.querySelector('.vdh-save');
    const label = button.querySelector('.vdh-label');
    const qualityWrap = shadow.querySelector('.vdh-quality-wrap');
    const qualitySelect = shadow.querySelector('.vdh-quality');
    const toast = shadow.querySelector('.vdh-toast');
    const record = {
      video, host, shadow, button, label, qualityWrap, qualitySelect, toast, hideTimer: null, toastTimer: null, visible: false,
      busy: false, lastSrc: video.currentSrc || video.src || '',
      id: globalThis.crypto?.randomUUID ? crypto.randomUUID() : `vdh-video-${Date.now().toString(36)}-${nextVideoId++}`,
      canSave: null, stream: null, checkBusy: false, checkRequest: 0, retryCheckAt: 0, retryTimer: null,
      mediaKey: '', variants: [], variantsKey: '', variantsLoading: false, variantsRetryAt: 0, variantsRetryTimer: null, variantRequest: 0,
      selectedVariantId: null, variantsWanted: false,
    };
    button.addEventListener('click', (event) => {
      // Synthetic clicks from page scripts are untrusted; only a real user
      // gesture (or equivalent browser input) may start a download.
      if (!event.isTrusted) return;
      event.preventDefault(); event.stopPropagation(); quickDownload(record);
    });
    button.addEventListener('pointerdown', (event) => event.stopPropagation());
    button.addEventListener('mousedown', (event) => event.stopPropagation());
    button.addEventListener('touchstart', (event) => event.stopPropagation(), { passive: true });
    button.addEventListener('mouseenter', () => show(record));
    button.addEventListener('mouseleave', () => scheduleHide(record));
    button.addEventListener('focus', () => show(record));
    button.addEventListener('blur', () => scheduleHide(record));
    qualitySelect.addEventListener('change', () => {
      record.selectedVariantId = qualitySelect.value || null;
    });
    for (const node of [qualitySelect, qualityWrap]) {
      node.addEventListener('pointerdown', (event) => { event.stopPropagation(); requestOverlayVariants(record); });
      node.addEventListener('mousedown', (event) => event.stopPropagation());
      node.addEventListener('click', (event) => event.stopPropagation());
      node.addEventListener('touchstart', (event) => event.stopPropagation(), { passive: true });
      node.addEventListener('mouseenter', () => { show(record); requestOverlayVariants(record); });
      node.addEventListener('mouseleave', () => scheduleHide(record));
      node.addEventListener('focus', () => { show(record); requestOverlayVariants(record); });
      node.addEventListener('blur', () => scheduleHide(record));
    }
    video.addEventListener('mouseenter', () => show(record), { passive: true });
    video.addEventListener('mouseleave', () => scheduleHide(record), { passive: true });
    video.addEventListener('focusin', () => show(record), { passive: true });
    video.addEventListener('focusout', () => scheduleHide(record), { passive: true });
    return record;
  }

  function resetButton(record) {
    record.busy = false; record.button.disabled = !showOverlay; record.qualitySelect.disabled = !showOverlay;
    record.label.textContent = '保存视频';
  }

  function resetMapping(record) {
    resetButton(record);
    record.checkRequest += 1;
    record.canSave = null; record.stream = null; record.checkBusy = false; record.retryCheckAt = 0; record.mediaKey = '';
    record.variants = []; record.variantsKey = ''; record.variantsLoading = false; record.variantsRetryAt = 0; record.variantRequest += 1;
    record.selectedVariantId = null; record.variantsWanted = false;
    renderQuality(record);
    clearTimeout(record.retryTimer); record.retryTimer = null;
    clearTimeout(record.variantsRetryTimer); record.variantsRetryTimer = null;
  }

  function renderQuality(record) {
    const { qualityWrap, qualitySelect, variants } = record;
    if (!variants.length) {
      qualitySelect.replaceChildren();
      record.selectedVariantId = null;
      // A confirmed stream shows a lightweight placeholder. Variants are only
      // requested after the user actually moves to / focuses / presses the
      // quality control (see requestOverlayVariants), not on passive video hover.
      if (record.canSave === true && record.stream === true && record.mediaKey) {
        const option = document.createElement('option');
        option.value = ''; option.textContent = overlayPreference === 'smallest' ? '最小' : '最高';
        qualitySelect.append(option); qualitySelect.value = '';
        qualityWrap.hidden = false;
      } else {
        qualityWrap.hidden = true;
        qualitySelect.value = '';
      }
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const variant of variants) {
      const option = document.createElement('option');
      option.value = String(variant.id); option.textContent = String(variant.label || '清晰度');
      fragment.append(option);
    }
    qualitySelect.replaceChildren(fragment);
    const keep = record.selectedVariantId && variants.some((variant) => String(variant.id) === String(record.selectedVariantId));
    // Without an explicit choice, respect the user's configured popup preference
    // (best = first/highest, smallest = last/lowest in server-sorted order).
    const preferred = overlayPreference === 'smallest' ? variants[variants.length - 1] : variants[0];
    const selected = keep ? String(record.selectedVariantId) : String(preferred.id);
    qualitySelect.value = selected; record.selectedVariantId = selected;
    qualityWrap.hidden = false;
  }

  function clearOverlayVariants(record) {
    if (record.variantsRetryTimer) { clearTimeout(record.variantsRetryTimer); record.variantsRetryTimer = null; }
    record.variants = []; record.variantsKey = ''; record.variantsRetryAt = 0; record.variantsWanted = false;
    renderQuality(record);
  }

  function scheduleVariantsRetry(record, key) {
    if (record.variantsRetryTimer) return;
    const wait = Math.max(50, record.variantsRetryAt - Date.now());
    record.variantsRetryTimer = root.setTimeout(() => {
      record.variantsRetryTimer = null;
      if (!showOverlay || !record.visible || !record.variantsWanted || record.canSave !== true || record.stream !== true || record.mediaKey !== key) return;
      loadOverlayVariants(record, key);
    }, wait);
  }

  async function loadOverlayVariants(record, mediaKey) {
    const key = String(mediaKey || '');
    if (!key || record.canSave !== true || record.stream !== true || record.mediaKey !== key || record.variantsLoading || record.variantsKey === key) return;
    if (Date.now() < record.variantsRetryAt) {
      if (record.visible && record.variantsWanted) scheduleVariantsRetry(record, key);
      return;
    }
    record.variantsLoading = true; const requestId = ++record.variantRequest;
    let failed = false;
    try {
      const response = await send({
        type: 'content.quickVariants',
        media: { contextId: record.id, blob: String(record.video.currentSrc || '').startsWith('blob:'), urls: collectVideoSources(record.video).map((item) => item.url) },
      });
      if (requestId !== record.variantRequest || record.mediaKey !== key) return;
      if (response?.ok === true && response.stream === true && Array.isArray(response.variants) && response.variants.length) {
        if (record.variantsRetryTimer) { clearTimeout(record.variantsRetryTimer); record.variantsRetryTimer = null; }
        const responseKey = typeof response.mediaKey === 'string' && response.mediaKey ? response.mediaKey : key;
        // Bind the rendered options to the stream identity reported for this
        // probe; a later mapping change makes quickDownload's mediaKey check fail.
        record.mediaKey = responseKey; record.variantsKey = responseKey; record.variantsRetryAt = 0;
        record.variants = response.variants.slice(0, 24).map((variant) => ({ id: String(variant.id), label: String(variant.label || '清晰度') }));
      } else {
        // Transient failures are not a fact about this player: only a successful
        // probe owns the long-lived key cache. Keep the default save path alive
        // and retry at a bounded cadence while the overlay is visible.
        failed = true; record.variants = []; record.variantsKey = '';
      }
      renderQuality(record);
    } catch {
      if (requestId === record.variantRequest && record.mediaKey === key) {
        failed = true; record.variants = []; record.variantsKey = ''; renderQuality(record);
      }
    } finally {
      if (requestId === record.variantRequest) {
        record.variantsLoading = false;
        if (failed && record.mediaKey === key) {
          record.variantsRetryAt = Date.now() + RETRY_MS;
          if (record.visible && record.variantsWanted) scheduleVariantsRetry(record, key);
        }
      }
    }
  }

  function requestOverlayVariants(record) {
    record.variantsWanted = true;
    if (record.canSave === true && record.stream === true && record.mediaKey) loadOverlayVariants(record, record.mediaKey);
  }

  function overlayMarkup() {
    return `<style>
      :host{all:initial}
      .vdh-bar{position:absolute;top:12px;right:12px;display:flex;align-items:center;gap:6px;opacity:0;transform:translateY(-4px) scale(.98);transition:opacity .16s ease,transform .16s ease;pointer-events:none}
      :host(.visible) .vdh-bar{opacity:1;transform:none;pointer-events:auto}
      .vdh-quality-wrap{position:relative;display:inline-flex;align-items:center}
      .vdh-quality-wrap[hidden]{display:none}
      .vdh-quality-wrap::after{content:'';position:absolute;right:11px;top:50%;width:6px;height:6px;border-right:1.7px solid rgba(255,255,255,.78);border-bottom:1.7px solid rgba(255,255,255,.78);transform:translateY(-70%) rotate(45deg);pointer-events:none}
      .vdh-quality{appearance:none;-webkit-appearance:none;height:34px;max-width:124px;padding:0 27px 0 11px;border:1px solid rgba(255,255,255,.22);border-radius:11px;background:rgba(17,19,24,.86);color:#fff;box-shadow:0 8px 24px rgba(0,0,0,.28);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);font:600 12.5px/1 -apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;letter-spacing:.01em;cursor:pointer;outline:none;color-scheme:dark;-webkit-font-smoothing:antialiased}
      .vdh-quality:hover,.vdh-quality:focus-visible{border-color:#ea5a2a;background:rgba(29,31,38,.96)}
      .vdh-quality:focus-visible{outline:2px solid #fff;outline-offset:2px}
      .vdh-quality:disabled{opacity:.7;cursor:progress}
      .vdh-btn{display:inline-flex;align-items:center;gap:6px;height:34px;padding:0 12px 0 9px;border:1px solid rgba(255,255,255,.22);border-radius:11px;background:rgba(17,19,24,.86);color:#fff;box-shadow:0 8px 24px rgba(0,0,0,.28);backdrop-filter:blur(12px);-webkit-backdrop-filter:blur(12px);font:600 12.5px/1 -apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;letter-spacing:.01em;cursor:pointer;white-space:nowrap;-webkit-font-smoothing:antialiased}
      .vdh-btn:hover{background:#ea5a2a;border-color:transparent}
      .vdh-btn:active{transform:scale(.97)}
      .vdh-btn:focus-visible{outline:2px solid #fff;outline-offset:2px}
      .vdh-btn:disabled{opacity:.7;cursor:progress}
      .vdh-icon{width:17px;height:17px;display:block;flex:none}
      .vdh-toast{position:absolute;top:54px;right:12px;max-width:min(280px,calc(100% - 24px));padding:8px 10px;border-radius:9px;background:rgba(17,19,24,.93);color:#f8fafc;box-shadow:0 8px 24px rgba(0,0,0,.28);font:500 12px/1.5 -apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;pointer-events:none}
      .vdh-toast[hidden]{display:none}
      .vdh-toast[data-type='error']{background:rgba(127,29,29,.96);color:#fff}
      @media (prefers-reduced-motion:reduce){.vdh-bar{transition:none}}
    </style><div class="vdh-bar"><span class="vdh-quality-wrap" hidden><select class="vdh-quality" aria-label="下载清晰度" title="选择下载清晰度"></select></span><button class="vdh-btn vdh-save" type="button" aria-label="保存此视频" title="用 Video Download Helper 保存此视频"><svg class="vdh-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5v11m0 0 4.2-4.2M12 14.5l-4.2-4.2M5 19.2h14" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"/></svg><span class="vdh-label">保存视频</span></button></div><div class="vdh-toast" role="status" aria-live="polite" hidden></div>`;
  }

  function reveal(record) {
    if (!showOverlay) return;
    clearTimeout(record.hideTimer);
    clearTimeout(record.retryTimer); record.retryTimer = null;
    if (!record.video.isConnected) return;
    record.visible = true;
    updatePosition(record);
    record.host.classList.add('visible');
  }

  function show(record) {
    if (!showOverlay || !record.video.isConnected) return;
    clearTimeout(record.hideTimer);
    const hasHttpSource = collectVideoSources(record.video).length > 0;
    // HTTP(S) playback sources keep the instant save button, but the background
    // decides whether the candidate is a direct file or a stream manifest. Do
    // not duplicate that classification here or assume URL presence means direct.
    if (hasHttpSource && record.canSave !== false) reveal(record);
    if (record.canSave === null) {
      if (!record.checkBusy) verifySaveable(record);
      return;
    }
    // A first hover often happens before the network registry has seen the
    // manifest (or before an X timeline has loaded this row's HLS). Do not
    // cache that temporary false forever: retry after the cooldown.
    if (record.canSave === false) {
      if (record.checkBusy || Date.now() < record.retryCheckAt) return;
      verifySaveable(record);
      return;
    }
    if (!hasHttpSource) reveal(record);
  }

  async function verifySaveable(record) {
    if (record.checkBusy) return;
    record.checkBusy = true;
    const requestId = ++record.checkRequest;
    let saveable = false;
    let stream = false;
    let mediaKey = '';
    try {
      const response = await send({
        type: 'content.canQuickSave',
        media: { contextId: record.id, blob: String(record.video.currentSrc || '').startsWith('blob:'), urls: collectVideoSources(record.video).map((item) => item.url) },
      });
      saveable = response?.ok === true && response.saveable === true;
      stream = response?.stream === true;
      mediaKey = typeof response?.mediaKey === 'string' ? response.mediaKey : '';
    } catch { saveable = false; }
    finally { if (requestId === record.checkRequest) record.checkBusy = false; }
    if (requestId !== record.checkRequest) return;
    record.canSave = saveable; record.stream = saveable ? stream === true : null;
    record.retryCheckAt = Date.now() + RETRY_MS;
    record.mediaKey = saveable ? mediaKey : '';
    const pointerInside = () => {
      const rect = record.video.getBoundingClientRect();
      return Boolean(pointerPoint) && pointerPoint.x >= rect.left && pointerPoint.x <= rect.right && pointerPoint.y >= rect.top && pointerPoint.y <= rect.bottom;
    };
    if (saveable) {
      if (stream && mediaKey) {
        // Show the button and placeholder immediately; probing is deferred
        // until the quality control is actually focused/pressed/entered.
        renderQuality(record);
      } else if (record.variants.length || record.variantsKey) {
        clearOverlayVariants(record);
      }
      // Only reveal if the pointer is still over this video (or it was already
      // being shown via a native mouseenter/focus path).
      if (record.visible || pointerInside()) reveal(record);
    } else {
      clearOverlayVariants(record);
      record.visible = false; record.host.classList.remove('visible'); record.host.style.display = 'none';
      // If the user keeps the pointer on this video (common on X timelines where
      // the manifest arrives after first hover), silently re-check after the
      // cooldown instead of leaving a permanently hidden overlay.
      clearTimeout(record.retryTimer);
      record.retryTimer = root.setTimeout(() => { record.retryTimer = null; if (pointerInside()) show(record); }, RETRY_MS);
    }
  }

  function scheduleHide(record) {
    clearTimeout(record.hideTimer);
    record.hideTimer = root.setTimeout(() => {
      const active = record.shadow.activeElement;
      if (record.button.matches(':hover') || record.qualitySelect.matches(':hover')
        || active === record.button || active === record.qualitySelect || record.button.disabled) return;
      record.visible = false; record.variantsWanted = false;
      record.host.classList.remove('visible');
    }, 280);
  }

  function updatePosition(record) {
    const { video, host } = record;
    if (!showOverlay || !video.isConnected) { host.style.display = 'none'; return; }
    const rect = video.getBoundingClientRect();
    const style = root.getComputedStyle(video);
    // HLS/DASH players (including X) expose a blob: URL on the video even
    // though the extension can still save the real stream from the network.
    // The button belongs on every sufficiently visible video, not only on
    // direct-file pages. If no saveable stream exists, clicking explains why.
    const maySave = collectVideoSources(video).length > 0 || record.canSave !== false;
    const usable = maySave && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity) !== 0 && rect.width >= 140 && rect.height >= 80
      && rect.bottom > 4 && rect.right > 4 && rect.top < root.innerHeight - 4 && rect.left < root.innerWidth - 4;
    if (!usable) { host.style.display = 'none'; return; }
    host.style.display = 'block';
    host.style.left = `${Math.round(rect.left)}px`; host.style.top = `${Math.round(rect.top)}px`;
    host.style.width = `${Math.round(rect.width)}px`; host.style.height = `${Math.round(rect.height)}px`;
  }

  function schedulePositionUpdate() {
    if (positionFrame) return;
    positionFrame = root.requestAnimationFrame(() => { positionFrame = 0; for (const record of records.values()) updatePosition(record); });
  }

  function onPointerMove(event) {
    pointerPoint = { x: Number(event.clientX), y: Number(event.clientY) };
    if (pointerFrame) return;
    pointerFrame = root.requestAnimationFrame(() => {
      pointerFrame = 0; if (!pointerPoint || !showOverlay) return;
      for (const record of records.values()) {
        if (!record.video.isConnected) continue;
        const rect = record.video.getBoundingClientRect();
        const inside = pointerPoint.x >= rect.left && pointerPoint.x <= rect.right && pointerPoint.y >= rect.top && pointerPoint.y <= rect.bottom;
        if (inside) {
          if (!record.visible && rect.width >= 140 && rect.height >= 80) show(record);
        } else if (record.visible) scheduleHide(record);
      }
    });
  }

  function showToast(record, text, type = 'info') {
    record.toast.textContent = String(text || '').slice(0, 180);
    record.toast.dataset.type = type;
    record.toast.hidden = false;
    clearTimeout(record.toastTimer);
    record.toastTimer = root.setTimeout(() => { record.toast.hidden = true; }, type === 'error' ? 5200 : 3600);
  }

  async function quickDownload(record) {
    if (record.busy || !showOverlay) return;
    record.busy = true; record.button.disabled = true; record.qualitySelect.disabled = true; record.label.textContent = '正在加入…';
    try {
      const urls = collectVideoSources(record.video).map((item) => item.url);
      const selectedLabel = record.selectedVariantId && record.qualitySelect.selectedIndex >= 0
        ? String(record.qualitySelect.options[record.qualitySelect.selectedIndex]?.textContent || '') : '';
      const response = await send({
        type: 'content.quickDownload',
        media: {
          urls, contextId: record.id, blob: String(record.video.currentSrc || '').startsWith('blob:'),
          title: getVideoTitle(record.video, metadata()), variantId: record.selectedVariantId || null, mediaKey: record.mediaKey || null,
        },
      });
      if (!response?.ok || response?.accepted === false) {
        throw new Error(response?.error?.message || response?.job?.error?.message || '无法开始下载，请点击工具栏图标重试');
      }
      record.label.textContent = '已加入下载';
      showToast(record, selectedLabel ? `已加入下载 ${selectedLabel}。进度可在工具栏图标中查看。` : '已加入下载队列。进度可在工具栏图标中查看。', 'success');
      root.setTimeout(() => { if (record.video.isConnected) resetButton(record); }, 6000);
    } catch (error) {
      resetButton(record);
      showToast(record, String(error?.message || '下载失败').slice(0, 150), 'error');
    }
  }

  function send(message) {
    return new Promise((resolve, reject) => {
      try {
        root.chrome.runtime.sendMessage(message, (response) => {
          const error = root.chrome.runtime.lastError;
          if (error) reject(new Error(error.message || '扩展后台不可用'));
          else resolve(response);
        });
      } catch (error) { reject(error); }
    });
  }

  function collectVideoSources(video) {
    const urls = []; const seen = new Set();
    const add = (value, mimeType = '') => {
      if (!value) return;
      try {
        const url = new URL(String(value), location.href);
        if (!/^https?:$/.test(url.protocol)) return;
        const href = url.href; if (seen.has(href)) return; seen.add(href);
        urls.push({ url: href, mimeType: String(mimeType || '').split(';')[0].trim() });
      } catch { /* ignore malformed source */ }
    };
    const current = video.currentSrc || video.src || '';
    add(current, video.getAttribute('type') || '');
    for (const source of video.querySelectorAll('source')) add(source.src || source.getAttribute('src') || '', source.type || '');
    return urls;
  }

  function metaContent(selector) {
    const node = document.querySelector(selector); return node ? String(node.getAttribute('content') || '').trim() : '';
  }

  function parseIsoDuration(value) {
    const match = /^P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(String(value || '').trim());
    if (!match) return null;
    const n = (part) => part === undefined ? 0 : Number(part);
    const total = n(match[1]) * 365 * 86400 + n(match[2]) * 30 * 86400 + n(match[3]) * 86400 + n(match[4]) * 3600 + n(match[5]) * 60 + n(match[6]);
    return Number.isFinite(total) && total > 0 ? total : null;
  }

  function findVideoJsonLd(value, depth = 0) {
    if (!value || depth > 6) return null;
    if (Array.isArray(value)) { for (const item of value) { const found = findVideoJsonLd(item, depth + 1); if (found) return found; } return null; }
    if (typeof value !== 'object') return null;
    const type = Array.isArray(value['@type']) ? value['@type'] : [value['@type']];
    if (type.some((name) => /VideoObject|Movie/i.test(String(name || '')))) return value;
    for (const key of ['@graph', 'mainEntity', 'itemListElement', 'video']) { const found = findVideoJsonLd(value[key], depth + 1); if (found) return found; }
    return null;
  }

  function metadata() {
    const now = Date.now();
    if (metadataCache.value && now - metadataCache.at < 3000) return metadataCache.value;
    let jsonLd = null;
    for (const script of [...document.querySelectorAll('script[type="application/ld+json"]')].slice(0, 8)) {
      try { jsonLd = findVideoJsonLd(JSON.parse(script.textContent || '')); if (jsonLd) break; } catch { /* malformed JSON-LD is common */ }
    }
    const absolute = (value) => { if (!value) return ''; try { const url = new URL(String(value), location.href); return /^https?:$/.test(url.protocol) ? url.href : ''; } catch { return ''; } };
    let thumb = jsonLd?.thumbnailUrl;
    if (Array.isArray(thumb)) thumb = thumb[0]; if (thumb && typeof thumb === 'object') thumb = thumb.url || thumb.contentUrl;
    const durationFromLd = parseIsoDuration(jsonLd?.duration);
    const value = {
      title: String(jsonLd?.name || metaContent('meta[property="og:title"]') || metaContent('meta[name="twitter:title"]') || document.title || location.hostname).replace(/\s+/g, ' ').trim().slice(0, 240),
      poster: absolute(thumb || metaContent('meta[property="og:image"]') || metaContent('meta[name="twitter:image"]')) || '',
      duration: durationFromLd,
      width: Number(jsonLd?.width) || Number(jsonLd?.videoQuality?.width) || null,
      height: Number(jsonLd?.height) || Number(jsonLd?.videoQuality?.height) || null,
    };
    metadataCache = { at: now, value };
    return value;
  }

  function xStatusIdentity() {
    const match = /^\/([^/]+)\/status\/(\d+)/.exec(location.pathname);
    const rawHandle = match?.[1] || '';
    const handle = rawHandle && !['home', 'explore', 'search', 'i', 'notifications', 'messages', 'status'].includes(rawHandle.toLowerCase()) ? rawHandle : '';
    return { handle, statusId: match?.[2] || '' };
  }

  function xHasTweetContent(node) {
    return Boolean(node?.querySelector?.('[data-testid="tweetText"], [data-testid="User-Name"]'));
  }

  function getXContextScope(video) {
    const host = location.hostname.toLowerCase();
    if (!/(^|\.)(x|twitter)\.com$/.test(host)) return null;
    const article = video.closest('article') || video.closest('[data-testid="tweet"]');
    if (article) return article;
    // X can portal the <video> out of its tweet article (timeline media layer
    // or focused video dialog). A dialog with tweet copy is already scoped;
    // otherwise use the tweet containing this video's status id, or the
    // article rectangle under the video. Never borrow the first timeline tweet.
    const dialog = video.closest('[role="dialog"]');
    if (dialog && xHasTweetContent(dialog)) return dialog;
    const { statusId } = xStatusIdentity();
    const articles = [...new Set(document.querySelectorAll('article, [data-testid="tweet"]'))];
    if (statusId) {
      const matching = articles.find((node) => [...node.querySelectorAll('a[href]')].some((link) => {
        const href = String(link.getAttribute('href') || '');
        return href.includes(`/status/${statusId}`) && xHasTweetContent(node);
      }));
      if (matching) return matching;
    }
    const videoRect = video.getBoundingClientRect();
    if (videoRect.width > 0 && videoRect.height > 0) {
      let best = null; let bestArea = 0;
      for (const node of articles) {
        const rect = node.getBoundingClientRect();
        const width = Math.max(0, Math.min(videoRect.right, rect.right) - Math.max(videoRect.left, rect.left));
        const height = Math.max(0, Math.min(videoRect.bottom, rect.bottom) - Math.max(videoRect.top, rect.top));
        const area = width * height;
        if (area > bestArea) { best = node; bestArea = area; }
      }
      // Require a substantial overlap so a floating mini-player parked over a
      // list cannot be attributed to an unrelated tweet underneath it.
      if (best && bestArea >= videoRect.width * videoRect.height * 0.25) return best;
    }
    if (dialog) return dialog;
    // Legacy focused layouts: only a single-status permalink may borrow the
    // page's conversation context; timelines must not guess.
    return statusId ? document : null;
  }

  function xFallbackTitle(video) {
    const { handle, statusId } = xStatusIdentity();
    if (handle) return `@${handle} 的视频`;
    if (statusId) return `X 视频 ${statusId}`;
    const source = String(video?.currentSrc || video?.src || '');
    let hash = 2166136261;
    for (const char of `${location.pathname}|${source}`) { hash ^= char.charCodeAt(0); hash = Math.imul(hash, 16777619) >>> 0; }
    return `X 视频 ${hash.toString(36).slice(0, 8)}`;
  }

  function getVideoTitle(video, pageMeta) {
    const clean = (value) => String(value || '').replace(/\s+/g, ' ').trim();
    const host = location.hostname.toLowerCase();
    if (/(^|\.)(x|twitter)\.com$/.test(host)) {
      const article = getXContextScope(video);
      const text = article?.querySelector('[data-testid="tweetText"]')?.textContent;
      // A timeline can contain many video tweets. The page title is the same
      // for all of them; author + tweet copy is the only useful local identity.
      let handle = [...(article?.querySelectorAll('[data-testid="User-Name"] a[href^="/"]') || [])]
        .map((link) => String(link.getAttribute('href') || '').split('/')[1] || '')
        .find((value) => value && !['home', 'explore', 'search', 'i', 'notifications', 'messages'].includes(value));
      if (!handle) handle = xStatusIdentity().handle;
      if (clean(text)) {
        const compact = clean(text);
        const summary = [...compact].length > 110 ? `${[...compact].slice(0, 108).join('').trimEnd()}…` : compact;
        return `${handle ? `@${handle}：` : ''}${summary}`.slice(0, 200);
      }
      if (handle) return `@${handle} 的视频`;
      // "X" is the site name, not a video title. Keep unattributed X rows
      // distinct instead of saving every one of them as X.mp4.
      return xFallbackTitle(video);
    }
    if (/(^|\.)youtube\.com$/.test(host)) {
      const title = document.querySelector('h1.ytd-watch-metadata yt-formatted-string, h1.title yt-formatted-string, h1 yt-formatted-string')?.textContent;
      if (clean(title)) return clean(title).slice(0, 200);
    }
    if (/(^|\.)bilibili\.com$/.test(host)) {
      const title = document.querySelector('h1.video-title, .video-title')?.textContent;
      if (clean(title)) return clean(title).slice(0, 200);
    }
    const figureCaption = video.closest('figure')?.querySelector('figcaption')?.textContent;
    if (clean(figureCaption)) return clean(figureCaption).slice(0, 200);
    return pageMeta.title || document.title || location.hostname;
  }

  function getVideoPoster(video, pageMeta) {
    if (/^https?:/i.test(String(video.poster || ''))) return video.poster;
    const article = video.closest('article') || video.closest('[data-testid="tweet"]');
    if (article) {
      const image = article.querySelector('[data-testid="tweetPhoto"] img[src], img[src*="amplify_video_thumb"], img[src*="ext_tw_video_thumb"], img[src*="tweet_video_thumb"]');
      const source = image?.currentSrc || image?.src || '';
      if (/^https?:/i.test(source)) return source;
    }
    return pageMeta.poster || '';
  }

  function buildSnapshot() {
    const pageMeta = metadata();
    const media = [];
    const opaqueVideos = [];
    let opaqueCount = 0;
    for (const [video, record] of records) {
      if (!video.isConnected) continue;
      const sources = collectVideoSources(video);
      const isBlob = /^blob:/i.test(String(video.currentSrc || video.src || ''));
      if (isBlob || (video.currentSrc && sources.length === 0)) opaqueCount += 1;
      const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : pageMeta.duration;
      const width = video.videoWidth > 0 ? video.videoWidth : pageMeta.width;
      const height = video.videoHeight > 0 ? video.videoHeight : pageMeta.height;
      const poster = getVideoPoster(video, pageMeta);
      const title = getVideoTitle(video, pageMeta);
      if (!sources.length) {
        // MSE/blob players hide the real HLS/DASH URL behind a blob. Keep only
        // local metadata, in visual order, so the background can pair these
        // contexts with network-only stream candidates without guessing titles.
        if (opaqueCount > 0 && (isBlob || video.currentSrc)) {
          opaqueVideos.push({
            id: record.id, title, poster, duration, width, height,
            playing: !video.paused && !video.ended,
          });
        }
        continue;
      }
      sources.forEach((source, index) => media.push({
        url: source.url, mimeType: source.mimeType, title, poster, duration, width, height, isCurrent: index === 0,
      }));
    }
    return {
      type: 'content.mediaSnapshot', pageUrl: location.href, pageTitle: pageMeta.title || document.title,
      pageMeta, media: media.slice(0, 24), opaqueVideos: opaqueVideos.slice(0, 24), opaqueCount,
    };
  }

  async function sendSnapshot(force) {
    const snapshot = buildSnapshot();
    const fingerprint = JSON.stringify(snapshot);
    if (!force && fingerprint === lastSnapshot) return;
    lastSnapshot = fingerprint;
    await send(snapshot);
  }
})(typeof window !== 'undefined' ? window : globalThis);
