// Synthetic Bilibili / YouTube site-adaptation E2E. Site pages and public JSON
// payloads are fulfilled by Playwright routes (service-worker fetches); media
// bytes come from a local HTTP server because offscreen-engine requests do not
// pass through Playwright routing. No request reaches the real sites.
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  launchExtensionBrowser, openPopup, findTabId, getJobs, waitFor, waitForNewJob, waitForTerminalJob, ffprobe, streamSummary,
} from './harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const EXTENSION = process.env.VDH_EXTENSION ? path.resolve(process.env.VDH_EXTENSION) : path.join(ROOT, 'extension');
const MEDIA_DIR = path.join(ROOT, 'tests/fixtures/media');
const DASH_DIR = path.join(MEDIA_DIR, 'dash');
const HLS_DIR = path.join(MEDIA_DIR, 'hls');
const concatFiles = (paths) => Buffer.concat(paths.map((file) => fs.readFileSync(file)));
const VIDEO_TRACK = concatFiles([path.join(DASH_DIR, 'init-stream0.m4s'), ...fs.readdirSync(DASH_DIR).filter((name) => /^chunk-stream0-/.test(name)).sort().map((name) => path.join(DASH_DIR, name))]);
const AUDIO_TRACK = concatFiles([path.join(DASH_DIR, 'init-stream1.m4s'), ...fs.readdirSync(DASH_DIR).filter((name) => /^chunk-stream1-/.test(name)).sort().map((name) => path.join(DASH_DIR, name))]);
const POSTER = '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="36"><rect width="64" height="36" fill="#123"/></svg>';
const BLOB_VIDEO_SCRIPT = "const v=document.querySelector('video');v.muted=true;v.src=URL.createObjectURL(new Blob([new Uint8Array([0,0,0,16,102,116,121,112])],{type:'video/mp4'}));";

let app; let mediaServer; let mediaBase = '';
const observed = []; const swErrors = []; const pageErrors = [];
const mediaRequests = [];
let flakyHealthy = false;
let biliOrderSwapped = false;
let mirrorAudioDelayMs = 0;
let biliViewCalls = 0;
let ytWatchCalls = 0;
let ytHlsToken = 'first';

