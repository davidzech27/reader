import { DEFAULT_THEME, type FontFaceSpec, type Theme } from '../../../shared/contracts.ts';
import {
  contrast, ensureContrast, fromHsl, hex, luminance, mix, parseColor, rgba, toHsl, type RGB,
} from './color.ts';

const AMBER: RGB = [240, 178, 50];

export interface ThemeTokens {
  /** CSS custom properties to set on the reader root. */
  vars: Record<string, string>;
  /** Extra CSS (font faces + ::highlight rules, which can't reliably read custom properties). */
  css: string;
  scheme: 'light' | 'dark';
  background: string;
}

/**
 * Derive every colour the reader needs from the four the source site gives us, checking contrast
 * as we go so the result holds up on both light and dark sites (and on sites whose "accent" is
 * black, white or grey).
 */
export function deriveTheme(input: Theme | undefined): ThemeTokens {
  const theme: Theme = { ...DEFAULT_THEME, ...(input ?? {}) };
  const bg = parseColor(theme.background, parseColor(DEFAULT_THEME.background, [251, 250, 247]));
  let text = parseColor(theme.text, parseColor(DEFAULT_THEME.text, [28, 27, 25]));
  // A theme whose text can't be read on its background is a broken extraction: repair it.
  text = ensureContrast(text, bg, 7);
  const dark = luminance(bg) < 0.22;
  const scheme: 'light' | 'dark' = dark ? 'dark' : 'light';

  const link = ensureContrast(parseColor(theme.link, text), bg, 4.5);
  const rawAccent = parseColor(theme.accent, parseColor(theme.link, text));
  const [ah, as] = toHsl(rawAccent);
  const chromatic = theme.accent !== undefined && as > 0.18 && contrast(rawAccent, bg) > 1.25;
  // UI accent (progress, rail, small labels): must be visible as a thin line.
  // A site with no brand hue gets ink, not link-blue: the only colour on the page is then the marker.
  const accent = ensureContrast(chromatic ? rawAccent : mix(text, bg, 0.12), bg, 3.2);

  // Karaoke marker: a highlighter stroke in the brand hue (amber when the brand has no hue).
  const [mh, ms] = chromatic ? [ah, Math.max(as, 0.62)] : toHsl(AMBER);
  const pigment = fromHsl(mh, Math.min(ms, 0.95), dark ? 0.56 : 0.6);
  const minText = dark ? 5.2 : 8.5;
  let marker = mix(bg, pigment, 0.12);
  for (let a = dark ? 0.5 : 0.56; a >= 0.12; a -= 0.03) {
    const c = mix(bg, pigment, a);
    if (contrast(text, c) >= minText) { marker = c; break; }
  }
  const markerEdge = mix(bg, pigment, dark ? 0.85 : 0.9);

  // Already-read text: clearly quieter than unread, still comfortably legible if you look back.
  let read = mix(text, bg, 0.5);
  read = ensureContrast(read, bg, 4.6);
  let muted = mix(text, bg, 0.4);
  muted = ensureContrast(muted, bg, 4.8);

  const surface = mix(bg, text, dark ? 0.07 : 0.04);
  const surface2 = mix(bg, text, dark ? 0.12 : 0.075);
  const hairline = mix(bg, text, dark ? 0.2 : 0.14);
  const float = dark ? mix(bg, [255, 255, 255], 0.09) : mix(bg, [255, 255, 255], 0.7);

  const body = theme.bodyFont ?? DEFAULT_THEME.bodyFont;
  const heading = theme.headingFont ?? body;
  const lh = Math.min(1.72, Math.max(1.48, body.lineHeight ?? 1.6));
  const hlh = Math.min(1.3, Math.max(1.08, heading.lineHeight ?? 1.18));

  const vars: Record<string, string> = {
    '--rd-bg': hex(bg),
    '--rd-text': hex(text),
    '--rd-read': hex(read),
    '--rd-muted': hex(muted),
    '--rd-link': hex(link),
    '--rd-accent': hex(accent),
    '--rd-marker': hex(marker),
    '--rd-marker-edge': hex(markerEdge),
    '--rd-surface': hex(surface),
    '--rd-surface-2': hex(surface2),
    '--rd-hairline': hex(hairline),
    '--rd-float': rgba(float, dark ? 0.86 : 0.88),
    '--rd-float-solid': hex(float),
    '--rd-float-strong': rgba(float, 0.96),
    '--rd-veil': rgba(bg, 0.9),
    '--rd-shadow': dark ? 'rgba(0, 0, 0, 0.5)' : rgba(mix(text, [60, 40, 20], 0.5), 0.16),
    '--rd-font-body': safeFamily(body.family, 'Georgia, serif'),
    '--rd-font-heading': safeFamily(heading.family, 'Georgia, serif'),
    '--rd-body-weight': String(clampWeight(body.weight, 400)),
    '--rd-heading-weight': String(clampWeight(heading.weight, 700)),
    '--rd-lh': lh.toFixed(3),
    '--rd-heading-lh': hlh.toFixed(3),
    '--rd-tracking': safeLength(body.letterSpacing),
    '--rd-heading-tracking': safeLength(heading.letterSpacing),
  };

  const css =
    (theme.fontFaces ?? []).map(fontFaceRule).join('\n') +
    `\n::highlight(rd-read) { color: ${hex(read)}; }\n`;

  return { vars, css, scheme, background: hex(bg) };
}

function clampWeight(w: number | undefined, fallback: number): number {
  if (!w || !Number.isFinite(w)) return fallback;
  return Math.max(100, Math.min(900, Math.round(w)));
}

/** Font stacks come from an untrusted page: keep only characters a family list can contain. */
function safeFamily(family: string | undefined, fallback: string): string {
  const clean = (family ?? '').replace(/[^\w\s,"'\-.]/g, '').trim();
  return clean ? `${clean}, ${fallback}` : fallback;
}

function safeLength(v: string | undefined): string {
  return v && /^-?[\d.]+(em|px|rem|ch)?$/.test(v.trim()) ? v.trim() : 'normal';
}

const cssString = (s: string) => `"${s.replace(/[\\"\n\r<>]/g, (c) => '\\' + c.charCodeAt(0).toString(16) + ' ')}"`;
const cssToken = (s: string) => s.replace(/[^\w\s,\-+.%?]/g, ''); // '?' is the wildcard in unicode-range (U+00??)

function fontFaceRule(f: FontFaceSpec): string {
  const parts = [
    `font-family: ${cssString(f.family)};`,
    `src: url(${cssString(f.src)})${f.format ? ` format(${cssString(cssToken(f.format))})` : ''};`,
    `font-display: swap;`,
  ];
  if (f.weight) parts.push(`font-weight: ${cssToken(f.weight)};`);
  if (f.style) parts.push(`font-style: ${cssToken(f.style)};`);
  if (f.unicodeRange) parts.push(`unicode-range: ${cssToken(f.unicodeRange)};`);
  return `@font-face { ${parts.join(' ')} }`;
}
