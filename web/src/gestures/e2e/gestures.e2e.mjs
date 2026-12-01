// End-to-end check of the gesture layer against the demo page, with real touch sequences via CDP.
// Run:  bun run dev   then   node web/src/gestures/e2e/gestures.e2e.mjs
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
const { chromium } = createRequire(import.meta.url)('playwright');

const BASE = process.env.DEMO_URL ?? 'http://localhost:8787/gesture-demo.html';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];

async function open(browser, query = '', viewport = { width: 390, height: 844 }) {
  const ctx = await browser.newContext({ viewport, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  const page = await ctx.newPage();
  await page.goto(BASE + query);
  await page.waitForFunction(() => window.__demo);
  const cdp = await ctx.newCDPSession(page);
  const touch = (type, pts) => cdp.send('Input.dispatchTouchEvent', {
    type, touchPoints: pts.map(([x, y, id = 0]) => ({ x, y, id, radiusX: 8, radiusY: 8, force: 1 })),
  });
  const f = {
    page, ctx, cdp, touch,
    down: (x, y) => touch('touchStart', [[x, y]]),
    move: (x, y) => touch('touchMove', [[x, y]]),
    up: () => touch('touchEnd', []),
    async tap(x, y, ms = 50) { await f.down(x, y); await sleep(ms); await f.up(); },
    /** Glide in steps (px per ~16ms). */
    async glide(x, y0, y1, step = 12, dt = 16) {
      const n = Math.max(1, Math.ceil(Math.abs(y1 - y0) / step));
      for (let i = 1; i <= n; i++) { await f.move(x, y0 + ((y1 - y0) * i) / n); await sleep(dt); }
    },
    st: () => page.evaluate(() => {
      const { view, player, debug } = window.__demo;
      const s = player.getState();
      return {
        status: s.status, rate: s.rate, word: s.wordIndex, mode: view.mode, preview: view.ratePreview,
        phase: debug().phase, top: view.scroller.scrollTop,
        max: view.scroller.scrollHeight - view.scroller.clientHeight,
        calls: player.calls.slice(), line: view.wordAtReadingLine(),
        captured: view.scroller.hasAttribute('data-rg-captured'),
      };
    }),
    clearCalls: () => page.evaluate(() => { window.__demo.player.calls.length = 0; }),
    /** Park the article at a scroll offset with the player positioned there (so idle auto-scroll agrees). */
    park: (top, play) => page.evaluate(([top, play]) => {
      const { view, player } = window.__demo;
      view.scroller.scrollTo({ top, behavior: 'instant' });
      player.seekToWord(view.wordAtReadingLine());
      if (play) player.play(); else player.pause();
      player.calls.length = 0;
    }, [top, play]),
  };
  return f;
}

let cleanup = null;
async function check(name, fn) {
  try { await fn(); results.push(['ok', name]); console.log('ok   ', name); }
  catch (e) { results.push(['FAIL', name]); console.log('FAIL ', name, '\n      ', String(e.message).split('\n').slice(0, 6).join('\n       ')); }
  if (cleanup) await cleanup();
}

const browser = await chromium.launch();

for (const variant of ['', '?scroller=element']) {
  const label = variant ? '[element scroller] ' : '[root scroller] ';
  const f = await open(browser, variant);
  // Isolation: lift any finger a failed check left down and step outside the double-tap window.
  cleanup = async () => { await f.touch('touchEnd', []).catch(() => {}); await sleep(450); };

  await check(label + 'single tap toggles play/pause immediately', async () => {
    assert.equal((await f.st()).status, 'paused');
    await f.tap(200, 500);
    await sleep(30);
    assert.equal((await f.st()).status, 'playing');
    await sleep(400); // outside the double-tap window
    await f.tap(200, 500);
    await sleep(30);
    assert.equal((await f.st()).status, 'paused');
    await sleep(400);
  });

  await check(label + 'moving touch scrolls natively and never pauses', async () => {
    await f.park(2000, true);
    const before = await f.st();
    await f.page.evaluate(() => {
      const sc = window.__demo.view.scroller; window.__maxTop = sc.scrollTop;
      (sc === document.scrollingElement ? window : sc).addEventListener('scroll', () => { window.__maxTop = Math.max(window.__maxTop, sc.scrollTop); });
    });
    await f.down(200, 600);
    await f.glide(200, 600, 300, 12, 16);
    const mid = await f.st();
    assert.equal(mid.phase, 'native');
    await sleep(400); // finger rests after scrolling: still not a hold
    const rest = await f.st();
    assert.equal(rest.status, 'playing');
    assert.equal(rest.mode, 'idle');
    await f.up();
    await sleep(100);
    const after = await f.st();
    const moved = (await f.page.evaluate(() => window.__maxTop)) - before.top;
    assert.ok(moved > 150, `native scroll moved ${moved}`);
    assert.deepEqual(after.calls.filter((c) => c === 'pause' || c === 'play'), []);
    assert.equal(after.phase, 'idle');
    await sleep(700); // let any momentum die
  });

  await check(label + 'still hold pauses; release resumes where it was (no seek)', async () => {
    await f.park(2000, true);
    await f.down(200, 500);
    await sleep(120);
    assert.equal((await f.st()).status, 'playing', 'not yet at 120ms');
    await sleep(230);
    const held = await f.st();
    assert.equal(held.status, 'paused');
    assert.equal(held.mode, 'held');
    assert.equal(held.captured, true);
    await f.move(202, 503); // jitter
    await sleep(50);
    assert.equal((await f.st()).mode, 'held');
    await f.up();
    await sleep(50);
    const after = await f.st();
    assert.equal(after.status, 'playing');
    assert.equal(after.mode, 'idle');
    assert.equal(after.captured, false);
    assert.deepEqual(after.calls, ['pause', 'play']);
  });

  await check(label + 'scrub: no jump on activation, 4 screens per screen of drag, release seeks + resumes', async () => {
    await f.park(3000, true);
    await f.down(200, 420);
    await sleep(350);
    const held = await f.st();
    assert.equal(held.mode, 'held');
    const top0 = held.top;
    // slow drag; Chromium only delivers touchmove once past ITS slop, so go a little beyond ours
    await f.page.evaluate(() => {
      const sc = window.__demo.view.scroller; let last = sc.scrollTop; window.__maxStep = 0;
      (sc === document.scrollingElement ? window : sc).addEventListener('scroll', () => { window.__maxStep = Math.max(window.__maxStep, Math.abs(sc.scrollTop - last)); last = sc.scrollTop; });
    });
    await f.glide(200, 420, 444, 2, 30);
    await sleep(120);
    const s1 = await f.st();
    assert.equal(s1.mode, 'scrubbing');
    const maxStep = await f.page.evaluate(() => window.__maxStep);
    // 24px of slow finger travel at 4px/px: continuous, no jump
    assert.ok(maxStep <= 60, `largest single scroll step at activation: ${maxStep}px`);
    assert.ok(Math.abs(s1.top - top0) <= 24 * 4 + 2, `moved ${s1.top - top0}px for <=24px of travel`);
    await f.glide(200, 444, 244, 14, 16); // 200px up => 800px back
    await sleep(300);
    const s2 = await f.st();
    assert.ok(Math.abs((s1.top - s2.top) - 800) <= 8, `200px up moved ${s1.top - s2.top}px`);
    await f.glide(200, 244, 6, 14, 16);
    await f.glide(200, 6, 344, 14, 16); // net 100px down from s2 => 400px forward
    await sleep(300);
    const mid = await f.st();
    assert.ok(Math.abs((mid.top - s2.top) - 400) <= 8, `net 100px down moved ${mid.top - s2.top}px`);
    assert.equal(mid.status, 'paused');
    await f.up();
    await sleep(60);
    const after = await f.st();
    assert.equal(after.status, 'playing');
    assert.equal(after.mode, 'idle');
    assert.deepEqual(after.calls.map((c) => c.split(':')[0]), ['pause', 'seek', 'play']);
    assert.equal(after.calls[1], `seek:${mid.line}`);
    assert.ok(Math.abs(after.top - mid.top) <= 2, 'view did not yank the scroll after release');
  });

  await check(label + 'scrub from a paused state stays paused', async () => {
    await f.park(1500, false);
    await f.down(200, 400); await sleep(350);
    await f.glide(200, 400, 600, 10, 16); await sleep(200);
    await f.up(); await sleep(50);
    const s = await f.st();
    assert.equal(s.status, 'paused');
    assert.deepEqual(s.calls.map((c) => c.split(':')[0]), ['seek']);
  });

  await check(label + 'double-tap-hold-drag changes rate live while playing; rate persists', async () => {
    await f.park(2000, true);
    await f.tap(200, 500, 40);
    await sleep(90);
    await f.down(200, 500);
    await sleep(260);
    const armed = await f.st();
    if (process.env.SHOT) await f.page.screenshot({ path: process.env.SHOT });
    assert.equal(armed.mode, 'speed');
    assert.equal(armed.status, 'playing');
    assert.equal(armed.preview, 1);
    const w0 = armed.word;
    await f.glide(200, 500, 340, 8, 16); // 160px up = one octave
    await sleep(50);
    const fast = await f.st();
    assert.equal(fast.rate, 2);
    assert.equal(fast.preview, 2);
    assert.equal(fast.status, 'playing');
    assert.ok(Math.abs(fast.top - armed.top) < 200, 'page did not scroll with the finger');
    await sleep(600);
    assert.ok((await f.st()).word > w0, 'kept reading during the gesture');
    await f.glide(200, 340, 420, 8, 16); // half an octave back down
    await sleep(50);
    const r = (await f.st()).rate;
    assert.ok(r > 1.35 && r < 1.5, `rate ${r}`);
    await f.up(); await sleep(50);
    const after = await f.st();
    assert.equal(after.rate, r);
    assert.equal(after.preview, null);
    assert.equal(after.mode, 'idle');
    assert.equal(after.status, 'playing');
    await f.page.evaluate(() => window.__demo.player.setRate(1));
    await sleep(350);
  });

  await check(label + 'links, buttons and inputs keep native behaviour', async () => {
    await f.park(0, true);
    await f.page.evaluate(() => { window.__clicked = 0; document.getElementById('demo-button').addEventListener('click', () => window.__clicked++); });
    const box = async (id) => { const b = await f.page.locator(id).boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
    const [lx, ly] = await box('#demo-link');
    await f.tap(lx, ly);
    await sleep(150);
    assert.equal(await f.page.evaluate(() => location.hash), '#linked');
    const [bx, by] = await box('#demo-button');
    await f.tap(bx, by);
    await sleep(100);
    assert.equal(await f.page.evaluate(() => window.__clicked), 1);
    const [ix, iy] = await box('#demo-input');
    await f.tap(ix, iy);
    await sleep(100);
    assert.equal(await f.page.evaluate(() => document.activeElement.id), 'demo-input');
    // long-press on a link is not a hold
    await f.down(lx, ly); await sleep(400);
    assert.equal((await f.st()).mode, 'idle');
    await f.up(); await sleep(50);
    const s = await f.st();
    assert.equal(s.status, 'playing');
    assert.deepEqual(s.calls.filter((c) => c === 'pause' || c === 'play'), []);
    await f.page.evaluate(() => document.activeElement.blur());
  });

  await check(label + 'second finger: before the hold => native; during a scrub => ignored', async () => {
    await f.park(2000, true);
    await f.touch('touchStart', [[150, 500, 0]]);
    await sleep(80);
    await f.touch('touchStart', [[150, 500, 0], [250, 600, 1]]);
    await sleep(350);
    assert.equal((await f.st()).status, 'playing');
    await f.touch('touchEnd', []);
    await sleep(400);
    assert.equal((await f.st()).phase, 'idle');
    assert.deepEqual((await f.st()).calls.filter((c) => c === 'pause' || c === 'play'), []);

    await f.touch('touchStart', [[150, 400, 0]]);
    await sleep(350);
    await f.touch('touchMove', [[150, 430, 0]]);
    await sleep(50);
    await f.touch('touchStart', [[150, 430, 0], [300, 700, 1]]);
    await f.touch('touchMove', [[150, 430, 0], [300, 650, 1]]);
    assert.equal((await f.st()).mode, 'scrubbing');
    const before2 = (await f.st()).top;
    await f.touch('touchMove', [[150, 330, 0], [300, 650, 1]]);
    await sleep(600);
    const moved2 = before2 - (await f.st()).top;
    assert.ok(Math.abs(moved2 - 400) <= 8, `primary finger 100px up moved ${moved2}px`);
    await f.touch('touchEnd', []);
    await sleep(50);
    const s = await f.st();
    assert.equal(s.phase, 'idle');
    assert.equal(s.status, 'playing');
  });

  await check(label + 'long-press side effects: suppressed during our gesture only, layout stable', async () => {
    await f.park(2000, true);
    const probe = () => f.page.evaluate(() => {
      const { view } = window.__demo;
      const fire = (type) => { const e = new Event(type, { bubbles: true, cancelable: true }); view.article.querySelector('.w').dispatchEvent(e); return e.defaultPrevented; };
      const cs = (el) => getComputedStyle(el);
      return {
        ctx: fire('contextmenu'), sel: fire('selectstart'), drag: fire('dragstart'),
        userSelect: cs(view.article.querySelector('.w')).userSelect, inputSelect: cs(document.getElementById('demo-input')).userSelect,
        touchAction: cs(view.article).touchAction, scrollerTouchAction: cs(view.scroller).touchAction,
        overflow: cs(view.scroller).overflowY, width: view.article.getBoundingClientRect().width,
      };
    });
    const idle = await probe();
    assert.deepEqual([idle.ctx, idle.sel, idle.drag], [false, false, false], 'idle: native (e.g. desktop right-click)');
    assert.equal(idle.userSelect, 'none');
    assert.equal(idle.inputSelect, 'text');
    assert.equal(idle.touchAction, 'manipulation');
    await f.down(200, 500); await sleep(350);
    const held = await probe();
    assert.deepEqual([held.ctx, held.sel, held.drag], [true, true, true]);
    assert.equal(held.scrollerTouchAction, 'none');
    assert.equal(held.overflow, 'hidden');
    assert.equal(held.width, idle.width, 'no layout shift from the scroll lock');
    await f.up(); await sleep(50);
    const after = await probe();
    assert.equal(after.scrollerTouchAction, 'manipulation');
    assert.equal(after.overflow, idle.overflow);
  });

  await check(label + 'touchcancel mid-scrub aborts cleanly (resume, no seek)', async () => {
    await f.park(2000, true);
    await f.down(200, 400); await sleep(350);
    await f.glide(200, 400, 500, 10, 16);
    await f.touch('touchCancel', []);
    await sleep(50);
    const s = await f.st();
    assert.equal(s.mode, 'idle');
    assert.equal(s.captured, false);
    assert.deepEqual(s.calls, ['pause', 'play']);
  });

  await check(label + 'rotation mid-scrub keeps scrubbing at the same gain', async () => {
    await f.park(3000, true);
    await f.down(200, 300); await sleep(350);
    await f.glide(200, 300, 330, 6, 16);
    await f.page.setViewportSize({ width: 844, height: 390 });
    await sleep(250);
    assert.equal((await f.st()).mode, 'scrubbing');
    const r0 = (await f.st()).top;
    await f.glide(200, 330, 380, 8, 16);
    await sleep(300);
    const r1 = (await f.st()).top;
    assert.ok(Math.abs((r1 - r0) - 200) <= 8, `50px down after rotate moved ${r1 - r0}px`);
    await f.up(); await sleep(50);
    await f.page.setViewportSize({ width: 390, height: 844 });
    await sleep(200);
  });

  await check(label + 'a touch that stops a fling is not a tap', async () => {
    await f.park(1000, true);
    await f.down(200, 700);
    await f.glide(200, 700, 300, 40, 8); // fast flick
    await f.up();
    await sleep(120);
    const a = await f.st();
    await sleep(60);
    const b = await f.st();
    if (b.top === a.top) { console.log('       (no momentum generated by CDP touch here; fling path not exercised)'); return; }
    console.log('       (momentum running: fling-catch path exercised)');
    await f.tap(200, 500, 40);
    await sleep(60);
    const s = await f.st();
    assert.equal(s.status, 'playing');
    assert.deepEqual(s.calls.filter((c) => c === 'pause'), []);
    await sleep(800);
    await f.tap(200, 500, 40); // once at rest, a tap is a tap again
    await sleep(60);
    assert.equal((await f.st()).status, 'paused');
  });

  cleanup = null;
  await f.ctx.close();
}

// Mouse (desktop testing path).
{
  const ctx = await browser.newContext({ viewport: { width: 1000, height: 800 } });
  const page = await ctx.newPage();
  await page.goto(BASE);
  await page.waitForFunction(() => window.__demo);
  const st = () => page.evaluate(() => {
    const { view, player } = window.__demo; const s = player.getState();
    return { status: s.status, mode: view.mode, top: view.scroller.scrollTop, max: view.scroller.scrollHeight - view.scroller.clientHeight, calls: player.calls.slice() };
  });
  await check('[mouse] click toggles; press-hold pauses; drag scrubs; link click works', async () => {
    await page.mouse.click(500, 400);
    assert.equal((await st()).status, 'playing');
    await sleep(400);
    await page.mouse.move(500, 400);
    await page.mouse.down();
    await sleep(350);
    assert.equal((await st()).mode, 'held');
    const m0 = (await st()).top;
    await page.mouse.move(500, 600, { steps: 20 });
    await sleep(300);
    const s = await st();
    assert.ok(Math.abs((s.top - m0) - Math.min(4 * 190, s.max - m0)) <= 48, `mouse drag moved ${s.top - m0}px`);
    await page.mouse.up();
    await sleep(50);
    const a = await st();
    assert.equal(a.status, 'playing');
    assert.equal(a.calls.filter((c) => c.startsWith('seek')).length, 1);
    await page.evaluate(() => { const { view, player } = window.__demo; player.pause(); view.scroller.scrollTo(0, 0); player.seekToWord(0); player.calls.length = 0; });
    await page.click('#demo-link');
    assert.equal(await page.evaluate(() => location.hash), '#linked');
    assert.deepEqual((await st()).calls, []);
  });
  await ctx.close();
}

await browser.close();
const failed = results.filter((r) => r[0] !== 'ok').length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
