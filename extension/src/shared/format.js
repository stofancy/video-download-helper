export function formatDuration(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) return '';
  const total = Math.max(0, Math.round(value));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}` : `${minutes}:${String(secs).padStart(2, '0')}`;
}

export function formatBytes(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return '';
  if (value < 1024) return `${Math.round(value)} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let amount = value / 1024; let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) { amount /= 1024; unit += 1; }
  return `${amount >= 100 ? Math.round(amount) : amount.toFixed(amount >= 10 ? 1 : 2).replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1')} ${units[unit]}`;
}

export function formatBitrate(bps) {
  const value = Number(bps);
  if (!Number.isFinite(value) || value <= 0) return '';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)} Mbps`;
  return `${Math.round(value / 1000)} Kbps`;
}

export function estimateBytes(bitrateOrVariant, durationSeconds) {
  if (bitrateOrVariant && typeof bitrateOrVariant === 'object') {
    const variant = bitrateOrVariant;
    if (Number.isFinite(Number(variant.estimatedBytes)) && Number(variant.estimatedBytes) > 0) return Number(variant.estimatedBytes);
    const bps = Number(variant.bandwidth ?? variant.bitrate);
    const duration = Number(variant.duration ?? durationSeconds);
    return Number.isFinite(bps) && bps > 0 && Number.isFinite(duration) && duration > 0 ? (bps * duration) / 8 : null;
  }
  const bps = Number(bitrateOrVariant); const duration = Number(durationSeconds);
  return Number.isFinite(bps) && bps > 0 && Number.isFinite(duration) && duration > 0 ? (bps * duration) / 8 : null;
}

export function formatJobTime(timestamp) {
  const value = Number(timestamp);
  if (!Number.isFinite(value) || value <= 0) return '';
  const date = new Date(value); const now = new Date();
  const sameDay = date.toDateString() === now.toDateString();
  const time = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  return sameDay ? `今天 ${time}` : `${date.getMonth() + 1}月${date.getDate()}日 ${time}`;
}

export function truncateMiddle(value, max = 44) {
  const text = String(value || '');
  if (text.length <= max) return text;
  const keep = Math.max(4, Math.floor((max - 1) / 2));
  return `${text.slice(0, keep)}…${text.slice(-keep)}`;
}
