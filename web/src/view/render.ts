import {
  isTextBlock, type Block, type CodeBlock, type EmbedBlock, type ImageBlock, type Inline, type Mark,
  type ReaderDocument, type TableBlock, type TextBlock, type Word,
} from '../../../shared/contracts.ts';

export interface RenderedArticle {
  article: HTMLElement;
  /** Marker element that glides under the current word. */
  marker: HTMLElement;
  /** wordSpans[Word.index] = the span(s) that make up that word (several if it crosses formatting). */
  wordSpans: HTMLElement[][];
  /** Block element for each Word.index (same object for all words of a block). */
  wordBlock: HTMLElement[];
  blockEls: HTMLElement[];
  headings: { el: HTMLElement; text: string }[];
}

type Attrs = Record<string, string | undefined>;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K, attrs?: Attrs | null, ...children: (Node | string | null | undefined)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (attrs) for (const k in attrs) { const v = attrs[k]; if (v !== undefined) el.setAttribute(k, v); }
  for (const c of children) if (c != null) el.append(c);
  return el;
}

const MARK_TAG: Record<Mark, keyof HTMLElementTagNameMap> = {
  em: 'em', strong: 'strong', code: 'code', sup: 'sup', sub: 'sub',
};
const MARK_ORDER: Mark[] = ['strong', 'em', 'code', 'sup', 'sub'];

export function safeHref(href: string | undefined): string | undefined {
  if (!href) return undefined;
  try {
    const u = new URL(href, 'https://invalid.invalid/');
    return /^(https?|mailto):$/.test(u.protocol) ? href : undefined;
  } catch { return undefined; }
}

function safeSrc(src: string | undefined): string | undefined {
  if (!src) return undefined;
  const s = src.trim();
  return /^\s*(javascript|vbscript):/i.test(s) ? undefined : s;
}

export function hostOf(url: string): string {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return ''; }
}

/** Wrap content in mark elements (outermost first, stable order so adjacent runs look the same). */
function markWrap(marks: Mark[] | undefined, parent: Node): Node {
  let host = parent;
  if (!marks?.length) return host;
  for (const m of MARK_ORDER) {
    if (!marks.includes(m)) continue;
    const el = document.createElement(MARK_TAG[m]);
    host.appendChild(el);
    host = el;
  }
  return host;
}

/** Links leave in a new tab; "#name" links stay on the page (the view scrolls to the block). */
const linkAttrs = (href: string) => (href.startsWith('#') ? { href } : { href, target: '_blank', rel: 'noopener noreferrer' });

/** Inline runs without word spans (captions). */
function renderPlainInlines(inlines: Inline[], into: HTMLElement): void {
  for (const run of inlines) {
    let parent: Node = into;
    const href = safeHref(run.href);
    if (href) { const a = h('a', linkAttrs(href)); into.appendChild(a); parent = a; }
    markWrap(run.marks, parent).appendChild(document.createTextNode(run.text));
  }
}

/**
 * Render a text block's inlines, wrapping each canonical word in span.w[data-w].
 *
 * Words are the \S+ runs of the block's collapsed speech text. Collapsing/trimming whitespace never
 * merges or splits a \S+ run, so the k-th \S+ run of the RAW concatenated inline text is exactly the
 * k-th word of the block. We walk the raw text, so original whitespace is kept in the DOM, and a
 * word whose run straddles an inline boundary becomes several adjacent spans sharing one data-w.
 */
