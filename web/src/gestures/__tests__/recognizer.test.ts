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
      log.push(a.type === 'mode' ? `mode:${a.mode}` : a.type === 'scrubEnd' ? `scrubEnd:${a.seek}` : a.type);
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

test('drift inside slop still becomes a hold; uncancelable move does not', () => {
  const r = rig(true);
  r.down(0);
  r.move(50, 103, 304);
  assert.equal(r.m.phase, 'pending');
  r.timer(250);
  assert.equal(r.m.phase, 'held');

  const q = rig(true);
  q.down(0);
  q.move(50, 101, 301, { cancelable: false });
  assert.equal(q.m.phase, 'native');
});

test('hold pauses, release without drag resumes without seeking', () => {
  const r = rig(true);
  r.down(0);
  r.timer(250);
  assert.deepEqual(r.take(), ['timer', 'capture', 'pause', 'mode:held', 'haptic']);
  assert.equal(r.playing, false);
  r.move(300, 102, 303); // jitter below scrub slop
  assert.equal(r.m.phase, 'held');
  assert.equal(r.pd, true, 'moves are ours once held');
  r.up(900);
  assert.deepEqual(r.take(), ['mode:idle', 'release', 'play']);
  assert.equal(r.pd, true, 'synthetic click swallowed');
  assert.equal(r.m.phase, 'idle');
});

test('hold while paused stays paused on release', () => {
  const r = rig(false);
  r.down(0); r.timer(250);
  assert.deepEqual(r.take(), ['timer', 'capture', 'mode:held', 'haptic']);
  r.up(600);
  assert.deepEqual(r.take(), ['mode:idle', 'release']);
  assert.equal(r.playing, false);
});

test('hold + drag scrubs; release seeks then resumes, seek before idle', () => {
  const r = rig(true);
  r.down(0); r.timer(250); r.take();
  r.move(300, 100, 320);
  assert.deepEqual(r.take(), ['mode:scrubbing', 'scrubStart']);
  r.move(320, 100, 400);
  assert.deepEqual(r.take(), ['scrubMove']);
  assert.equal(r.pd, true);
  r.up(500, 100, 400);
  assert.deepEqual(r.take(), ['scrubEnd:true', 'mode:idle', 'release', 'play']);
});

test('late timer: an up after the deadline is a hold release, not a tap', () => {
  const r = rig(true);
  r.down(0);
  r.up(400);
  assert.deepEqual(r.take(), ['timer', 'capture', 'pause', 'mode:held', 'haptic', 'mode:idle', 'release', 'play']);
  assert.equal(r.playing, true);
});

test('double-tap-hold from playing: speed mode, playback on, stays playing after', () => {
  const r = rig(true);
  r.down(0); r.up(70);
  assert.equal(r.playing, false, 'first tap acted immediately');
  r.down(200); // second touch, same spot, within window
  r.timer(350);
  assert.equal(r.m.phase, 'speed');
  assert.equal(r.playing, true, 'first tap undone so the change is audible');
  assert.deepEqual(r.take().slice(-6), ['timer', 'capture', 'play', 'mode:speed', 'rateStart', 'haptic']);
  r.move(400, 100, 250);
  assert.deepEqual(r.take(), ['rateMove']);
  assert.equal(r.pd, true);
  r.up(900, 100, 250);
  assert.deepEqual(r.take(), ['rateEnd', 'mode:idle', 'release']);
  assert.equal(r.playing, true);
});

test('double-tap-hold from paused: plays during adjust, returns to paused', () => {
  const r = rig(false);
  r.down(0); r.up(70);
  assert.equal(r.playing, true);
  r.down(200); r.timer(350);
  assert.equal(r.m.phase, 'speed');
  r.up(900);
  assert.equal(r.playing, false);
});

test('quick double tap is just two toggles', () => {
  const r = rig(true);
  r.down(0); r.up(60); r.down(160); r.up(220);
  assert.equal(r.playing, true);
  assert.equal(r.m.phase, 'idle');
});

test('tap then immediate flick is a native scroll and keeps the tap result', () => {
  const r = rig(true);
  r.down(0); r.up(60);
  r.down(180);
  r.move(200, 100, 330); // moves before the dwell
  assert.equal(r.m.phase, 'native');
  r.timer(330);
  r.up(400, 100, 500);
  assert.equal(r.playing, false, 'the pause from the tap stands');
});

test('second touch too late or too far is an ordinary hold', () => {
  const late = rig(true);
  late.down(0); late.up(60); late.down(500);
  late.move(700, 101, 301); // past the 150ms speed dwell, before the 250ms hold
  assert.equal(late.m.phase, 'pending', 'no speed dwell for a late touch');
  late.timer(750);
  assert.equal(late.m.phase, 'held');

  const far = rig(true);
  far.down(0, 100, 300); far.up(60, 100, 300);
  far.down(200, 100, 400); far.timer(450);
  assert.equal(far.m.phase, 'held');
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

test('second finger during a scrub is ignored; primary release ends the scrub', () => {
  const r = rig(true);
  r.down(0); r.timer(250); r.move(300, 100, 330); r.take();
  r.send({ type: 'down', id: 2, t: 320, x: 250, y: 500 });
  assert.equal(r.pd, true);
  r.send({ type: 'move', id: 2, t: 330, x: 250, y: 520 });
  assert.equal(r.pd, true);
  assert.deepEqual(r.take(), []);
  r.move(340, 100, 380);
  assert.deepEqual(r.take(), ['scrubMove']);
  r.up(400, 100, 380);
  assert.deepEqual(r.take(), ['scrubEnd:true', 'mode:idle', 'release', 'play']);
  assert.equal(r.m.phase, 'native', 'waits for the stray finger');
  r.send({ type: 'up', id: 2, t: 500, x: 250, y: 520 });
  assert.equal(r.m.phase, 'idle');
});

test('cancel mid-scrub restores playback without seeking; abort-all too', () => {
  const r = rig(true);
  r.down(0); r.timer(250); r.move(300, 100, 330); r.take();
  r.send({ type: 'cancel', id: 1, t: 350 });
  assert.deepEqual(r.take(), ['scrubEnd:false', 'mode:idle', 'release', 'play']);
  assert.equal(r.m.phase, 'idle');

  const q = rig(true);
  q.down(0); q.timer(250); q.take();
  q.send({ type: 'cancel', t: 300 });
  assert.deepEqual(q.take(), ['mode:idle', 'release', 'play']);
  assert.equal(q.m.phase, 'idle');
});

test('browser stole the scroll after activation: abort cleanly', () => {
  const r = rig(true);
  r.down(0); r.timer(250); r.take();
  r.move(300, 100, 340, { cancelable: false });
  assert.deepEqual(r.take(), ['mode:idle', 'release', 'play']);
  assert.equal(r.m.phase, 'native');
  assert.equal(r.pd, false);
  r.up(500);
  assert.equal(r.m.phase, 'idle');
});

test('cancel during speed keeps net-zero play state', () => {
  const r = rig(false);
  r.down(0); r.up(60); r.down(150); r.timer(300);
  assert.equal(r.playing, true);
  r.send({ type: 'cancel', t: 400 });
  assert.equal(r.playing, false);
  assert.equal(r.m.phase, 'idle');
});

test('a tap after a cancelled gesture cannot arm the speed gesture', () => {
  const r = rig(true);
  r.down(0); r.up(60);
  r.send({ type: 'cancel', t: 100 });
  r.down(150); r.timer(400);
  assert.equal(r.m.phase, 'held', 'a plain hold, not speed');
});
