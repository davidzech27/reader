/** Throwaway mock ReaderView honouring the DOM contract (span.w[data-w], [data-block]). Not the real view. */
import type { InteractionMode, PlayerState, ReaderView } from '../../../../shared/contracts.ts';

const LOREM = ('lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et '
  + 'dolore magna aliqua ut enim ad minim veniam quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea '
  + 'commodo consequat duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla '
  + 'pariatur excepteur sint occaecat cupidatat non proident sunt in culpa qui officia deserunt mollit anim id est laborum').split(' ');

const READING_LINE = 0.35;

export interface MockView extends ReaderView { wordCount: number; mode: InteractionMode; ratePreview: number | null }

export function createMockView(mount: HTMLElement, opts: { elementScroller: boolean; paragraphs: number }): MockView {
  const style = document.createElement('style');
  style.textContent = `
    html,body{margin:0;background:#fbfaf7;color:#1c1b19;font:18px/1.6 Georgia,serif}
    .mv-scroller{height:100dvh;overflow-y:auto;-webkit-overflow-scrolling:touch}
    .mv-article{max-width:38em;margin:0 auto;padding:64px 20px 50vh}
    .mv-article .w.cur{background:#ffd54a;border-radius:3px}
    .mv-article img{display:block;width:100%;height:180px;background:#ccd}
    .mv-article[data-mode=held],.mv-article[data-mode=scrubbing]{opacity:.55}
    .mv-line{position:fixed;left:0;right:0;top:${READING_LINE * 100}%;border-top:1px dashed #c33;pointer-events:none;display:none}
    [data-mv-mode=scrubbing] .mv-line{display:block}
    .mv-hud{position:fixed;left:50%;top:40%;transform:translate(-50%,-50%);font:700 48px system-ui;background:#000c;color:#fff;
      padding:12px 24px;border-radius:16px;pointer-events:none;display:none}
    .mv-debug{position:fixed;left:8px;right:8px;top:8px;font:11px/1.35 ui-monospace,monospace;background:#000b;color:#9f9;
      padding:6px 8px;border-radius:6px;pointer-events:none;white-space:pre-wrap;z-index:9}
  `;
  document.head.appendChild(style);

  const scroller = opts.elementScroller ? document.createElement('div') : (document.scrollingElement as HTMLElement);
  if (opts.elementScroller) { scroller.className = 'mv-scroller'; mount.appendChild(scroller); }
  const article = document.createElement('article');
  article.className = 'mv-article';
  (opts.elementScroller ? scroller : mount).appendChild(article);

  let n = 0;
  const para = (id: string, count: number, tag = 'p') => {
    const p = document.createElement(tag);
    p.dataset.block = id;
    for (let i = 0; i < count; i++) {
      const s = document.createElement('span');
      s.className = 'w';
      s.dataset.w = String(n);
      s.textContent = LOREM[(n * 7 + i) % LOREM.length]!;
      n++;
      p.append(s, ' ');
    }
    return p;
  };
  article.appendChild(para('h', 5, 'h1'));
  for (let b = 0; b < opts.paragraphs; b++) {
    article.appendChild(para(`p${b}`, 50 + ((b * 13) % 40)));
    if (b === 0) {
      const extras = document.createElement('p');
      extras.dataset.block = 'extras';
      extras.innerHTML = `Controls keep native behaviour:
        <a id="demo-link" href="#linked">a hash link</a> ·
        <button id="demo-button" type="button">a button</button> ·
        <input id="demo-input" placeholder="an input" size="8">`;
      article.appendChild(extras);
    }
    if (b === 2) {
      const fig = document.createElement('figure');
      fig.dataset.block = 'img';
      fig.innerHTML = `<img id="demo-img" alt="long-press me" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='600' height='180'%3E%3Crect width='600' height='180' fill='%2399b'/%3E%3C/svg%3E">`;
      article.appendChild(fig);
    }
  }

  const line = document.createElement('div'); line.className = 'mv-line';
  const hud = document.createElement('div'); hud.className = 'mv-hud';
  mount.append(line, hud);

  let cur: HTMLElement[] = [];
  const view: MockView = {
    scroller, article, wordCount: n, mode: 'idle', ratePreview: null,
    setCurrentWord(index) {
      cur.forEach((e) => e.classList.remove('cur'));
      cur = index === null ? [] : Array.from(article.querySelectorAll<HTMLElement>(`.w[data-w="${index}"]`));
      cur.forEach((e) => e.classList.add('cur'));
      if (view.mode !== 'idle' || !cur[0]) return;
      // Auto-scroll only in idle, and only when the word leaves the comfortable band.
      const r = cur[0].getBoundingClientRect();
      const h = window.innerHeight;
      if (r.top < h * 0.15 || r.bottom > h * 0.6) {
        scroller.scrollTo({ top: scroller.scrollTop + r.top - h * READING_LINE, behavior: 'instant' as ScrollBehavior });
      }
    },
    wordAtPoint(x, y) {
      const el = document.elementFromPoint(x, y)?.closest<HTMLElement>('.w');
      return el ? Number(el.dataset.w) : null;
    },
    wordAtReadingLine() {
      const y = window.innerHeight * READING_LINE;
      // Binary search over word spans (document order == vertical order).
      const ws = article.querySelectorAll<HTMLElement>('.w');
      let lo = 0, hi = ws.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (ws[mid]!.getBoundingClientRect().bottom < y) lo = mid + 1; else hi = mid;
      }
      return ws.length ? Number(ws[lo]!.dataset.w) : null;
    },
    setInteractionMode(mode) {
      view.mode = mode;
      article.dataset.mode = mode;
      document.documentElement.dataset.mvMode = mode;
    },
    setRatePreview(rate) {
      view.ratePreview = rate;
      hud.style.display = rate === null ? 'none' : 'block';
      if (rate !== null) hud.textContent = `${rate.toFixed(2)}×`;
    },
    setPlayerState(_s: PlayerState) { /* debug readout shows it */ },
    destroy() { article.remove(); line.remove(); hud.remove(); style.remove(); },
  };
  return view;
}