function renderWordInlines(
  block: TextBlock, into: HTMLElement, blockWords: Word[], out: RenderedArticle, blockEl: HTMLElement,
): void {
  const raw = block.inlines.map((i) => i.text).join('');
  // Word boundaries in raw coordinates.
  const runs: [number, number][] = [];
  const re = /\S+/g;
  for (let m = re.exec(raw); m; m = re.exec(raw)) runs.push([m.index, m.index + m[0].length]);
  if (runs.length !== blockWords.length && typeof console !== 'undefined') {
    console.warn(`[reader] block ${block.id}: ${runs.length} rendered words vs ${blockWords.length} tokenized`);
  }

  let offset = 0; // raw offset of the current inline's start
  let r = 0;      // current run
  let linkEl: HTMLAnchorElement | null = null;
  let linkHref: string | undefined;

  for (const run of block.inlines) {
    const text = run.text;
    const end = offset + text.length;
    if (text.length === 0) continue;

    const href = safeHref(run.href);
    if (href !== linkHref) { linkEl = null; linkHref = href; }
    if (href && !linkEl) {
      linkEl = h('a', linkAttrs(href));
      into.appendChild(linkEl);
    }
    const host = markWrap(run.marks, linkEl ?? into);

    let pos = offset;
    while (pos < end) {
      while (r < runs.length && runs[r][1] <= pos) r++;
      const cur = runs[r];
      if (!cur || cur[0] >= end) {            // only whitespace left in this inline
        host.appendChild(document.createTextNode(raw.slice(pos, end)));
        pos = end;
      } else if (cur[0] > pos) {              // whitespace before the next word
        host.appendChild(document.createTextNode(raw.slice(pos, cur[0])));
        pos = cur[0];
      } else {                                // (a piece of) word r
        const stop = Math.min(cur[1], end);
        const word = blockWords[r];
        if (word) {
          const span = document.createElement('span');
          span.className = 'w';
          span.dataset.w = String(word.index);
          span.textContent = raw.slice(pos, stop);
          host.appendChild(span);
          (out.wordSpans[word.index] ??= []).push(span);
          out.wordBlock[word.index] = blockEl;
        } else {
          host.appendChild(document.createTextNode(raw.slice(pos, stop)));
        }
        pos = stop;
      }
    }
    offset = end;
  }
}

function renderTextBlock(block: TextBlock, words: Word[], out: RenderedArticle): HTMLElement {
  let el: HTMLElement;
  switch (block.kind) {
    case 'heading': {
      const level = Math.min(6, Math.max(1, Math.round(block.level ?? 2)));
      // The document title is the page's h1; article headings start at h2 semantically.
      el = h(`h${Math.max(2, level)}` as 'h2', { class: `rd-b rd-h rd-h${level}` });
      break;
    }
    case 'quote':
      el = h('blockquote', { class: 'rd-b rd-quote' });
      break;
    case 'listItem': {
      const depth = Math.min(4, Math.max(0, block.depth ?? 0));
      el = h('div', { class: 'rd-b rd-li', role: 'listitem', 'data-depth': String(depth) });
      el.style.setProperty('--depth', String(depth));
      const bullet = block.ordered ? `${block.position ?? 1}.` : depth % 2 ? '◦' : '•';
      el.appendChild(h('span', { class: `rd-li-mark${block.ordered ? ' is-num' : ''}`, 'aria-hidden': 'true' }, bullet));
      break;
    }
    default:
      el = h('p', { class: 'rd-b rd-p' });
  }
  el.dataset.block = block.id;
  const body = block.kind === 'listItem' ? el.appendChild(h('span', { class: 'rd-li-body' })) : el;
  renderWordInlines(block, body, words, out, el);
  if (block.kind === 'heading') out.headings.push({ el, text: el.textContent?.replace(/\s+/g, ' ').trim() ?? '' });
  return el;
}

function ratio(w: number | undefined, hh: number | undefined, fallback: string): string {
  return w && hh && w > 0 && hh > 0 ? `${w} / ${hh}` : fallback;
}

function renderImage(block: ImageBlock): HTMLElement {
  const known = !!(block.width && block.height);
  const small = !!block.width && block.width < 320;
  const fig = h('figure', { class: `rd-b rd-figure${small ? ' is-small' : ''}`, 'data-block': block.id });
  const frame = h('div', { class: 'rd-frame-img' });
  if (known) frame.style.aspectRatio = ratio(block.width, block.height, 'auto');
  if (small) frame.style.maxWidth = `${block.width}px`;
  const img = h('img', {
    src: safeSrc(block.src), srcset: block.srcset, alt: block.alt ?? '', loading: 'lazy', decoding: 'async',
    width: block.width ? String(block.width) : undefined, height: block.height ? String(block.height) : undefined,
    sizes: block.srcset ? '(max-width: 720px) 100vw, 720px' : undefined, draggable: 'false',
  });
  img.addEventListener('error', () => { frame.classList.add('is-broken'); frame.dataset.alt = block.alt || 'Image unavailable'; }, { once: true });
  frame.appendChild(img);
  fig.appendChild(frame);
  if (block.caption?.length) {
    const cap = h('figcaption', { class: 'rd-caption' });
    renderPlainInlines(block.caption, cap);
    fig.appendChild(cap);
  }
  return fig;
}