function htmlPage({ title, script = BLOB_VIDEO_SCRIPT, body = '' }) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title><meta property="og:title" content="${title}"><link rel="icon" href="data:,"></head><body style="margin:20px;background:#111"><main><h1>${title}</h1>${body}<video controls playsinline width="640" height="360" style="width:640px;height:360px;background:#222;display:block"></video></main><script>${script}</script></body></html>`;
}

function assertFile(probe, { width = 640, height = 360, duration = 3 } = {}) {
  const summary = streamSummary(probe);
  const video = summary.find((item) => item.type === 'video');
  const audio = summary.find((item) => item.type === 'audio');
  assert.ok(video && audio, JSON.stringify(summary));
  assert.equal(video.codec, 'h264'); assert.equal(audio.codec, 'aac');
  assert.equal(video.width, width); assert.equal(video.height, height);
  assert.ok(Math.abs(Number(probe.format.duration) - duration) < 0.12, `duration ${probe.format.duration}`);
  assert.equal(summary.filter((item) => item.type === 'video').length, 1);
  assert.equal(summary.filter((item) => item.type === 'audio').length, 1);
}
function idsOf(jobs) { return new Set(jobs.map((job) => job.id)); }

function createMediaServer() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const pathname = decodeURIComponent(url.pathname);
    mediaRequests.push({ path: pathname, search: url.search, host: req.headers.host || '', referer: req.headers.referer || '', range: req.headers.range || null });
    const send = (status, type, body) => { res.writeHead(status, { 'content-type': type, 'content-length': body.length, 'access-control-allow-origin': '*', 'cache-control': 'no-store' }); res.end(body); };
    const sendRangeable = (type, body) => {
      const match = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
      if (!match) return send(200, type, body);
      const start = Number(match[1]); const end = match[2] ? Math.min(Number(match[2]), body.length - 1) : body.length - 1;
      if (start > end || start >= body.length) { res.writeHead(416, { 'content-range': `bytes */${body.length}` }); return res.end(); }
      res.writeHead(206, { 'content-type': type, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${body.length}`, 'accept-ranges': 'bytes', 'access-control-allow-origin': '*', 'cache-control': 'no-store' });
      res.end(body.subarray(start, end + 1));
    };
    if (pathname === '/referer-probe-page') return send(200, 'text/html; charset=utf-8', Buffer.from('<!doctype html><title>referer probe</title>'));
    if (pathname.startsWith('/hls/')) {
      const relative = pathname.slice('/hls/'.length); const file = path.join(HLS_DIR, relative);
      if (!file.startsWith(HLS_DIR) || !fs.existsSync(file)) return send(404, 'text/plain', Buffer.from('missing hls fixture'));
      return send(200, relative.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t', fs.readFileSync(file));
    }
    if (pathname.startsWith('/yt/')) {
      if (pathname === '/yt/progressive.mp4') return send(200, 'video/mp4', fs.readFileSync(path.join(MEDIA_DIR, 'sample.mp4')));
      if (pathname.includes('audio')) return send(200, 'audio/mp4', AUDIO_TRACK);
      if (pathname.includes('video')) return send(200, 'video/mp4', VIDEO_TRACK);
    }
    if (pathname.startsWith('/flaky-ok/')) {
      if (req.headers.referer !== 'https://www.bilibili.com/') return send(403, 'text/plain', Buffer.from('Referer required'));
      if (!flakyHealthy) return send(503, 'text/plain', Buffer.from('flaky mirror still down'));
      if (pathname.includes('audio')) return send(200, 'audio/mp4', AUDIO_TRACK);
      if (/h264-(360|480)/.test(pathname)) return send(200, 'video/mp4', VIDEO_TRACK);
      return send(404, 'text/plain', Buffer.from('unknown flaky fixture'));
    }
    if (pathname.startsWith('/yt-hls-retry/')) {
      const relative = pathname.slice('/yt-hls-retry/'.length); const file = path.join(HLS_DIR, relative);
      if (relative === 'master.m3u8' && url.searchParams.get('token') !== ytHlsToken) return send(403, 'text/plain', Buffer.from('expired YouTube manifest token'));
      if (!file.startsWith(HLS_DIR) || !fs.existsSync(file)) return send(404, 'text/plain', Buffer.from('missing retry HLS fixture'));
      return send(200, relative.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp2t', fs.readFileSync(file));
    }
    if (pathname === '/yt-hls-low/master.m3u8') {
      // Deliberately exposes only 180p so the test proves adaptive DASH wins
      // over a lower-quality HLS fallback when both are present.
      return send(200, 'application/vnd.apple.mpegurl', Buffer.from('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-STREAM-INF:BANDWIDTH=310000,AVERAGE-BANDWIDTH=290000,RESOLUTION=320x180,CODECS="avc1.42c01e,mp4a.40.2"\n/hls/lo/stream.m3u8\n'));
    }
    if (pathname === '/mirror-ok/referer-probe') return send(200, 'text/plain', Buffer.from('probe-ok'));
    if (pathname.startsWith('/mirror-fail/') || pathname.startsWith('/mirror-ok/')) {
      // Mirrors require the site Referer; the extension's session DNR rule is
      // the only source of this header for offscreen fetch requests.
      if (req.headers.referer !== 'https://www.bilibili.com/') return send(403, 'text/plain', Buffer.from('Referer required'));
      if (pathname.startsWith('/mirror-fail/')) return send(503, 'text/plain', Buffer.from('primary mirror down'));
      if (pathname.includes('audio-high-backup') && mirrorAudioDelayMs > 0) return setTimeout(() => sendRangeable('audio/mp4', AUDIO_TRACK), mirrorAudioDelayMs);
      if (pathname.includes('audio')) return sendRangeable('audio/mp4', AUDIO_TRACK);
      if (/h264-(360|480)/.test(pathname)) return sendRangeable('video/mp4', VIDEO_TRACK);
    }
    send(404, 'text/plain', Buffer.from('unknown fixture media'));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

before(async () => {
  const media = await createMediaServer(); mediaServer = media.server;
  mediaBase = `http://localhost:${media.port}`;
  app = await launchExtensionBrowser({ extensionPath: EXTENSION });
  app.sw.on('console', (message) => { if (message.type() === 'error') swErrors.push(message.text()); });
  const context = app.context;

  // --- Bilibili public API fixtures -------------------------------------
  const biliVariant = (id, width, height, bandwidth, codecs, codecid, baseUrl, backups = []) => ({
    id, baseUrl, backupUrl: backups, bandwidth, mimeType: 'video/mp4', codecs, width, height, codecid,
  });
  const biliAudio = (id, bandwidth, codecs, baseUrl, backups = []) => ({
    id, baseUrl, backupUrl: backups, bandwidth, mimeType: 'audio/mp4', codecs,
  });
  await context.route('https://api.bilibili.com/x/web-interface/view**', (route) => {
    const url = new URL(route.request().url());
    const bvid = url.searchParams.get('bvid');
    biliViewCalls += 1;
    if (bvid === 'BV1PAID0001') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        code: 0, message: 'OK', data: {
          bvid, aid: 90003, cid: 3001, title: 'Bilibili 充电专属测试', duration: 3,
          is_upower_exclusive: true, is_paid: true, rights: { is_pay: true, ugc_pay: 1, pay: 1 },
          pic: 'https://www.bilibili.com/poster.svg', pages: [{ cid: 3001, page: 1, duration: 3 }],
        },
      }) });
    }
    if (bvid === 'BV1TRIAL001') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        code: 0, message: 'OK', data: {
          bvid, aid: 90004, cid: 4001, title: 'Bilibili 试看片段测试', duration: 300,
          pic: 'https://www.bilibili.com/poster.svg', pages: [{ cid: 4001, page: 1, duration: 300 }],
        },
      }) });
    }
    if (bvid === 'BV1STABLE01') {
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
        code: 0, message: 'OK', data: {
          bvid, aid: 90002, cid: 2001, title: 'Bilibili 稳定轨道身份测试',
          pic: 'https://www.bilibili.com/poster.svg', duration: 3, dimension: { width: 640, height: 360 },
          pages: [{ cid: 2001, page: 1, part: '第一段', duration: 3 }],
        },
      }) });
    }
    if (bvid !== 'BV1TESTADAPT1') return route.fulfill({ status: 404, body: 'unknown fixture' });
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({
      code: 0, message: 'OK', data: {
        bvid: 'BV1TESTADAPT1', aid: 90001, cid: 1001, title: 'Bilibili 适配合成测试 · 山海之间',
        pic: 'https://www.bilibili.com/poster.svg', duration: 3, dimension: { width: 640, height: 360 },
        pages: [{ cid: 1001, page: 1, part: '第一段', duration: 3 }],
      },
    }) });
  });
  await context.route('https://api.bilibili.com/x/player/playurl**', (route) => {
    const url = new URL(route.request().url());
    const bvid = url.searchParams.get('bvid');
    if (bvid === 'BV1PAID0001' && url.searchParams.get('cid') === '3001' && url.searchParams.get('fnval') === '4048') {
      const okMirror = mediaBase + '/mirror-ok';
      const data = {
        quality: 64, accept_quality: [64], timelength: 3000, dash: {
          video: [biliVariant(16, 640, 360, 350253, 'avc1.64001E', 7, okMirror + '/h264-360.m4s')],
          audio: [biliAudio(30280, 203786, 'mp4a.40.2', okMirror + '/audio-high-backup.m4s')],
        },
      };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 0, message: 'OK', data }) });
    }
    if (bvid === 'BV1TRIAL001' && url.searchParams.get('cid') === '4001' && url.searchParams.get('fnval') === '4048') {
      const okMirror = mediaBase + '/mirror-ok';
      const data = {
        quality: 64, accept_quality: [64], timelength: 3000, is_preview: 1, dash: {
          video: [biliVariant(32, 852, 480, 786766, 'avc1.64001F', 7, okMirror + '/h264-480.m4s')],
          audio: [biliAudio(30280, 203786, 'mp4a.40.2', okMirror + '/audio-high-backup.m4s')],
        },
      };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 0, message: 'OK', data }) });
    }
    if (bvid === 'BV1STABLE01' && url.searchParams.get('cid') === '2001' && url.searchParams.get('fnval') === '4048') {
      const okMirror = mediaBase + '/flaky-ok';
      const low360 = biliVariant(16, 640, 360, 350253, 'avc1.64001E', 7, okMirror + '/h264-360.m4s');
      const high480 = biliVariant(32, 852, 480, 786766, 'avc1.64001F', 7, okMirror + '/h264-480.m4s');
      const data = {
        quality: 64, accept_quality: [64, 32], timelength: 3000, dash: {
          video: biliOrderSwapped ? [high480, low360] : [low360, high480],
          audio: [biliAudio(30280, 203786, 'mp4a.40.2', okMirror + '/audio.m4s')],
        },
      };
      return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 0, message: 'OK', data }) });
    }
    if (bvid !== 'BV1TESTADAPT1' || url.searchParams.get('cid') !== '1001' || url.searchParams.get('fnval') !== '4048') {
      return route.fulfill({ status: 400, body: 'unexpected playurl parameters' });
    }
    const failMirror = mediaBase + '/mirror-fail';
    const okMirror = mediaBase + '/mirror-ok';
    const data = {
      quality: 64, accept_quality: [64, 32], timelength: 3000, dash: {
        video: [
          // HEVC duplicate at 360p must lose to H.264 for the same quality id.
          biliVariant(16, 640, 360, 200000, 'hev1.1.6.L120.90', 12, okMirror + '/hevc-360.m4s'),
          biliVariant(16, 640, 360, 350253, 'avc1.64001E', 7, failMirror + '/h264-360-primary.m4s', [okMirror + '/h264-360-backup.m4s']),
          biliVariant(32, 852, 480, 786766, 'avc1.64001F', 7, okMirror + '/h264-480.m4s'),
          // AV1 duplicate of the 480p quality must be filtered in favour of AVC.
          biliVariant(32, 852, 480, 184371, 'av01.0.08M.08.0.110.01.01.01.0', 13, okMirror + '/av1-480.m4s'),
        ],
        audio: [
          biliAudio(30216, 43962, 'mp4a.40.5', okMirror + '/audio-low.m4s'),
          biliAudio(30280, 203786, 'mp4a.40.2', failMirror + '/audio-high-primary.m4s', [okMirror + '/audio-high-backup.m4s']),
        ],
      },
    };
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ code: 0, message: 'OK', data }) });
  });
  await context.route('https://www.bilibili.com/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/poster.svg') return route.fulfill({ status: 200, contentType: 'image/svg+xml', body: POSTER });
    if (/^\/video\/BV1TESTADAPT1\/?$/.test(url.pathname)) {
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: htmlPage({ title: 'Bilibili 适配合成测试' }) });
    }
    if (/^\/video\/BV1STABLE01\/?$/.test(url.pathname)) {
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: htmlPage({ title: 'Bilibili 稳定轨道身份测试' }) });
    }
    if (/^\/video\/BV1PAID0001\/?$/.test(url.pathname)) {
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: htmlPage({ title: 'Bilibili 充电专属测试' }) });
    }
    if (/^\/video\/BV1TRIAL001\/?$/.test(url.pathname)) {
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: htmlPage({ title: 'Bilibili 试看片段测试' }) });
    }
    return route.fulfill({ status: 404, contentType: 'text/plain', body: 'unknown bilibili fixture' });
  });

  // --- YouTube public watch payload fixtures ----------------------------
  const ytPayload = (videoId, title, streamingData, extra = {}) => ({
    playabilityStatus: { status: 'OK' }, videoDetails: {
      videoId, title, lengthSeconds: '3', author: 'VDH Test',
      thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/' + videoId + '/hqdefault.svg', width: 64, height: 36 }] },
    }, streamingData, ...extra,
  });
  const ytResponses = {
    YTHLSTEST01: ytPayload('YTHLSTEST01', 'YouTube HLS 合成测试', { hlsManifestUrl: mediaBase + '/hls/master.m3u8' }),
    YTBOTH00001: ytPayload('YTBOTH00001', 'YouTube 自适应优先测试', {
      hlsManifestUrl: mediaBase + '/yt-hls-low/master.m3u8',
      adaptiveFormats: [
        { itag: 134, mimeType: 'video/mp4; codecs="avc1.4D401E"', bitrate: 350253, width: 640, height: 360, fps: 30, qualityLabel: '360p', approxDurationMs: '3000', url: mediaBase + '/yt/video-360.m4s' },
        { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 130171, qualityLabel: 'tiny', approxDurationMs: '3021', url: mediaBase + '/yt/audio-140.m4s' },
      ],
    }),
    YTADAPT0001: ytPayload('YTADAPT0001', 'YouTube 自适应合成测试', { adaptiveFormats: [
      { itag: 134, mimeType: 'video/mp4; codecs="avc1.4D401E"', bitrate: 350253, width: 640, height: 360, fps: 30, qualityLabel: '360p', approxDurationMs: '3000', url: mediaBase + '/yt/video-360.m4s' },
      { itag: 395, mimeType: 'video/mp4; codecs="av01.0.05M.08"', bitrate: 180000, width: 640, height: 360, fps: 30, qualityLabel: '360p', approxDurationMs: '3000', url: mediaBase + '/yt/video-360-av1.m4s' },
      { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 130171, qualityLabel: 'tiny', approxDurationMs: '3021', url: mediaBase + '/yt/audio-140.m4s' },
      { itag: 251, mimeType: 'audio/webm; codecs="opus"', bitrate: 90000, qualityLabel: 'tiny', approxDurationMs: '3021', url: mediaBase + '/yt/audio-opus.webm' },
    ] }),
    YTIMUXED001: ytPayload('YTIMUXED001', 'YouTube 渐进式合成测试', { formats: [
      { itag: 18, mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', bitrate: 450000, width: 640, height: 360, fps: 30, qualityLabel: '360p', approxDurationMs: '3000', url: mediaBase + '/yt/progressive.mp4' },
    ] }),
    YTSABR00001: ytPayload('YTSABR00001', 'YouTube SABR-only 合成测试', {
      serverAbrStreamingUrl: 'https://rr1---sn-test.googlevideo.com/videoplayback?expire=1&itag=0',
      adaptiveFormats: [{ itag: 133, mimeType: 'video/mp4; codecs="avc1.4D400C"', bitrate: 183848, width: 320, height: 240 }],
    }),
    YTSABRCIPH1: ytPayload('YTSABRCIPH1', 'YouTube SABR 与渐进签名混合测试', {
      serverAbrStreamingUrl: 'https://rr1---sn-test.googlevideo.com/videoplayback?expire=1&itag=0',
      adaptiveFormats: [{ itag: 137, mimeType: 'video/mp4; codecs="avc1.640028"', bitrate: 4334157, width: 1920, height: 1080, qualityLabel: '1080p' }],
      formats: [{ itag: 18, mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', width: 640, height: 360, qualityLabel: '360p', signatureCipher: 's=abc&url=https%3A%2F%2Frr1---sn-test.googlevideo.com%2Fvideoplayback' }],
    }),
    YTSIGNA0001: ytPayload('YTSIGNA0001', 'YouTube 仅签名地址合成测试', {
      adaptiveFormats: [{ itag: 134, mimeType: 'video/mp4; codecs="avc1.4D401E"', bitrate: 350000, width: 640, height: 360, signatureCipher: 's=abcdef&sp=sig&url=https%3A%2F%2Frr1---sn-test.googlevideo.com%2Fvideoplayback' }],
    }),
    YTBOTCHECK1: { playabilityStatus: { status: 'LOGIN_REQUIRED', reason: 'Sign in to confirm you’re not a bot' }, videoDetails: { title: 'bot check' } },
  };
  await context.route('https://www.youtube.com/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/watch') {
      const id = url.searchParams.get('v');
      if (route.request().resourceType() !== 'document') ytWatchCalls += 1;
      const payload = id === 'YTHLSRETRY1'
        ? ytPayload('YTHLSRETRY1', 'YouTube HLS 过期重试测试', { hlsManifestUrl: mediaBase + '/yt-hls-retry/master.m3u8?token=' + ytHlsToken })
        : ytResponses[id];
      if (!payload) return route.fulfill({ status: 404, contentType: 'text/plain', body: 'unknown youtube fixture' });
      const html = htmlPage({ title: payload.videoDetails?.title || 'YouTube', script: 'var ytInitialPlayerResponse = ' + JSON.stringify(payload) + ';' + BLOB_VIDEO_SCRIPT });
      return route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    }
    return route.fulfill({ status: 404, contentType: 'text/plain', body: 'unknown youtube fixture' });
  });
  await context.route('https://i.ytimg.com/**', (route) => route.fulfill({ status: 200, contentType: 'image/svg+xml', body: POSTER }));
});

