/**
 * Integration: entry screen -> /api/extract -> view + player + gestures.
 * The article URL is the page's own path (see link.ts) so reload and the back button work; ?live=1 reads the live page instead of the archived copy.
 */
import { tokenize, type ApiError, type Player, type PlayerState, type ReaderDocument, type ReaderView, type VoiceRef } from '../../shared/contracts.ts';
import { renderEntry, renderReader, TOGGLE_EVENT } from './view/index.ts';
import { createPlayer } from './player/index.ts';
import { attachGesturesWith } from './gestures/index.ts';
import { createOutline, fetchOutline, type OutlineEntry } from './outline/index.ts';
import { attachAsk } from './ask/index.ts';
import { trackReading } from './history/index.ts';
import { buildLevel, createLevelIndicator, fetchLevel, fetchShorter, fullLevel, sectionsFor, type Level } from './levels/index.ts';
import { linkFor, readLocation } from './link.ts';
import { attachLab, lab } from './lab/index.ts';
import { watchChecks } from './check/index.ts';

const VOICE: VoiceRef = { provider: 'cartesia', voiceId: '25d7abcb-4d6d-4aca-adce-8a1c85620c8b', model: 'sonic-3' }; // Jessica — the user's pick from the blind ranker
const RATE_KEY = 'reader.rate';

const mount = document.getElementById('app')!;
const here = readLocation();
const params = here.opts;

function savedRate(): number | undefined {
  try { const r = Number(localStorage.getItem(RATE_KEY)); return r > 0 ? r : undefined; } catch { return undefined; }
}

async function extract(url: string): Promise<ReaderDocument> {
  // The archived copy is read when there is one. ?live=1 reads the live page instead; ?archived=1 never falls back to it.
  const archived = params.get('live') === '1' ? '&live=1' : params.get('archived') === '1' ? '&archived=1' : '';
  // A page read before comes back from the saved copy; ?fresh=1 loads it again.
  const fresh = params.get('fresh') === '1' ? '&fresh=1' : '';
  const r = await fetch('/api/extract?url=' + encodeURIComponent(url) + archived + fresh);
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || 'error' in j) throw new Error((j as ApiError | null)?.error?.message || `Could not load that page (${r.status}).`);
  return j as ReaderDocument;
}

/**
 * The reader for one article, at several lengths ("levels": the full text and shorter versions of it).
 *
 * Two things are tracked apart: the level the VOICE is reading, and the level on the PAGE. They are the same except
 * during a peek from the outline card, when the page shows another level or section while the voice carries on;
 * releasing either moves the voice there or puts the page back. A sideways swipe or the left/right arrow keys move
 * both at once. The place in the article carries across levels, and reading history is always kept in full-text
 * positions.
 *
 * The full text's view is made once and stays; a shorter level's view is rendered over it, inside its root, so the
 * outline (which lives in that root) never moves while levels change under it.
 */