function renderEmbed(block: EmbedBlock): HTMLElement {
  const fig = h('figure', { class: `rd-b rd-figure rd-embed rd-embed-${block.embedType}`, 'data-block': block.id });
  const src = safeSrc(block.src);
  if (block.embedType === 'audio') {
    const box = h('div', { class: 'rd-audio' });
    if (block.title) box.appendChild(h('div', { class: 'rd-audio-title' }, block.title));
    box.appendChild(h('audio', { src, controls: '', preload: 'metadata' }));
    fig.appendChild(box);
    return fig;
  }
  const frame = h('div', { class: 'rd-frame-img' });
  frame.style.aspectRatio = ratio(block.width, block.height, '16 / 9');
  if (block.embedType === 'video') {
    frame.appendChild(h('video', {
      src, poster: safeSrc(block.poster), controls: '', preload: 'metadata', playsinline: '',
      title: block.title,
    }));
  } else {
    let sandbox = 'allow-scripts allow-popups allow-popups-to-escape-sandbox allow-presentation allow-forms';
    // Third-party players (YouTube, Vimeo…) need their own origin; never grant it to ours.
    try {
      const u = new URL(block.src, location.href);
      if (/^https?:$/.test(u.protocol) && u.origin !== location.origin) sandbox += ' allow-same-origin';
    } catch { /* keep the strict sandbox */ }
    frame.appendChild(h('iframe', {
      src, sandbox, loading: 'lazy', referrerpolicy: 'strict-origin-when-cross-origin',
      allow: 'fullscreen; picture-in-picture; encrypted-media',
      title: block.title ?? 'Embedded content',
    }));
  }
  fig.appendChild(frame);
  const host = block.embedType === 'iframe' ? hostOf(block.src) : '';
  if (block.title || host) {
    const cap = h('figcaption', { class: 'rd-caption rd-embed-cap' });
    if (block.title) cap.appendChild(h('span', null, block.title));
    if (host) cap.appendChild(h('span', { class: 'rd-embed-host' }, host));
    fig.appendChild(cap);
  }
  return fig;
}

function renderCode(block: CodeBlock): HTMLElement {
  const wrap = h('div', { class: 'rd-b rd-code', 'data-block': block.id });
  if (block.language) wrap.appendChild(h('div', { class: 'rd-code-lang' }, block.language));
  wrap.appendChild(h('pre', { tabindex: '0' }, h('code', null, block.text.replace(/\n+$/, ''))));
  return wrap;
}

const TABLE_TAGS = new Set([
  'TABLE', 'THEAD', 'TBODY', 'TFOOT', 'TR', 'TH', 'TD', 'CAPTION', 'COLGROUP', 'COL',
  'A', 'B', 'I', 'EM', 'STRONG', 'CODE', 'SUP', 'SUB', 'BR', 'SPAN', 'SMALL', 'S', 'U', 'ABBR',
]);
const TABLE_ATTRS = new Set(['colspan', 'rowspan', 'scope', 'href', 'title', 'align']);

/** The server sanitizes table HTML; this is a second, cheap line of defence before innerHTML. */
function sanitizeTable(html: string): DocumentFragment {
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const walk = (node: ParentNode) => {
    for (const el of Array.from(node.children)) {
      if (!TABLE_TAGS.has(el.tagName)) {
        if (/^(SCRIPT|STYLE|IFRAME|OBJECT|EMBED|LINK|META|SVG)$/i.test(el.tagName)) { el.remove(); continue; }
        walk(el);
        el.replaceWith(...Array.from(el.childNodes));
        continue;
      }
      for (const a of Array.from(el.attributes)) {
        if (!TABLE_ATTRS.has(a.name.toLowerCase())) el.removeAttribute(a.name);
      }
      if (el.tagName === 'A') {
        const href = safeHref(el.getAttribute('href') ?? undefined);
        if (href) { el.setAttribute('target', '_blank'); el.setAttribute('rel', 'noopener noreferrer'); }
        else el.removeAttribute('href');
      }
      walk(el);
    }
  };
  walk(tpl.content);
  return tpl.content;
}

