/**
 * Pure mapping from persisted jobs to the toolbar action's ambient status.
 * The toolbar icon must tell the truth without requiring the popup to be open.
 */
import { ACTIVE_STATUSES } from './constants.js';

export const DEFAULT_ACTION_TITLE = 'Video Download Helper — 保存当前页面的视频';
export const ACTIVE_BADGE_COLOR = '#1a73e8';
export const IDLE_BADGE_COLOR = '#e65324';
const PHASE_TEXT = Object.freeze({
  queued: '等待处理', preparing: '读取清单与分片', downloading: '正在下载',
  processing: '正在本机合并', saving: '正在写入文件',
});

function clampProgress(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.min(1, number)) : 0;
}

export function summarizeToolbar(jobs = []) {
  const active = (jobs || []).filter((job) => ACTIVE_STATUSES.includes(job?.status));
  if (!active.length) return { state: 'idle', badgeText: '', title: DEFAULT_ACTION_TITLE };
  const average = active.reduce((sum, job) => sum + clampProgress(job.progress), 0) / active.length;
  // While work is still active never claim 100%; the final 1–2% is Chrome saving the file.
  const percent = Math.max(0, Math.min(99, Math.round(average * 100)));
  const title = active.length === 1
    ? `${DEFAULT_ACTION_TITLE} · ${PHASE_TEXT[active[0].status] || '处理中'} ${percent}% — ${active[0].title || '视频'}`
    : `${DEFAULT_ACTION_TITLE} · ${active.length} 个任务进行中 · 平均 ${percent}%`;
  return { state: 'active', badgeText: `${percent}%`, title, activeCount: active.length, percent };
}
