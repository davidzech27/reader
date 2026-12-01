/**
 * Theme extraction. Computed styles are measured in a real browser (see browser.ts) on the
 * actual article paragraph / heading / links; @font-face rules are parsed statically from the
 * stylesheets the browser loaded (CSSOM cannot read cross-origin sheets, the wire can).
 */
import { DEFAULT_THEME } from '../../shared/contracts.ts';
import type { Block, FontFaceSpec, FontSpec, Theme } from '../../shared/contracts.ts';
import type { PageSession } from './browser.ts';

type Rgba = [number, number, number, number];

interface RawFont { family: string; weight: string; sizePx: number; lineHeight: string; letterSpacing: string }
interface RawTheme {
  found: boolean;
  background: Rgba | null;
  text: Rgba | null;
  link: Rgba | null;
  themeColor: Rgba | null;
  accents: Rgba[];
  body: RawFont | null;
  heading: RawFont | null;
  inlineCss: string[];
}

/**
 * Runs inside the page. Kept as a source string (not a TS function) so the bundler/tsx cannot
 * inject helpers that do not exist in the page.
 */
const MEASURE_SRC = String.raw`(args) => {
  const cv = document.createElement('canvas'); cv.width = cv.height = 1;
  const cx = cv.getContext('2d', { willReadFrequently: true });
  const rgba = (c) => {
    if (!c || !cx) return null;
    cx.clearRect(0, 0, 1, 1); cx.fillStyle = '#000'; cx.fillStyle = c; cx.fillRect(0, 0, 1, 1);
    const d = cx.getImageData(0, 0, 1, 1).data;
    const a = d[3] / 255;
    return [d[0], d[1], d[2], Math.round(a * 100) / 100];
  };
  const visible = (el) => el.getClientRects().length > 0;
  const esc = (w) => w.replace(/[.*+?^${'$'}{}()|[\]\\]/g, '\\$&');
  const toRe = (words) => new RegExp(words.map(esc).join('\\s+'));
  const body = document.body || document.documentElement;
  const pool = Array.from(body.querySelectorAll('p,div,td,li,article,section,main,font,span,blockquote,dd')).slice(0, 40000);
  const deepest = (words, els) => {
    const re = toRe(words); let best = null, bestLen = Infinity;
    for (const el of els) {
      const t = el.textContent;
      if (!t || t.length >= bestLen) continue;
      if (re.test(t) && visible(el)) { best = el; bestLen = t.length; }
    }
    return best;
  };
  let paras = (args.snippets || []).map((w) => deepest(w, pool)).filter(Boolean);
  const found = paras.length > 0;
  if (!paras.length) {
    let best = null, len = 0;
    for (const p of body.querySelectorAll('p')) {
      const l = (p.textContent || '').trim().length;
      if (l > len && visible(p)) { best = p; len = l; }
    }
    paras = [best || body];
  }
  const para = paras[0];
  const font = (el) => {
    const cs = getComputedStyle(el);
    return { family: cs.fontFamily, weight: cs.fontWeight, sizePx: parseFloat(cs.fontSize) || 16, lineHeight: cs.lineHeight, letterSpacing: cs.letterSpacing };
  };
  // Effective background: first sufficiently opaque background-color walking up the ancestors.
  let background = null;
  for (let el = para; el; el = el.parentElement) {
    const c = rgba(getComputedStyle(el).backgroundColor);
    if (c && c[3] >= 0.5) { background = c; break; }
  }
  // Container = lowest common ancestor of the matched paragraphs.
  let container = para.parentElement || body;
  for (const p of paras) while (container && !container.contains(p)) container = container.parentElement;
  container = container || body;
  const mode = (els, prop) => {
    const tally = new Map();
    for (const el of els) {
      if (!visible(el) || !(el.textContent || '').trim()) continue;
      const c = getComputedStyle(el)[prop];
      tally.set(c, (tally.get(c) || 0) + 1);
    }
    let best = null, n = 0;
    for (const [c, k] of tally) if (k > n) { best = c; n = k; }
    return best;
  };
  const links = (root, sel) => Array.from(root.querySelectorAll(sel)).slice(0, 60);
  const linkColor =
    mode(paras.flatMap((p) => links(p, 'a[href]')), 'color') ||
    mode(links(container, 'p a[href], li a[href]'), 'color') ||
    mode(links(container, 'a[href]'), 'color') ||
    mode(links(body, 'main a[href], article a[href]'), 'color') ||
    mode(links(body, 'a[href]'), 'color');
  let headingEl = null;
  const heads = Array.from(body.querySelectorAll('h1,h2,h3,h4')).filter(visible);
  if (args.heading) headingEl = deepest(args.heading, heads);
  if (!headingEl) headingEl = heads.find((h) => container.contains(h)) || null;
  if (!headingEl && args.title) headingEl = deepest(args.title, heads);
  if (!headingEl) headingEl = heads[0] || null;
  const meta = document.querySelector('meta[name="theme-color" i]');
  const tc = meta && meta.getAttribute('content');
  const accents = [];
  for (const el of Array.from(body.querySelectorAll('button, [role="button"], input[type="submit"], [class*="btn" i], [class*="button" i], header a, nav a, [class*="logo" i]')).slice(0, 80)) {
    if (!visible(el)) continue;
    const cs = getComputedStyle(el);
    const bg = rgba(cs.backgroundColor);
    if (bg && bg[3] >= 0.9) accents.push(bg);
    else { const fg = rgba(cs.color); if (fg) accents.push(fg); }
  }
  return {
    found,
    background,
    text: rgba(getComputedStyle(para).color),
    link: linkColor ? rgba(linkColor) : null,
    themeColor: tc && CSS.supports('color', tc) ? rgba(tc) : null,
    accents,
    body: font(para),
    heading: headingEl ? font(headingEl) : null,
    inlineCss: Array.from(document.querySelectorAll('style')).map((s) => s.textContent || '').filter((t) => /@font-face/i.test(t)).slice(0, 40),
  };
}`;

