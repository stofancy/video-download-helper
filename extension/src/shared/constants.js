export const APP_NAME = 'Video Download Helper';

export const STORAGE_KEYS = Object.freeze({
  settings: 'vdh.settings.v1',
  jobs: 'vdh.jobs.v1',
  tabPrefix: 'vdh.tab.v1:',
});

export const DEFAULT_SETTINGS = Object.freeze({
  downloadFolder: 'Video Download Helper',
  filenameTemplate: '{title}',
  askWhereToSave: false,
  showOverlay: true,
  preferredQuality: 'best',
  maxStreamMegabytes: 1024,
  meetubeEnabled: false,
  meetubeUrl: 'http://127.0.0.1:8081',
  logLevel: 'info',
});

export const SETTINGS_LIMITS = Object.freeze({
  maxTemplateLength: 100,
  maxFolderDepth: 3,
});

export const MAX_TAB_NETWORK_CANDIDATES = 48;
export const MAX_JOBS = 80;
export const JOB_HISTORY_DAYS = 30;

export const TERMINAL_STATUSES = Object.freeze(['completed', 'failed', 'canceled']);
export const ACTIVE_STATUSES = Object.freeze(['queued', 'preparing', 'downloading', 'processing', 'saving']);

export const MEDIA_KIND = Object.freeze({
  DIRECT: 'direct',
  HLS: 'hls',
  DASH: 'dash',
});
