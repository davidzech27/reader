import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GestureRecognizer } from '../recognizer.ts';
import type { GestureAction, GestureEvent } from '../recognizer.ts';

/** Tiny harness: tracks a fake player's playing flag so events carry a truthful snapshot. */
function rig(startPlaying = true) {
  const m = new GestureRecognizer();
  const log: string[] = [];
  let playing = startPlaying;
  let pd = false;
  const apply = (actions: GestureAction[]) => {
    for (const a of actions) {
      if (a.type === 'play') playing = true;
      if (a.type === 'pause') playing = false;
      log.push(a.type === 'mode' ? `mode:${a.mode}` : a.type === 'swipe' ? `swipe:${a.dir}` : a.type);
    }
  };
  const send = (ev: Record<string, unknown>) => {
    const r = m.feed({ playing, ...ev } as GestureEvent);
    apply(r.actions);
    pd = r.preventDefault;
    return r;
  };
  return {
    m, log,
    get playing() { return playing; },
    get pd() { return pd; },
    down: (t: number, x = 100, y = 300, extra: object = {}) => send({ type: 'down', id: 1, t, x, y, ...extra }),
    move: (t: number, x: number, y: number, extra: object = {}) => send({ type: 'move', id: 1, t, x, y, ...extra }),
    up: (t: number, x = 100, y = 300) => send({ type: 'up', id: 1, t, x, y }),
    timer: (t: number) => send({ type: 'timer', t }),
    send,
    take() { const l = log.slice(); log.length = 0; return l; },
  };
}

test('single tap toggles immediately, in both directions', () => {
  const r = rig(true);
  r.down(0);
  assert.equal(r.m.phase, 'pending');
  r.up(80);
  assert.deepEqual(r.take(), ['timer', 'clearTimer', 'pause']);
  assert.equal(r.m.phase, 'idle');
  assert.equal(r.pd, false, 'tap must not preventDefault');
  r.down(1000); r.up(1060);
  assert.equal(r.playing, true);
});

test('moving finger is a native scroll: never pauses, never taps', () => {
  const r = rig(true);
  r.down(0);
  r.move(16, 100, 320);
  assert.equal(r.m.phase, 'native');
  assert.equal(r.pd, false);
  r.timer(250);
  r.move(300, 100, 500);
  r.up(400, 100, 500);
  assert.equal(r.m.phase, 'idle');
  assert.equal(r.playing, true);
  assert.deepEqual(r.take().filter((a) => a !== 'timer' && a !== 'clearTimer'), []);
});

test('drift inside slop still becomes the gesture; uncancelable move does not', () => {
  const r = rig(true);
  r.down(0);
  r.move(50, 103, 304);
  assert.equal(r.m.phase, 'pending');
  r.timer(250);
  assert.equal(r.m.phase, 'speed');

  const q = rig(true);
  q.down(0);
  q.move(50, 101, 301, { cancelable: false });
  assert.equal(q.m.phase, 'native');
});

test('holding still never interrupts: no pause, no play, nothing on release', () => {
  const r = rig(true);
  r.down(0);
  r.timer(250);
  assert.deepEqual(r.take(), ['timer', 'capture', 'mode:speed', 'rateStart', 'haptic']);
  assert.equal(r.playing, true);
  r.move(300, 102, 303); // jitter
  assert.equal(r.pd, true, 'moves are ours once captured');
  r.up(900);
  assert.deepEqual(r.take(), ['rateMove', 'rateEnd', 'mode:idle', 'release']);
  assert.equal(r.pd, true, 'synthetic click swallowed');
  assert.equal(r.playing, true);
  assert.equal(r.m.phase, 'idle');
});

test('holding still while paused stays paused', () => {
  const r = rig(false);
  r.down(0); r.timer(250); r.up(600);
  assert.equal(r.playing, false);
  assert.ok(!r.take().includes('play'));
});

test('hold + drag sets the speed without touching playback', () => {
  const r = rig(true);
  r.down(0); r.timer(250); r.take();
  r.move(300, 100, 280);
  r.move(320, 100, 200);
  assert.deepEqual(r.take(), ['rateMove', 'rateMove']);
  assert.equal(r.pd, true);
  r.up(500, 100, 200);
  assert.deepEqual(r.take(), ['rateEnd', 'mode:idle', 'release']);
  assert.equal(r.playing, true);
});

test('hold + drag from paused: plays during the change, returns to paused', () => {
  const r = rig(false);
  r.down(0); r.timer(250); r.move(300, 100, 280);
  assert.equal(r.m.phase, 'speed');
  assert.equal(r.playing, true);
  r.up(900, 100, 280);
  assert.equal(r.playing, false);
});

test('late timer: an up after the deadline is the gesture ending, not a tap', () => {
  const r = rig(true);
  r.down(0);
  r.up(400);
  assert.deepEqual(r.take(), ['timer', 'capture', 'mode:speed', 'rateStart', 'haptic', 'rateEnd', 'mode:idle', 'release']);
  assert.equal(r.playing, true);
});

test('quick double tap is just two toggles; a second touch held is the ordinary gesture', () => {
  const r = rig(true);
  r.down(0); r.up(60); r.down(160); r.up(220);
  assert.equal(r.playing, true);
  assert.equal(r.m.phase, 'idle');
  r.down(1000); r.up(1060); r.down(1160); r.timer(1410);
  assert.equal(r.m.phase, 'speed');
});

