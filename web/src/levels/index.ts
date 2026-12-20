/**
 * Levels: the same article at three grains, switched by a sideways swipe.
 *   0  full text   the article as extracted
 *   1  condensed   one paragraph for every entry of the outline, sub-points included
 *   2  gist        one paragraph for each of the outline's main parts
 * The shorter levels are written by Claude (POST /api/condense) from the sections the outline marks out. Each of
 * their paragraphs knows which block of the full text its section starts at, so a place in one level can be found
 * in another.
 */
import { isTextBlock, tokenize, type Block, type ReaderDocument, type TextBlock, type Word } from '../../../shared/contracts.ts';
import './levels.css';

export type ShortLevel = 'condensed' | 'gist';
export const LEVELS = [
  { key: 'full', name: 'Full text', busy: '' },
  { key: 'condensed', name: 'Condensed', busy: 'Condensing' },
  { key: 'gist', name: 'Gist', busy: 'Writing the gist' },
] as const;

export interface LevelEntry { blockId: string; text: string }
/** Where a section starts, its title, and how deep it sits in the outline (1 = a main part). */
export interface Section { blockId: string; title: string; depth: 1 | 2 | 3; /** back matter: ends the section before it, gets no paragraph */ skip?: true }
export interface Level {
  doc: ReaderDocument;
  words: Word[];
  /** A word of this level -> the matching word of the full text. */
  toFull(word: number): number;
  /** A word of the full text -> the matching word of this level. */
  fromFull(word: number): number;
}

const plain = (b: TextBlock) => b.inlines.map((i) => i.text).join('').replace(/\s+/g, ' ').trim();

export function fullLevel(doc: ReaderDocument, words: Word[]): Level {
  return { doc, words, toFull: (w) => w, fromFull: (w) => w };
}

/** A stretch this short between an entry and its first sub-point is a lead-in, not a section. */
const LEAD_IN_WORDS = 60;

/**
 * The sections a level is written from. The condensed level takes every outline entry; the gist only the main
 * parts. Whatever comes before the first of them is a section of its own, and an article without an outline is one
 * section. A short lead-in between an entry and its first sub-point is written together with that sub-point, under
 * the entry's title. Back matter (notes, acknowledgements) is marked to be left out.
 */
export function sectionsFor(doc: ReaderDocument, outline: { blockId: string; level: 1 | 2 | 3; title: string; back?: true }[], level: ShortLevel): Section[] {
  const index = new Map(doc.blocks.map((b, i) => [b.id, i] as const));
  let picked = outline.filter((e) => index.has(e.blockId));
  if (level === 'gist' && picked.some((e) => e.level === 1)) picked = picked.filter((e) => e.level === 1);
  const count = (lo: number, hi: number) => doc.blocks.slice(lo, hi).reduce((n, b) => n + (isTextBlock(b) ? plain(b).split(/\s+/).filter(Boolean).length : 0), 0);
  const out: Section[] = [];
  let parent: (typeof picked)[number] | undefined;
  for (const e of picked) {
    if (parent && !e.back && e.level > parent.level && count(index.get(parent.blockId)!, index.get(e.blockId)!) < LEAD_IN_WORDS) { parent = undefined; continue; }
    out.push(e.back ? { blockId: e.blockId, title: e.title, depth: 1, skip: true } : { blockId: e.blockId, title: e.title, depth: e.level });
    parent = e.back ? undefined : e;
  }
  const first = doc.blocks.find((b) => isTextBlock(b) && plain(b));
  if (first && (!out.length || index.get(first.id)! < index.get(out[0].blockId)!)) out.unshift({ blockId: first.id, title: '', depth: 1 });
  return out;
}

/** Ask the server for a shorter level: one paragraph per section. onProgress gets 0..1. */
export async function fetchLevel(doc: ReaderDocument, level: ShortLevel, sections: Section[], onProgress: (f: number) => void, signal?: AbortSignal): Promise<LevelEntry[]> {
  const items = doc.blocks.filter(isTextBlock).map((b) => ({ id: b.id, kind: b.kind, level: b.level, text: plain(b) })).filter((it) => it.text);
  const expected = Math.max(1, sections.filter((s) => !s.skip).length);
  const r = await fetch('/api/condense', { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: doc.title, lang: doc.lang, level, items, sections: sections.map((s) => ({ blockId: s.blockId, title: s.title, skip: s.skip })) }) });
  if (!r.ok || !r.body) throw new Error((await r.json().catch(() => null))?.error?.message || `Could not shorten this article (${r.status}).`);
  const reader = r.body.getReader(), dec = new TextDecoder();
  const entries: LevelEntry[] = [];
  let buf = '', done = false;
  const take = (line: string) => {
    if (!line.trim()) return;
    const o = JSON.parse(line);
    if (o.error) throw new Error(o.error);
    if (o.done) done = true;
    if (o.blockId && o.text) { entries.push(o as LevelEntry); onProgress(Math.min(0.99, entries.length / expected)); }
  };
  for (;;) {
    const { done: end, value } = await reader.read();
    if (end) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) { take(buf.slice(0, i)); buf = buf.slice(i + 1); }
  }
  take(buf);
  if (!done || !entries.length) throw new Error('The shorter version did not arrive in full.');
  return entries;
}

