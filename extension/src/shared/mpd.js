// A compact MPEG-DASH MPD reader focused on on-demand playback:
// SegmentTemplate (Number / Timeline), SegmentList, SegmentBase and plain files.
// It returns plain data; downloading and muxing live in the offscreen engine.

const MAX_TEMPLATE_SEGMENTS = 100000;
const MAX_TIMELINE_ENTRIES = 20000;

export function parseIsoDuration(value) {
  if (value === null || value === undefined || value === '') return null;
  const match = /^(-)?P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(String(value).trim());
  if (!match) return null;
  const number = (part) => part === undefined ? 0 : Number(part);
  const seconds = number(match[2]) * 365 * 86400 + number(match[3]) * 30 * 86400 + number(match[4]) * 86400 + number(match[5]) * 3600 + number(match[6]) * 60 + number(match[7]);
  if (!Number.isFinite(seconds)) return null;
  return match[1] ? -seconds : seconds;
}

export function parseFrameRate(value) {
  if (!value) return null;
  const parts = String(value).split('/');
  const numerator = Number(parts[0]); const denominator = parts[1] === undefined ? 1 : Number(parts[1]);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator === 0) return null;
  return numerator / denominator;
}

export function parseByteRange(value) {
  if (!value) return null;
  const match = /^(\d+)-(\d+)$/.exec(String(value).trim());
  if (!match) return null;
  const start = Number(match[1]); const end = Number(match[2]);
  return Number.isFinite(start) && Number.isFinite(end) && end >= start ? { start, end } : null;
}

export function expandDashTemplate(template, values = {}) {
  let result = String(template ?? '').replace(/\$\$/g, '\u0000');
  result = result.replace(/\$([A-Za-z]+)(?:%0?(\d+)([dioxX]))?\$/g, (match, name, width, spec) => {
    if (!(name in values)) return match;
    const value = values[name];
    if (value === null || value === undefined) return '';
    let text = String(value);
    if (spec) {
      const numeric = Number(value);
      if (Number.isFinite(numeric)) {
        const radix = spec === 'x' || spec === 'X' ? 16 : spec === 'o' ? 8 : 10;
        text = radix === 10 ? String(Math.trunc(numeric)) : Math.trunc(numeric).toString(radix);
        if (spec === 'X') text = text.toUpperCase();
      }
    }
    if (width) text = text.padStart(Number(width), '0');
    return text;
  });
  return result.replace(/\u0000/g, '$');
}

function numericTemplateAttr(raw, fallback, { minimum = 0, integer = false } = {}) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < minimum) return fallback;
  if (integer && !Number.isInteger(value)) return fallback;
  return value;
}

function localName(node) { return node.localName || String(node.nodeName || '').split(':').pop(); }
function children(node, name) { return Array.from(node?.children || []).filter((child) => localName(child) === name); }
function firstChild(node, name) { return children(node, name)[0] || null; }
function firstBaseUrl(node) { const element = firstChild(node, 'BaseURL'); return element ? String(element.textContent || '').trim() : ''; }
function attrNumber(node, name, fallback = null) {
  const raw = node?.getAttribute?.(name); if (raw === null || raw === undefined || raw === '') return fallback;
  const value = Number(raw); return Number.isFinite(value) ? value : fallback;
}
function resolveUrl(base, reference) {
  if (!reference) return null;
  try { return new URL(reference, base || undefined).href; } catch { return null; }
}

function inferContentType(mimeType = '', codecs = '') {
  const mime = String(mimeType).toLowerCase(); const codec = String(codecs).toLowerCase();
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('audio/')) return 'audio';
  if (/avc|hvc|hev|vp0?[89]|av01|mp4v/.test(codec)) return 'video';
  if (/mp4a|opus|ac-3|ec-3|flac/.test(codec)) return 'audio';
  return '';
}

function collectSegmentTemplate(rep, adapt, timescaleOverride) {
  const repTemplate = firstChild(rep, 'SegmentTemplate');
  const adaptTemplate = firstChild(adapt, 'SegmentTemplate');
  if (!repTemplate && !adaptTemplate) return null;
  const read = (name) => repTemplate?.getAttribute(name) ?? adaptTemplate?.getAttribute(name) ?? null;
  const childFrom = (name) => firstChild(repTemplate, name) || firstChild(adaptTemplate, name);
  return { read, childFrom };
}

function collectSegmentList(rep, adapt) {
  return firstChild(rep, 'SegmentList') || firstChild(adapt, 'SegmentList');
}

