/**
 * Levels: the same article at several lengths, switched by a sideways swipe. Level 0 is the full text. Level 1 is
 * written by Claude from the full text, one paragraph for every entry of the outline (POST /api/condense). Each
 * level after that is written from the one before it (POST /api/shorten), merging its sections, until Claude says
 * there is nothing shorter worth having — so how many levels an article has is found out by going down them.
 * Every paragraph knows which block of the full text its section starts at, so a place in one level can be found in
 * another.
 */
import { isTextBlock, tokenize, type Block, type ReaderDocument, type TextBlock, type Word } from '../../../shared/contracts.ts';
import './levels.css';

export interface LevelEntry { blockId: string; text: string; title?: string }
/** Where a section starts, its title, and how deep it sits in the outline (1 = a main part). */
export interface Section { blockId: string; title: string; depth: 1 | 2 | 3; /** back matter: ends the section before it, gets no paragraph */ skip?: true }
export interface Level {
  doc: ReaderDocument;
  words: Word[];
  /** This level's sections in order, as written: what the next level down is made from. */
  parts: { blockId: string; title: string; text: string }[];
  /** Back matter the levels leave out: carried along so each level's last section ends where the article does. */
  back: Section[];
  /** A word of this level -> the matching word of the full text. */
  toFull(word: number): number;
  /** A word of the full text -> the matching word of this level. */
  fromFull(word: number): number;
}

const plain = (b: TextBlock) => b.inlines.map((i) => i.text).join('').replace(/\s+/g, ' ').trim();

export function fullLevel(doc: ReaderDocument, words: Word[]): Level {
  return { doc, words, parts: [], back: [], toFull: (w) => w, fromFull: (w) => w };
}

/** A stretch this short between one entry and the next is a lead-in, not a section. */
const LEAD_IN_WORDS = 60;

/**
 * The sections the first shorter level is written from: every outline entry. Whatever comes before the first of
 * them is a section of its own, and an article without an outline is one section. An entry with only a
 * sentence or two before the next one is written together with it. Back matter (notes, acknowledgements) is marked to be left out.
 */
export function sectionsFor(doc: ReaderDocument, outline: { blockId: string; level: 1 | 2 | 3; title: string; back?: true }[]): Section[] {
  const index = new Map(doc.blocks.map((b, i) => [b.id, i] as const));
  const picked = outline.filter((e) => index.has(e.blockId));
  const count = (lo: number, hi: number) => doc.blocks.slice(lo, hi).reduce((n, b) => n + (isTextBlock(b) ? plain(b).split(/\s+/).filter(Boolean).length : 0), 0);
  const out: Section[] = [];
  let prev: (typeof picked)[number] | undefined; // the entry before, if it may still turn out to be a lead-in
  for (const e of picked) {
    if (prev && !e.back && count(index.get(prev.blockId)!, index.get(e.blockId)!) < LEAD_IN_WORDS) {
      // The stretch before this entry is only a sentence or two: write the two together. Under a main part's title
      // when this is its first sub-point, otherwise under this entry's, which names the bulk of it.
      if (e.level <= prev.level) out[out.length - 1] = { blockId: prev.blockId, title: e.title, depth: e.level };
      prev = undefined;
      continue;
    }
    out.push(e.back ? { blockId: e.blockId, title: e.title, depth: 1, skip: true } : { blockId: e.blockId, title: e.title, depth: e.level });
    prev = e.back ? undefined : e;
  }
  const first = doc.blocks.find((b) => isTextBlock(b) && plain(b));
  if (first && (!out.length || index.get(first.id)! < index.get(out[0].blockId)!)) out.unshift({ blockId: first.id, title: '', depth: 1 });
  return out;
}

async function ndjson(path: string, body: unknown, onEntry: (n: number) => void, signal?: AbortSignal): Promise<LevelEntry[] | null> {
  const r = await fetch(path, { method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok || !r.body) throw new Error((await r.json().catch(() => null))?.error?.message || `Could not shorten this article (${r.status}).`);
  const reader = r.body.getReader(), dec = new TextDecoder();
  const entries: LevelEntry[] = [];
  let buf = '', done = false, end = false;
  const take = (line: string) => {
    if (!line.trim()) return;
    const o = JSON.parse(line);
    if (o.error) throw new Error(typeof o.error === 'string' ? o.error : o.error.message);
    if (o.done) done = true;
    if (o.end) end = true;
    if (o.blockId && o.text) { entries.push(o as LevelEntry); onEntry(entries.length); }
  };
  for (;;) {
    const { done: fin, value } = await reader.read();
    if (fin) break;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) { take(buf.slice(0, i)); buf = buf.slice(i + 1); }
  }
  take(buf);
  if (end) return null;
  if (!done || !entries.length) throw new Error('The shorter version did not arrive in full.');
  return entries;
}