after(async () => {
  for (const page of observed) await page.close().catch(() => {});
  await app?.close();
  await new Promise((resolve) => mediaServer?.close(() => resolve()) || resolve());
  if (pageErrors.length) console.error('PAGE_ERRORS', JSON.stringify(pageErrors, null, 2));
  if (swErrors.length) console.error('SW_ERRORS', JSON.stringify(swErrors, null, 2));
});

async function openSitePage(url, label) {
  const page = await app.context.newPage();
  page.on('pageerror', (error) => pageErrors.push({ page: label, message: error.message }));
  await page.setViewportSize({ width: 1120, height: 900 });
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await waitFor(() => page.locator('video').evaluate((video) => String(video.currentSrc || '').startsWith('blob:')), { timeout: 6000, label: label + ' blob video ready' });
  observed.push(page);
  return page;
}

test('Bilibili：公共 playurl DASH 解析、Referer 会话规则、镜像回退与 360p 精确选择', { timeout: 90_000 }, async () => {
  mediaRequests.length = 0;
  biliViewCalls = 0; mirrorAudioDelayMs = 2000;
  const page = await openSitePage('https://www.bilibili.com/video/BV1TESTADAPT1/?spm_id_from=fixture', 'bilibili');
  await new Promise((resolve) => setTimeout(resolve, 450));
  assert.equal(biliViewCalls, 0, '仅打开页面/空闲工具栏刷新不应主动请求 Bilibili 站点接口');
  const tabId = await findTabId(app.sw, 'BV1TESTADAPT1');
  const popup = await openPopup(app.context, app, tabId);
  observed.push(popup);
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 1, { timeout: 12_000, label: 'Bilibili 候选卡片出现' });
  const card = popup.locator('[data-testid=candidate-card]');
  assert.equal(await card.getAttribute('data-kind'), 'dash');
  const cardText = await card.innerText();
  assert.ok(cardText.includes('Bilibili 适配合成测试 · 山海之间'), cardText);
  assert.ok(cardText.includes('DASH'), cardText);
  await popup.locator('[data-testid=toggle-variants]').click();
  await waitFor(async () => (await popup.locator('[data-testid=variant-row]').count()) === 2, { timeout: 15_000, label: 'Bilibili 两个可用画质出现' });
  assert.ok(biliViewCalls > 0, '打开弹窗后才开始站点解析');
  const tray = await popup.locator('[data-testid=variant-panel]').innerText();
  assert.ok(tray.includes('480p') && tray.includes('360p'), tray);
  assert.ok(tray.includes('H.264 + AAC'), tray);
  assert.ok(!tray.includes('HEVC') && !tray.includes('AV1'), '同分辨率应优先保留兼容的 H.264 轨道: ' + tray);
  const refererProbe = await app.context.newPage(); await refererProbe.goto(mediaBase + '/referer-probe-page');
  const before = idsOf(await getJobs(app.sw));
  await popup.locator('[data-testid=variant-row][data-variant-id="dash:bili:16:640x360:avc"] [data-testid=download-variant]').click();
  const job = await waitForNewJob(app.sw, before);
  await waitFor(async () => { const current = (await getJobs(app.sw)).find((item) => item.id === job.id); return current && ['downloading', 'processing', 'saving', 'completed'].includes(current.status); }, { timeout: 8000, label: 'Bilibili 任务进入执行' });
  const sessionRules = await app.sw.evaluate(() => chrome.declarativeNetRequest.getSessionRules());
  assert.ok(sessionRules.length > 0, '执行 Bilibili 任务时应安装 Referer 会话规则');
  assert.ok(sessionRules.every((rule) => Array.isArray(rule.condition.tabIds) && rule.condition.tabIds.length === 1 && rule.condition.tabIds[0] === -1), 'DNR 规则必须限定 tabIds:[TAB_ID_NONE]（仅扩展自身请求）');
  assert.ok(sessionRules.every((rule) => Array.isArray(rule.condition.resourceTypes) && rule.condition.resourceTypes.length === 1 && rule.condition.resourceTypes[0] === 'xmlhttprequest'), 'DNR 规则只应匹配扩展 fetch 的 xmlhttprequest');
  await refererProbe.evaluate((url) => fetch(url).then((response) => response.status).catch(() => 0), mediaBase + '/mirror-ok/referer-probe');
  const probeRequest = mediaRequests.find((item) => item.path === '/mirror-ok/referer-probe');
  assert.ok(probeRequest, '页面探针请求应被媒体服务器记录');
  assert.notEqual(probeRequest.referer, 'https://www.bilibili.com/', 'DNR 规则不得把其他页面的请求改写成 B 站 Referer');
  const done = await waitForTerminalJob(app.sw, job.id, { timeout: 40_000 });
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.kind, 'dash'); assert.equal(done.source.provider, 'bilibili');
  assert.equal(done.source.variantId, 'dash:bili:16:640x360:avc');
  assert.equal(done.source.url, 'https://www.bilibili.com/video/BV1TESTADAPT1');
  assert.match(done.source.variantLabel, /^360p/);
  assert.equal(done.filename, 'Video Download Helper/Bilibili 适配合成测试 · 山海之间.mp4');
  assertFile(ffprobe(done.savedPath));
  assert.ok(mediaRequests.some((item) => item.path.startsWith('/mirror-fail/h264-360') && item.referer === 'https://www.bilibili.com/'), '应尝试首个镜像并携带会话 Referer: ' + JSON.stringify(mediaRequests));
  assert.ok(mediaRequests.some((item) => item.path.startsWith('/mirror-ok/h264-360-backup') && item.referer === 'https://www.bilibili.com/'), '主镜像失败后应回退到备份镜像');
  assert.ok(mediaRequests.some((item) => item.path.startsWith('/mirror-ok/audio-high-backup') && item.referer === 'https://www.bilibili.com/'), '音频主镜像失败后应回退');
  assert.ok(mediaRequests.filter((item) => !['/referer-probe-page', '/mirror-ok/referer-probe'].includes(item.path)).every((item) => item.referer === 'https://www.bilibili.com/'), 'DNR 会话规则应为所有扩展 CDN 请求补充 B 站 Referer: ' + JSON.stringify(mediaRequests));
  assert.ok(!mediaRequests.some((item) => item.path.includes('480')), '选择 360p 不应请求 480p 轨道');
  await waitFor(async () => (await app.sw.evaluate(() => chrome.declarativeNetRequest.getSessionRules())).length === 0, { timeout: 5000, label: '任务结束后清理 Referer 会话规则' });
  await refererProbe.close();
  await popup.close();
  // The opaque blob video is mapped to the provider candidate. Hover shows a
  // placeholder without probing; focusing the quality control loads the
  // variants, with the saved best preference selecting 480p.
  const videoBox = await page.locator('video').boundingBox();
  await page.mouse.move(Math.round(videoBox.x + videoBox.width / 2), Math.round(videoBox.y + videoBox.height / 2));
  await waitFor(async () => await page.evaluate(() => document.querySelector('[data-vdh-overlay-host]')?.classList.contains('visible') === true), { timeout: 10_000, label: 'Bilibili 悬浮保存按钮显现' });
  await waitFor(async () => await page.locator('.vdh-quality').isVisible(), { timeout: 10_000, label: 'Bilibili 浮窗清晰度下拉显现' });
  assert.deepEqual(await page.locator('.vdh-quality option').allTextContents(), ['最高']);
  await page.locator('.vdh-quality').focus();
  await waitFor(async () => (await page.locator('.vdh-quality option').count()) === 2, { timeout: 12_000, label: '聚焦后 Bilibili 清晰度选项加载' });
  assert.deepEqual(await page.locator('.vdh-quality option').allTextContents(), ['480p', '360p']);
  assert.equal(await page.locator('.vdh-quality').inputValue(), 'dash:bili:32:852x480:avc');
  assert.equal(await page.locator('.vdh-quality').evaluate((select) => select.selectedOptions?.[0]?.textContent || ''), '480p');
  const beforeOverlay = idsOf(await getJobs(app.sw));
  await page.locator('.vdh-save').click({ force: true });
  const overlayJob = await waitForNewJob(app.sw, beforeOverlay);
  const overlayDone = await waitForTerminalJob(app.sw, overlayJob.id, { timeout: 40_000 });
  assert.equal(overlayDone.status, 'completed', JSON.stringify(overlayDone.error));
  assert.equal(overlayDone.source.variantId, 'dash:bili:32:852x480:avc');
  assert.match(overlayDone.source.variantLabel, /^480p/);
  assertFile(ffprobe(overlayDone.savedPath));
  mirrorAudioDelayMs = 0;
  await page.close();
});

