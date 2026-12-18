import assert from 'node:assert/strict';
import test from 'node:test';
import { compareMasks } from './privacy-mask-check.mjs';

const expected = [[7, 19, 'SKU']];
const sku = {start: 7, end: 19, type: 'TERM_SKU'};

test('Only exact business annotations count as intended masks', () => {
  assert.deepEqual(compareMasks([sku], expected), {unexpected: false, missing: false});
  assert.deepEqual(compareMasks([]), {unexpected: false, missing: false});
  assert.deepEqual(compareMasks([], expected), {unexpected: false, missing: true});
  assert.deepEqual(compareMasks([sku]), {unexpected: true, missing: false});
});

test('Extra masks, duplicates, off-by-one offsets and wrong roles fail independently', () => {
  const extra = {start: 20, end: 27, type: 'PERSON'};
  for (const added of [extra, sku]) {
    assert.deepEqual(compareMasks([sku, added], expected), {unexpected: true, missing: false});
  }
  for (const change of [{start: 6}, {end: 18}, {type: 'TAX_ID'}, {type: 'TERM_PRICE'}]) {
    assert.deepEqual(compareMasks([{...sku, ...change}], expected), {unexpected: true, missing: true});
  }
});
