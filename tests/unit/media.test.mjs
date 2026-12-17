import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyMediaUrl, chooseExtension, sortVariants, pickDefaultVariant, variantLabel } from '../../extension/src/shared/media.js';
import { formatDuration, formatBytes, formatBitrate, estimateBytes, formatJobTime } from '../../extension/src/shared/format.js';

test('classifies manifests and direct files without accepting segments', () => {
  assert.equal(classifyMediaUrl('https://cdn.test/hls/master.m3u8?token=abc', { resourceType: 'xmlhttprequest' }), 'hls');
  assert.equal(classifyMediaUrl('https://cdn.test/manifest?id=1', { resourceType: 'xmlhttprequest', contentType: 'application/vnd.apple.mpegurl; charset=utf-8' }), 'hls');
  assert.equal(classifyMediaUrl('https://cdn.test/live/manifest.mpd', { resourceType: 'other' }), 'dash');
  assert.equal(classifyMediaUrl('https://cdn.test/manifest', { resourceType: 'other', contentType: 'application/dash+xml' }), 'dash');
  assert.equal(classifyMediaUrl('https://cdn.test/clip.mp4', { resourceType: 'media' }), 'direct');
  assert.equal(classifyMediaUrl('https://cdn.test/clip.webm', { resourceType: 'dom' }), 'direct');
  assert.equal(classifyMediaUrl('https://cdn.test/clip.mov', { resourceType: 'main_frame' }), 'direct');
  assert.equal(classifyMediaUrl('https://cdn.test/clip.mp4', { resourceType: 'xmlhttprequest' }), null);
  assert.equal(classifyMediaUrl('https://cdn.test/playback', { resourceType: 'media', contentType: 'video/mp4' }), 'direct');
  assert.equal(classifyMediaUrl('https://cdn.test/playback', { resourceType: 'xmlhttprequest', contentType: 'video/mp4' }), null);
  assert.equal(classifyMediaUrl('https://cdn.test/seg.ts', { resourceType: 'media' }), null);
  assert.equal(classifyMediaUrl('https://cdn.test/chunk.m4s', { resourceType: 'xmlhttprequest', contentType: 'video/mp4' }), null);
  assert.equal(classifyMediaUrl('https://cdn.test/init.mp4', { resourceType: 'xmlhttprequest', contentType: 'video/mp4' }), null);
  assert.equal(classifyMediaUrl('https://cdn.test/audio.m4a', { resourceType: 'dom' }), 'direct');
  assert.equal(classifyMediaUrl('https://cdn.test/unknown', { resourceType: 'dom', contentType: 'application/octet-stream' }), null);
  assert.equal(classifyMediaUrl('https://rr1.googlevideo.com/videoplayback?id=1', { resourceType: 'media', contentType: 'video/mp4' }), null);
  assert.equal(classifyMediaUrl('blob:https://x.com/abc', { resourceType: 'dom' }), null);
  assert.equal(classifyMediaUrl('javascript:alert(1)', { resourceType: 'dom' }), null);
});

test('picks a sensible extension for each kind', () => {
  assert.equal(chooseExtension({ kind: 'hls', url: 'https://x.test/a.m3u8' }), 'mp4');
  assert.equal(chooseExtension({ kind: 'dash', url: 'https://x.test/a.mpd' }), 'mp4');
  assert.equal(chooseExtension({ kind: 'direct', url: 'https://x.test/a.webm' }), 'webm');
  assert.equal(chooseExtension({ kind: 'direct', url: 'https://x.test/play', mimeType: 'video/mp4' }), 'mp4');
  assert.equal(chooseExtension({ kind: 'direct', url: 'https://x.test/play', mimeType: 'audio/mpeg' }), 'mp3');
  assert.equal(chooseExtension({ kind: 'direct', url: 'https://x.test/play', mimeType: 'audio/unknown' }), 'm4a');
  assert.equal(chooseExtension({ kind: 'direct', url: 'https://x.test/play', fileName: '我的剪辑.MP4' }), 'mp4');
});

test('sorts variants and respects the user preference', () => {
  const variants = [
    { id: 'a', height: 720, bandwidth: 1500 }, { id: 'b', height: 1080, bandwidth: 1800 },
    { id: 'c', height: 1080, bandwidth: 3000 }, { id: 'live', height: 2160, live: true }, { id: 'off', height: 4320, disabled: true },
  ];
  const sorted = sortVariants(variants);
  assert.deepEqual(sorted.map((item) => item.id), ['off', 'live', 'c', 'b', 'a']);
  assert.equal(pickDefaultVariant(variants, 'best').id, 'c');
  assert.equal(pickDefaultVariant(variants, 'smallest').id, 'a');
  assert.equal(pickDefaultVariant([], 'best'), null);
  assert.equal(pickDefaultVariant([{ id: 'x', live: true }], 'best'), null);
  assert.equal(variantLabel({ height: 1080, codecs: 'avc1 + mp4a' }), '1080p · AVC1 + MP4A');
  assert.equal(variantLabel({ height: 1080, fps: 60, codecs: 'avc1' }), '1080p · 60 fps · AVC1');
});

test('human-readable formatting is stable', () => {
  assert.equal(formatDuration(0), '');
  assert.equal(formatDuration(3), '0:03');
  assert.equal(formatDuration(65), '1:05');
  assert.equal(formatDuration(3661), '1:01:01');
  assert.equal(formatBytes(775369), '757 KB');
  assert.equal(formatBytes(773643), '756 KB');
  assert.equal(formatBytes(1024), '1 KB');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatBytes(25 * 1024 * 1024), '25 MB');
  assert.equal(formatBitrate(2090000), '2.1 Mbps');
  assert.equal(formatBitrate(310000), '310 Kbps');
  assert.equal(estimateBytes(2_000_000, 10), 2_500_000);
  assert.equal(estimateBytes({ bandwidth: 1_000_000, duration: 8 }), 1_000_000);
  assert.equal(estimateBytes({ estimatedBytes: 1234, bandwidth: 99, duration: 99 }), 1234);
  assert.match(formatJobTime(Date.now()), /^今天 /);
});