test('tap then immediate flick is a native scroll and keeps the tap result', () => {
  const r = rig(true);
  r.down(0); r.up(60);
  r.down(180);
  r.move(200, 100, 330);
  assert.equal(r.m.phase, 'native');
  r.timer(430);
  r.up(500, 100, 500);
  assert.equal(r.playing, false, 'the pause from the tap stands');
});

test('interactive targets and fling-catching touches are ignored entirely', () => {
  for (const extra of [{ interactive: true }, { flingCatch: true }]) {
    const r = rig(true);
    r.down(0, 100, 300, extra);
    assert.equal(r.m.phase, 'native');
    r.timer(250);
    r.up(300);
    assert.equal(r.m.phase, 'idle');
    assert.deepEqual(r.take(), []);
    assert.equal(r.playing, true);
  }
});

test('second finger before classification hands off to the browser', () => {
  const r = rig(true);
  r.down(0);
  r.send({ type: 'down', id: 2, t: 100, x: 200, y: 300 });
  assert.equal(r.m.phase, 'native');
  r.timer(250);
  r.up(300);
  assert.equal(r.m.phase, 'native', 'still one finger down');
  r.send({ type: 'up', id: 2, t: 350, x: 200, y: 300 });
  assert.equal(r.m.phase, 'idle');
  assert.equal(r.playing, true);
});

test('second finger during the speed gesture is ignored; primary release ends it', () => {
  const r = rig(true);
  r.down(0); r.timer(250); r.move(300, 100, 270); r.take();
  r.send({ type: 'down', id: 2, t: 320, x: 250, y: 500 });
  assert.equal(r.pd, true);
  r.send({ type: 'move', id: 2, t: 330, x: 250, y: 520 });
  assert.equal(r.pd, true);
  assert.deepEqual(r.take(), []);
  r.move(340, 100, 220);
  assert.deepEqual(r.take(), ['rateMove']);
  r.up(400, 100, 220);
  assert.deepEqual(r.take(), ['rateEnd', 'mode:idle', 'release']);
  assert.equal(r.m.phase, 'native', 'waits for the stray finger');
  r.send({ type: 'up', id: 2, t: 500, x: 250, y: 520 });
  assert.equal(r.m.phase, 'idle');
});

test('cancel mid-gesture puts playback back; abort-all too', () => {
  const r = rig(false);
  r.down(0); r.timer(250); r.move(300, 100, 270); r.take();
  assert.equal(r.playing, true);
  r.send({ type: 'cancel', id: 1, t: 350 });
  assert.deepEqual(r.take(), ['rateEnd', 'mode:idle', 'release', 'pause']);
  assert.equal(r.m.phase, 'idle');

  const q = rig(true);
  q.down(0); q.timer(250); q.take();
  q.send({ type: 'cancel', t: 300 });
  assert.deepEqual(q.take(), ['rateEnd', 'mode:idle', 'release']);
  assert.equal(q.m.phase, 'idle');
});

test('browser stole the scroll after activation: abort cleanly', () => {
  const r = rig(true);
  r.down(0); r.timer(250); r.take();
  r.move(300, 100, 340, { cancelable: false });
  assert.deepEqual(r.take(), ['rateEnd', 'mode:idle', 'release']);
  assert.equal(r.m.phase, 'native');
  assert.equal(r.pd, false);
  r.up(500);
  assert.equal(r.m.phase, 'idle');
});

test('sideways swipe: ours once it is clearly sideways, reported on release with its direction', () => {
  const r = rig(true);
  r.down(0);
  r.move(16, 85, 302);
  assert.equal(r.m.phase, 'swipe');
  assert.equal(r.pd, true, 'cannot turn into a scroll halfway');
  r.move(40, 20, 310);
  r.up(60, 20, 310);
  assert.deepEqual(r.take(), ['timer', 'clearTimer', 'capture', 'release', 'swipe:1']);
  assert.equal(r.playing, true, 'a swipe is not a tap');
  r.down(1000); r.move(1016, 120, 300); r.up(1060, 190, 296);
  assert.deepEqual(r.take().slice(-1), ['swipe:-1']);
});

test('sideways swipe: too short, drifting off sideways, cancelled, or not allowed is nothing', () => {
  const short = rig(true);
  short.down(0); short.move(16, 85, 300); short.up(60, 70, 300);
  assert.ok(!short.take().some((a) => a.startsWith('swipe')));
  assert.equal(short.playing, true);

  const diagonal = rig(true);
  diagonal.down(0); diagonal.move(16, 85, 302); diagonal.up(80, 30, 420);
  assert.ok(!diagonal.take().some((a) => a.startsWith('swipe')));

  const cancelled = rig(true);
  cancelled.down(0); cancelled.move(16, 85, 300); cancelled.move(30, 10, 300);
  cancelled.send({ type: 'cancel', id: 1, t: 40 });
  assert.deepEqual(cancelled.take().slice(-1), ['release']);

  const edge = rig(true);
  edge.down(0, 100, 300, { noSwipe: true }); edge.move(16, 60, 300);
  assert.equal(edge.m.phase, 'native');
});

test('a mostly vertical move is still a native scroll', () => {
  const r = rig(true);
  r.down(0); r.move(16, 108, 320);
  assert.equal(r.m.phase, 'native');
});