test('Bilibili：接口重排后重试仍按稳定轨道身份保存原画质', { timeout: 120_000 }, async () => {
  mediaRequests.length = 0;
  biliOrderSwapped = false; flakyHealthy = false;
  const page = await openSitePage('https://www.bilibili.com/video/BV1STABLE01/', 'bilibili-stable');
  const tabId = await findTabId(app.sw, 'BV1STABLE01');
  const popup = await openPopup(app.context, app, tabId); observed.push(popup);
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 1, { timeout: 12_000, label: '稳定身份夹具候选出现' });
  await popup.locator('[data-testid=toggle-variants]').click();
  await waitFor(async () => (await popup.locator('[data-testid=variant-row]').count()) === 2, { timeout: 15_000, label: '稳定身份夹具两个画质出现' });
  const id360 = 'dash:bili:16:640x360:avc'; const id480 = 'dash:bili:32:852x480:avc';
  assert.deepEqual(await popup.locator('[data-testid=variant-row]').evaluateAll((rows) => rows.map((row) => row.dataset.variantId)), [id480, id360], '变体 ID 应是稳定轨道键而不是接口数组下标');
  const before = idsOf(await getJobs(app.sw));
  await popup.locator(`[data-testid=variant-row][data-variant-id="${id360}"] [data-testid=download-variant]`).click();
  const first = await waitForNewJob(app.sw, before);
  const failed = await waitForTerminalJob(app.sw, first.id, { timeout: 45_000 });
  assert.equal(failed.status, 'failed', JSON.stringify(failed));
  assert.equal(failed.error?.code, 'PART_HTTP');
  assert.equal(failed.source.variantId, id360);
  assert.equal(failed.source.url, 'https://www.bilibili.com/video/BV1STABLE01', '任务应持久化规范页面，而不是媒体定位符');

  // The second playurl response swaps the 360p/480p order and the CDN recovers.
  // Re-scan invalidates the cached provider plan; retry must still select 360p
  // by its stable key even though the old array index now means 480p.
  biliOrderSwapped = true; flakyHealthy = true;
  await waitFor(async () => (await popup.locator(`[data-job-id="${first.id}"]`).getAttribute('data-status')) === 'failed', { timeout: 8_000, label: '失败任务进入下载记录' });
  await popup.locator('#refresh-btn').click();
  await waitFor(async () => !(await popup.locator('#refresh-btn').isDisabled()), { timeout: 15_000, label: '重新扫描完成' });
  const requestsBeforeRetry = mediaRequests.length;
  const beforeRetry = idsOf(await getJobs(app.sw));
  await popup.locator(`[data-job-id="${first.id}"] [data-testid=retry-job]`).click();
  const retried = await waitForNewJob(app.sw, beforeRetry);
  const done = await waitForTerminalJob(app.sw, retried.id, { timeout: 45_000 });
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.source.variantId, id360, '重试应保留用户选择的稳定轨道身份');
  assert.match(done.source.variantLabel, /^360p/);
  assertFile(ffprobe(done.savedPath), { width: 640, height: 360 });
  const retryRequests = mediaRequests.slice(requestsBeforeRetry);
  assert.ok(retryRequests.some((item) => item.path === '/flaky-ok/h264-360.m4s' && item.referer === 'https://www.bilibili.com/'), '重试应按稳定键请求 360p 分片: ' + JSON.stringify(retryRequests));
  assert.ok(!retryRequests.some((item) => item.path === '/flaky-ok/h264-480.m4s'), '重排后的数组下标不得把 360p 选择变成 480p 下载');
  await popup.close(); await page.close();
});

