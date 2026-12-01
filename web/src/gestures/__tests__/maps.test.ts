import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ScrubMapper } from '../scrubMap.ts';
import { RateMapper } from '../rateMap.ts';

const geo = { top: 40, bottom: 760, maxScroll: 30000 };

test('scrub: no jump at the start', () => {
  const m = new ScrubMapper(geo, 400, 12345, 0);
  assert.equal(m.target, 12345);
  assert.equal(m.update(400, 16), 12345);
});

test('scrub: a given drag moves a given number of viewports, wherever and however fast', () => {
  for (const [y0, s0] of [[100, 5000], [400, 12345], [700, 20000]] as const) {
    const fast = new ScrubMapper(geo, y0, s0, 0);
    assert.equal(fast.update(y0 + 50, 5), s0 + 200); // default: 4 px per finger px, finger down = forward
    const slow = new ScrubMapper(geo, y0, s0, 0);
    let t = 0, y = y0;
    for (let i = 0; i < 50; i++) { y -= 1; t += 100; slow.update(y, t); }
    assert.equal(slow.target, s0 - 200);
  }
  const custom = new ScrubMapper(geo, 400, 10000, 0, { viewportsPerScreen: 10 });
  assert.equal(custom.update(500, 16), 11000);
});

test('scrub: path independent away from the ends', () => {
  const m = new ScrubMapper(geo, 400, 10000, 0);
  for (const y of [520, 130, 690, 222, 400]) m.update(y, 1);
  assert.equal(m.target, 10000);
});

test('scrub: clamps at both ends and reverses immediately', () => {
  const m = new ScrubMapper(geo, 400, 300, 0);
  assert.equal(m.update(100, 16), 0);       // 1200px of pull against 300px of room
  assert.equal(m.update(110, 32), 40);      // no overshoot to unwind
  const e = new ScrubMapper(geo, 400, geo.maxScroll - 100, 0);
  assert.equal(e.update(700, 16), geo.maxScroll);
  assert.equal(e.update(690, 32), geo.maxScroll - 40);
});

test('scrub: geometry change mid-gesture keeps position and adopts the new limit', () => {
  const m = new ScrubMapper(geo, 400, 10000, 0);
  m.update(450, 16);
  m.setGeometry({ top: 20, bottom: 370, maxScroll: 10100 });
  assert.equal(m.target, 10100);
  assert.equal(m.update(440, 32), 10060);
});

test('scrub: zero-length article', () => {
  const z = new ScrubMapper({ top: 40, bottom: 760, maxScroll: 0 }, 400, 0, 0);
  assert.equal(z.update(700, 16), 0);
});

test('rate: log scale relative to grab, up is faster', () => {
  const o = { detentPx: 0, detents: [] };
  const a = new RateMapper(1, 500, o);
  assert.equal(a.update(500).rate, 1);
  assert.equal(a.update(500 - 160).rate, 2);
  assert.equal(a.update(500 - 320).rate, 4);
  assert.equal(a.update(500 + 160).rate, 0.5);
  const b = new RateMapper(2, 500, o);
  assert.equal(b.update(500 - 160).rate, 4, '2x->4x is the same travel as 1x->2x');
});

test('rate: clamps and re-anchors at the limits', () => {
  const m = new RateMapper(2, 500, { detentPx: 0, detents: [] });
  assert.equal(m.update(100).rate, 4); // way past the top
  assert.equal(m.update(100 + 160).rate, 2, 'reversing responds immediately');
});

test('rate: detents stick, stay continuous, and steps are 0.05', () => {
  const m = new RateMapper(1, 500);
  for (let dy = -7; dy <= 7; dy++) assert.deepEqual(m.update(500 + dy), { rate: 1, detent: 1 });
  let prev = 1;
  const seen = new Set<number>();
  for (let y = 500; y >= 100; y--) {
    const s = m.update(y);
    assert.ok(s.rate >= prev, 'monotonic');
    assert.ok(s.rate - prev <= 0.1 + 1e-9, `step ${prev} -> ${s.rate}`);
    assert.ok(Math.abs(s.rate * 20 - Math.round(s.rate * 20)) < 1e-9, `quantised ${s.rate}`);
    if (s.detent !== null) seen.add(s.detent);
    prev = s.rate;
  }
  assert.deepEqual([...seen], [1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4]);
});

test('rate: odd starting rate does not move on jitter', () => {
  const m = new RateMapper(1.1, 300);
  assert.equal(m.update(303).rate, 1.1);
  assert.equal(m.update(296).rate, 1.1);
});
