/**
 * Integration: entry screen -> /api/extract -> view + player + gestures.
 * The article URL is the page's own path (see link.ts) so reload and the back button work; ?live=1 reads the live page instead of the archived copy.
 */
import { tokenize, type ApiError, type Player, type PlayerState, type ReaderDocument, type ReaderView, type VoiceRef } from '../../shared/contracts.ts';
import { renderEntry, renderReader, TOGGLE_EVENT } from './view/index.ts';
import { createPlayer } from './player/index.ts';
import { attachGesturesWith } from './gestures/index.ts';
import { attachOutline, fetchOutline, type LevelSwitch, type OutlineEntry } from './outline/index.ts';
import { attachAsk } from './ask/index.ts';
import { trackReading } from './history/index.ts';
import { buildLevel, createLevelIndicator, fetchLevel, fetchShorter, fullLevel, sectionsFor, type Level } from './levels/index.ts';
import { linkFor, readLocation } from './link.ts';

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
 * The reader for one article. A sideways swipe (or the left/right arrow keys) moves between the full text and the
 * shorter levels; each level gets its own view and player, the place in the article carries across, and reading
 * history is always kept in full-text positions.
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
  let level = 0;   // showing
  let wanted = 0;  // asked for (differs from `level` while a shorter level is being written)
  let cur!: { view: ReaderView; player: Player; detach: (() => void)[] };
  // Where this level was entered: its own word, and the full-text word that stood for. A short level maps to the
  // full text only roughly, so the place is carried as "where we came in, plus how far we have got since" —
  // swiping down the levels and back up lands exactly where it started.
  let entered = { word: 0, full: 0 };

  // History sees one continuous player, in full-text positions, whatever level is showing.
  const watchers = new Set<(s: PlayerState) => void>();
  const inFull = (s: PlayerState): PlayerState => ({ ...s, wordIndex: here(s.wordIndex), wordCount: fullWords.length });
  const asFull = {
    getState: () => inFull(cur.player.getState()),
    subscribe(l: (s: PlayerState) => void) { watchers.add(l); return () => watchers.delete(l); },
    seekToWord(i: number) { cur.player.seekToWord(levels[level].fromFull(i)); },
  };

  /** A word of the level showing, as a word of the full text. */
  const here = (word: number) => Math.min(fullWords.length - 1, Math.max(0, entered.full + levels[level].toFull(word) - levels[level].toFull(entered.word)));

  /** Show a level, at the place `at` (a word of the full text), playing or not. */
  function show(lvl: number, at: number | null, play: boolean): void {
    const { doc, words, fromFull } = levels[lvl];
    const view = renderReader(doc, words, mount);
    const player = createPlayer(doc, words, { voice: VOICE, initialRate: savedRate(), audio });
    level = lvl;
    let lastRate = player.getState().rate;
    view.setPlayerState(player.getState());
    player.subscribe((s) => {
      view.setPlayerState(s);
      view.setCurrentWord(s.status === 'idle' ? null : s.wordIndex);
      if (s.rate !== lastRate) { lastRate = s.rate; try { localStorage.setItem(RATE_KEY, String(s.rate)); } catch { /* optional */ } }
      const f = inFull(s);
      for (const l of watchers) l(f);
    });
    const detach = [attachGesturesWith({ view, player, onSwipe: go }), attachAsk({ doc, words, view })];
    // The outline shows this level's sections (the full text's come from Claude's outline; a shorter level's are
    // its own headings) and carries the switch between levels.
    detach.push(attachOutline({ doc, words, view, player, levels: levelSwitch, source: lvl === 0 ? outlineSource : (d, onEntry) => {
      for (const b of d.blocks) if (b.kind === 'heading' && b.id.endsWith('-h')) onEntry({ blockId: b.id, level: Math.min(3, Math.max(1, (b.level ?? 2) - 1)) as 1 | 2 | 3, title: b.inlines.map((i) => i.text).join('') });
      return Promise.resolve();
    } }));
    cur = { view, player, detach };
    view.scroller.parentElement?.appendChild(indicator.el);
    entered = { word: at != null && at > 0 ? fromFull(at) : 0, full: at ?? 0 };
    if (at != null && at > 0) {
      const w = fromFull(at);
      player.seekToWord(w);
      // Nothing is playing yet, so the page does not follow on its own: bring that place into view.
      const el = view.article.querySelector(`.w[data-w="${w}"]`);
      if (el) view.scroller.scrollTop += el.getBoundingClientRect().top - view.scroller.getBoundingClientRect().top - view.scroller.clientHeight * 0.3;
    }
    if (play) player.play();
    (window as any).__reader = { doc, words, view, player, level: lvl, go }; // for debugging and automated checks
  }

  function switchTo(lvl: number): void {
    const s = cur.player.getState();
    const at = here(s.wordIndex);
    const playing = s.status === 'playing' || s.status === 'loading';
    for (const d of cur.detach) d();
    cur.player.destroy();
    cur.view.destroy();
    show(lvl, at, playing);
    mark();
    if (lvl > 0) void next().catch(() => {}); // have the next one down ready, and learn whether there is one
  }

  const share = (lvl: number) => levels[lvl].words.length / Math.max(1, fullWords.length);
  const more = () => !ended && levels.length < MAX_LEVELS;
  /** Bring the pill up to date. */
  function mark(extra: { target?: number; progress?: number | null; error?: string; note?: string } = {}): void {
    indicator.set(level, { count: levels.length, more: more(), share: share(level), ...extra });
    for (const l of levelSubs) l();
  }

  // The same state, for the switch in the outline card.
  const levelSubs = new Set<() => void>();
  const levelSwitch: LevelSwitch = {
    get: () => ({ labels: levels.map((_, i) => (i === 0 ? 'Full' : `${Math.max(1, Math.round(share(i) * 100))}%`)), at: level, more: more(), busy: wanted !== level ? wanted : undefined }),
    pick: (t) => to(t),
    subscribe(l) { levelSubs.add(l); return () => levelSubs.delete(l); },
  };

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
    })().finally(() => { fetching = null; if (wanted === level) mark(); });
  }

  /** dir 1: one level shorter. dir -1: one level fuller. */
  function go(dir: 1 | -1): void { to(Math.max(0, wanted + dir)); }

  /** Go to level t: at once if it is written, otherwise when it arrives. */
  function to(t: number): void {
    if (levels[t]) { wanted = t; if (t !== level) switchTo(t); else mark(); return; }
    if (t > levels.length && fetching) return; // already on its way to the one being written
    if (!more() || t > levels.length) { mark({ note: level > 0 ? 'the shortest' : undefined }); return; }
    // Not written yet: keep reading where we are, and switch when it arrives (unless the reader swiped away again).
    wanted = t;
    mark({ target: t, progress: null });
    next().then(() => {
      if (wanted !== t) return;
      if (levels[t]) { if (level !== t) switchTo(t); return; }
      wanted = level; // there is no such level
      mark({ note: 'the shortest' });
    }, (e) => {
      if (wanted !== t) return;
      wanted = level;
      mark({ error: (e as Error).message });
    });
  }

  show(0, null, false);
  trackReading(full, fullWords, asFull, { get scroller() { return cur.view.scroller; }, get article() { return cur.view.article; } });
  mount.addEventListener(TOGGLE_EVENT, () => {
    const st = cur.player.getState().status;
    if (st === 'playing' || st === 'loading') cur.player.pause(); else cur.player.play();
  });
  window.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || (e.target as Element | null)?.closest?.('input, textarea, [contenteditable]')) return;
    if (e.key === 'ArrowRight') go(1); else if (e.key === 'ArrowLeft') go(-1);
  });
}

const url = here.url;
if (url && here.legacy) history.replaceState(null, '', linkFor(url, params)); // old ?url= links become the plain form
const entry = renderEntry(mount, {
  initialUrl: url || undefined,
  autofocus: !url,
  onSubmit: (u) => location.assign(linkFor(u, params)),
});
if (!url) {
  // The front page lists what was read before, newest first.
  fetch('/api/history?limit=30').then((r) => (r.ok ? r.json() : [])).then((rows: { url: string; title: string; word_count: number; word_index: number; completed_at: string | null; last_read_at: string }[]) => {
    entry.setHistory(rows.map((a) => ({ url: a.url, href: linkFor(a.url), title: a.title, wordCount: a.word_count, wordIndex: a.word_index, finished: !!a.completed_at, lastReadAt: a.last_read_at })));
  }).catch(() => {});
}
if (url) {
  entry.setLoading(true, url);
  extract(url).then((doc) => {
    if (params.has('fresh')) { params.delete('fresh'); history.replaceState(null, '', linkFor(url, params)); } // reloading should not fetch it yet again
    entry.destroy(); open(doc);
  }, (e) => { entry.setLoading(false); entry.setError((e as Error).message); });
}