test('Bilibili 边界：仅试看片段不冒充正片保存', { timeout: 70_000 }, async () => {
  const cases = [
    ['BV1TRIAL001', /试看/, '仅试看'],
  ];
  for (const [id, pattern, label] of cases) {
    const page = await openSitePage(`https://www.bilibili.com/video/${id}/`, 'bilibili-restricted-' + label);
    const tabId = await findTabId(app.sw, id);
    const popup = await openPopup(app.context, app, tabId); observed.push(popup);
    await waitFor(async () => await popup.locator('#empty-state').isVisible(), { timeout: 12_000, label: label + ' 空状态出现' });
    assert.equal(await popup.locator('[data-testid=candidate-card]').count(), 0, label + ' 不得出现候选');
    const text = await popup.locator('#empty-state').innerText();
    assert.match(text, pattern, label + ' 应展示真实受限原因: ' + text);
    assert.match(text, /不会|未创建/, label + ' 应说明不会绕过');
    const jobs = await getJobs(app.sw);
    assert.ok(!jobs.some((job) => String(job.source?.pageUrl || '').includes(id)), label + ' 不得创建下载任务');
    await popup.close(); await page.close();
  }
});

test('Bilibili 自用：付费/充电标记但当前会话返回完整正片时可正常保存', { timeout: 90_000 }, async () => {
  const page = await openSitePage('https://www.bilibili.com/video/BV1PAID0001/', 'bilibili-paid');
  const tabId = await findTabId(app.sw, 'BV1PAID0001');
  const popup = await openPopup(app.context, app, tabId); observed.push(popup);
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 1, { timeout: 12_000, label: '付费标记但已获完整流的候选出现' });
  await popup.locator('[data-testid=toggle-variants]').click();
  await waitFor(async () => (await popup.locator('[data-testid=variant-row]').count()) === 1, { timeout: 15_000, label: '付费视频完整 360p 变体出现' });
  const before = idsOf(await getJobs(app.sw));
  await popup.locator('[data-testid=download-variant]').first().click();
  const job = await waitForNewJob(app.sw, before);
  const done = await waitForTerminalJob(app.sw, job.id, { timeout: 40_000 });
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.kind, 'dash'); assert.equal(done.source.provider, 'bilibili'); assert.match(done.source.variantLabel, /^360p/);
  assertFile(ffprobe(done.savedPath));
  await popup.close(); await page.close();
});

