/**
 * DOM -> Block[] conversion (see shared/contracts.ts) plus the Readability wrapper.
 * Runs on linkedom nodes; nodes are typed `any` because linkedom's DOM types and lib.dom disagree.
 */
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import type { Block, EmbedBlock, ImageBlock, Inline, Mark, TextBlock } from '../../shared/contracts.ts';

type El = any;
type DistributiveOmit<T, K extends keyof any> = T extends unknown ? Omit<T, K> : never;
type Draft = DistributiveOmit<Block, 'id'> & { /** image only: URL without query, for de-duplication */ path?: string };

export interface ConvertOptions {
  /** Base for resolving relative URLs (final page URL, or <base href>). */
  baseUrl: string;
  /** Rewrites an absolute image/media URL so it goes through /api/asset. Default: identity. */
  asset?: (absoluteUrl: string) => string;
  /** Rewrites an absolute link / iframe URL (archived pages: back to the original address). Default: identity. */
  link?: (absoluteUrl: string) => string;
}

/** Builds the /api/asset rewriter for a page. PUBLIC_BASE_URL (optional) makes the URLs absolute. */
export function assetRewriter(pageUrl: string): (abs: string) => string {
  const prefix = (process.env.PUBLIC_BASE_URL ?? '').replace(/\/$/, '');
  let ref = '';
  try {
    ref = `&ref=${encodeURIComponent(new URL(pageUrl).origin)}`;
  } catch {}
  return (abs) => (/^https?:/i.test(abs) ? `${prefix}/api/asset?url=${encodeURIComponent(abs)}${ref}` : abs);
}

/* ───────────────────────── helpers ───────────────────────── */

const MARK_TAGS: Record<string, Mark> = {
  em: 'em', i: 'em', cite: 'em', dfn: 'em', var: 'em',
  strong: 'strong', b: 'strong',
  code: 'code', kbd: 'code', samp: 'code', tt: 'code',
  sup: 'sup', sub: 'sub',
};
const MARK_ORDER: Mark[] = ['em', 'strong', 'code', 'sup', 'sub'];

const SKIP_TAGS = new Set([
  'script', 'style', 'template', 'noscript', 'svg', 'math', 'head', 'title', 'link', 'meta',
  'form', 'button', 'input', 'select', 'textarea', 'label', 'nav', 'object', 'embed', 'canvas',
  'dialog', 'map', 'area', 'source', 'track', 'param',
]);

const BLOCK_CONTAINERS = new Set([
  'div', 'section', 'article', 'main', 'header', 'footer', 'aside', 'address', 'center',
  'dl', 'dt', 'dd', 'details', 'summary', 'figcaption', 'fieldset', 'hgroup', 'body', 'html',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'li',
]);

const AD_IFRAME =
  /doubleclick\.net|googlesyndication|googletagmanager|google-analytics|amazon-adsystem|adservice\.|adnxs\.|taboola|outbrain|facebook\.com\/(plugins|tr)|disqus\.com|recaptcha|\/ads?\//i;

const PLACEHOLDER_SRC = /(placeholder|blank|spacer|transparent|1x1|pixel|loading|lazy|grey|gray)[\w.-]*\.(gif|png|svg|jpe?g|webp)/i;

const LAZY_SRC_ATTRS = ['data-src', 'data-lazy-src', 'data-original', 'data-orig-src', 'data-hi-res-src', 'data-full-src', 'data-url', 'data-lazy'];
const LAZY_SRCSET_ATTRS = ['data-srcset', 'data-lazy-srcset', 'data-src-set'];

function tagOf(node: El): string {
  return (node.localName ?? node.tagName ?? '').toLowerCase();
}

function attr(el: El, name: string): string {
  return (el.getAttribute?.(name) ?? '').trim();
}

function intAttr(el: El, name: string): number | undefined {
  const m = /^(\d+)(?:\.\d+)?(?:px)?$/.exec(attr(el, name));
  if (!m) return undefined;
  const n = parseInt(m[1], 10);
  return n > 0 ? n : undefined;
}

export function resolveUrl(raw: string, base: string, schemes = /^https?:$/): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw.trim(), base);
    return schemes.test(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}

function isHidden(el: El): boolean {
  if (el.hasAttribute?.('hidden')) return true;
  const style = attr(el, 'style');
  return !!style && /display\s*:\s*none|visibility\s*:\s*hidden/i.test(style);
}

