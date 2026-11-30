import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ScrubMapper } from '../scrubMap.ts';
import { RateMapper } from '../rateMap.ts';

const geo = { top: 40, bottom: 760, maxScroll: 30000 };

test('scrub: no jump at the anchor', () => {
  const m = new ScrubMapper(geo, 400, 12345, 0);
  assert.equal(m.absolute(400), 12345);
  assert.equal(m.update(400, 16), 12345);
  // 1px of travel moves by at most the fine gain when slow
  const s = m.update(401, 200);
  assert.ok(Math.abs(s - 12345) <= 3.0001, `slow 1px moved ${s - 12345}`);
});

test('scrub: edges are calibrated regardless of path and speed', () => {
  let seed = 7;
  const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (let trial = 0; trial < 200; trial++) {
    const y0 = 60 + rnd() * 680;
    const s0 = rnd() * geo.maxScroll;
    const m = new ScrubMapper(geo, y0, s0, 0);
    let y = y0, t = 0, prev = s0;
    for (let i = 0; i < 60; i++) {
      const ny = Math.min(790, Math.max(10, y + (rnd() - 0.5) * (rnd() < 0.3 ? 300 : 12)));
      t += 8 + rnd() * 120;
      const s = m.update(ny, t);
      assert.ok(s >= 0 && s <= geo.maxScroll);
      // monotonic: finger down never scrolls up and vice versa
      if (ny > y) assert.ok(s >= prev - 1e-6, 'down => not up');
      if (ny < y) assert.ok(s <= prev + 1e-6, 'up => not down');
      if (ny <= geo.top) assert.equal(s, 0);
      if (ny >= geo.bottom) assert.equal(s, geo.maxScroll);
      y = ny; prev = s;
    }
    t += 500; // even creeping to the edge at fine speed lands exactly
    for (let yy = y; yy > geo.top - 2; yy -= 1) { t += 40; m.update(yy, t); }
    assert.equal(m.target, 0);
    for (let yy = geo.top; yy < geo.bottom + 2; yy += 1) { t += 40; m.update(yy, t); }
    assert.equal(m.target, geo.maxScroll);
  }
});

test('scrub: fast sweep is the plain absolute map; slow creep is finer but bounded', () => {
  const fast = new ScrubMapper(geo, 400, 10000, 0);
  let t = 0;
  for (let y = 400; y <= 580; y += 30) { t += 16; fast.update(y, t); }
  const abs = 10000 + (20000 * 180) / 360;
  assert.ok(Math.abs(fast.target - abs) < 600, `fast ${fast.target} vs ${abs}`);

  const slow = new ScrubMapper(geo, 400, 10000, 0);
  t = 0;
  for (let y = 400; y <= 430; y += 1) { t += 50; slow.update(y, t); } // 20px/s
  assert.ok(slow.target - 10000 <= 30 * 3 + 1, `slow moved ${slow.target - 10000}`);
  // no cliff at the edge: creeping all the way down, the largest single step stays bounded
  let maxStep = 0, prev = slow.target;
  for (let y = 431; y <= 760; y += 1) { t += 50; const s = slow.update(y, t); maxStep = Math.max(maxStep, s - prev); prev = s; }
  assert.equal(slow.target, geo.maxScroll);
  assert.ok(maxStep <= (30000 / 720) * 3 + 1, `max step ${maxStep}`);
});

test('scrub: short article is purely absolute', () => {
  const g = { top: 40, bottom: 760, maxScroll: 900 };
  const m = new ScrubMapper(g, 400, 450, 0);
  let t = 0;
  for (let y = 400; y <= 580; y += 1) { t += 50; m.update(y, t); }
  assert.ok(Math.abs(m.target - (450 + (450 * 180) / 360)) < 1e-6);
});

test('scrub: geometry change mid-gesture keeps position and recalibrates edges', () => {
  const m = new ScrubMapper(geo, 400, 10000, 0);
  m.update(500, 16);
  const before = m.target;
  m.setGeometry({ top: 30, bottom: 345, maxScroll: 52000 }); // rotated to landscape; finger now below bottom
  assert.equal(m.target, before);
  assert.equal(m.update(345, 40), 52000);
  assert.equal(m.update(30, 60), 0);
});

test('scrub: grab at top of article / zero-length article', () => {
  const m = new ScrubMapper(geo, 400, 0, 0);
  assert.equal(m.update(200, 16), 0);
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