test('YouTube HLS：从页面自带 playerResponse 提取 hlsManifestUrl，复用现有 HLS 合并链路', { timeout: 90_000 }, async () => {
  const page = await openSitePage('https://www.youtube.com/watch?v=YTHLSTEST01', 'youtube-hls');
  const tabId = await findTabId(app.sw, 'YTHLSTEST01');
  const popup = await openPopup(app.context, app, tabId); observed.push(popup);
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 1, { timeout: 12_000, label: 'YouTube HLS 候选出现' });
  const card = popup.locator('[data-testid=candidate-card]');
  assert.equal(await card.getAttribute('data-kind'), 'hls');
  assert.ok((await card.innerText()).includes('YouTube HLS 合成测试'));
  await popup.locator('[data-testid=toggle-variants]').click();
  await waitFor(async () => (await popup.locator('[data-testid=variant-row]').count()) === 2, { timeout: 15_000, label: 'YouTube HLS 两档画质出现' });
  assert.match(await popup.locator('[data-testid=variant-panel]').innerText(), /360p/);
  const before = idsOf(await getJobs(app.sw));
  await popup.locator('[data-testid=variant-row][data-variant-id="hls:1"] [data-testid=download-variant]').click();
  const job = await waitForNewJob(app.sw, before); const done = await waitForTerminalJob(app.sw, job.id, { timeout: 40_000 });
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.kind, 'hls'); assert.equal(done.source.provider, 'youtube');
  assert.equal(done.source.url, 'https://www.youtube.com/watch?v=YTHLSTEST01', 'YouTube HLS 任务应保存规范页面 URL');
  assert.ok(!JSON.stringify(done).includes('/hls/master.m3u8'), '任务对象不得保存短期 HLS 清单地址');
  assert.equal(done.filename, 'Video Download Helper/YouTube HLS 合成测试.mp4');
  assertFile(ffprobe(done.savedPath));
  await popup.close(); await page.close();
});

