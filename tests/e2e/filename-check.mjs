// Verifies Chrome's real download destination, subfolder and filename without Playwright's download interception.
// It launches its own temporary Chrome, drives one page over raw CDP, and clicks the in-page overlay button.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createFixtureServer } from './server.mjs';
import { delay, findChromium, ffprobe, streamSummary } from './harness.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION = path.resolve(HERE, '../../extension');
const server = await createFixtureServer();
const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vdh-filename-check-'));
const downloadDir = path.join(profileDir, 'Downloads');
fs.mkdirSync(path.join(profileDir, 'Default'), { recursive: true });
fs.mkdirSync(downloadDir, { recursive: true });
fs.writeFileSync(path.join(profileDir, 'Default/Preferences'), JSON.stringify({
  download: { default_directory: downloadDir, prompt_for_download: false, directory_upgrade: true, savefile: { default_directory: downloadDir } },
  profile: { default_content_setting_values: { automatic_downloads: 1 } },
}));

const child = spawn(findChromium(), [
  '--headless=new', '--no-sandbox', '--disable-dev-shm-usage', '--remote-debugging-port=0', `--user-data-dir=${profileDir}`,
  '--window-size=1120,900', `--disable-extensions-except=${EXTENSION}`, `--load-extension=${EXTENSION}`, '--no-first-run', '--no-default-browser-check', 'about:blank',
], { stdio: ['ignore', 'ignore', 'pipe'] });
let ws = null;
try {
  let stderr = '';
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Chrome 启动超时：${stderr.slice(-500)}`)), 12_000);
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString(); const match = /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(stderr);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    });
  });
  await delay(800);
  let targets = [];
  for (let attempt = 0; attempt < 20; attempt += 1) {
    targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
    if (targets.some((target) => target.type === 'page')) break; await delay(200);
  }
  const target = targets.find((item) => item.type === 'page');
  assert.ok(target, '应存在可驱动的页面目标');
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let sequence = 0; const pending = new Map();
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data); if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id); pending.delete(message.id);
    if (message.error) reject(new Error(JSON.stringify(message.error))); else resolve(message.result);
  };
  const send = (method, params = {}) => new Promise((resolve, reject) => { const id = ++sequence; pending.set(id, { resolve, reject }); ws.send(JSON.stringify({ id, method, params })); });
  await send('Page.enable'); await send('Runtime.enable');
  await send('Page.navigate', { url: `${server.origin}/direct.html` }); await delay(2200);
  const rectOf = async (expression) => {
    const result = await send('Runtime.evaluate', { returnByValue: true, expression: `(() => { const el = ${expression}; if (!el) return null; const r = el.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2, width: r.width, height: r.height }; })()` });
    return result.result.value;
  };
  const videoRect = await rectOf('document.querySelector("video")'); assert.ok(videoRect && videoRect.width > 0, 'video 可见');
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(videoRect.x), y: Math.round(videoRect.y) });
  await delay(350);
  const buttonRect = await rectOf('document.querySelector("[data-vdh-overlay-host]")?.shadowRoot?.querySelector(".vdh-save")');
  assert.ok(buttonRect && buttonRect.width > 0 && buttonRect.height > 0, '悬浮保存按钮应已由真实悬停显现');
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(buttonRect.x), y: Math.round(buttonRect.y) });
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(buttonRect.x), y: Math.round(buttonRect.y), button: 'left', buttons: 1, clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(buttonRect.x), y: Math.round(buttonRect.y), button: 'left', buttons: 0, clickCount: 1 });
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? walk(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
  const expected = 'Video Download Helper/山野与落日 · 第一集.mp4';
  let files = []; let relative = [];
  // Chrome first writes a temporary *.crdownload and atomically renames it when
  // complete. On a slow runner the temp file can be visible first; wait for the
  // final artifact instead of failing on that intermediate state.
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await delay(200);
    files = walk(downloadDir);
    relative = files.map((file) => path.relative(downloadDir, file));
    if (relative.length === 1 && relative[0] === expected) break;
  }
  assert.deepEqual(relative, [expected]);
  const probe = ffprobe(files[0]); const summary = streamSummary(probe);
  assert.deepEqual(summary, [{ codec: 'h264', type: 'video', width: 640, height: 360 }, { codec: 'aac', type: 'audio', width: null, height: null }]);
  console.log('PASS real Chrome download destination:', relative[0], `(${probe.format.size} bytes, ${probe.format.duration}s)`);
} finally {
  try { ws?.close(); } catch { /* noop */ }
  try { child.kill('SIGKILL'); } catch { /* noop */ }
  await server.close(); await delay(100);
  try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch { /* noop */ }
}
