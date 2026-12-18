import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RateMapper } from '../rateMap.ts';

test('rate: nothing changes until the finger moves; up is faster, down slower, in steps of 0.25', () => {
  const m = new RateMapper(1, 400);
  assert.equal(m.update(400), 1);
  assert.equal(m.update(395), 1, 'jitter');
  assert.equal(m.update(370), 1.25);
  assert.equal(m.update(340), 1.5);
  assert.equal(m.update(430), 0.75);
  const seen = new Set<number>();
  for (let y = 400; y >= 0; y--) seen.add(m.update(y));
  for (const r of seen) assert.equal(r * 4, Math.round(r * 4), `${r} is a multiple of 0.25`);
});

test('rate: resting between two steps does not flicker', () => {
  const m = new RateMapper(1, 400);
  m.update(370);
  const out = [386, 384, 386, 384, 385].map((y) => m.update(y)); // around the midpoint back towards 1
  assert.deepEqual(out, [1.25, 1.25, 1.25, 1.25, 1.25]);
});

test('rate: clamps and re-anchors at the limits', () => {
  const m = new RateMapper(1, 400);
  assert.equal(m.update(-2000), 4);
  assert.equal(m.update(-2000 + 30), 3.75, 'reversing responds at once');
  assert.equal(m.update(5000), 0.5);
  assert.equal(m.update(5000 - 30), 0.75);
});

test('rate: an odd starting rate stays until the first step, then lands on the grid', () => {
  const m = new RateMapper(1.3, 400);
  assert.equal(m.update(397), 1.3);
  assert.equal(m.update(375), 1.5);
});