test('YouTube HLS：清单令牌过期后重试按规范页面重新解析，不落盘短期地址', { timeout: 120_000 }, async () => {
  mediaRequests.length = 0; ytHlsToken = 'first';
  const page = await openSitePage('https://www.youtube.com/watch?v=YTHLSRETRY1', 'youtube-hls-retry');
  const tabId = await findTabId(app.sw, 'YTHLSRETRY1');
  const popup = await openPopup(app.context, app, tabId); observed.push(popup);
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 1, { timeout: 12_000, label: '过期重试夹具候选出现' });
  await popup.locator('[data-testid=toggle-variants]').click();
  await waitFor(async () => (await popup.locator('[data-testid=variant-row]').count()) === 2, { timeout: 15_000, label: '过期重试夹具两档画质出现' });
  const before = idsOf(await getJobs(app.sw));
  await popup.locator('[data-testid=variant-row][data-variant-id="hls:1"] [data-testid=download-variant]').click();
  const first = await waitForNewJob(app.sw, before);
  const done = await waitForTerminalJob(app.sw, first.id, { timeout: 40_000 });
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.source.url, 'https://www.youtube.com/watch?v=YTHLSRETRY1');
  assert.equal(done.source.pageUrl, 'https://www.youtube.com/watch?v=YTHLSRETRY1');
  const stored = await getJobs(app.sw);
  assert.ok(!JSON.stringify(stored).includes('/yt-hls-retry/'), '持久化任务记录不得出现短期清单地址');
  assert.ok(!JSON.stringify(stored).includes('token='), '持久化任务记录不得出现清单令牌');
  assertFile(ffprobe(done.savedPath));

  // Expire the first manifest locator. A re-scan forces a fresh provider
  // resolution; retry must fetch the new token even though the stored job only
  // knows the canonical watch page and the selected HLS track id.
  ytHlsToken = 'second';
  await waitFor(async () => (await popup.locator(`[data-job-id="${first.id}"]`).getAttribute('data-status')) === 'completed', { timeout: 8_000, label: '首个任务进入下载记录' });
  await popup.locator('#refresh-btn').click();
  await waitFor(async () => !(await popup.locator('#refresh-btn').isDisabled()), { timeout: 15_000, label: '重新扫描完成' });
  const requestsBeforeRetry = mediaRequests.length;
  const beforeRetry = idsOf(await getJobs(app.sw));
  await popup.locator(`[data-job-id="${first.id}"] [data-testid=retry-job]`).click();
  const retried = await waitForNewJob(app.sw, beforeRetry);
  const doneAgain = await waitForTerminalJob(app.sw, retried.id, { timeout: 40_000 });
  assert.equal(doneAgain.status, 'completed', JSON.stringify(doneAgain.error));
  assert.equal(doneAgain.source.url, 'https://www.youtube.com/watch?v=YTHLSRETRY1');
  assert.equal(doneAgain.source.variantId, 'hls:1');
  assert.ok(!JSON.stringify(await getJobs(app.sw)).includes('token='), '重试后仍不得持久化令牌');
  const retryRequests = mediaRequests.slice(requestsBeforeRetry);
  assert.ok(retryRequests.some((item) => item.path === '/yt-hls-retry/master.m3u8' && item.search === '?token=second'), '重试应重新解析到新清单地址: ' + JSON.stringify(retryRequests));
  assert.ok(!retryRequests.some((item) => item.path === '/yt-hls-retry/master.m3u8' && item.search === '?token=first'), '重试不得继续使用已过期令牌');
  assertFile(ffprobe(doneAgain.savedPath));
  await popup.close(); await page.close();
});