/** Site chrome that survives Readability but must not be read aloud. */
function isJunk(el: El, tag: string): boolean {
  const cls = attr(el, 'class');
  if (!cls) return false;
  if (tag === 'sup' && /\b(reference|footnote-ref|noprint)\b/.test(cls)) return true; // [1] citation markers
  return /\b(mw-editsection|mw-jump-link|sr-only|visually-hidden|screen-reader-text)\b/.test(cls);
}

interface SrcsetCandidate { url: string; w?: number; x?: number; desc: string }

export function parseSrcset(value: string): SrcsetCandidate[] {
  // Per the HTML spec: a URL runs to the next whitespace; a descriptor runs to the next comma.
  const out: SrcsetCandidate[] = [];
  let i = 0;
  const n = value.length;
  while (i < n) {
    while (i < n && /[\s,]/.test(value[i])) i++;
    if (i >= n) break;
    let j = i;
    while (j < n && !/\s/.test(value[j])) j++;
    let url = value.slice(i, j);
    let desc = '';
    if (url.endsWith(',')) url = url.replace(/,+$/, '');
    else {
      let k = j;
      while (k < n && value[k] !== ',') k++;
      desc = value.slice(j, k).trim();
      j = k;
    }
    i = j;
    if (!url) continue;
    const c: SrcsetCandidate = { url, desc };
    const m = /^(\d+(?:\.\d+)?)([wx])$/.exec(desc);
    if (m?.[2] === 'w') c.w = Number(m[1]);
    if (m?.[2] === 'x') c.x = Number(m[1]);
    out.push(c);
  }
  return out;
}

function bestCandidate(cands: SrcsetCandidate[]): string | undefined {
  if (!cands.length) return undefined;
  const byW = cands.filter((c) => c.w).sort((a, b) => a.w! - b.w!);
  if (byW.length) return (byW.filter((c) => c.w! <= 1600).pop() ?? byW[0]).url;
  const byX = cands.filter((c) => c.x).sort((a, b) => a.x! - b.x!);
  if (byX.length) return (byX.filter((c) => c.x! <= 2).pop() ?? byX[0]).url;
  return cands[0].url;
}

