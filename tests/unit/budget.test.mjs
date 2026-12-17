import test from 'node:test';
import assert from 'node:assert/strict';
import { chooseBudgetVariant, evaluateStreamBudget } from '../../extension/src/shared/budget.js';
const variants = [
  { id: 'hls:1', height: 1080, bandwidth: 8_000_000, estimatedBytes: 120_000_000 },
  { id: 'hls:2', height: 480, bandwidth: 1_500_000, estimatedBytes: 22_500_000 },
];
test('unlimited or absent budget always permits', () => {
  assert.equal(evaluateStreamBudget({ variants, maxMegabytes: 0 }).allowed, true);
  assert.equal(evaluateStreamBudget({ variants, maxMegabytes: null }).allowed, true);
});
test('default-best estimate above limit is refused before download', () => {
  const verdict = evaluateStreamBudget({ variants, maxMegabytes: 64, preference: 'best' });
  assert.equal(verdict.allowed, false); assert.equal(verdict.code, 'SIZE_BUDGET_EXCEEDED');
  assert.equal(verdict.expectedBytes, 120_000_000); assert.equal(verdict.limitBytes, 67_108_864);
  assert.match(verdict.message, /超过|内存保护上限/);
});
test('smallest preference or explicit lower variant fits', () => {
  assert.equal(evaluateStreamBudget({ variants, maxMegabytes: 64, preference: 'smallest' }).allowed, true);
  assert.equal(evaluateStreamBudget({ variants, maxMegabytes: 64, variantId: 'hls:2' }).allowed, true);
  assert.equal(chooseBudgetVariant(variants, { preference: 'smallest' }).id, 'hls:2');
});
test('unknown explicit variant falls back to engine VARIANT_GONE rather than hiding budget truth', () => {
  assert.equal(chooseBudgetVariant(variants, { variantId: 'hls:999' }), null);
  assert.equal(evaluateStreamBudget({ variants, maxMegabytes: 1, variantId: 'hls:999' }).allowed, true);
});
test('estimate without estimatedBytes uses bandwidth * duration', () => {
  const raw = [{ id: 'dash:0', height: 2160, bandwidth: 20_000_000 }];
  const verdict = evaluateStreamBudget({ variants: raw, duration: 120, maxMegabytes: 256 });
  assert.equal(verdict.allowed, false); assert.equal(verdict.expectedBytes, 300_000_000);
});
test('unknown estimates are not blocked and never claim precision', () => {
  const verdict = evaluateStreamBudget({ variants: [{ id: 'x', bandwidth: 0 }], maxMegabytes: 1 });
  assert.equal(verdict.allowed, true); assert.equal(verdict.expectedBytes, null);
});