function open(full: ReaderDocument) {
  const fullWords = tokenize(full);
  document.title = full.title ? `${full.title} · Reader` : 'Reader';
  const audio = new Audio(); // one element for every level: once a tap has let it play, it stays allowed to
  const levels: Level[] = [fullLevel(full, fullWords)]; // grows as shorter ones are written
  let ended = false;                // Claude said the last one is the shortest worth having
  let fetching: Promise<void> | null = null; // the next level down, being written
  const MAX_LEVELS = 6;
  const indicator = createLevelIndicator();

  // The outline is fetched once and shared: the panel shows it, and the shorter levels are written from its sections.
  const outline: OutlineEntry[] = [];
  const outlineSubs = new Set<(e: OutlineEntry) => void>();
  const outlineDone = fetchOutline(full, (e) => { outline.push(e); for (const l of outlineSubs) l(e); }, new AbortController().signal);
  outlineDone.catch(() => { /* the panel says why; the levels fall back to one section */ });
  const outlineSource = (_doc: ReaderDocument, onEntry: (e: OutlineEntry) => void, signal: AbortSignal) => {
    outline.forEach(onEntry);
    outlineSubs.add(onEntry);
    signal.addEventListener('abort', () => outlineSubs.delete(onEntry));
    return outlineDone;
  };
  /** A shorter level's outline is its own headings. */
  const headings = (d: ReaderDocument, onEntry: (e: OutlineEntry) => void) => {
    for (const b of d.blocks) if (b.kind === 'heading' && b.id.endsWith('-h')) onEntry({ blockId: b.id, level: Math.min(3, Math.max(1, (b.level ?? 2) - 1)) as 1 | 2 | 3, title: b.inlines.map((i) => i.text).join('') });
    return Promise.resolve();
  };

  const view0 = renderReader(full, fullWords, mount);
  const root0 = view0.scroller.parentElement!;
  const over = document.createElement('div'); // where a shorter level's view goes
  over.className = 'rd-over';
  root0.append(over, indicator.el);

  let voiceLvl = 0;   // the level being read
  let player!: Player; // its player
  let pageLvl = 0;    // the level on the page
  let view: ReaderView = view0;
  let detach: (() => void)[] = [];
  let wanted = 0;     // the level asked for (differs from voiceLvl while a shorter one is being written)
  // Where the voice entered its level: that level's word, and the full-text word it stood for. A short level maps
  // to the full text only roughly, so the place is carried as "where we came in, plus how far we have got since" —
  // going down the levels and back up lands exactly where it started.
  let entered = { word: 0, full: 0 };

  /** A word of the voice's level, as a word of the full text. */
  const hereFull = (word: number) => Math.min(fullWords.length - 1, Math.max(0, entered.full + levels[voiceLvl].toFull(word) - levels[voiceLvl].toFull(entered.word)));
  /** Where the voice is, as a word of level lvl. */
  const voiceIn = (lvl: number) => { const w = player.getState().wordIndex; return lvl === voiceLvl ? w : levels[lvl].fromFull(hereFull(w)); };
  /** The voice's state in the page's words. */
  const onPage = (s: PlayerState): PlayerState => (pageLvl === voiceLvl ? s : { ...s, wordIndex: voiceIn(pageLvl), wordCount: levels[pageLvl].words.length });
  const inFull = (s: PlayerState): PlayerState => ({ ...s, wordIndex: hereFull(s.wordIndex), wordCount: fullWords.length });

  // What gestures and the outline talk to: the voice, in the words of whatever page is showing. Seeking on a page
  // the voice is not reading moves the voice to that page's level.
  const subs = new Set<(s: PlayerState) => void>();
  const voice: Player = {
    getState: () => onPage(player.getState()),
    play: () => player.play(),
    pause: () => player.pause(),
    setRate: (r) => player.setRate(r),
    seekToWord: (w) => { if (pageLvl === voiceLvl) player.seekToWord(w); else moveVoice(pageLvl, w, levels[pageLvl].toFull(w)); },
    subscribe(l) { subs.add(l); return () => subs.delete(l); },
    destroy() { /* owned here */ },
  };
  // History sees one continuous player, in full-text positions, whatever level is being read.
  const watchers = new Set<(s: PlayerState) => void>();
  const asFull = {
    getState: () => inFull(player.getState()),
    subscribe(l: (s: PlayerState) => void) { watchers.add(l); return () => watchers.delete(l); },
    seekToWord(i: number) { player.seekToWord(levels[voiceLvl].fromFull(i)); },
  };

  /** Pass the voice's state on to the page, the outline and history. */
  function relay(s: PlayerState): void {
    const p = onPage(s);
    view.setPlayerState(p);
    view.setCurrentWord(pageLvl === voiceLvl && s.status !== 'idle' ? s.wordIndex : null); // a peeked page has no word being read
    for (const l of subs) l(p);
    const f = inFull(s);
    for (const l of watchers) l(f);
  }

  /** Start the voice on a level at a word (which stands for full-text word `at`). */
  function speak(lvl: number, word: number, at: number, play: boolean): void {
    player?.destroy();
    const { doc, words } = levels[lvl];
    player = createPlayer(doc, words, { voice: VOICE, initialRate: savedRate(), audio });
    voiceLvl = lvl;
    entered = { word, full: at };
    if (word > 0) player.seekToWord(word);
    let lastRate = player.getState().rate;
    player.subscribe((s) => {
      if (s.rate !== lastRate) { lastRate = s.rate; try { localStorage.setItem(RATE_KEY, String(s.rate)); } catch { /* optional */ } }
      relay(s);
    });
    relay(player.getState());
    if (play) player.play();
  }

  const share = (lvl: number) => levels[lvl].words.length / Math.max(1, fullWords.length);
  const more = () => !ended && levels.length < MAX_LEVELS;
  const levelSubs = new Set<() => void>();
  let names: { form: string; content: string }[] = [];
  /** How long a length takes to hear at the current speed. */
  const listen = (lvl: number) => {
    const s = (levels[lvl].words.length / 165 / (player?.getState().rate ?? savedRate() ?? 1)) * 60; // asked for before the voice exists, too
    return s < 50 ? `${Math.max(5, Math.round(s / 5) * 5)} sec` : s < 600 ? `${Math.round(s / 30) / 2} min`.replace('.5', '½').replace(/^0½/, '½') : `${Math.round(s / 60)} min`;
  };
  const caption = (lvl: number) => [names[lvl]?.form ?? (lvl === 0 ? 'Full article' : ''), names[lvl]?.content, listen(lvl)].filter(Boolean);
  const outlineUi = createOutline({ root: root0, player: voice, levels: {
    get: () => ({ labels: levels.map((_, i) => (i === 0 ? 'Full' : `${Math.max(1, Math.round(share(i) * 100))}%`)), captions: levels.map((_, i) => caption(i)), at: pageLvl, voice: voiceLvl, more: more(), busy: wanted !== voiceLvl ? wanted : undefined }),
    peek(t) {
      if (levels[t]) { showPage(t); bring(voiceIn(t)); mark(); }
      else if (t === levels.length && more()) void next().catch(() => {}); // start writing it; it shows when it arrives
    },
    pick: (t) => to(t),
    cancel() { showPage(voiceLvl); bring(player.getState().wordIndex); mark(); },
    stay: () => mark(),
    subscribe(l) { levelSubs.add(l); return () => levelSubs.delete(l); },
  } });

  // Lab, "look freely": the page can be somewhere the voice is not; these two bring them together again.
  const hereUi = document.createElement('div');
  hereUi.className = 'lab-here';
  hereUi.dataset.gesture = 'native';
  const readHere = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Read from here' });
  const goBack = Object.assign(document.createElement('button'), { type: 'button', textContent: 'Back' });
  hereUi.append(readHere, goBack);
  root0.appendChild(hereUi);
  const viewRoot = () => view.scroller.parentElement!;
  const markHere = () => hereUi.classList.toggle('is-on', lab.get().peek === 'look' && (pageLvl !== voiceLvl || viewRoot().classList.contains('is-away')));
  const awayWatch = new MutationObserver(markHere); // the view says when the voice's place has left the screen
  readHere.addEventListener('click', () => {
    const w = view.wordAtReadingLine();
    if (w == null) return;
    voice.seekToWord(w);
    player.play();
    markHere();
  });
  goBack.addEventListener('click', () => {
    if (pageLvl !== voiceLvl) { showPage(voiceLvl); bring(player.getState().wordIndex); mark(); }
    else viewRoot().querySelector<HTMLElement>('.rd-return')?.click();
    markHere();
  });
  lab.subscribe(markHere);
  attachLab(root0);

  /** Bring a word of the page into view. */
  function bring(word: number): void {
    const el = view.article.querySelector(`.w[data-w="${word}"]`);
    if (el) view.scroller.scrollTop += el.getBoundingClientRect().top - view.scroller.getBoundingClientRect().top - view.scroller.clientHeight * 0.3;
  }

  /** Put a level on the page. The voice is not touched. */
  function showPage(lvl: number, first = false): void {
    if (lvl === pageLvl && !first) return;
    for (const d of detach) d();
    if (view !== view0) view.destroy(); else view0.setInteractionMode('idle');
    pageLvl = lvl;
    const { doc, words } = levels[lvl];
    view = lvl === 0 ? view0 : renderReader(doc, words, over);
    root0.classList.toggle('has-over', lvl !== 0);
    detach = [attachGesturesWith({ view, player: voice, onSwipe: go }), attachAsk({ doc, words, view })];
    outlineUi.setPage({ doc, words, view, source: lvl === 0 ? outlineSource : headings });
    relay(player.getState());
    awayWatch.disconnect();
    awayWatch.observe(viewRoot(), { attributes: true, attributeFilter: ['class'] });
    markHere();
    (window as any).__reader = { doc, words, view, player, level: lvl, voiceLevel: voiceLvl, go, lab }; // for debugging and automated checks
  }

  /** Move the voice to a level at a word of it, and the page with it. */
  function moveVoice(lvl: number, word: number, at: number): void {
    const st = player.getState().status;
    showPage(lvl);
    speak(lvl, word, at, st === 'playing' || st === 'loading');
    bring(word);
    wanted = lvl;
    (window as any).__reader.player = player; (window as any).__reader.voiceLevel = lvl;
    mark();
    if (lvl > 0) void next().catch(() => {}); // have the next one down ready, and learn whether there is one
  }

  /** Move the voice to a level, at the place it has reached. */
  function switchTo(lvl: number): void {
    const at = hereFull(player.getState().wordIndex);
    moveVoice(lvl, levels[lvl].fromFull(at), at);
  }

  /** Bring the pill and the outline card's switch up to date. */
  function mark(extra: { target?: number; progress?: number | null; error?: string; note?: string } = {}): void {
    indicator.set(voiceLvl, { count: levels.length, more: more(), share: share(voiceLvl), ...extra });
    for (const l of levelSubs) l();
    markHere();
  }

  /** Write the level below the last one we have (once; later callers share the same attempt). */
  function next(): Promise<void> {
    if (!more()) return Promise.resolve();
    return fetching ??= (async () => {
      const t = levels.length;
      let built: Level;
      if (t === 1) {
        await outlineDone.catch(() => {});
        const sections = sectionsFor(full, outline);
        const entries = await fetchLevel(full, sections, (f) => { if (wanted === t) mark({ target: t, progress: f }); });
        built = buildLevel(full, fullWords, 'c', sections, entries, true);
      } else {
        const from = levels[t - 1];
        const entries = await fetchShorter(full, from);
        if (!entries) { ended = true; return; }
        built = buildLevel(full, fullWords, `s${t}`, [...entries.map((e) => ({ blockId: e.blockId, title: e.title ?? '', depth: 1 as const })), ...from.back], entries);
      }
      if (!built.words.length) throw new Error('The shorter version came back empty.');
      if (t > 1 && built.words.length >= levels[t - 1].words.length) { ended = true; return; }
      levels.push(built);
    })().finally(() => { fetching = null; if (wanted === voiceLvl) mark(); else for (const l of levelSubs) l(); });
  }

  /** dir 1: one level shorter. dir -1: one level fuller. */
  function go(dir: 1 | -1): void { to(Math.max(0, wanted + dir)); }

  /** Move the voice to level t: at once if it is written, otherwise when it arrives. */
  function to(t: number): void {
    if (levels[t]) {
      wanted = t;
      if (t !== voiceLvl) switchTo(t);
      else { if (pageLvl !== t) { showPage(t); bring(player.getState().wordIndex); } mark(); }
      return;
    }
    if (pageLvl !== voiceLvl) { showPage(voiceLvl); bring(player.getState().wordIndex); }
    if (t > levels.length && fetching) return; // already on its way to the one being written
    if (!more() || t > levels.length) { mark({ note: voiceLvl > 0 ? 'the shortest' : undefined }); return; }
    // Not written yet: keep reading where we are, and switch when it arrives (unless the reader went elsewhere).
    wanted = t;
    mark({ target: t, progress: null });
    next().then(() => {
      if (wanted !== t) return;
      if (levels[t]) { if (voiceLvl !== t) switchTo(t); return; }
      wanted = voiceLvl; // there is no such level
      mark({ note: 'the shortest' });
    }, (e) => {
      if (wanted !== t) return;
      wanted = voiceLvl;
      mark({ error: (e as Error).message });
    });
  }

  speak(0, 0, 0, false);
  showPage(0, true);
  // Have every length (and so every level's outline) ready before it is asked for: write down the ladder until it ends.
  void (async () => {
    if (!lab.get().preload) return;
    await outlineDone.catch(() => {});
    while (more() && lab.get().preload) {
      const had = levels.length;
      try { await next(); } catch { return; } // it is tried again when the level is asked for
      if (levels.length === had) break;
    }
    // Every length is there: name them (what kind of thing each is, and what this article's version keeps).
    if (more() || levels.length < 2) return;
    try {
      const r = await fetch('/api/names', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: full.title, levels: levels.map((l) => ({
        words: l.words.length,
        headings: l.doc.blocks.filter((b) => b.kind === 'heading').map((b) => (b as { inlines: { text: string }[] }).inlines.map((i) => i.text).join('')),
        text: l.doc.blocks.filter((b) => b.kind !== 'heading' && 'inlines' in b).map((b) => (b as { inlines: { text: string }[] }).inlines.map((i) => i.text).join('')).join('\n'),
      })) }) });
      const j = await r.json();
      if (r.ok && Array.isArray(j.names) && j.names.length === levels.length) { names = j.names; for (const l of levelSubs) l(); }
    } catch { /* the captions show the listening time alone */ }
  })();
  trackReading(full, fullWords, asFull, { get scroller() { return view.scroller; }, get article() { return view.article; } });
  const going = () => { const st = player.getState().status; return st === 'playing' || st === 'loading'; };
  const toggle = () => { if (going()) player.pause(); else player.play(); };
  mount.addEventListener(TOGGLE_EVENT, toggle);

  /** To the start of this sentence (or the one before, if we are at its start), or of the next. */
  function sentence(dir: 1 | -1): void {
    const { words } = levels[voiceLvl];
    const at = player.getState().wordIndex;
    const starts = (i: number) => i === 0 || words[i].blockId !== words[i - 1].blockId || /[.!?…]["”’')\]]*$/.test(words[i - 1].text);
    let i = at;
    if (dir === 1) { do i++; while (i < words.length && !starts(i)); if (i >= words.length) return; }
    else { while (i > 0 && !starts(i)) i--; if (at - i < 3) { i--; while (i > 0 && !starts(i)) i--; } i = Math.max(0, i); }
    if (pageLvl !== voiceLvl) { showPage(voiceLvl); mark(); }
    player.seekToWord(i);
  }

  let rateHud = 0;
  function nudgeRate(by: number): void {
    const r = Math.min(4, Math.max(0.5, Math.round((player.getState().rate + by) * 4) / 4));
    player.setRate(r);
    view.setRatePreview(r); // the same readout the hold gesture shows
    clearTimeout(rateHud);
    rateHud = window.setTimeout(() => view.setRatePreview(null), 900);
  }

  // Headphone buttons, the lock screen and the system's media panel.
  const media = navigator.mediaSession as MediaSession | undefined;
  if (media) {
    try { media.metadata = new MediaMetadata({ title: full.title, artist: full.byline || full.siteName || new URL(full.url).hostname, album: 'Reader' }); } catch { /* optional */ }
    const handle = (action: MediaSessionAction, fn: () => void) => { try { media.setActionHandler(action, fn); } catch { /* not offered by this browser */ } };
    handle('play', () => player.play());
    handle('pause', () => player.pause());
    handle('previoustrack', () => sentence(-1));
    handle('nexttrack', () => sentence(1));
    handle('seekbackward', () => sentence(-1));
    handle('seekforward', () => sentence(1));
  }
  // The screen stays on while it is reading aloud.
  let lock: { release(): Promise<void> } | null = null, wantLock = false;
  async function keepAwake(on: boolean): Promise<void> {
    wantLock = on;
    if (!on) { const l = lock; lock = null; await l?.release().catch(() => {}); return; }
    if (lock || document.visibilityState !== 'visible') return;
    try {
      const l = await (navigator as any).wakeLock?.request('screen');
      if (!l) return;
      if (!wantLock) { void l.release(); return; }
      lock = l;
      l.addEventListener('release', () => { if (lock === l) lock = null; });
    } catch { /* refused (low battery, not allowed): nothing to do */ }
  }
  document.addEventListener('visibilitychange', () => { if (wantLock && document.visibilityState === 'visible') void keepAwake(true); });
  let wasGoing = false;
  watchers.add((s) => {
    const on = s.status === 'playing' || s.status === 'loading';
    if (on === wasGoing) return;
    wasGoing = on;
    if (media) media.playbackState = on ? 'playing' : 'paused';
    void keepAwake(on);
  });
  /** To the start of this outline section (or the one before, if we are at its start), or of the next. */
  function section(dir: 1 | -1): void {
    const { doc, words } = levels[voiceLvl];
    const first = new Map<string, number>();
    for (const w of words) if (!first.has(w.blockId)) first.set(w.blockId, w.index);
    // The full text's sections are the outline's; a shorter level's are its own headings.
    const ids = voiceLvl === 0 ? outline.map((e) => e.blockId) : doc.blocks.filter((b) => b.kind === 'heading' && b.id.endsWith('-h')).map((b) => b.id);
    const starts = [...new Set(ids.map((id) => first.get(id)).filter((w): w is number => w != null))].sort((a, b) => a - b);
    if (!starts.length) return;
    const at = player.getState().wordIndex;
    let to: number | undefined;
    if (dir === 1) to = starts.find((w) => w > at);
    else { const before = starts.filter((w) => w <= at); to = before.length && at - before[before.length - 1] < 3 ? before[before.length - 2] ?? 0 : before[before.length - 1] ?? 0; }
    if (to == null) return;
    if (pageLvl !== voiceLvl) { showPage(voiceLvl); mark(); }
    player.seekToWord(to);
  }

  // j / k: next / previous sentence.   J / K: next / previous outline section.
  // h / l: slower / faster.            H / L: fuller / shorter level.
  // Holding any of them down stops the voice until the key comes up, so it does not talk over the stepping.
  const KEYS: Record<string, [plain: () => void, shifted: () => void, repeats: boolean]> = {
    KeyJ: [() => sentence(1), () => section(1), true],
    KeyK: [() => sentence(-1), () => section(-1), true],
    KeyH: [() => nudgeRate(-0.25), () => go(-1), false],
    KeyL: [() => nudgeRate(0.25), () => go(1), false],
  };
  let heldKey = '', heldResume = false;
  const letGo = () => { if (!heldKey) return; heldKey = ''; if (heldResume) { heldResume = false; player.play(); } };
  window.addEventListener('keyup', (e) => { if (e.code === heldKey) letGo(); });
  window.addEventListener('blur', letGo);
  window.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || (e.target as Element | null)?.closest?.('input, textarea, [contenteditable]')) return;
    const key = KEYS[e.code];
    if (key) {
      const [plain, shifted, repeats] = key;
      if (e.repeat) {
        if (heldKey !== e.code) { heldKey = e.code; if (going()) { heldResume = true; player.pause(); } }
        if (!repeats && e.shiftKey) return; // a held H / L changes the level once, not once per repeat
      }
      (e.shiftKey ? shifted : plain)();
      return;
    }
    if (e.key === 'ArrowRight') go(1); else if (e.key === 'ArrowLeft') go(-1);
    else if (e.key === ' ' && !e.repeat && !(e.target as Element | null)?.closest?.('button, a, select, summary')) { // space on a focused button presses the button
      e.preventDefault(); // space would otherwise page down
      toggle();
    }
    else if (e.key === '-' || e.key === '[') nudgeRate(-0.25);
    else if (e.key === '=' || e.key === '+' || e.key === ']') nudgeRate(0.25);
    else if (e.key === 'v') goBack.click(); // back to where the voice is
  });
}

