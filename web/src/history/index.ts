/**
 * Reading tracker: tells the server what was opened and how far the reader got, and picks up where they left off.
 * Progress is reported every few seconds while listening, on pause, and when the page is hidden or closed.
 */
import { isTextBlock, blockSpeechText, type Player, type ReaderDocument, type Word, type ReaderView } from '../../../shared/contracts.ts';

const REPORT_MS = 10_000;

export function trackReading(doc: ReaderDocument, words: Word[], player: Pick<Player, 'getState' | 'subscribe' | 'seekToWord'>, view?: Pick<ReaderView, 'scroller' | 'article'>): () => void {
  let sessionId: string | null = null;
  let playingSince: number | null = null; // performance.now() when listening last started
  let pendingMs = 0;                      // listened but not yet reported
  let lastSent = -1;
  let stopped = false;

  const text = doc.blocks.filter(isTextBlock).map(blockSpeechText).filter(Boolean).join('\n\n');

  function settle(): void {
    if (playingSince != null) { const t = performance.now(); pendingMs += t - playingSince; playingSince = t; }
  }
  function report(final = false): void {
    if (!sessionId) return;
    settle();
    const { wordIndex } = player.getState();
    if (pendingMs < 1 && wordIndex === lastSent) return;
    const body = JSON.stringify({ sessionId, wordIndex, listenedMs: Math.round(pendingMs) });
    pendingMs = 0; lastSent = wordIndex;
    // sendBeacon survives the page closing; fetch is the fallback (and keepalive covers most closes too).
    if (final && navigator.sendBeacon?.('/api/history/progress', body)) return;
    void fetch('/api/history/progress', { method: 'POST', body, keepalive: true, headers: { 'content-type': 'application/json' } }).catch(() => {});
  }

  let wasPlaying = false;
  const unsubscribe = player.subscribe((s) => {
    const playing = s.status === 'playing';
    if (playing === wasPlaying) return;
    wasPlaying = playing;
    if (playing) playingSince = performance.now();
    else { settle(); playingSince = null; report(); }
  });
  const timer = window.setInterval(() => report(), REPORT_MS);
  const onHide = () => { if (document.visibilityState === 'hidden') report(true); };
  const onLeave = () => report(true);
  document.addEventListener('visibilitychange', onHide);
  window.addEventListener('pagehide', onLeave);

  fetch('/api/history/open', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ url: doc.url, title: doc.title, site: doc.siteName, byline: doc.byline, lang: doc.lang, wordCount: words.length, text }),
  }).then((r) => (r.ok ? r.json() : null)).then((j: { sessionId: string; resumeWord: number } | null) => {
    if (!j || stopped) return;
    sessionId = j.sessionId;
    // Pick up where the reader left off, unless they have already started somewhere themselves.
    const st = player.getState();
    if (j.resumeWord > 0 && st.status === 'idle' && st.wordIndex === 0) {
      player.seekToWord(j.resumeWord);
      // Nothing is playing yet, so the page does not follow on its own: bring that place into view.
      const el = view?.article.querySelector(`.w[data-w="${j.resumeWord}"]`);
      if (el && view) view.scroller.scrollTop += el.getBoundingClientRect().top - view.scroller.getBoundingClientRect().top - view.scroller.clientHeight * 0.3;
    }
  }).catch(() => { /* history is optional: reading works without it */ });

  return () => {
    report(true);
    stopped = true;
    unsubscribe();
    clearInterval(timer);
    document.removeEventListener('visibilitychange', onHide);
    window.removeEventListener('pagehide', onLeave);
  };
}
