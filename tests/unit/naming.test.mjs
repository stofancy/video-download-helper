import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeFilename, sanitizeDownloadFolder, buildDownloadPath, applyTemplate, parseContentDisposition, extensionFromMime, extensionFromUrl,
} from '../../extension/src/shared/naming.js';
import { normalizeSettings } from '../../extension/src/shared/settings.js';

test('sanitizeFilename removes traversal, illegal characters and bidi controls', () => {
  assert.equal(sanitizeFilename('  ../a<>:"/\\|?*  '), 'a');
  assert.equal(sanitizeFilename('...'), 'video');
  assert.equal(sanitizeFilename(''), 'video');
  assert.equal(sanitizeFilename('a\u202Eb'), 'ab');
  assert.equal(sanitizeFilename('CON'), '_CON');
  assert.equal(sanitizeFilename('LPT1.txt'), '_LPT1.txt');
  assert.equal(sanitizeFilename('  ...  ', 'fallback'), 'fallback');
  assert.equal(Array.from(sanitizeFilename('😀'.repeat(300))).length, 120);
  assert.equal(sanitizeFilename('山野：第一集'), '山野 第一集');
});

test('sanitizeDownloadFolder stays relative and bounded', () => {
  assert.equal(sanitizeDownloadFolder('../../etc/passwd'), 'etc/passwd');
  assert.equal(sanitizeDownloadFolder('a/b/c/d'), 'a/b/c');
  assert.equal(sanitizeDownloadFolder('..\\..\\x'), 'x');
  assert.equal(sanitizeDownloadFolder(''), '');
  assert.equal(sanitizeDownloadFolder(undefined), 'Video Download Helper');
  assert.equal(sanitizeDownloadFolder('Clips/2026'), 'Clips/2026');
});

test('filename templates expand safely and deterministically', () => {
  assert.equal(applyTemplate('{title} · {quality} · {unknown}', { title: 'A', quality: '1080p' }), 'A · 1080p · {unknown}');
  const path = buildDownloadPath({
    title: '山野与落日：第一集 / 剪辑', ext: 'mp4', template: '{title} · {quality}', folder: 'Clips/2026',
    quality: '1080p', domain: 'www.x.com', now: new Date(2026, 11, 15),
  });
  assert.equal(path, 'Clips/2026/山野与落日 第一集 剪辑 · 1080p.mp4');
  assert.equal(buildDownloadPath({ title: '../../evil', ext: '../../js', template: '', folder: '' }), 'evil.js');
  assert.equal(buildDownloadPath({ title: 'A', ext: 'mp4', template: '{domain}-{date}-{quality}', folder: '', quality: '360p', domain: 'www.example.com', now: new Date(2026, 0, 2) }), 'example.com-2026-01-02-360p.mp4');
  assert.equal(buildDownloadPath({ title: '...', ext: '', template: '{title}', folder: '' }), 'video.mp4');
});

test('content-disposition and extension helpers handle real headers', () => {
  assert.equal(parseContentDisposition('attachment; filename="clip; name.mp4"'), 'clip; name.mp4');
  assert.equal(parseContentDisposition("attachment; filename*=UTF-8''%E5%B1%B1%E9%87%8E.mp4"), '山野.mp4');
  assert.equal(parseContentDisposition('inline'), null);
  assert.equal(extensionFromMime('video/mp4; codecs=avc1'), 'mp4');
  assert.equal(extensionFromMime('audio/mpeg'), 'mp3');
  assert.equal(extensionFromUrl('https://x.test/path/clip.WEBM?token=1'), 'webm');
  assert.equal(extensionFromUrl('https://x.test/no-extension'), null);
});

test('normalizeSettings keeps a small normalized shape', () => {
  const defaults = normalizeSettings({});
  assert.deepEqual(defaults, { downloadFolder: 'Video Download Helper', filenameTemplate: '{title}', askWhereToSave: false, showOverlay: true, preferredQuality: 'best', maxStreamMegabytes: 1024 });
  assert.deepEqual(normalizeSettings({ downloadFolder: '../Clips/', filenameTemplate: '  {domain} - {title}  ', askWhereToSave: true, showOverlay: false, preferredQuality: 'smallest', extra: 'drop' }), {
    downloadFolder: 'Clips', filenameTemplate: '{domain} - {title}', askWhereToSave: true, showOverlay: false, preferredQuality: 'smallest', maxStreamMegabytes: 1024,
  });
  assert.equal(normalizeSettings({ filenameTemplate: '' }).filenameTemplate, '{title}');
  assert.equal(normalizeSettings({ filenameTemplate: 'x'.repeat(300) }).filenameTemplate.length, 100);
  assert.equal(normalizeSettings({ preferredQuality: 'ultra', showOverlay: 'yes' }).preferredQuality, 'best');
  assert.equal(normalizeSettings({ preferredQuality: 'ultra', showOverlay: 'yes' }).showOverlay, true);
  assert.equal(normalizeSettings({ maxStreamMegabytes: 512 }).maxStreamMegabytes, 512);
  assert.equal(normalizeSettings({ maxStreamMegabytes: 0 }).maxStreamMegabytes, 0);
  assert.equal(normalizeSettings({ maxStreamMegabytes: 12345 }).maxStreamMegabytes, 1024);
  assert.equal(normalizeSettings({ maxStreamMegabytes: 'not-a-number' }).maxStreamMegabytes, 1024);
});
