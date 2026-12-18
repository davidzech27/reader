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
  // Isolation: lift any finger a failed check left down and let it settle.
  cleanup = async () => { await f.touch('touchEnd', []).catch(() => {}); await sleep(450); };

  await check(label + 'single tap toggles play/pause immediately', async () => {
    assert.equal((await f.st()).status, 'paused');
    await f.tap(200, 500);
    await sleep(30);
    assert.equal((await f.st()).status, 'playing');
    await sleep(400);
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

  await check(label + 'holding still does not interrupt: keeps playing, nothing on release', async () => {
    await f.park(2000, true);
    await f.down(200, 500);
    await sleep(120);
    assert.equal((await f.st()).mode, 'idle', 'not yet at 120ms');
    await sleep(230);
    const held = await f.st();
    assert.equal(held.status, 'playing');
    assert.equal(held.mode, 'speed');
    assert.equal(held.preview, 1);
    assert.equal(held.captured, true);
    await f.move(202, 503); // jitter
    await sleep(300);
    const later = await f.st();
    assert.equal(later.rate, 1);
    assert.ok(later.word > held.word, 'kept reading while held');
    await f.up();
    await sleep(50);
    const after = await f.st();
    assert.equal(after.status, 'playing');
    assert.equal(after.mode, 'idle');
    assert.equal(after.captured, false);
    assert.deepEqual(after.calls, []);
  });

  await check(label + 'hold + drag changes the speed in steps of 0.25 while playing; the page stays put; rate persists', async () => {
    await f.park(2000, true);
    await f.down(200, 500);
    await sleep(350);
    const held = await f.st();
    await f.glide(200, 500, 476, 2, 30); // slow: Chromium only delivers touchmove once past ITS slop
    await sleep(60);
    const armed = await f.st();
    if (process.env.SHOT) await f.page.screenshot({ path: process.env.SHOT });
    assert.equal(armed.mode, 'speed');
    assert.equal(armed.status, 'playing');
    assert.ok(armed.rate <= 1.25, `rate ${armed.rate}`);
    const w0 = armed.word;
    const seen = new Set();
    for (let y = 476; y >= 300; y -= 4) { await f.move(200, y); await sleep(12); seen.add((await f.st()).rate); }
    const fast = await f.st();
    assert.ok(fast.rate >= 2 && fast.rate <= 3, `rate ${fast.rate}`);
    for (const r of seen) assert.equal(r * 4, Math.round(r * 4), `${r} is a multiple of 0.25`);
    assert.ok(seen.size >= 5, `stepped through ${[...seen]}`);
    assert.equal(fast.preview, fast.rate);
    assert.equal(fast.status, 'playing');
    assert.ok(Math.abs(fast.top - held.top) < 200, 'page did not scroll with the finger');
    await sleep(600);
    assert.ok((await f.st()).word > w0, 'kept reading during the gesture');
    await f.glide(200, 300, 345, 5, 16); // 45px back down: one and a half steps slower
    await sleep(50);
    const r = (await f.st()).rate;
    assert.ok(r < fast.rate && r >= fast.rate - 0.5, `rate ${r} after ${fast.rate}`);
    await f.up(); await sleep(50);
    const after = await f.st();
    assert.equal(after.rate, r);
    assert.equal(after.preview, null);
    assert.equal(after.mode, 'idle');
    assert.equal(after.status, 'playing');
    assert.deepEqual(after.calls.filter((c) => !c.startsWith('rate')), [], 'never paused, played or seeked');
    await f.page.evaluate(() => window.__demo.player.setRate(1));
  });

  await check(label + 'hold + drag from a paused state plays during the change, then is paused again', async () => {
    await f.park(1500, false);
    await f.down(200, 400); await sleep(350);
    await f.glide(200, 400, 340, 4, 16); await sleep(100);
    const mid = await f.st();
    assert.equal(mid.status, 'playing');
    assert.ok(mid.rate > 1, `rate ${mid.rate}`);
    await f.up(); await sleep(50);
    const s = await f.st();
    assert.equal(s.status, 'paused');
    assert.equal(s.rate, mid.rate);
    await f.page.evaluate(() => window.__demo.player.setRate(1));
  });

  await check(label + 'double tap is two taps; holding the second does not undo the first', async () => {
    await f.park(2000, true);
    await f.tap(200, 500, 40);
    await sleep(90);
    await f.down(200, 500);
    await sleep(350);
    const s = await f.st();
    assert.equal(s.mode, 'speed');
    assert.equal(s.status, 'paused');
    await f.up(); await sleep(50);
    assert.equal((await f.st()).status, 'paused');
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

  await check(label + 'second finger: before the hold => native; during the speed gesture => ignored', async () => {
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
    await f.touch('touchMove', [[150, 415, 0]]);
    await f.touch('touchMove', [[150, 430, 0]]);
    await sleep(50);
    await f.touch('touchStart', [[150, 430, 0], [300, 700, 1]]);
    await f.touch('touchMove', [[150, 430, 0], [300, 650, 1]]);
    assert.equal((await f.st()).mode, 'speed');
    await f.touch('touchMove', [[150, 430, 0], [300, 350, 1]]);
    await sleep(50);
    assert.equal((await f.st()).rate, 0.75, 'the stray finger does not set the speed (the first is 30px down: one step slower)');
    await f.touch('touchMove', [[150, 460, 0], [300, 350, 1]]);
    await sleep(50);
    assert.equal((await f.st()).rate, 0.5, 'the first finger does (60px down: two steps slower)');
    await f.page.evaluate(() => window.__demo.player.setRate(1));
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

  await check(label + 'touchcancel mid-gesture aborts cleanly', async () => {
    await f.park(2000, true);
    await f.down(200, 400); await sleep(350);
    await f.glide(200, 400, 500, 10, 16);
    await f.touch('touchCancel', []);
    await sleep(50);
    const s = await f.st();
    assert.equal(s.mode, 'idle');
    assert.equal(s.captured, false);
    assert.equal(s.preview, null);
    assert.equal(s.status, 'playing');
    await f.page.evaluate(() => window.__demo.player.setRate(1));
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
    return { status: s.status, rate: s.rate, mode: view.mode, top: view.scroller.scrollTop, max: view.scroller.scrollHeight - view.scroller.clientHeight, calls: player.calls.slice() };
  });
  await check('[mouse] click toggles; press-hold then drag sets the speed; link click works', async () => {
    await page.mouse.click(500, 400);
    assert.equal((await st()).status, 'playing');
    await sleep(400);
    await page.mouse.move(500, 400);
    await page.mouse.down();
    await sleep(350);
    assert.equal((await st()).mode, 'speed');
    assert.equal((await st()).status, 'playing');
    const m0 = (await st()).top;
    await page.mouse.move(500, 300, { steps: 20 });
    await sleep(100);
    const s = await st();
    assert.equal(s.mode, 'speed');
    assert.equal(s.rate, 1.75, "100px up: three steps faster");
    assert.ok(Math.abs(s.top - m0) < 100, 'page stayed put');
    await page.mouse.up();
    await sleep(50);
    const a = await st();
    assert.equal(a.status, 'playing');
    assert.equal(a.calls.filter((c) => c.startsWith('seek')).length, 0);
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
