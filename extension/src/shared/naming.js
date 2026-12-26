import { DEFAULT_SETTINGS, SETTINGS_LIMITS } from './constants.js';

const ILLEGAL_FILENAME = /[<>:"/\\|?*\u0000-\u001f\u007f]/g;
const RESERVED_WINDOWS_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const TEMPLATE_TOKEN = /\{(title|domain|date|quality)\}/g;
const X_GENERIC_PAGE_TITLE = /^(?:x|twitter|home\s*\/\s*x|home on x|x\.?\s+it[’']s what[’']s happening\s*\/\s*x|x\s*上的.*\/\s*x)$/i;

function hostFromUrl(value) {
  try { return new URL(value).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}

function fallbackClock(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
}

/**
 * X exposes the page title "X" on timelines, and YouTube exposes "- YouTube".
 * Those are site names, not video titles; never let them become the filename.
 * Prefer the author/status identity available in the URL, then a local clock.
 */
export function resolveVideoTitle({ title, pageUrl, now = new Date() } = {}) {
  const raw = String(title || '').replace(/\s+/g, ' ').trim();
  const host = hostFromUrl(pageUrl);
  const isX = /(^|\.)(x|twitter)\.com$/i.test(host);
  const isYouTube = /(^|\.)youtube\.com$/i.test(host);
  if (isX && (!raw || X_GENERIC_PAGE_TITLE.test(raw))) {
    try {
      const url = new URL(pageUrl);
      const status = /^\/([^/]+)\/status\/(\d+)/.exec(url.pathname);
      if (status) {
        const handle = status[1];
        if (handle && !['i', 'home', 'explore', 'search', 'notifications', 'messages', 'status'].includes(handle.toLowerCase())) return `@${handle} 的视频`;
        return `X 视频 ${status[2]}`;
      }
    } catch { /* fall through to the clock */ }
    return `X 视频 ${fallbackClock(now)}`;
  }
  if (isYouTube && (!raw || /^(?:-\s*)?youtube$/i.test(raw))) {
    try {
      const url = new URL(pageUrl);
      const id = url.searchParams.get('v') || /^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]+)/.exec(url.pathname)?.[1] || '';
      if (id) return `YouTube 视频 ${id}`;
    } catch { /* fall through to the clock */ }
    return `YouTube 视频 ${fallbackClock(now)}`;
  }
  return raw || `视频 ${fallbackClock(now)}`;
}

/**
 * Turn arbitrary page text into a single safe filename component.
 * Slashes are replaced (never interpreted), bidi controls are dropped, and
 * Windows device names are prefixed so the file can be moved across systems.
 */
export function sanitizeFilename(value, fallback = 'video', maxLength = 120) {
  const normalized = String(value ?? '')
    .normalize('NFKC')
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(ILLEGAL_FILENAME, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  let result = Array.from(normalized).slice(0, Math.max(1, maxLength)).join('').replace(/[. ]+$/g, '').replace(/^[. ]+/g, '').trim();
  if (!result) result = Array.from(String(fallback || 'video').replace(ILLEGAL_FILENAME, ' ').replace(/[. ]+/g, ' ').trim()).slice(0, maxLength).join('') || 'video';
  if (RESERVED_WINDOWS_NAME.test(result)) result = '_' + result;
  return result;
}

export function sanitizeDownloadFolder(input) {
  if (input === undefined || input === null) return DEFAULT_SETTINGS.downloadFolder;
  const raw = String(input).trim();
  if (!raw) return '';
  const segments = raw.split(/[\\/]+/)
    .map((segment) => segment.trim())
    .filter((segment) => segment && segment !== '.' && segment !== '..')
    .map((segment) => sanitizeFilename(segment, '', 40))
    .filter(Boolean)
    .slice(0, SETTINGS_LIMITS.maxFolderDepth);
  return segments.join('/');
}

export function applyTemplate(template, variables = {}) {
  const source = String(template || '').slice(0, SETTINGS_LIMITS.maxTemplateLength);
  return source.replace(TEMPLATE_TOKEN, (match, token) => {
    const value = variables[token];
    return value === undefined || value === null ? '' : String(value);
  });
}

export function formatDateStamp(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

export function buildDownloadPath({ title, ext, template, folder, quality, domain, now = new Date() } = {}) {
  const safeExt = String(ext || 'mp4').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6) || 'mp4';
  const safeTitle = sanitizeFilename(title, 'video', 140);
  const baseTemplate = String(template || DEFAULT_SETTINGS.filenameTemplate);
  const rendered = applyTemplate(baseTemplate, {
    title: safeTitle,
    domain: String(domain || '').trim().replace(/^www\./i, '').toLowerCase(),
    date: formatDateStamp(now),
    quality: String(quality || ''),
  });
  const base = sanitizeFilename(rendered || safeTitle, safeTitle, 120);
  const fileName = `${base}.${safeExt}`;
  const cleanFolder = sanitizeDownloadFolder(folder);
  return cleanFolder ? `${cleanFolder}/${fileName}` : fileName;
}

export function extensionFromMime(mimeType = '') {
  const mime = String(mimeType).toLowerCase().split(';')[0].trim();
  const map = {
    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'video/x-matroska': 'mkv',
    'video/x-m4v': 'm4v', 'video/ogg': 'ogv', 'audio/mpeg': 'mp3', 'audio/mp4': 'm4a',
    'audio/aac': 'aac', 'audio/flac': 'flac', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/ogg': 'ogg',
  };
  return map[mime] || null;
}

export function extensionFromUrl(url) {
  try {
    const pathname = new URL(url).pathname;
    const match = /\.([a-z0-9]{2,5})$/i.exec(pathname);
    const ext = match?.[1]?.toLowerCase();
    return ['mp4', 'm4v', 'webm', 'mov', 'mkv', 'ogv', 'mp3', 'm4a', 'aac', 'flac', 'wav', 'ogg'].includes(ext) ? ext : null;
  } catch {
    return null;
  }
}

export function parseContentDisposition(header) {
  const value = String(header || '');
  if (!value) return null;
  const extended = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(value);
  if (extended) {
    try { return sanitizeFilename(decodeURIComponent(extended[2].trim().replace(/^"|"$/g, '')), 'video', 140); } catch { /* fall through */ }
  }
  const quoted = /filename\s*=\s*"((?:\\.|[^"\\])*)"/i.exec(value);
  if (quoted) return sanitizeFilename(quoted[1].replace(/\\([\\"])/g, '$1'), 'video', 140);
  const bare = /filename\s*=\s*([^;]+)/i.exec(value);
  if (bare) return sanitizeFilename(bare[1].trim().replace(/^"|"$/g, ''), 'video', 140);
  return null;
}
