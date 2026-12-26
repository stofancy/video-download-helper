// Lightweight three-level logger shared by the service worker and offscreen engine.
// Logs go to DevTools console and a bounded chrome.storage.session ring buffer.
const LOG_KEY = 'vdh.logs.v1';
const MAX_LOGS = 200;
const LEVELS = { info: 1, warn: 2, error: 3 };
let threshold = 1;
let writeQueue = Promise.resolve();

export function normalizeLogLevel(value) {
  return value === 'warn' || value === 'error' ? value : 'info';
}

export function configureLogger({ level = 'info' } = {}) {
  threshold = LEVELS[normalizeLogLevel(level)] || LEVELS.info;
}

export function getLogLevel() { return Object.keys(LEVELS).find((key) => LEVELS[key] === threshold) || 'info'; }

function serializable(data) {
  if (data === undefined) return undefined;
  try { return JSON.parse(JSON.stringify(data)); } catch { return String(data); }
}

function writeEntry(entry) {
  if (!globalThis.chrome?.storage?.session) return;
  writeQueue = writeQueue.then(async () => {
    const stored = await chrome.storage.session.get(LOG_KEY);
    const entries = Array.isArray(stored?.[LOG_KEY]) ? stored[LOG_KEY] : [];
    entries.push(entry);
    if (entries.length > MAX_LOGS) entries.splice(0, entries.length - MAX_LOGS);
    await chrome.storage.session.set({ [LOG_KEY]: entries });
  }).catch(() => {});
}

function emit(level, scope, message, data) {
  if (LEVELS[level] < threshold) return;
  const entry = { at: new Date().toISOString(), level, scope: String(scope || 'app'), message: String(message || '') };
  const payload = serializable(data);
  if (payload !== undefined) entry.data = payload;
  try {
    const printer = level === 'error' ? console.error : level === 'warn' ? console.warn : console.info;
    if (payload === undefined) printer(`[VDH][${level.toUpperCase()}][${entry.scope}] ${entry.message}`);
    else printer(`[VDH][${level.toUpperCase()}][${entry.scope}] ${entry.message}`, payload);
  } catch { /* logging must never break a download */ }
  writeEntry(entry);
}

export const logInfo = (scope, message, data) => emit('info', scope, message, data);
export const logWarn = (scope, message, data) => emit('warn', scope, message, data);
export const logError = (scope, message, data) => emit('error', scope, message, data);

export async function initLoggerFromStorage() {
  try {
    const stored = await chrome.storage.local.get('vdh.settings.v1');
    configureLogger({ level: stored?.['vdh.settings.v1']?.logLevel || 'info' });
  } catch { /* defaults to info */ }
  try {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area === 'local' && changes['vdh.settings.v1']) configureLogger({ level: changes['vdh.settings.v1'].newValue?.logLevel || 'info' });
    });
  } catch { /* no storage events in this context */ }
}

export async function readLogs() {
  try { const stored = await chrome.storage.session.get(LOG_KEY); return Array.isArray(stored?.[LOG_KEY]) ? stored[LOG_KEY] : []; }
  catch { return []; }
}

export async function clearLogs() {
  writeQueue = writeQueue.then(async () => { await chrome.storage.session.set({ [LOG_KEY]: [] }); }).catch(() => {});
  await writeQueue;
}

// Signed media URLs contain credentials/tokens; keep only the locator identity in logs.
export function logSafeUrl(value) {
  try { const url = new URL(value); return `${url.protocol}//${url.host}${url.pathname}`.slice(0, 240); } catch { return String(value || '').slice(0, 160); }
}