/** Works out the real src/srcset of an <img>, seeing through lazy-loading placeholders. */
export function imageSources(img: El, picture?: El): { src?: string; srcset?: string } {
  let src = attr(img, 'src');
  let srcset = attr(img, 'srcset');
  for (const a of LAZY_SRCSET_ATTRS) {
    const v = attr(img, a);
    if (v) { srcset = v; break; }
  }
  if (picture && !srcset) {
    const sources: El[] = Array.from(picture.querySelectorAll('source'));
    const has = (s: El) => attr(s, 'data-srcset') || attr(s, 'srcset');
    const pick = sources.find((s) => !attr(s, 'media') && has(s)) ?? sources.find(has);
    if (pick) srcset = has(pick);
  }
  let lazy = '';
  for (const a of LAZY_SRC_ATTRS) {
    const v = attr(img, a);
    if (v && !/^[{[]/.test(v)) { lazy = v; break; }
  }
  const inlineData = src.startsWith('data:');
  const empty = !src || src.startsWith('about:') || (inlineData && src.length < 2000);
  if (lazy) src = lazy; // the lazy attribute is the real image
  else if ((empty || PLACEHOLDER_SRC.test(src)) && srcset) src = bestCandidate(parseSrcset(srcset)) ?? '';
  else if (empty) src = '';
  return { src: src || undefined, srcset: srcset || undefined };
}

function sameFormat(a: Inline, marks: Mark[], href?: string): boolean {
  const am = a.marks ?? [];
  return a.href === href && am.length === marks.length && am.every((m, i) => m === marks[i]);
}

const WS = /[ \t\r\n\f]+/g;
const hasText = (s: string) => /[^\s​‌‍﻿ ]/.test(s);

function normalizeInlines(input: Inline[]): Inline[] {
  const out = input.map((i) => ({ ...i }));
  while (out.length && !hasText(out[0].text)) out.shift();
  while (out.length && !hasText(out[out.length - 1].text)) out.pop();
  if (!out.length) return out;
  out[0].text = out[0].text.replace(/^\s+/, '');
  out[out.length - 1].text = out[out.length - 1].text.replace(/\s+$/, '');
  return out.filter((i) => i.text.length > 0);
}

/** A whole paragraph in bold with no sentence in it ("Notes", "Related:") is a heading the author drew by hand. */
function isBoldLabel(inlines: Inline[]): boolean {
  if (!inlines.every((i) => i.marks?.length === 1 && i.marks[0] === 'strong')) return false;
  const text = inlines.map((i) => i.text).join('').trim();
  return text.length <= 60 && text.split(/\s+/).length <= 8 && !/[.!?,;…]$|\n/.test(text);
}

function safeDecode(s: string): string {
  try { return decodeURIComponent(s); } catch { return s; }
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/* ───────────────────────── converter ───────────────────────── */

class Converter {
  drafts: Draft[] = [];
  private cur: Inline[] = [];
  private textKind: 'paragraph' | 'quote' = 'paragraph';
  private pendingLi: { ordered: boolean; position: number; depth: number } | null = null;
  private listDepth = -1;
  /** Named places in the page (id / <a name>) and the draft each one falls in. */
  private anchors = new Map<string, number>();
  private base: string;
  private asset: (abs: string) => string;
  private link: (abs: string) => string;

  constructor(opts: ConvertOptions) {
    this.base = opts.baseUrl;
    this.asset = opts.asset ?? ((u) => u);
    const link = opts.link;
    this.link = link ? (u) => (/^https?:/i.test(u) ? link(u) : u) : (u) => u;
  }

  /** Hang each named place on its block; a "#name" link with no such place goes back to the original page. */
  finish(): void {
    this.flush();
    for (const [name, at] of this.anchors) {
      const d = this.drafts[Math.min(at, this.drafts.length - 1)] as (Draft & { anchors?: string[] }) | undefined;
      if (d) (d.anchors ??= []).push(name);
    }
    const page = this.base.split('#')[0];
    for (const d of this.drafts) {
      if (!('inlines' in d)) continue;
      for (const i of d.inlines) {
        if (i.href?.startsWith('#') && !this.anchors.has(i.href.slice(1))) i.href = this.link(`${page}#${encodeURIComponent(i.href.slice(1))}`);
      }
    }
  }

  /** All inline content under `el`, flattened (used for captions). */
  inlinesOf(el: El): Inline[] {
    const sub = new Converter({ baseUrl: this.base, asset: this.asset, link: this.link });
    sub.children(el, [], undefined);
    sub.flush();
    const out: Inline[] = [];
    for (const d of sub.drafts) {
      if (!('inlines' in d)) continue;
      if (out.length) out.push({ text: ' ' });
      out.push(...d.inlines);
    }
    return out;
  }

  flush(heading?: number): void {
    const inlines = normalizeInlines(this.cur);
    this.cur = [];
    if (!inlines.length) return;
    if (heading) {
      this.drafts.push({ kind: 'heading', level: heading, inlines });
    } else if (this.pendingLi) {
      this.drafts.push({ kind: 'listItem', ...this.pendingLi, inlines });
      this.pendingLi = null;
    } else if (this.textKind === 'paragraph' && isBoldLabel(inlines)) {
      this.drafts.push({ kind: 'heading', level: 3, inlines: inlines.map(({ text, href }) => (href ? { text, href } : { text })) });
    } else {
      this.drafts.push({ kind: this.textKind, inlines });
    }
  }

  private text(raw: string, marks: Mark[], href?: string): void {
    let t = raw.replace(WS, ' ');
    const last = this.cur[this.cur.length - 1];
    if (!last || / $|\n$/.test(last.text)) t = t.replace(/^ /, '');
    if (!t) return;
    if (last && sameFormat(last, marks, href) && !last.text.endsWith('\n')) last.text += t;
    else {
      const inl: Inline = { text: t };
      if (marks.length) inl.marks = marks;
      if (href) inl.href = href;
      this.cur.push(inl);
    }
  }

  private lineBreak(): void {
    const last = this.cur[this.cur.length - 1];
    if (!last) return;
    if (last.text.endsWith('\n')) this.flush(); // <br><br> = paragraph break
    else this.cur.push({ text: '\n' });
  }

  children(el: El, marks: Mark[], href: string | undefined): void {
    for (const child of Array.from(el.childNodes ?? []) as El[]) this.visit(child, marks, href);
  }

  /** A new line inside the block being written, unless it is already at the start of one. */
  private ownLine(): void {
    const last = this.cur[this.cur.length - 1];
    if (last && !last.text.endsWith('\n')) this.cur.push({ text: '\n' });
  }

  visit(node: El, marks: Mark[], href: string | undefined): void {
    // An inline element the page's own styles put on a line of its own (a subtitle in an <em> inside a heading):
    // the words on either side of it are not one run.
    const apart = node.nodeType === 1 && !!node.hasAttribute?.(OWN_LINE_ATTR);
    if (apart) this.ownLine();
    this.visitNode(node, marks, href);
    if (apart) this.ownLine();
  }

  private visitNode(node: El, marks: Mark[], href: string | undefined): void {
    if (node.nodeType === 3) return this.text(node.textContent ?? '', marks, href);
    if (node.nodeType !== 1) return;
    const tag = tagOf(node);
    if (SKIP_TAGS.has(tag) || isHidden(node) || isJunk(node, tag)) return;
    const name = attr(node, 'id') || (tag === 'a' ? attr(node, 'name') : '');
    if (name && !this.anchors.has(name)) {
      // Inline: inside the paragraph being written. Anything else starts the next block.
      const inline = tag in MARK_TAGS || tag === 'a' || tag === 'span';
      this.anchors.set(name, this.drafts.length + (!inline && this.cur.some((i) => hasText(i.text)) ? 1 : 0));
    }

    if (/^h[1-6]$/.test(tag)) {
      this.flush();
      this.children(node, marks, href);
      this.flush(Number(tag[1]));
      return;
    }
    const mark = MARK_TAGS[tag];
    if (mark) {
      const next = marks.includes(mark) ? marks : MARK_ORDER.filter((m) => m === mark || marks.includes(m));
      return this.children(node, next, href);
    }
    switch (tag) {
      case 'br':
        return this.lineBreak();
      case 'wbr':
        return;
      case 'hr':
        this.flush();
        this.drafts.push({ kind: 'rule' });
        return;
      case 'p':
        this.flush();
        this.children(node, marks, href);
        this.flush();
        return;
      case 'blockquote': {
        this.flush();
        const prev = this.textKind;
        this.textKind = 'quote';
        this.children(node, marks, href);
        this.flush();
        this.textKind = prev;
        return;
      }
      case 'ul':
      case 'ol':
      case 'menu':
        return this.list(node, tag === 'ol', marks, href);
      case 'pre':
        return this.code(node);
      case 'table':
        return this.table(node, marks, href);
      case 'figure':
        return this.figure(node, 'figcaption', marks, href);
      case 'img':
        return this.image(node, undefined);
      case 'picture':
        return this.image(node.querySelector('img') ?? node, node);
      case 'iframe':
      case 'video':
      case 'audio':
        return this.embed(node, tag);
      case 'a': {
        const r = resolveUrl(attr(node, 'href'), this.base, /^(https?|mailto):$/);
        const hash = r ? r.indexOf('#') : -1;
        // A link to another place on this page stays in the reader (settled in finish()).
        if (r && hash >= 0 && hash < r.length - 1 && r.slice(0, hash) === this.base.split('#')[0]) {
          return this.children(node, marks, `#${safeDecode(r.slice(hash + 1))}`);
        }
        return this.children(node, marks, r ? this.link(r) : href);
      }
    }
    if (tag === 'div' && /\bwp-caption\b/.test(attr(node, 'class'))) {
      return this.figure(node, '.wp-caption-text', marks, href);
    }
    if (BLOCK_CONTAINERS.has(tag)) {
      this.flush();
      this.children(node, marks, href);
      this.flush();
      return;
    }
    this.children(node, marks, href); // span, font, time, abbr, mark, u, s, small, q, …
  }

  private list(el: El, ordered: boolean, marks: Mark[], href: string | undefined): void {
    this.flush();
    this.pendingLi = null;
    const depth = ++this.listDepth;
    let position = ordered ? parseInt(attr(el, 'start'), 10) || 1 : 1;
    for (const child of Array.from(el.childNodes ?? []) as El[]) {
      if (child.nodeType !== 1) continue;
      if (tagOf(child) !== 'li') {
        this.visit(child, marks, href);
        continue;
      }
      const explicit = ordered ? parseInt(attr(child, 'value'), 10) : NaN;
      if (!Number.isNaN(explicit)) position = explicit;
      this.flush();
      const before = this.drafts.length;
      this.pendingLi = { ordered, position, depth };
      this.children(child, marks, href);
      this.flush();
      this.pendingLi = null;
      if (this.drafts.length > before) position++;
    }
    this.listDepth--;
    this.pendingLi = null;
  }

  private code(el: El): void {
    this.flush();
    const read = (n: El): string => {
      if (n.nodeType === 3) return n.textContent ?? '';
      if (n.nodeType !== 1) return '';
      const t = tagOf(n);
      if (t === 'br') return '\n';
      if (t === 'script' || t === 'style') return '';
      return (Array.from(n.childNodes ?? []) as El[]).map(read).join('');
    };
    const text = read(el).replace(/\r\n?/g, '\n').replace(/^\n+/, '').replace(/\s+$/, '');
    if (!text.trim()) return;
    const holders: El[] = [el, el.querySelector?.('code'), el.parentNode].filter(Boolean);
    let language: string | undefined;
    for (const h of holders) {
      const m = /(?:^|\s)(?:language|lang|highlight-source|brush:)[-\s]?([\w+#.-]+)/.exec(attr(h, 'class'));
      language = m?.[1] || attr(h, 'data-lang') || attr(h, 'data-language') || undefined;
      if (language) break;
    }
    const draft: Draft = { kind: 'code', text };
    if (language) draft.language = language.toLowerCase();
    this.drafts.push(draft);
  }

  private table(el: El, marks: Mark[], href: string | undefined): void {
    this.flush();
    const rows: El[] = Array.from(el.querySelectorAll('tr'));
    const cells: El[] = Array.from(el.querySelectorAll('td,th'));
    const maxCols = Math.max(0, ...rows.map((r) => r.querySelectorAll('td,th').length));
    const blocky = cells.some(
      (c) => c.querySelector('p,div,h1,h2,h3,h4,h5,h6,ul,ol,pre,blockquote,iframe,video,figure,table') || (c.textContent ?? '').length > 600,
    );
    const isData = rows.length >= 2 && maxCols >= 2 && !blocky;
    if (!isData) {
      // Layout table (or a single cell): its cells are just containers.
      this.children(el, marks, href);
      this.flush();
      return;
    }
    const html = this.sanitizeTable(el);
    if (html) this.drafts.push({ kind: 'table', html });
  }

  private sanitizeTable(root: El): string {
    const STRUCT = new Set(['table', 'caption', 'colgroup', 'col', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td']);
    const INLINE: Record<string, string> = {
      em: 'em', i: 'em', strong: 'strong', b: 'strong', code: 'code', sup: 'sup', sub: 'sub', br: 'br', a: 'a',
    };
    const ser = (n: El): string => {
      if (n.nodeType === 3) return escapeHtml((n.textContent ?? '').replace(WS, ' '));
      if (n.nodeType !== 1) return '';
      const t = tagOf(n);
      if (SKIP_TAGS.has(t) || isHidden(n) || isJunk(n, t)) return '';
      if (t === 'img') return escapeHtml(attr(n, 'alt'));
      const inner = () => (Array.from(n.childNodes ?? []) as El[]).map(ser).join('');
      if (STRUCT.has(t)) {
        let attrs = '';
        if (t === 'td' || t === 'th') {
          for (const a of ['colspan', 'rowspan']) {
            const v = attr(n, a);
            if (/^\d{1,3}$/.test(v) && v !== '1') attrs += ` ${a}="${v}"`;
          }
          const scope = attr(n, 'scope');
          if (t === 'th' && /^(row|col|rowgroup|colgroup)$/.test(scope)) attrs += ` scope="${scope}"`;
        }
        if (t === 'col') return '<col>';
        return `<${t}${attrs}>${inner()}</${t}>`;
      }
      const out = INLINE[t];
      if (out === 'br') return '<br>';
      if (out === 'a') {
        const r = resolveUrl(attr(n, 'href'), this.base, /^(https?|mailto):$/);
        const h = r && this.link(r);
        return h ? `<a href="${escapeHtml(h)}">${inner()}</a>` : inner();
      }
      if (out) return `<${out}>${inner()}</${out}>`;
      const body = inner();
      return /^(p|div|li)$/.test(t) && body ? `${body}<br>` : body;
    };
    const html = ser(root).replace(/(<br>)+(<\/t[dh]>)/g, '$2');
    return /<t[dh][^>]*>[^<]*[^\s<]/.test(html) || /<\/(a|em|strong|code)>/.test(html) ? html : '';
  }

  private figure(el: El, captionSel: string, marks: Mark[], href: string | undefined): void {
    this.flush();
    const start = this.drafts.length;
    const caption: El | null = el.querySelector(captionSel);
    for (const child of Array.from(el.childNodes ?? []) as El[]) {
      if (child === caption) continue;
      this.visit(child, marks, href);
    }
    this.flush();
    if (!caption) return;
    const inlines = this.inlinesOf(caption);
    if (!inlines.length) return;
    for (let i = this.drafts.length - 1; i >= start; i--) {
      const d = this.drafts[i];
      if (d.kind === 'image') {
        d.caption = inlines;
        return;
      }
    }
    for (let i = this.drafts.length - 1; i >= start; i--) {
      const d = this.drafts[i];
      if (d.kind === 'embed' && !d.title) {
        d.title = inlines.map((x) => x.text).join('').replace(/\s+/g, ' ').trim();
        return;
      }
    }
    this.drafts.push({ kind: this.textKind, inlines }); // caption of a code/table/quote figure
  }

  private image(img: El, picture: El | undefined): void {
    if (tagOf(img) !== 'img') {
      // <picture> without <img>: synthesize from its sources.
      const s = picture?.querySelector('source');
      const url = s && bestCandidate(parseSrcset(attr(s, 'srcset') || attr(s, 'data-srcset')));
      const abs = url && resolveUrl(url, this.base);
      if (abs) {
        this.flush();
        this.drafts.push({ kind: 'image', src: this.asset(abs), alt: '' });
      }
      return;
    }
    const cls = attr(img, 'class');
    const alt = attr(img, 'alt');
    const width = intAttr(img, 'width');
    const height = intAttr(img, 'height');
    if (/\b(emoji|wp-smiley)\b/.test(cls)) {
      if (alt) this.text(alt, [], undefined);
      return;
    }
    if (/math|latex|\btex\b/i.test(cls)) return; // inline formula images: unreadable alt text
    if ((width && width <= 3) || (height && height <= 3)) return; // tracking pixels
    if (width && height && width <= 40 && height <= 40) return; // icons
    const { src, srcset } = imageSources(img, picture);
    if (!src) return;
    const abs = src.startsWith('data:image/') ? src : resolveUrl(src, this.base);
    if (!abs) return;
    const block: DistributiveOmit<ImageBlock, 'id'> = { kind: 'image', src: this.asset(abs), alt };
    if (srcset) {
      const rewritten = parseSrcset(srcset)
        .map((c) => {
          const u = resolveUrl(c.url, this.base);
          return u ? `${this.asset(u)}${c.desc ? ` ${c.desc}` : ''}` : null;
        })
        .filter(Boolean);
      if (rewritten.length) block.srcset = rewritten.join(', ');
    }
    if (width) block.width = width;
    if (height) block.height = height;
    this.flush();
    // Responsive duplicates (same file, different crop/size query) appear back to back: keep the first.
    const prev = this.drafts[this.drafts.length - 1];
    if (prev?.kind === 'image' && prev.path === abs.split(/[?#]/)[0]) return;
    this.drafts.push(Object.assign(block, { path: abs.split(/[?#]/)[0] }));
  }

  private embed(el: El, tag: string): void {
    const block: Partial<EmbedBlock> & { kind: 'embed' } = { kind: 'embed' };
    if (tag === 'iframe') {
      const raw = attr(el, 'src') || attr(el, 'data-src') || attr(el, 'data-lazy-src');
      const res = resolveUrl(raw, this.base);
      const abs = res && this.link(res); // an archived embed frame cannot play: point at the original player
      if (!abs || AD_IFRAME.test(abs)) return;
      block.embedType = 'iframe';
      block.src = abs; // original URL; the view renders it sandboxed
    } else {
      const sources: El[] = Array.from(el.querySelectorAll('source'));
      const preferred = sources.find((s) => /mp4|mpeg|mp3|m4a/i.test(attr(s, 'type') + attr(s, 'src'))) ?? sources[0];
      const raw = attr(el, 'src') || attr(el, 'data-src') || (preferred ? attr(preferred, 'src') || attr(preferred, 'data-src') : '');
      const abs = resolveUrl(raw, this.base);
      if (!abs) return; // blob:/MSE players cannot be reproduced
      block.embedType = tag as 'video' | 'audio';
      block.src = this.asset(abs);
      const poster = resolveUrl(attr(el, 'poster') || attr(el, 'data-poster'), this.base);
      if (poster) block.poster = this.asset(poster);
    }
    const width = intAttr(el, 'width');
    const height = intAttr(el, 'height');
    if ((width && width <= 2) || (height && height <= 2)) return;
    const title = attr(el, 'title') || attr(el, 'aria-label');
    if (title) block.title = title;
    if (width) block.width = width;
    if (height) block.height = height;
    this.flush();
    this.drafts.push(block as DistributiveOmit<EmbedBlock, 'id'>);
  }
}

/** Convert a content DOM subtree into contract blocks with stable ids b0, b1, … */
export function convertToBlocks(root: El, opts: ConvertOptions): Block[] {
  const conv = new Converter(opts);
  conv.visit(root, [], undefined);
  conv.finish();
  const out: Draft[] = [];
  for (const d of conv.drafts) {
    const prev = out[out.length - 1];
    if (d.kind === 'rule' && (!prev || prev.kind === 'rule')) continue; // no leading / repeated rules
    out.push(d);
  }
  while (out.length && out[out.length - 1].kind === 'rule') out.pop();
  return out.map((d, i) => {
    const { path: _path, ...rest } = d as Draft & { path?: string };
    return { id: `b${i}`, ...rest } as Block;
  });
}

/** Convenience for tests / fixtures: convert an HTML fragment directly (no Readability). */
/**
 * Only a browser knows how a page's styles lay it out. Run in the page before its HTML is read, this marks the
 * inline elements (em, span, a…) that the styles display as a block, so the conversion keeps them on their own line.
 */
export const OWN_LINE_ATTR = 'data-reader-own-line';
export const MARK_OWN_LINES = `(() => {
  let n = 0;
  for (const el of document.querySelectorAll('span, em, i, b, strong, a, small, label, cite, q, u, s, mark, abbr, time, font')) {
    if (!el.textContent.trim() || !/^(block|flex|grid|list-item|table|flow-root)$/.test(getComputedStyle(el).display)) continue;
    el.setAttribute(${JSON.stringify(OWN_LINE_ATTR)}, '');
    n++;
  }
  return n;
})()`;

export function htmlToBlocks(html: string, opts: ConvertOptions): Block[] {
  const { document } = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  return convertToBlocks(document.body, opts);
}

/* ───────────────────────── Readability wrapper ───────────────────────── */

export interface ExtractedArticle {
  title: string;
  byline?: string;
  siteName?: string;
  publishedAt?: string;
  lang?: string;
  dir?: 'ltr' | 'rtl';
  /** <meta name="theme-color">, if any (static accent fallback). */
  themeColor?: string;
  blocks: Block[];
  /** Characters of readable text: the "is this article-like" signal. */
  textChars: number;
}

/** Fix up things Readability would otherwise lose: lazy images, noscript fallbacks, junk iframes. */
export function prepareDocument(document: El): void {
  // <noscript> image fallbacks: promote them over the JS placeholder they sit next to.
  for (const ns of Array.from(document.querySelectorAll('noscript')) as El[]) {
    let inner: El | null = ns.querySelector('img');
    if (!inner) {
      const raw = ns.textContent ?? '';
      if (!/<img\b/i.test(raw)) continue;
      inner = parseHTML(`<html><body>${raw}</body></html>`).document.querySelector('img');
      if (!inner) continue;
    }
    const real = document.createElement('img');
    for (const a of Array.from(inner.attributes ?? []) as El[]) real.setAttribute(a.name, a.value);
    const prev: El | null = ns.previousElementSibling;
    const placeholder: El | null = prev ? (tagOf(prev) === 'img' ? prev : prev.querySelector?.('img') ?? null) : null;
    const fake =
      placeholder &&
      (!imageSources(placeholder).src || PLACEHOLDER_SRC.test(attr(placeholder, 'src')) || /lazy/i.test(attr(placeholder, 'class')));
    if (placeholder && fake) placeholder.parentNode?.replaceChild(real, placeholder);
    else if (!placeholder) ns.parentNode?.insertBefore(real, ns);
    ns.remove();
  }
  for (const img of Array.from(document.querySelectorAll('img')) as El[]) {
    const { src, srcset } = imageSources(img);
    if (src) img.setAttribute('src', src);
    else img.removeAttribute('src');
    if (srcset) img.setAttribute('srcset', srcset);
  }
  for (const frame of Array.from(document.querySelectorAll('iframe')) as El[]) {
    const src = attr(frame, 'src') || attr(frame, 'data-src') || attr(frame, 'data-lazy-src');
    if (!src || AD_IFRAME.test(src) || /^(about|javascript|data|blob):/i.test(src)) {
      frame.remove();
    } else frame.setAttribute('src', src);
  }
  // Old inline markup Readability does not count as running text: it ends a <br><br> paragraph at the
  // first <font> (or at a link wrapping one), which strands "[1]" footnote marks as paragraphs of their own.
  for (const old of Array.from(document.querySelectorAll('font, big, nobr, u, s, strike, tt')) as El[]) {
    const now = document.createElement(tagOf(old) === 'tt' ? 'code' : 'span');
    while (old.firstChild) now.appendChild(old.firstChild);
    old.parentNode?.replaceChild(now, old);
  }
  // Wikipedia-style apparatus that reads terribly aloud.
  for (const el of Array.from(
    document.querySelectorAll('.mw-editsection, .navbox, .reflist, ol.references, .refbegin, .mw-jump-link, .ambox, .sistersitebox'),
  ) as El[]) el.remove();
}

function isoDate(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

const normTitle = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

export interface ExtractOptions {
  /** Replaces the default /api/asset rewriter (archived pages point assets at the archived copies). */
  asset?: (absoluteUrl: string) => string;
  /** Rewrites link, iframe and <base> URLs (archived pages: back to the original address). */
  link?: (absoluteUrl: string) => string;
  /** Runs on the parsed document before anything else (archived pages: remove the archive's own chrome). */
  prepare?: (document: El) => void;
  /** Address whose host names the page when it has no title (default: pageUrl). */
  hostUrl?: string;
}

export function extractArticle(html: string, pageUrl: string, opts: ExtractOptions = {}): ExtractedArticle | null {
  const { document } = parseHTML(html);
  if (!document?.documentElement) return null;
  opts.prepare?.(document);

  let baseUrl = pageUrl;
  const baseHref = document.querySelector('base[href]')?.getAttribute('href');
  if (baseHref) baseUrl = resolveUrl(baseHref, pageUrl) ?? pageUrl;
  if (opts.link && /^https?:/i.test(baseUrl)) baseUrl = opts.link(baseUrl);

  const meta = (sel: string) => document.querySelector(sel)?.getAttribute('content')?.trim() || undefined;
  const htmlLang = attr(document.documentElement, 'lang') || meta('meta[http-equiv="content-language" i]');
  const htmlDir = (attr(document.documentElement, 'dir') || attr(document.body ?? document.documentElement, 'dir')).toLowerCase();
  const themeColor = meta('meta[name="theme-color" i]');
  const published =
    meta('meta[property="article:published_time"]') ?? meta('meta[name="date"]') ?? meta('meta[itemprop="datePublished"]') ??
    document.querySelector('time[datetime]')?.getAttribute('datetime');
  const docTitle = (document.querySelector('title')?.textContent ?? '').trim();

  prepareDocument(document);

  let article: any;
  try {
    article = new Readability(document as any, {
      keepClasses: true, // needed for code language detection
      allowedVideoRegex: /./, // keep every iframe that survived prepareDocument(), not just YouTube/Vimeo
      serializer: (el: any) => el,
    } as any).parse();
  } catch {
    return null;
  }
  if (!article?.content) return null;

  let blocks = convertToBlocks(article.content, { baseUrl, asset: opts.asset ?? assetRewriter(pageUrl), link: opts.link });
  let title = (article.title || docTitle || '').trim();
  // "Headline | Site Name" -> "Headline"
  const site = article.siteName?.trim();
  if (site && title.length > site.length + 3 && title.toLowerCase().endsWith(site.toLowerCase())) {
    const head = title.slice(0, -site.length);
    if (/\s[|\-–—·:•]\s*$/.test(head)) title = head.replace(/\s[|\-–—·:•]\s*$/, '').trim();
  }

  // No declared site name: "Headline — overreacted" on overreacted.io. Drop a tail that is just the host's own name.
  const tail = /^(.{6,}?)\s[|\-–—·:•]\s+([^|–—·•]{2,40})$/.exec(title);
  if (tail) {
    const norm = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    let labels: string[] = [];
    try { labels = new URL(opts.hostUrl ?? pageUrl).hostname.split('.').filter((l) => l.length > 3 && l !== 'blog'); } catch { /* not a URL */ }
    if (labels.some((l) => norm(l) === norm(tail[2]))) title = tail[1].trim();
  }

  // The title is NOT repeated as a block.
  const t = normTitle(title);
  if (t) {
    const idx = blocks.slice(0, 3).findIndex(
      (b) => b.kind === 'heading' && normTitle(b.inlines.map((i) => i.text).join('')) === t,
    );
    // …nor as a leading banner image whose alt text is the title (old-school image headings).
    const first = blocks[0];
    const drop = idx >= 0 ? idx : first?.kind === 'image' && normTitle(first.alt) === t ? 0 : -1;
    if (drop >= 0) {
      blocks.splice(drop, 1);
      blocks = blocks.map((b, i) => ({ ...b, id: `b${i}` }));
    }
  }

  let textChars = 0;
  for (const b of blocks) if ('inlines' in b) for (const i of (b as TextBlock).inlines) textChars += i.text.length;

  const lang = (article.lang || htmlLang || '').trim();
  const dir = (article.dir || htmlDir || '').toLowerCase();
  let host = '';
  try {
    host = new URL(opts.hostUrl ?? pageUrl).hostname;
  } catch {}
  return {
    title: title || host,
    byline: article.byline?.replace(/\s+/g, ' ').trim() || undefined,
    siteName: article.siteName?.trim() || undefined,
    publishedAt: isoDate(article.publishedTime) ?? isoDate(published),
    lang: /^[a-zA-Z]{2,3}(-[\w-]+)?$/.test(lang) ? lang : undefined,
    dir: dir === 'rtl' || dir === 'ltr' ? dir : undefined,
    themeColor,
    blocks,
    textChars,
  };
}
