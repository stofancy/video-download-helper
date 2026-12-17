/**
 * Preflight budget for HLS/DASH jobs. These formats are assembled in memory
 * (see README limits), so an accidental 4K multi-hour stream must be refused
 * before fetching any segments. Direct-file jobs are native Chrome streaming
 * and intentionally are not limited by this rule.
 */
import { estimateBytes, formatBytes } from './format.js';
import { pickDefaultVariant } from './media.js';

export function chooseBudgetVariant(variants = [], { variantId = null, preference = 'best', targetHeight = null } = {}) {
  const usable = (variants || []).filter((variant) => variant && !variant.live && !variant.disabled);
  if (variantId) return usable.find((variant) => String(variant.id) === String(variantId)) || null;
  const height = Number(targetHeight);
  if (height > 0) return usable.find((variant) => Number(variant.height) === height) || null;
  return pickDefaultVariant(usable, preference);
}

export function evaluateStreamBudget({ variants = [], duration = null, variantId = null, preference = 'best', targetHeight = null, maxMegabytes = 0 } = {}) {
  const limitMb = Number(maxMegabytes);
  if (!Number.isFinite(limitMb) || limitMb <= 0) return { allowed: true, expectedBytes: null, limitBytes: null, message: '' };
  const variant = chooseBudgetVariant(variants, { variantId, preference, targetHeight });
  if (!variant) return { allowed: true, expectedBytes: null, limitBytes: limitMb * 1024 * 1024, message: '' };
  const rawEstimate = estimateBytes(variant, duration ?? variant.duration ?? null);
  const expectedBytes = rawEstimate == null ? null : Number(rawEstimate);
  const limitBytes = limitMb * 1024 * 1024;
  if (!Number.isFinite(expectedBytes) || expectedBytes <= 0 || expectedBytes <= limitBytes) {
    return { allowed: true, expectedBytes: Number.isFinite(expectedBytes) && expectedBytes > 0 ? expectedBytes : null, limitBytes, message: '' };
  }
  return {
    allowed: false, code: 'SIZE_BUDGET_EXCEEDED', expectedBytes, limitBytes,
    message: `预计输出约 ${formatBytes(expectedBytes)}，超过当前 ${formatBytes(limitBytes)} 的流媒体内存保护上限。为避免撑爆内存，任务在下载分片前已停止；请在弹窗中选择更低画质，或到设置里调整上限。`,
  };
}