test('YouTube 自适应：页面提供无签名直连音视频地址时，生成本机合并计划并输出可播放 MP4', { timeout: 90_000 }, async () => {
  const page = await openSitePage('https://www.youtube.com/watch?v=YTADAPT0001', 'youtube-adaptive');
  const tabId = await findTabId(app.sw, 'YTADAPT0001');
  const popup = await openPopup(app.context, app, tabId); observed.push(popup);
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 1, { timeout: 12_000, label: 'YouTube 自适应候选出现' });
  const card = popup.locator('[data-testid=candidate-card]');
  assert.equal(await card.getAttribute('data-kind'), 'dash');
  assert.ok((await card.innerText()).includes('YouTube 自适应合成测试'));
  await popup.locator('[data-testid=toggle-variants]').click();
  await waitFor(async () => (await popup.locator('[data-testid=variant-row]').count()) === 1, { timeout: 15_000, label: 'YouTube 自适应画质出现' });
  const tray = await popup.locator('[data-testid=variant-panel]').innerText();
  assert.ok(tray.includes('360p') && tray.includes('H.264 + AAC'), tray);
  const before = idsOf(await getJobs(app.sw));
  await popup.locator('[data-testid=download-variant]').first().click();
  const job = await waitForNewJob(app.sw, before); const done = await waitForTerminalJob(app.sw, job.id, { timeout: 40_000 });
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.kind, 'dash'); assert.equal(done.source.provider, 'youtube');
  assert.match(done.source.variantLabel, /^360p/);
  assertFile(ffprobe(done.savedPath));
  await popup.close(); await page.close();
});

test('YouTube 画质：同时提供低清 HLS 与更高自适应直连时，以自适应清单为准并保存最高档', { timeout: 90_000 }, async () => {
  const page = await openSitePage('https://www.youtube.com/watch?v=YTBOTH00001', 'youtube-adaptive-over-hls');
  const tabId = await findTabId(app.sw, 'YTBOTH00001');
  const popup = await openPopup(app.context, app, tabId); observed.push(popup);
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 1, { timeout: 12_000, label: 'YouTube 自适应优先候选出现' });
  const card = popup.locator('[data-testid=candidate-card]');
  assert.equal(await card.getAttribute('data-kind'), 'dash', '有可保存的自适应清单时不应被低清 HLS 覆盖');
  await popup.locator('[data-testid=toggle-variants]').click();
  await waitFor(async () => (await popup.locator('[data-testid=variant-row]').count()) === 1, { timeout: 15_000, label: 'YouTube 自适应优先画质出现' });
  const tray = await popup.locator('[data-testid=variant-panel]').innerText();
  assert.ok(tray.includes('360p') && !tray.includes('180p'), '画质应来自自适应 360p 而不是 HLS 180p: ' + tray);
  const before = idsOf(await getJobs(app.sw));
  await popup.locator('[data-testid=download-variant]').first().click();
  const job = await waitForNewJob(app.sw, before); const done = await waitForTerminalJob(app.sw, job.id, { timeout: 40_000 });
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.kind, 'dash'); assert.equal(done.source.provider, 'youtube');
  assert.match(done.source.variantLabel, /^360p/);
  assertFile(ffprobe(done.savedPath));
  await popup.close(); await page.close();
});

test('YouTube 渐进式：formats 中无签名完整 MP4 也能走同一计划并保留内嵌音轨', { timeout: 90_000 }, async () => {
  const page = await openSitePage('https://www.youtube.com/watch?v=YTIMUXED001', 'youtube-progressive');
  const tabId = await findTabId(app.sw, 'YTIMUXED001');
  const popup = await openPopup(app.context, app, tabId); observed.push(popup);
  await waitFor(async () => (await popup.locator('[data-testid=candidate-card]').count()) === 1, { timeout: 12_000, label: 'YouTube 渐进式候选出现' });
  const card = popup.locator('[data-testid=candidate-card]');
  assert.equal(await card.getAttribute('data-kind'), 'dash');
  assert.ok((await card.innerText()).includes('YouTube 渐进式合成测试'));
  await popup.locator('[data-testid=toggle-variants]').click();
  await waitFor(async () => (await popup.locator('[data-testid=variant-row]').count()) === 1, { timeout: 15_000, label: 'YouTube 渐进式画质出现' });
  const tray = await popup.locator('[data-testid=variant-panel]').innerText();
  assert.ok(tray.includes('360p') && tray.includes('H.264 + AAC'), tray);
  const before = idsOf(await getJobs(app.sw));
  await popup.locator('[data-testid=download-variant]').first().click();
  const job = await waitForNewJob(app.sw, before); const done = await waitForTerminalJob(app.sw, job.id, { timeout: 40_000 });
  assert.equal(done.status, 'completed', JSON.stringify(done.error));
  assert.equal(done.kind, 'dash'); assert.equal(done.source.provider, 'youtube');
  assert.match(done.source.variantLabel, /^360p/);
  assertFile(ffprobe(done.savedPath));
  await popup.close(); await page.close();
});

test('YouTube 失败路径：SABR-only、仅签名地址与机器人验证都返回明确原因且不创建候选或任务', { timeout: 70_000 }, async () => {
  const cases = [
    ['YTSABR00001', /SABR/, 'SABR-only'],
    ['YTSABRCIPH1', /SABR/, 'SABR-with-progressive-cipher'],
    ['YTSIGNA0001', /签名/, 'signature-only'],
    ['YTBOTCHECK1', /机器人/, 'bot-check'],
  ];
  for (const [id, pattern, label] of cases) {
    const page = await openSitePage('https://www.youtube.com/watch?v=' + id, 'youtube-' + label);
    const tabId = await findTabId(app.sw, id);
    const popup = await openPopup(app.context, app, tabId); observed.push(popup);
    await waitFor(async () => {
      if (!(await popup.locator('#empty-state').isVisible())) return false;
      return pattern.test(await popup.locator('#empty-state').innerText());
    }, { timeout: 12_000, label: label + ' 空状态出现并展示具体原因' });
    assert.equal(await popup.locator('[data-testid=candidate-card]').count(), 0, label + ' 不得出现候选');
    const text = await popup.locator('#empty-state').innerText();
    assert.match(text, pattern, label + ' 应展示具体原因: ' + text);
    assert.match(text, /尚未实现|无法/, label + ' 应说明当前失败原因');
    const jobs = await getJobs(app.sw);
    assert.ok(!jobs.some((job) => String(job.source?.pageUrl || '').includes(id)), label + ' 不得创建下载任务');
    await popup.close(); await page.close();
  }
});
