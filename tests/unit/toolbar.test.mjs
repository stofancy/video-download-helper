import test from 'node:test';
import assert from 'node:assert/strict';
import { ACTIVE_BADGE_COLOR, DEFAULT_ACTION_TITLE, summarizeToolbar } from '../../extension/src/shared/toolbar.js';

test('idle toolbar has no badge and the default tooltip', () => {
  assert.deepEqual(summarizeToolbar([]), { state: 'idle', badgeText: '', title: DEFAULT_ACTION_TITLE });
  const terminal = summarizeToolbar([{ status: 'completed', progress: 1, title: 'done' }]);
  assert.equal(terminal.state, 'idle'); assert.equal(terminal.badgeText, '');
});

test('single active job shows rounded progress, phase and title without claiming 100% early', () => {
  const processing = summarizeToolbar([{ status: 'processing', progress: 0.426, title: 'xQc clip' }]);
  assert.deepEqual(processing, { state: 'active', badgeText: '43%', title: `${DEFAULT_ACTION_TITLE} · 正在本机合并 43% — xQc clip`, activeCount: 1, percent: 43 });
  const max = summarizeToolbar([{ status: 'saving', progress: 1, title: 'clip' }]);
  assert.equal(max.badgeText, '99%');
  const missing = summarizeToolbar([{ status: 'queued', progress: null, title: '' }]);
  assert.equal(missing.badgeText, '0%'); assert.match(missing.title, /等待处理 0% — 视频/);
});

test('multiple active jobs aggregate average progress and active work overrides idle count', () => {
  const mixed = summarizeToolbar([
    { status: 'downloading', progress: 0.2, title: 'a' },
    { status: 'processing', progress: 0.8, title: 'b' },
    { status: 'completed', progress: 1, title: 'old' },
    { status: 'failed', progress: 0, title: 'bad' },
  ]);
  assert.equal(mixed.state, 'active'); assert.equal(mixed.badgeText, '50%'); assert.equal(mixed.activeCount, 2);
  assert.equal(mixed.title, `${DEFAULT_ACTION_TITLE} · 2 个任务进行中 · 平均 50%`);
  assert.equal(ACTIVE_BADGE_COLOR, '#1a73e8');
});

test('progress is clamped for malformed job values', () => {
  assert.equal(summarizeToolbar([{ status: 'downloading', progress: -3, title: 'x' }]).badgeText, '0%');
  assert.equal(summarizeToolbar([{ status: 'downloading', progress: 9, title: 'x' }]).badgeText, '99%');
  assert.equal(summarizeToolbar([{ status: 'downloading', progress: 'not-a-number', title: 'x' }]).badgeText, '0%');
});

test('completion and failure notices are ambient, distinct, and lower priority than active work', () => {
  const done = summarizeToolbar([{ status: 'completed', title: 'clip done' }], { type: 'completed', title: 'clip done' });
  assert.equal(done.state, 'completed'); assert.equal(done.badgeText, '✓'); assert.match(done.title, /已保存到下载目录 — clip done/);
  const failed = summarizeToolbar([{ status: 'failed', title: 'clip bad' }], { type: 'failed', title: 'clip bad' });
  assert.equal(failed.state, 'failed'); assert.equal(failed.badgeText, '!'); assert.match(failed.title, /下载失败 — clip bad/);
  const active = summarizeToolbar([{ status: 'processing', progress: 0.5, title: 'new' }], { type: 'failed', title: 'old' });
  assert.equal(active.state, 'active'); assert.equal(active.badgeText, '50%');
});

test('no notice returns idle even when recent history contains terminal jobs', () => {
  assert.equal(summarizeToolbar([{ status: 'completed', title: 'x' }, { status: 'failed', title: 'y' }]).state, 'idle');
});
