import { MEDIA_KIND } from './constants.js';
import { extensionFromMime, extensionFromUrl } from './naming.js';

export const HLS_MIME_TYPES = Object.freeze(['application/vnd.apple.mpegurl', 'application/x-mpegurl', 'audio/mpegurl', 'audio/x-mpegurl']);
export const DASH_MIME_TYPES = Object.freeze(['application/dash+xml']);
const DIRECT_EXTENSIONS = new Set(['mp4', 'm4v', 'webm', 'mov', 'mkv', 'ogv', 'mp3', 'm4a', 'aac', 'flac', 'wav', 'ogg']);
const SEGMENT_EXTENSIONS = new Set(['ts', 'm4s', 'm4f', 'cmfv', 'cmfa', 'aac', 'key', 'vtt', 'm3u8', 'mpd']);

export function normalizeHttpUrl(value) {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.hash = '';
    return url.href;
  } catch {
    return null;
  }
}

export function hostnameOf(value) {
  try { return new URL(value).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}

export function getPathExtension(value) {
  try {
    const match = /\.([a-z0-9]{2,5})$/i.exec(new URL(value).pathname);
    return match ? match[1].toLowerCase() : '';
  } catch { return ''; }
}

// googlevideo URLs are deliberately not treated as generic direct files:
// YouTube web uses proprietary SABR/range protocols behind them. A real
// provider plan (when standard HLS/direct URLs are explicitly exposed) does
// not pass through this generic classifier.
export function isFilteredMediaHost(value) {
  try { return /(^|\.)googlevideo\.com$/i.test(new URL(value).hostname); } catch { return false; }
}

// Legacy generic manifests use numeric ids (hls:1, dash:0). Site plans add
// stable provider keys after the same prefix (dash:bili:16:640x360:avc).
export function isValidVariantId(kind, value) {
  if (kind !== MEDIA_KIND.HLS && kind !== MEDIA_KIND.DASH) return false;
  return new RegExp(`^${kind}:[A-Za-z0-9._:-]{1,180}$`).test(String(value || ''));
}

/**
 * Classify a media URL as direct / HLS / DASH. Segments and DRM license
 * endpoints deliberately return null. `resourceType` uses webRequest names
 * ('media', 'xmlhttprequest', 'dom', ...).
 */
export function classifyMediaUrl(value, { resourceType = '', contentType = '' } = {}) {
  let url;
  try { url = new URL(value); } catch { return null; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  if (isFilteredMediaHost(url.href)) return null;
  const ext = getPathExtension(url.href);
  const mime = String(contentType || '').toLowerCase().split(';')[0].trim();
  if (HLS_MIME_TYPES.includes(mime) || ext === 'm3u8') return MEDIA_KIND.HLS;
  if (DASH_MIME_TYPES.includes(mime) || ext === 'mpd') return MEDIA_KIND.DASH;
  if (SEGMENT_EXTENSIONS.has(ext)) return null;
  if (DIRECT_EXTENSIONS.has(ext)) {
    // A raw document loaded straight into the tab or a <video>/<audio> request
    // is a complete file. Arbitrary XHR .mp4 responses are usually MSE parts.
    if (['media', 'object', 'dom', 'main_frame', ''].includes(resourceType)) return MEDIA_KIND.DIRECT;
    return null;
  }
  if (resourceType === 'dom' && /^(video|audio)\//.test(mime)) return MEDIA_KIND.DIRECT;
  if (resourceType === 'media' && /^(video|audio)\//.test(mime) && mime !== 'video/mp2t' && mime !== 'video/iso.segment') return MEDIA_KIND.DIRECT;
  return null;
}

export function chooseExtension({ kind, url, mimeType, fileName } = {}) {
  if (kind === MEDIA_KIND.HLS || kind === MEDIA_KIND.DASH) return 'mp4';
  if (fileName) {
    const fromName = extensionFromUrl('https://x.invalid/' + encodeURIComponent(fileName));
    if (fromName) return fromName;
  }
  return extensionFromUrl(url) || extensionFromMime(mimeType) || (String(mimeType || '').startsWith('audio/') ? 'm4a' : 'mp4');
}

export function variantRank(variant) {
  return [Number(variant?.height) || 0, Number(variant?.width) || 0, Number(variant?.bandwidth ?? variant?.bitrate) || 0];
}

export function sortVariants(variants = []) {
  return [...variants].sort((left, right) => {
    const a = variantRank(right); const b = variantRank(left);
    return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  });
}

export function pickDefaultVariant(variants = [], preference = 'best') {
  const usable = variants.filter((variant) => variant && !variant.live && !variant.disabled);
  if (!usable.length) return null;
  const sorted = sortVariants(usable);
  return preference === 'smallest' ? sorted[sorted.length - 1] : sorted[0];
}

export function variantLabel(variant) {
  if (!variant) return '自适应';
  const parts = [];
  const height = Number(variant.height);
  parts.push(Number.isFinite(height) && height > 0 ? `${Math.round(height)}p` : (variant.label || '自适应'));
  const fps = Number(variant.fps);
  if (Number.isFinite(fps) && fps > 30) parts.push(`${Math.round(fps)} fps`);
  const codecs = variant.codecs || [variant.codec, variant.audioCodec].filter(Boolean).join(' + ');
  if (codecs) parts.push(String(codecs).toUpperCase());
  return parts.join(' · ');
}