function parseSegmentList(list, repBase, defaultDuration) {
  const timescale = attrNumber(list, 'timescale', 1) || 1;
  const durationAttr = attrNumber(list, 'duration', null);
  const segmentDuration = durationAttr ? durationAttr / timescale : defaultDuration;
  const initNode = firstChild(list, 'Initialization');
  let init = null;
  if (initNode) {
    const ref = initNode.getAttribute('sourceURL') || '';
    init = { url: urlOrBase(repBase, ref), range: parseByteRange(initNode.getAttribute('range')) };
    if (!init.url) init = null;
  }
  const segments = [];
  for (const node of children(list, 'SegmentURL')) {
    const ref = node.getAttribute('media') || '';
    const url = urlOrBase(repBase, ref);
    if (!url) continue;
    segments.push({ url, range: parseByteRange(node.getAttribute('mediaRange')), duration: segmentDuration });
    if (segments.length > MAX_TEMPLATE_SEGMENTS) throw new Error('DASH 分片数量超出安全上限');
  }
  return { init, segments };
}

function urlOrBase(base, ref) { return ref ? resolveUrl(base, ref) : base; }

function buildTimeline(templateAccess, timescale, startNumber, periodDuration, presentationTimeOffset) {
  const timeline = templateAccess.childFrom('SegmentTimeline');
  if (!timeline) return null;
  const entries = children(timeline, 'S');
  if (entries.length > MAX_TIMELINE_ENTRIES) throw new Error('DASH 时间线条目过多');
  const result = [];
  let currentTime = 0; let number = startNumber;
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const d = attrNumber(entry, 'd', null); const repeat = attrNumber(entry, 'r', 0);
    if (d === null || d <= 0) throw new Error('DASH 时间线分片时长无效');
    const explicitT = entry.getAttribute('t');
    if (explicitT !== null && explicitT !== '') currentTime = Number(explicitT);
    let repeatCount = repeat;
    if (repeatCount < 0) {
      const next = entries[index + 1]; const nextT = next?.getAttribute('t');
      const end = nextT !== null && nextT !== undefined && nextT !== '' ? Number(nextT) : (Number.isFinite(periodDuration) ? periodDuration * timescale + presentationTimeOffset : NaN);
      if (!Number.isFinite(end)) throw new Error('DASH 开放时间线缺少结束时间');
      repeatCount = Math.max(0, Math.ceil((end - currentTime) / d) - 1);
    }
    for (let r = 0; r <= repeatCount; r += 1) {
      result.push({ number, time: currentTime, duration: d / timescale, startTime: (currentTime - presentationTimeOffset) / timescale });
      currentTime += d; number += 1;
      if (result.length > MAX_TEMPLATE_SEGMENTS) throw new Error('DASH 分片数量超出安全上限');
    }
  }
  return result;
}

function parseSegmentTemplate(templateAccess, repId, bandwidth, repBase, periodDuration) {
  const media = templateAccess.read('media');
  if (!media) return null;
  const rawTimescale = templateAccess.read('timescale');
  const parsedTimescale = rawTimescale === null || rawTimescale === undefined || rawTimescale === '' ? NaN : Number(rawTimescale);
  const timescale = Number.isFinite(parsedTimescale) && parsedTimescale > 0 ? parsedTimescale : 1;
  const startNumber = numericTemplateAttr(templateAccess.read('startNumber'), 1, { minimum: 0, integer: true });
  const presentationTimeOffset = numericTemplateAttr(templateAccess.read('presentationTimeOffset'), 0, { minimum: 0 });
  const initialization = templateAccess.read('initialization');
  const baseValues = { RepresentationID: repId, Bandwidth: bandwidth };
  let init = null;
  if (initialization) {
    const expanded = expandDashTemplate(initialization, { ...baseValues, Number: startNumber, Time: presentationTimeOffset });
    const url = resolveUrl(repBase, expanded);
    if (url) init = { url };
  }
  let timing = buildTimeline(templateAccess, timescale, startNumber, periodDuration, presentationTimeOffset);
  if (!timing) {
    const durationAttr = Number(templateAccess.read('duration') || 0);
    if (!(durationAttr > 0)) return null;
    if (!Number.isFinite(periodDuration) || periodDuration <= 0) throw new Error('DASH 清单缺少时长，无法计算分片');
    const count = Math.min(MAX_TEMPLATE_SEGMENTS, Math.max(1, Math.ceil((periodDuration * timescale) / durationAttr - 1e-6)));
    timing = [];
    for (let index = 0; index < count; index += 1) {
      timing.push({ number: startNumber + index, time: presentationTimeOffset + index * durationAttr, duration: durationAttr / timescale, startTime: index * durationAttr / timescale });
    }
  }
  const segments = [];
  for (const item of timing) {
    const expanded = expandDashTemplate(media, { ...baseValues, Number: item.number, Time: item.time });
    const url = resolveUrl(repBase, expanded);
    if (!url) continue;
    segments.push({ url, duration: item.duration, startTime: item.startTime });
  }
  return { init, segments };
}

