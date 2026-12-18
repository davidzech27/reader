/**
 * Integration: entry screen -> /api/extract -> view + player + gestures.
 * The article URL is the page's own path (see link.ts) so reload and the back button work; ?live=1 reads the live page instead of the archived copy.
 */
import { tokenize, type ApiError, type Player, type PlayerState, type ReaderDocument, type ReaderView, type VoiceRef } from '../../shared/contracts.ts';
import { renderEntry, renderReader, TOGGLE_EVENT } from './view/index.ts';
import { createPlayer } from './player/index.ts';
import { attachGesturesWith } from './gestures/index.ts';
import { attachOutline, fetchOutline, type OutlineEntry } from './outline/index.ts';
import { attachAsk } from './ask/index.ts';
import { trackReading } from './history/index.ts';
import { buildLevel, createLevelIndicator, fetchLevel, fullLevel, LEVELS, sectionsFor, type Level, type ShortLevel } from './levels/index.ts';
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
  const levels: (Level | null)[] = [fullLevel(full, fullWords), null, null];
  const fetching: (Promise<void> | null)[] = [null, null, null];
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

  // History sees one continuous player, in full-text positions, whatever level is showing.
  const watchers = new Set<(s: PlayerState) => void>();
  const inFull = (s: PlayerState): PlayerState => ({ ...s, wordIndex: levels[level]!.toFull(s.wordIndex), wordCount: fullWords.length });
  const asFull = {
    getState: () => inFull(cur.player.getState()),
    subscribe(l: (s: PlayerState) => void) { watchers.add(l); return () => watchers.delete(l); },
    seekToWord(i: number) { cur.player.seekToWord(levels[level]!.fromFull(i)); },
  };

  /** Show a level, at the place `at` (a word of the full text), playing or not. */
  function show(lvl: number, at: number | null, play: boolean): void {
    const { doc, words, fromFull } = levels[lvl]!;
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
    if (lvl === 0) detach.push(attachOutline({ doc, words, view, player, source: outlineSource })); // the outline is of the full text
    cur = { view, player, detach };
    view.scroller.parentElement?.appendChild(indicator.el);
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
    const at = levels[level]!.toFull(s.wordIndex);
    const playing = s.status === 'playing' || s.status === 'loading';
    for (const d of cur.detach) d();
    cur.player.destroy();
    cur.view.destroy();
    show(lvl, at, playing);
    indicator.set(lvl);
  }

  /** dir 1: one level shorter. dir -1: one level fuller. */
  function go(dir: 1 | -1): void {
    const t = Math.min(LEVELS.length - 1, Math.max(0, wanted + dir));
    wanted = t;
    if (levels[t]) { if (t !== level) switchTo(t); else indicator.set(level); return; }
    // Not written yet: keep reading where we are, and switch when it arrives (unless the reader swiped away again).
    indicator.set(level, { target: t, progress: null });
    const kind = LEVELS[t].key as ShortLevel;
    fetching[t] ??= outlineDone.catch(() => {}).then(async () => {
      const sections = sectionsFor(full, outline, kind);
      const entries = await fetchLevel(full, kind, sections, (f) => { if (wanted === t) indicator.set(level, { target: t, progress: f }); });
      const built = buildLevel(full, fullWords, kind, sections, entries);
      if (!built.words.length) throw new Error('The shorter version came back empty.');
      levels[t] = built;
    }).finally(() => { fetching[t] = null; });
    fetching[t]!.then(() => { if (wanted === t && level !== t) switchTo(t); }, (e) => {
      if (wanted !== t) return;
      wanted = level;
      indicator.set(level, { error: (e as Error).message });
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
