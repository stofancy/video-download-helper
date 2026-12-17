import { DEFAULT_SETTINGS } from '../shared/constants.js';
import { normalizeSettings } from '../shared/settings.js';
import { buildDownloadPath } from '../shared/naming.js';

const $ = (id) => document.getElementById(id);
const form = $('settings-form');
const fields = {
  downloadFolder: $('downloadFolder'), filenameTemplate: $('filenameTemplate'),
  showOverlay: $('showOverlay'), askWhereToSave: $('askWhereToSave'), maxStreamMegabytes: $('maxStreamMegabytes'),
};
const preview = $('filename-preview'), saveButton = $('save-btn'), resetButton = $('reset-btn'), saveStatus = $('save-status');
const clearHistoryButton = $('clear-history'), dataStatus = $('data-status');
const toast = $('options-toast');
const defaults = normalizeSettings(DEFAULT_SETTINGS);

function send(message) {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(message, (response) => {
        const error = chrome.runtime.lastError;
        if (error) reject(new Error(error.message || '扩展后台不可用'));
        else if (response === undefined) reject(new Error('扩展后台没有响应'));
        else resolve(response);
      });
    } catch (error) { reject(error); }
  });
}

let toastTimer = null;
function showToast(text, type = 'info') {
  clearTimeout(toastTimer); toast.textContent = text; toast.dataset.type = type; toast.hidden = false;
  requestAnimationFrame(() => toast.classList.add('show'));
  toastTimer = setTimeout(() => { toast.classList.remove('show'); setTimeout(() => { if (!toast.classList.contains('show')) toast.hidden = true; }, 190); }, 2600);
}

function readForm() {
  const selected = form.querySelector('input[name="preferredQuality"]:checked');
  return normalizeSettings({
    downloadFolder: fields.downloadFolder.value, filenameTemplate: fields.filenameTemplate.value,
    showOverlay: fields.showOverlay.checked, askWhereToSave: fields.askWhereToSave.checked,
    preferredQuality: selected ? selected.value : defaults.preferredQuality,
    maxStreamMegabytes: Number(fields.maxStreamMegabytes.value),
  });
}

function fillForm(raw) {
  const settings = normalizeSettings(raw);
  fields.downloadFolder.value = settings.downloadFolder; fields.filenameTemplate.value = settings.filenameTemplate;
  fields.showOverlay.checked = settings.showOverlay; fields.askWhereToSave.checked = settings.askWhereToSave;
  fields.maxStreamMegabytes.value = String(settings.maxStreamMegabytes);
  const radio = form.querySelector(`input[name="preferredQuality"][value="${settings.preferredQuality}"]`);
  if (radio) radio.checked = true;
  updatePreview();
}

function updatePreview() {
  const settings = readForm();
  const path = buildDownloadPath({
    title: '山野与落日 · 第一集', ext: 'mp4', template: settings.filenameTemplate, folder: settings.downloadFolder,
    quality: '1080p', domain: 'x.com', now: new Date(2026, 11, 15),
  });
  preview.textContent = path || 'video.mp4';
}

function setSaveStatus(text, type = '') { saveStatus.textContent = text; saveStatus.dataset.type = type; }

function insertToken(token) {
  const input = fields.filenameTemplate; const start = input.selectionStart ?? input.value.length; const end = input.selectionEnd ?? start;
  input.setRangeText(token, start, end, 'end'); input.focus(); updatePreview();
}

async function save(event) {
  event.preventDefault();
  if (!fields.filenameTemplate.value.trim()) { setSaveStatus('文件名模板不能为空，可填写 {title}。', 'error'); fields.filenameTemplate.focus(); return; }
  saveButton.disabled = true; setSaveStatus('正在保存…');
  try {
    const response = await send({ type: 'settings.set', settings: readForm() });
    if (!response?.ok) throw new Error(response?.error?.message || '保存失败');
    fillForm(response.settings); setSaveStatus('已保存，新设置立即生效。', 'success'); showToast('设置已保存', 'success');
  } catch (error) { setSaveStatus(String(error?.message || '保存失败'), 'error'); }
  finally { saveButton.disabled = false; }
}

function resetForm() {
  fillForm(defaults); setSaveStatus('已填入默认值，点击「保存设置」后生效。');
}

async function clearHistory() {
  clearHistoryButton.disabled = true; dataStatus.textContent = '正在清除…'; dataStatus.dataset.type = '';
  try {
    const response = await send({ type: 'jobs.clearFinished' });
    if (!response?.ok) throw new Error(response?.error?.message || '清除失败');
    const removed = Number(response.removed) || 0;
    dataStatus.textContent = removed > 0 ? `已清除 ${removed} 条历史记录。` : '没有可清除的历史记录。'; dataStatus.dataset.type = 'success';
    showToast(removed > 0 ? `已清除 ${removed} 条历史记录` : '没有可清除的记录', 'success');
  } catch (error) { dataStatus.textContent = String(error?.message || '清除失败'); dataStatus.dataset.type = 'error'; }
  finally { clearHistoryButton.disabled = false; }
}

async function init() {
  try { const response = await send({ type: 'settings.get' }); if (response?.ok) fillForm(response.settings); else fillForm(defaults); }
  catch { fillForm(defaults); setSaveStatus('无法读取已保存的设置，当前显示默认值。', 'error'); }
  try { const manifest = chrome.runtime.getManifest(); $('version-label').textContent = `Video Download Helper v${manifest.version}`; document.title = `Video Download Helper v${manifest.version} — 设置`; } catch { /* keep static version */ }
}

form.addEventListener('submit', save);
resetButton.addEventListener('click', resetForm);
clearHistoryButton.addEventListener('click', clearHistory);
fields.downloadFolder.addEventListener('input', updatePreview);
fields.filenameTemplate.addEventListener('input', updatePreview);
form.querySelectorAll('input[type="radio"]').forEach((radio) => radio.addEventListener('change', updatePreview));
document.querySelectorAll('.token[data-token]').forEach((token) => token.addEventListener('click', () => insertToken(token.dataset.token)));
init().catch((error) => setSaveStatus(String(error?.message || '页面初始化失败'), 'error'));