function parseRepresentation(rep, adapt, context) {
  const repBaseRef = firstBaseUrl(rep);
  const repBase = repBaseRef ? resolveUrl(context.adaptBase, repBaseRef) : context.adaptBase;
  const mimeType = rep.getAttribute('mimeType') || adapt.getAttribute('mimeType') || '';
  const codecs = rep.getAttribute('codecs') || adapt.getAttribute('codecs') || '';
  const contentType = adapt.getAttribute('contentType') || inferContentType(mimeType, codecs);
  if (contentType !== 'video' && contentType !== 'audio') return null;
  const id = rep.getAttribute('id') || `${contentType}-${context.index}`;
  const bandwidth = attrNumber(rep, 'bandwidth', attrNumber(adapt, 'bandwidth', 0)) || 0;
  const width = attrNumber(rep, 'width', attrNumber(adapt, 'width', attrNumber(adapt, 'maxWidth', null)));
  const height = attrNumber(rep, 'height', attrNumber(adapt, 'height', attrNumber(adapt, 'maxHeight', null)));
  const frameRate = parseFrameRate(rep.getAttribute('frameRate') || adapt.getAttribute('frameRate'));
  const lang = rep.getAttribute('lang') || adapt.getAttribute('lang') || 'und';
  let layout = null;
  const templateAccess = collectSegmentTemplate(rep, adapt);
  if (templateAccess) layout = parseSegmentTemplate(templateAccess, id, bandwidth, repBase, context.duration);
  if (!layout) {
    const list = collectSegmentList(rep, adapt);
    if (list) layout = parseSegmentList(list, repBase, context.duration);
  }
  if (!layout) {
    const segmentBase = firstChild(rep, 'SegmentBase') || firstChild(adapt, 'SegmentBase');
    if (repBase) layout = { init: null, segments: [], singleUrl: repBase, hasSegmentBase: Boolean(segmentBase) };
  }
  if (!layout) return null;
  const result = {
    id, type: contentType, mimeType, codecs, bandwidth, width, height, frameRate, lang, baseUrl: repBase,
    init: layout.init || null, segments: layout.segments || [], single: Boolean(layout.singleUrl),
    singleUrl: layout.singleUrl || null, duration: context.duration,
  };
  if (!result.single && (!result.segments || result.segments.length === 0)) result.invalid = true;
  return result;
}

export function parseMpd(xmlText, manifestUrl, { DOMParserImpl = globalThis.DOMParser } = {}) {
  if (!DOMParserImpl) throw new Error('DOMParser 不可用');
  const documentNode = new DOMParserImpl().parseFromString(String(xmlText || ''), 'application/xml');
  const parserError = documentNode.getElementsByTagName('parsererror')?.[0];
  if (parserError) throw new Error('DASH 清单不是有效的 XML');
  const mpd = documentNode.documentElement && localName(documentNode.documentElement) === 'MPD' ? documentNode.documentElement : null;
  if (!mpd) throw new Error('没有找到 MPD 根节点');
  const type = mpd.getAttribute('type') === 'dynamic' ? 'dynamic' : 'static';
  const mpdDuration = parseIsoDuration(mpd.getAttribute('mediaPresentationDuration'));
  const mpdBase = resolveUrl(manifestUrl, firstBaseUrl(mpd) || '') || manifestUrl;
  const periodNodes = children(mpd, 'Period');
  if (!periodNodes.length) throw new Error('DASH 清单没有 Period');
  const periods = [];
  for (let periodIndex = 0; periodIndex < periodNodes.length; periodIndex += 1) {
    const period = periodNodes[periodIndex];
    const start = parseIsoDuration(period.getAttribute('start')) ?? 0;
    let duration = parseIsoDuration(period.getAttribute('duration'));
    if (duration === null) {
      const nextStart = parseIsoDuration(periodNodes[periodIndex + 1]?.getAttribute('start'));
      if (nextStart !== null && Number.isFinite(nextStart)) duration = nextStart - start;
      else if (mpdDuration !== null && Number.isFinite(mpdDuration)) duration = mpdDuration - start;
    }
    const periodBase = resolveUrl(mpdBase, firstBaseUrl(period) || '') || mpdBase;
    const periodInfo = { id: period.getAttribute('id') || String(periodIndex), start, duration, video: [], audio: [] };
    const adaptationSets = children(period, 'AdaptationSet');
    let repCounter = 0;
    for (const adapt of adaptationSets) {
      const adaptBase = resolveUrl(periodBase, firstBaseUrl(adapt) || '') || periodBase;
      const reps = children(adapt, 'Representation');
      for (const rep of reps) {
        repCounter += 1;
        try {
          const info = parseRepresentation(rep, adapt, { adaptBase, duration, index: repCounter });
          if (!info || info.invalid) continue;
          if (info.type === 'video') periodInfo.video.push(info);
          else if (info.type === 'audio') periodInfo.audio.push(info);
        } catch {
          // A broken alternative representation should not hide working ones.
        }
      }
    }
    periods.push(periodInfo);
  }
  return { type, duration: mpdDuration, periods, periodCount: periods.length };
}