const url = here.url;
if (url && here.legacy) history.replaceState(null, '', linkFor(url, params)); // old ?url= links become the plain form
const entry = renderEntry(mount, {
  initialUrl: url || undefined,
  autofocus: !url,
  onSubmit: (u) => location.assign(linkFor(u, params)),
  onRemove: (u) => fetch('/api/history?url=' + encodeURIComponent(u), { method: 'DELETE' }).then((r) => r.ok, () => false),
});
if (!url) {
  // The front page lists what was read before, newest first.
  fetch('/api/history?limit=30').then((r) => (r.ok ? r.json() : [])).then((rows: { url: string; title: string; word_count: number; word_index: number; completed_at: string | null; last_read_at: string }[]) => {
    entry.setHistory(rows.map((a) => ({ url: a.url, href: linkFor(a.url), title: a.title, wordCount: a.word_count, wordIndex: a.word_index, finished: !!a.completed_at, lastReadAt: a.last_read_at })));
  }).catch(() => {});
}
if (url) {
  entry.setLoading(true, url);
  const unwatch = watchChecks(mount, url); // a site's bot check, if one comes up, is shown here for the person to pass
  extract(url).finally(unwatch).then((doc) => {
    if (params.has('fresh')) { params.delete('fresh'); history.replaceState(null, '', linkFor(url, params)); } // reloading should not fetch it yet again
    entry.destroy(); open(doc);
  }, (e) => { entry.setLoading(false); entry.setError((e as Error).message); });
}