/** The first shorter level, from the full text: one paragraph per section. onProgress gets 0..1. */
export async function fetchLevel(doc: ReaderDocument, sections: Section[], onProgress: (f: number) => void, signal?: AbortSignal): Promise<LevelEntry[]> {
  const items = doc.blocks.filter(isTextBlock).map((b) => ({ id: b.id, kind: b.kind, level: b.level, text: plain(b) })).filter((it) => it.text);
  const expected = Math.max(1, sections.filter((s) => !s.skip).length);
  const got = await ndjson('/api/condense', { title: doc.title, lang: doc.lang, items, sections: sections.map((s) => ({ blockId: s.blockId, title: s.title, skip: s.skip })) }, (n) => onProgress(Math.min(0.99, n / expected)), signal);
  if (!got) throw new Error('The shorter version did not arrive in full.');
  return got;
}

/** The next level down from `from`, or null when Claude judges there is nothing shorter worth having. */
export function fetchShorter(doc: ReaderDocument, from: Level, signal?: AbortSignal): Promise<LevelEntry[] | null> {
  return ndjson('/api/shorten', { title: doc.title, lang: doc.lang, sections: from.parts }, () => {}, signal);
}

/**
 * Build the document for a shorter level: for each section its title as a heading, then its paragraph (with
 * `media`, also the section's pictures, code and tables). `prefix` keeps its block ids apart from other levels'.
 * Returns it with the two-way mapping between its words and the full text's.
 */
export function buildLevel(full: ReaderDocument, fullWords: Word[], prefix: string, sections: Section[], entries: LevelEntry[], media = false): Level {
  const index = new Map(full.blocks.map((b, i) => [b.id, i] as const));
  const text = new Map(entries.map((e) => [e.blockId, e.text] as const));
  const order = sections.filter((s) => index.has(s.blockId)).sort((a, b) => index.get(a.blockId)! - index.get(b.blockId)!);

  const blocks: Block[] = [];
  const parts: Level['parts'] = [];
  const anchor = new Map<string, number>(); // level block id -> index of the full block its section starts at
  order.forEach((s, k) => {
    const t = text.get(s.blockId);
    if (!t) return; // nothing was written for this section (a sign-off, notes)
    const lo = index.get(s.blockId)!, hi = k + 1 < order.length ? index.get(order[k + 1].blockId)! : full.blocks.length;
    const id = `${prefix}-${s.blockId}`;
    parts.push({ blockId: s.blockId, title: s.title, text: t });
    if (s.title) { blocks.push({ id: `${id}-h`, kind: 'heading', level: Math.min(4, s.depth + 1), inlines: [{ text: s.title }] }); anchor.set(`${id}-h`, lo); }
    blocks.push({ id, kind: 'paragraph', inlines: [{ text: t }] });
    anchor.set(id, lo);
    if (media) for (let i = lo; i < hi; i++) { const b = full.blocks[i]; if (!isTextBlock(b) && b.kind !== 'rule') blocks.push(b); }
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
    doc, words, parts, back: sections.filter((x) => x.skip),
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
  const label = document.createElement('span');
  el.append(dots, label);
  let timer = 0;

  return {
    el,
    /**
     * level: the one showing. count: how many levels are known. more: there may be shorter ones not written yet.
     * share: this level's length as a fraction of the full text. target: a level being written.
     * The pill stays up while something is being written; otherwise it shows for a moment and goes (the outline
     * card says which level is showing, and that the shorter ones are not the author's wording).
     * quiet: news the reader did not ask for (a length written ahead of time) — it does not bring the pill up.
     */
    set(level: number, opts: { count: number; more: boolean; share?: number; target?: number; progress?: number | null; error?: string; note?: string; quiet?: boolean }): void {
      if (opts.quiet && !el.classList.contains('is-on')) return; // nothing the reader asked for: stay out of sight
      clearTimeout(timer);
      const busy = opts.target != null && opts.target !== level;
      const at = busy ? opts.target! : level;
      const n = Math.max(opts.count, at + 1) + (opts.more && !busy ? 1 : 0);
      while (dots.children.length < n) dots.appendChild(document.createElement('i'));
      while (dots.children.length > n) dots.lastChild!.remove();
      [...dots.children].forEach((d, i) => { d.classList.toggle('is-at', i === at); d.classList.toggle('is-maybe', opts.more && !busy && i === n - 1); });
      el.classList.toggle('is-busy', busy);
      el.classList.toggle('is-error', !!opts.error);
      const pct = opts.share != null ? `${Math.max(1, Math.round(opts.share * 100))}% of the full text` : 'Shorter';
      label.textContent = opts.error ? opts.error
        : busy ? `Shortening…${opts.progress ? ` ${Math.round(opts.progress * 100)}%` : ''}`
          : level === 0 ? 'Full text'
            : `${pct}${opts.note ? ` · ${opts.note}` : ''} · written by Claude`;
      el.classList.add('is-on');
      if (opts.error || !busy) timer = window.setTimeout(() => el.classList.remove('is-on'), opts.error ? 4000 : level === 0 ? 1400 : 2600);
    },
  };
}
