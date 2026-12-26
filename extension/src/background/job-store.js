import { ACTIVE_STATUSES, JOB_HISTORY_DAYS, MAX_JOBS, STORAGE_KEYS, TERMINAL_STATUSES } from '../shared/constants.js';

let jobs = [];
let initPromise = null;
let saveTimer = null;
let dirty = false;

function now() { return Date.now(); }
const VALID_KINDS = new Set(['direct', 'hls', 'dash']);
const VALID_STATUSES = new Set(['queued', 'preparing', 'downloading', 'processing', 'saving', 'completed', 'failed', 'canceled']);

function sanitizeStoredJob(raw) {
  if (!raw || typeof raw !== 'object' || !raw.id || !raw.source?.url) return null;
  const status = VALID_STATUSES.has(raw.status) ? raw.status : 'failed';
  const provider = raw.source.provider ? String(raw.source.provider).slice(0, 24) : null;
  const backend = raw.source.backend === 'meetube' ? 'meetube' : null;
  const pageUrl = raw.source.pageUrl ? String(raw.source.pageUrl) : null;
  // Old YouTube HLS jobs persisted the signed hlsManifestUrl as source.url.
  // Provider jobs are durable only through their canonical page identity.
  const sourceUrl = provider && pageUrl ? pageUrl : String(raw.source.url);
  return {
    id: String(raw.id), createdAt: Number(raw.createdAt) || now(), updatedAt: Number(raw.updatedAt) || now(),
    title: String(raw.title || '视频').slice(0, 240), kind: VALID_KINDS.has(raw.kind) ? raw.kind : 'direct',
    status, progress: Number.isFinite(Number(raw.progress)) ? Math.max(0, Math.min(1, Number(raw.progress))) : null,
    bytesReceived: Number(raw.bytesReceived) || 0, totalBytes: Number(raw.totalBytes) || 0,
    filename: String(raw.filename || 'video.mp4'), savedPath: raw.savedPath ? String(raw.savedPath) : null,
    ext: String(raw.ext || 'mp4'), mimeType: raw.mimeType ? String(raw.mimeType) : null,
    source: {
      url: sourceUrl, variantId: raw.source.variantId ? String(raw.source.variantId) : null,
      variantLabel: raw.source.variantLabel ? String(raw.source.variantLabel) : null,
      pageUrl, provider,
      backend, meetubeKey: raw.source.meetubeKey ? String(raw.source.meetubeKey).slice(0, 500) : null,
      meetubeSince: Number.isFinite(Number(raw.source.meetubeSince)) ? Number(raw.source.meetubeSince) : 0,
    },
    siteHost: String(raw.siteHost || ''), tabId: Number.isInteger(raw.tabId) ? raw.tabId : null,
    downloadId: Number.isInteger(raw.downloadId) ? raw.downloadId : null,
    preference: raw.preference === 'smallest' ? 'smallest' : 'best', askWhereToSave: raw.askWhereToSave === true,
    template: typeof raw.template === 'string' ? raw.template : '{title}', folder: typeof raw.folder === 'string' ? raw.folder : '',
    blobUrl: null, error: raw.error && raw.error.message ? { code: String(raw.error.code || 'ERROR'), message: String(raw.error.message).slice(0, 260) } : null,
    completedAt: Number(raw.completedAt) || null,
  };
}

export function initJobStore() {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    let stored = [];
    try { const raw = await chrome.storage.local.get(STORAGE_KEYS.jobs); stored = Array.isArray(raw?.[STORAGE_KEYS.jobs]) ? raw[STORAGE_KEYS.jobs] : []; } catch { stored = []; }
    const cutoff = now() - JOB_HISTORY_DAYS * 86400_000;
    jobs = stored.map(sanitizeStoredJob).filter(Boolean).filter((job) => !TERMINAL_STATUSES.includes(job.status) || job.updatedAt >= cutoff).slice(0, MAX_JOBS);
    dirty = true; scheduleSave();
  })();
  return initPromise;
}

function scheduleSave() {
  dirty = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; if (dirty) flushJobStore().catch(() => {}); }, 70);
}

export async function flushJobStore() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  dirty = false;
  await chrome.storage.local.set({ [STORAGE_KEYS.jobs]: jobs });
}

export function newJobId() {
  if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
  return `job-${now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function addJob(job) {
  jobs.unshift(job);
  if (jobs.length > MAX_JOBS) jobs = jobs.slice(0, MAX_JOBS);
  scheduleSave(); return job;
}
export function getJob(id) { return jobs.find((job) => job.id === id) || null; }
export function getJobsInternal() { return jobs; }
export function updateJob(id, patch) {
  const job = getJob(id); if (!job) return null;
  Object.assign(job, patch, { updatedAt: now() });
  scheduleSave(); return job;
}
export function removeJob(id) {
  const index = jobs.findIndex((job) => job.id === id);
  if (index < 0) return false;
  jobs.splice(index, 1); scheduleSave(); return true;
}
export function clearFinishedJobs() {
  const before = jobs.length; jobs = jobs.filter((job) => !TERMINAL_STATUSES.includes(job.status)); scheduleSave(); return before - jobs.length;
}
export function publicJob(job) {
  return {
    id: job.id, createdAt: job.createdAt, updatedAt: job.updatedAt, title: job.title, kind: job.kind, status: job.status,
    progress: job.progress, bytesReceived: job.bytesReceived, totalBytes: job.totalBytes, filename: job.filename,
    savedPath: job.savedPath || null, ext: job.ext, mimeType: job.mimeType || null, source: { ...job.source },
    siteHost: job.siteHost || '', tabId: job.tabId ?? null, downloadId: job.downloadId ?? null,
    error: job.error ? { ...job.error } : null, completedAt: job.completedAt || null,
  };
}
export function listPublicJobs() { return jobs.map(publicJob); }
export function isActiveJob(job) { return ACTIVE_STATUSES.includes(job.status); }