/* ───────────────────────── colour helpers ───────────────────────── */

function hex(c: Rgba): string {
  const h = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${h(c[0])}${h(c[1])}${h(c[2])}`;
}

/** WCAG relative luminance, 0 (black) … 1 (white). */
export function luminance(c: [number, number, number] | Rgba): number {
  const f = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
}

export function parseHexOrRgb(s: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(s.trim());
  if (m) {
    const h = m[1].length === 3 ? m[1].replace(/./g, '$&$&') : m[1];
    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
  }
  const r = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/i.exec(s.trim());
  return r ? [Number(r[1]), Number(r[2]), Number(r[3])] : null;
}

export function schemeFor(background: string): 'light' | 'dark' {
  const rgb = parseHexOrRgb(background);
  return rgb && luminance(rgb) < 0.3 ? 'dark' : 'light';
}

function saturation(c: Rgba): number {
  const max = Math.max(c[0], c[1], c[2]);
  const min = Math.min(c[0], c[1], c[2]);
  return max === 0 ? 0 : (max - min) / max;
}

function pickAccent(raw: RawTheme): string | undefined {
  const vivid = (c: Rgba | null): c is Rgba => !!c && c[3] >= 0.9 && saturation(c) >= 0.35 && Math.max(c[0], c[1], c[2]) >= 60;
  if (vivid(raw.themeColor)) return hex(raw.themeColor);
  const tally = new Map<string, number>();
  for (const c of raw.accents) if (vivid(c)) tally.set(hex(c), (tally.get(hex(c)) ?? 0) + 1);
  let best: string | undefined;
  let n = 0;
  for (const [c, k] of tally) if (k > n) [best, n] = [c, k];
  if (best) return best;
  return vivid(raw.link) ? hex(raw.link) : undefined;
}

/* ───────────────────────── fonts ───────────────────────── */

const GENERIC = new Set([
  'serif', 'sans-serif', 'monospace', 'cursive', 'fantasy', 'system-ui', 'ui-serif', 'ui-sans-serif',
  'ui-monospace', 'ui-rounded', 'math', 'emoji', 'fangsong', 'inherit', 'initial', '-apple-system', 'blinkmacsystemfont',
]);

const unquote = (s: string) => s.trim().replace(/^(['"])(.*)\1$/, '$2').trim();

export function familiesOf(stack: string): string[] {
  return stack.split(',').map((f) => unquote(f).toLowerCase()).filter((f) => f && !GENERIC.has(f));
}

function fontSpec(raw: RawFont | null): FontSpec | undefined {
  if (!raw?.family) return undefined;
  const spec: FontSpec = { family: raw.family };
  const w = parseInt(raw.weight, 10);
  if (w >= 1 && w <= 1000) spec.weight = w;
  const lh = parseFloat(raw.lineHeight);
  if (raw.lineHeight.endsWith('px') && lh > 0) {
    const ratio = Math.round((lh / raw.sizePx) * 100) / 100;
    if (ratio >= 0.9 && ratio <= 3) spec.lineHeight = ratio;
  }
  const ls = parseFloat(raw.letterSpacing);
  if (raw.letterSpacing.endsWith('px') && ls !== 0) {
    const em = Math.round((ls / raw.sizePx) * 1000) / 1000;
    if (em !== 0) spec.letterSpacing = `${em}em`;
  }
  return spec;
}

/** Split CSS text on a separator at paren/quote depth 0. */
function splitTop(text: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote = '';
  let cur = '';
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') cur += ch + (text[++i] ?? '');
      else {
        if (ch === quote) quote = '';
        cur += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === sep && depth === 0) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur);
  return out;
}

const FORMAT_RANK: Record<string, number> = { woff2: 0, woff: 1, opentype: 2, truetype: 2, collection: 3 };
const EXT_FORMAT: Record<string, string> = { woff2: 'woff2', woff: 'woff', otf: 'opentype', ttf: 'truetype', ttc: 'collection' };
const MAX_INLINE_FONT = 200_000;
const MAX_FACES = 48;

/** Parse the @font-face rules of a stylesheet, keeping the best source (woff2 > woff > ttf/otf) of each. */
export function parseFontFaces(css: string, sheetUrl: string, asset: (abs: string) => string): FontFaceSpec[] {
  const out: FontFaceSpec[] = [];
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const re = /@font-face\s*\{/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean))) {
    // Find the closing brace at quote depth 0 (data: URLs may contain anything but braces rarely).
    let end = m.index + m[0].length;
    let quote = '';
    for (; end < clean.length; end++) {
      const ch = clean[end];
      if (quote) {
        if (ch === '\\') end++;
        else if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '}') break;
    }
    const body = clean.slice(m.index + m[0].length, end);
    re.lastIndex = end;
    const decl: Record<string, string> = {};
    for (const d of splitTop(body, ';')) {
      const i = d.indexOf(':');
      if (i > 0) decl[d.slice(0, i).trim().toLowerCase()] = d.slice(i + 1).trim();
    }
    const family = unquote(decl['font-family'] ?? '');
    if (!family || !decl['src']) continue;
    let best: { url: string; format?: string; rank: number } | null = null;
    for (const entry of splitTop(decl['src'], ',')) {
      const u = /url\(\s*(['"]?)(.*?)\1\s*\)/is.exec(entry);
      if (!u) continue; // local()
      const rawUrl = u[2].trim();
      let format = /format\(\s*['"]?([\w-]+)/i.exec(entry)?.[1]?.toLowerCase();
      if (format) format = format.replace(/-variations$/, '');
      if (!format) {
        const ext = /\.(\w+)(?:[?#]|$)/.exec(rawUrl)?.[1]?.toLowerCase() ?? /^data:(?:font|application)\/(?:x-)?(?:font-)?(\w+)/i.exec(rawUrl)?.[1]?.toLowerCase() ?? '';
        format = EXT_FORMAT[ext];
      }
      const rank = format ? FORMAT_RANK[format] : 5;
      if (rank === undefined) continue; // eot / svg fonts
      let url: string;
      if (/^data:/i.test(rawUrl)) {
        if (rawUrl.length > MAX_INLINE_FONT) continue;
        url = rawUrl;
      } else {
        try {
          const abs = new URL(rawUrl, sheetUrl);
          if (!/^https?:$/.test(abs.protocol)) continue;
          url = asset(abs.href);
        } catch {
          continue;
        }
      }
      if (!best || rank < best.rank) best = { url, format, rank };
    }
    if (!best) continue;
    const face: FontFaceSpec = { family, src: best.url };
    if (best.format) face.format = best.format;
    if (decl['font-weight']) face.weight = decl['font-weight'];
    if (decl['font-style']) face.style = decl['font-style'];
    if (decl['unicode-range']) face.unicodeRange = decl['unicode-range'];
    out.push(face);
  }
  return out;
}

/* ───────────────────────── orchestration ───────────────────────── */

const words = (s: string, n: number) => s.replace(/\s+/g, ' ').trim().split(' ').filter(Boolean).slice(0, n);

/** Short word sequences that identify the article's paragraphs / first heading in the live DOM. */
export function themeProbes(blocks: Block[], title: string) {
  const snippets: string[][] = [];
  let heading: string[] | undefined;
  for (const b of blocks) {
    if (b.kind === 'heading' && !heading) heading = words(b.inlines.map((i) => i.text).join(''), 6);
    if (b.kind !== 'paragraph' || snippets.length >= 3) continue;
    // Words from a single text run, so the sequence is contiguous in the source DOM too.
    const run = [...b.inlines].sort((x, y) => y.text.length - x.text.length)[0];
    const w = words(run?.text.split('\n')[0] ?? '', 7);
    if (w.length >= 5) snippets.push(w);
  }
  return { snippets, heading: heading?.length ? heading : undefined, title: words(title, 6) };
}

export async function measureTheme(
  session: PageSession,
  probes: ReturnType<typeof themeProbes>,
  pageUrl: string,
  asset: (abs: string) => string,
): Promise<Theme> {
  const raw: RawTheme = await session.page.evaluate(`(${MEASURE_SRC})(${JSON.stringify(probes)})`);

  // No explicit background anywhere up the tree = the browser's default white canvas.
  let background = raw.background ? hex(raw.background) : '#ffffff';
  // Some sites paint their page colour where we cannot see it (a canvas, a gradient, a fixed layer). If the
  // text would be unreadable on what we found, trust the text colour and pick the opposite ground.
  const textRgb = raw.text ? parseHexOrRgb(hex(raw.text)) : null, bgRgb = parseHexOrRgb(background);
  if (textRgb && bgRgb) {
    const [a, b] = [luminance(textRgb), luminance(bgRgb)];
    if ((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) < 2) background = a > 0.5 ? '#121212' : '#ffffff';
  }
  const body = fontSpec(raw.body) ?? DEFAULT_THEME.bodyFont;
  const heading = fontSpec(raw.heading);
  const theme: Theme = {
    colorScheme: schemeFor(background),
    background,
    text: raw.text ? hex(raw.text) : DEFAULT_THEME.text,
    link: raw.link ? hex(raw.link) : DEFAULT_THEME.link,
    bodyFont: body,
    fontFaces: [],
  };
  const accent = pickAccent(raw);
  if (accent) theme.accent = accent;
  if (heading) theme.headingFont = heading;

  // Only ship the faces the measured stacks actually reference.
  const wanted = new Set([...familiesOf(body.family), ...(heading ? familiesOf(heading.family) : [])]);
  const seen = new Set<string>();
  const sources = [...(await session.loadSheets()), ...raw.inlineCss.map((text) => ({ url: pageUrl, text }))];
  for (const sheet of sources) {
    if (!/@font-face/i.test(sheet.text)) continue;
    for (const face of parseFontFaces(sheet.text, sheet.url, asset)) {
      if (!wanted.has(face.family.toLowerCase())) continue;
      const key = [face.family, face.weight, face.style, face.unicodeRange, face.src].join('|');
      if (seen.has(key) || theme.fontFaces.length >= MAX_FACES) continue;
      seen.add(key);
      theme.fontFaces.push(face);
    }
  }
  return theme;
}

/** Theme when no browser measurement is available. */
export function fallbackTheme(themeColor?: string): Theme {
  const theme: Theme = { ...DEFAULT_THEME, bodyFont: { ...DEFAULT_THEME.bodyFont }, fontFaces: [] };
  if (themeColor && parseHexOrRgb(themeColor)) theme.accent = themeColor;
  return theme;
}