function renderTable(block: TableBlock): HTMLElement {
  const scroll = h('div', { class: 'rd-table-scroll', tabindex: '0' });
  scroll.appendChild(sanitizeTable(block.html));
  return h('div', { class: 'rd-b rd-table', 'data-block': block.id }, scroll);
}

function formatDate(iso: string | undefined, lang: string | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(lang || undefined, { year: 'numeric', month: 'long', day: 'numeric' }).format(d);
  } catch { return d.toDateString(); }
}

export function renderArticle(doc: ReaderDocument, words: Word[], listenMinutes: number): RenderedArticle {
  const article = h('article', { class: 'rd-article', lang: doc.lang, dir: doc.dir });
  const marker = h('div', { class: 'rd-marker', 'aria-hidden': 'true' });
  const out: RenderedArticle = { article, marker, wordSpans: new Array(words.length), wordBlock: new Array(words.length), blockEls: [], headings: [] };

  // Header
  const host = hostOf(doc.url);
  const head = h('header', { class: 'rd-head' });
  const site = doc.siteName || host;
  if (site) head.appendChild(h('div', { class: 'rd-site' }, site));
  head.appendChild(h('h1', { class: 'rd-title' }, doc.title));
  if (doc.archived && /^https?:\/\//i.test(doc.archived.snapshotUrl)) {
    // The live page is gone: say plainly that this is a copy, and when it was taken.
    const when = formatDate(doc.archived.capturedAt, doc.lang);
    head.appendChild(h('a', { class: 'rd-archived', href: doc.archived.snapshotUrl, target: '_blank', rel: 'noopener noreferrer' }, when ? `Archived copy · ${when}` : 'Archived copy'));
  }
  const meta: string[] = [];
  if (doc.byline) meta.push(doc.byline.replace(/^by\s+/i, ''));
  const date = formatDate(doc.publishedAt, doc.lang);
  if (date) meta.push(date);
  const metaEl = h('div', { class: 'rd-meta' });
  if (meta.length) metaEl.appendChild(h('span', { class: 'rd-byline' }, meta.join(' · ')));
  if (words.length) metaEl.appendChild(h('span', { class: 'rd-listen' }, `${Math.max(1, Math.round(listenMinutes))} min listen`));
  if (metaEl.childNodes.length) head.appendChild(metaEl);
  article.append(head, marker);

  // Words grouped by block
  const byBlock = new Map<number, Word[]>();
  for (const w of words) {
    let list = byBlock.get(w.blockIndex);
    if (!list) byBlock.set(w.blockIndex, (list = []));
    list.push(w);
  }

  doc.blocks.forEach((block: Block, i) => {
    let el: HTMLElement;
    if (isTextBlock(block)) el = renderTextBlock(block, byBlock.get(i) ?? [], out);
    else if (block.kind === 'image') el = renderImage(block);
    else if (block.kind === 'embed') el = renderEmbed(block);
    else if (block.kind === 'code') el = renderCode(block);
    else if (block.kind === 'table') el = renderTable(block);
    else el = h('div', { class: 'rd-b rd-rule', 'data-block': block.id, role: 'separator' });
    el.classList.add(`rd-k-${block.kind}`);
    out.blockEls.push(el);
    article.appendChild(el);
  });

  // Colophon
  const end = h('footer', { class: 'rd-end' });
  end.appendChild(h('div', { class: 'rd-end-mark', 'aria-hidden': 'true' }));
  const href = safeHref(doc.url);
  if (href && host) {
    end.appendChild(h('a', { class: 'rd-end-link', href, target: '_blank', rel: 'noopener noreferrer' }, `Read the original on ${host}`));
  }
  article.appendChild(end);

  for (let i = 0; i < out.wordSpans.length; i++) out.wordSpans[i] ??= [];
  return out;
}
