import { DEFAULT_SETTINGS, SETTINGS_LIMITS } from './constants.js';
import { sanitizeDownloadFolder } from './naming.js';

export function normalizeSettings(raw = {}) {
  const candidate = raw && typeof raw === 'object' ? raw : {};
  let template = typeof candidate.filenameTemplate === 'string' ? candidate.filenameTemplate.trim() : DEFAULT_SETTINGS.filenameTemplate;
  if (!template) template = DEFAULT_SETTINGS.filenameTemplate;
  template = template.slice(0, SETTINGS_LIMITS.maxTemplateLength);
  const allowedMegabytes = [256, 512, 1024, 2048, 0];
  const requestedMegabytes = Number(candidate.maxStreamMegabytes);
  const maxStreamMegabytes = allowedMegabytes.includes(requestedMegabytes) ? requestedMegabytes : DEFAULT_SETTINGS.maxStreamMegabytes;
  return {
    downloadFolder: sanitizeDownloadFolder(candidate.downloadFolder ?? DEFAULT_SETTINGS.downloadFolder),
    filenameTemplate: template,
    askWhereToSave: candidate.askWhereToSave === true,
    showOverlay: candidate.showOverlay !== false,
    preferredQuality: candidate.preferredQuality === 'smallest' ? 'smallest' : 'best',
    maxStreamMegabytes,
  };
}