/**
 * Build the document for a shorter level: for each section its title as a heading, then its paragraph (the
 * condensed level also keeps the section's pictures, code and tables). Returns it with the two-way mapping between
 * its words and the full text's.
 */
export function buildLevel(full: ReaderDocument, fullWords: Word[], level: ShortLevel, sections: Section[], entries: LevelEntry[]): Level {
  const index = new Map(full.blocks.map((b, i) => [b.id, i] as const));
  const text = new Map(entries.map((e) => [e.blockId, e.text] as const));
  const order = sections.filter((s) => index.has(s.blockId)).sort((a, b) => index.get(a.blockId)! - index.get(b.blockId)!);

  const blocks: Block[] = [];
  const anchor = new Map<string, number>(); // level block id -> index of the full block its section starts at
  order.forEach((s, k) => {
    const t = text.get(s.blockId);
    if (!t) return; // nothing was written for this section (a sign-off, notes)
    const lo = index.get(s.blockId)!, hi = k + 1 < order.length ? index.get(order[k + 1].blockId)! : full.blocks.length;
    const id = `${level[0]}-${s.blockId}`;
    if (s.title) { blocks.push({ id: `${id}-h`, kind: 'heading', level: Math.min(4, s.depth + 1), inlines: [{ text: s.title }] }); anchor.set(`${id}-h`, lo); }
    blocks.push({ id, kind: 'paragraph', inlines: [{ text: t }] });
    anchor.set(id, lo);
    if (level === 'condensed') for (let i = lo; i < hi; i++) { const b = full.blocks[i]; if (!isTextBlock(b) && b.kind !== 'rule') blocks.push(b); }
  });
  const doc: ReaderDocument = { ...full, blocks };
  const words = tokenize(doc);

  // Segments: a run of this level's words, and the run of the full text it stands for (up to the next segment).
  const firstFull = new Map<number, number>();
  for (const w of fullWords) if (!firstFull.has(w.blockIndex)) firstFull.set(w.blockIndex, w.index);
  const seg: { l: number; n: number; f: number; fEnd: number }[] = [];
  for (const w of words) {
    const last = seg[seg.length - 1];
    if (last && w.index < last.l + last.n) continue;
    const at = anchor.get(w.blockId);
    if (at == null) continue;
    let f = firstFull.get(at);
    if (f == null) continue;
    if (last && f <= last.f) f = last.f + 1;
    let n = 1;
    while (words[w.index + n] && words[w.index + n].blockId === w.blockId) n++;
    seg.push({ l: w.index, n, f, fEnd: fullWords.length });
  }
  for (let k = 0; k + 1 < seg.length; k++) seg[k].fEnd = seg[k + 1].f;
  const clamp = (v: number, max: number) => Math.min(Math.max(0, max), Math.max(0, v));

  return {
    doc, words,
    toFull(word) {
      let k = 0;
      while (k + 1 < seg.length && seg[k + 1].l <= word) k++;
      const s = seg[k];
      if (!s) return 0;
      return clamp(s.f + Math.floor((clamp(word - s.l, s.n - 1) / s.n) * (s.fEnd - s.f)), fullWords.length - 1);
    },
    fromFull(word) {
      let k = 0;
      while (k + 1 < seg.length && seg[k + 1].f <= word) k++;
      const s = seg[k];
      if (!s) return 0;
      const span = Math.max(1, s.fEnd - s.f);
      return clamp(s.l + Math.floor((clamp(word - s.f, span - 1) / span) * s.n), words.length - 1);
    },
  };
}

/** The pill that says which level is showing. It lives inside the reader's root so it takes the article's colours. */
export function createLevelIndicator() {
  const el = document.createElement('div');
  el.className = 'lv';
  el.setAttribute('role', 'status');
  const dots = document.createElement('span');
  dots.className = 'lv-dots';
  for (let i = 0; i < LEVELS.length; i++) dots.appendChild(document.createElement('i'));
  const label = document.createElement('span');
  el.append(dots, label);
  let timer = 0;

  return {
    el,
    /**
     * level: the one showing. target + progress: one being fetched (progress 0..1, or null when unknown).
     * The pill stays up while something is being fetched and while a shorter level is showing (it is not the
     * author's wording, and the page should say so); on the full text it shows for a moment and goes.
     */
    set(level: number, opts: { target?: number; progress?: number | null; error?: string } = {}): void {
      clearTimeout(timer);
      const busy = opts.target != null && opts.target !== level;
      const at = busy ? opts.target! : level;
      [...dots.children].forEach((d, i) => d.classList.toggle('is-at', i === at));
      el.classList.toggle('is-busy', busy);
      el.classList.toggle('is-error', !!opts.error);
      label.textContent = opts.error ? opts.error
        : busy ? `${LEVELS[at].busy}…${opts.progress ? ` ${Math.round(opts.progress * 100)}%` : ''}`
          : level === 0 ? LEVELS[0].name : `${LEVELS[level].name} · written by Claude`;
      el.classList.add('is-on');
      if (opts.error || (!busy && level === 0)) timer = window.setTimeout(() => el.classList.remove('is-on'), opts.error ? 4000 : 1400);
    },
  };
}
