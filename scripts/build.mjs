import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXTENSION = path.join(ROOT, 'extension');
const DIST = path.join(ROOT, 'dist');
const manifest = JSON.parse(fs.readFileSync(path.join(EXTENSION, 'manifest.json'), 'utf8'));
const version = manifest.version;

function assertFile(relative, base = EXTENSION) {
  const full = path.join(base, relative);
  if (!fs.existsSync(full) || !fs.statSync(full).isFile()) throw new Error(`构建失败：缺少 ${relative}`);
  return full;
}
if (manifest.manifest_version !== 3) throw new Error('manifest_version 必须为 3');
if ([...manifest.description].length > 132) throw new Error('manifest description 超过 132 个字符');
assertFile(manifest.background.service_worker); assertFile(manifest.action.default_popup); assertFile(manifest.options_ui.page);
for (const icon of Object.values(manifest.icons)) assertFile(icon);
for (const script of manifest.content_scripts) for (const js of script.js) assertFile(js);
assertFile('vendor/mediabunny.mjs'); assertFile('vendor/MEDIABUNNY-LICENSE.txt');
assertFile('src/offscreen/offscreen.html'); assertFile('src/popup/popup.css'); assertFile('src/options/options.css');
const bundledVendor = path.join(EXTENSION, 'vendor/mediabunny.mjs');
const nmVendor = path.join(ROOT, 'node_modules/mediabunny/dist/bundles/mediabunny.min.mjs');
if (fs.existsSync(nmVendor)) {
  const digest = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  if (digest(bundledVendor) !== digest(nmVendor)) throw new Error('vendor/mediabunny.mjs 与 package-lock 的 mediabunny 版本不一致，请重新复制并更新许可说明');
}
for (const file of fs.readdirSync(path.join(EXTENSION, 'src'), { recursive: true })) {
  if (!/\.js$/.test(file)) continue;
  execFileSync(process.execPath, ['--check', path.join(EXTENSION, 'src', file)], { stdio: 'inherit' });
}
for (const page of ['src/popup/popup.html', 'src/options/options.html', 'src/offscreen/offscreen.html']) {
  const html = fs.readFileSync(path.join(EXTENSION, page), 'utf8');
  if (/<script(?![^>]*\bsrc=)/i.test(html)) throw new Error(`${page} 含内联脚本，违反扩展 CSP 设计`);
}

function listFiles(dir, base = dir) {
  const result = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) result.push(...listFiles(full, base));
    else if (entry.isFile()) result.push({ full, relative: path.relative(base, full).split(path.sep).join('/') });
  }
  return result;
}
const CRC_TABLE = (() => { const table = new Uint32Array(256); for (let n = 0; n < 256; n += 1) { let c = n; for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); table[n] = c >>> 0; } return table; })();
function crc32(buffer) { let crc = 0xffffffff; for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8); return (crc ^ 0xffffffff) >>> 0; }
function dosDateTime(date = new Date()) {
  const time = ((date.getHours() & 0x1f) << 11) | ((date.getMinutes() & 0x3f) << 5) | ((Math.floor(date.getSeconds() / 2)) & 0x1f);
  const day = (((date.getFullYear() - 1980) & 0x7f) << 9) | (((date.getMonth() + 1) & 0x0f) << 5) | (date.getDate() & 0x1f);
  return { time, day };
}
function createZip(entries, outputPath) {
  const localChunks = []; const centralChunks = []; let offset = 0; const { time, day } = dosDateTime();
  for (const entry of entries) {
    const data = fs.readFileSync(entry.full); const name = Buffer.from(entry.name, 'utf8');
    const deflated = zlib.deflateRawSync(data, { level: 9 }); const useDeflate = deflated.length < data.length;
    const method = useDeflate ? 8 : 0; const body = useDeflate ? deflated : data; const crc = crc32(data);
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8); local.writeUInt16LE(time, 10); local.writeUInt16LE(day, 12); local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
    localChunks.push(local, name, body);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(0x031e, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8); central.writeUInt16LE(method, 10); central.writeUInt16LE(time, 12); central.writeUInt16LE(day, 14);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(body.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30); central.writeUInt16LE(0, 32); central.writeUInt16LE(0, 34); central.writeUInt16LE(0, 36); central.writeUInt32LE(0, 38);
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38); central.writeUInt32LE(offset, 42); centralChunks.push(central, name);
    offset += local.length + name.length + body.length;
  }
  const centralSize = centralChunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(0, 4); end.writeUInt16LE(0, 6);
  end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(centralSize, 12); end.writeUInt32LE(offset, 16); end.writeUInt16LE(0, 20);
  fs.writeFileSync(outputPath, Buffer.concat([...localChunks, ...centralChunks, end]));
}

fs.mkdirSync(DIST, { recursive: true });
const extensionEntries = listFiles(EXTENSION).map((file) => ({ full: file.full, name: file.relative }));
// The canonical extension zip has manifest.json at the archive root.
const chromeZip = path.join(DIST, `video-download-helper-${version}-chrome.zip`);
createZip(extensionEntries, chromeZip);

const sourceEntries = [];
const SOURCE_ROOT = 'video-download-helper';
function addSourceFolder(folder, prefix) {
  const full = path.join(ROOT, folder); if (!fs.existsSync(full)) return;
  for (const file of listFiles(full)) sourceEntries.push({ full: file.full, name: `${prefix}/${file.relative}` });
}
const topFiles = ['README.md', 'PRODUCT.md', 'ARCHITECTURE.md', 'TEST_REPORT.md', 'PRIVACY.md', 'ROADMAP.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md', 'CODE_OF_CONDUCT.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'package.json', 'package-lock.json', '.gitignore', '.gitattributes', '.editorconfig'];
for (const file of topFiles) if (fs.existsSync(path.join(ROOT, file))) sourceEntries.push({ full: path.join(ROOT, file), name: `${SOURCE_ROOT}/${file}` });
for (const folder of ['extension', 'docs', 'scripts', '.github']) addSourceFolder(folder, `${SOURCE_ROOT}/${folder}`);
addSourceFolder('tests/unit', `${SOURCE_ROOT}/tests/unit`);
addSourceFolder('tests/e2e', `${SOURCE_ROOT}/tests/e2e`);
addSourceFolder('tests/fixtures/site', `${SOURCE_ROOT}/tests/fixtures/site`);
addSourceFolder('tests/fixtures/media', `${SOURCE_ROOT}/tests/fixtures/media`);
const sourceZip = path.join(DIST, `video-download-helper-${version}-source.zip`);
createZip(sourceEntries, sourceZip);

const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const sums = [`${sha(chromeZip)}  ${path.basename(chromeZip)}`, `${sha(sourceZip)}  ${path.basename(sourceZip)}`, ''].join('\n');
fs.writeFileSync(path.join(DIST, 'SHA256SUMS.txt'), sums);
console.log(`Built ${path.relative(ROOT, chromeZip)} (${extensionEntries.length} files, ${fs.statSync(chromeZip).size} bytes)`);
console.log(`Built ${path.relative(ROOT, sourceZip)} (${sourceEntries.length} files, ${fs.statSync(sourceZip).size} bytes)`);
console.log('SHA-256:'); console.log(sums);
