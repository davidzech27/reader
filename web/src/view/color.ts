/** Tiny sRGB colour helpers used to derive reader tokens from a source-site Theme. */

export type RGB = readonly [number, number, number];

const clamp255 = (n: number) => Math.max(0, Math.min(255, Math.round(n)));

let probe: HTMLElement | null = null;

/** Parse any CSS colour string to RGB (alpha ignored). Falls back when unparseable. */
export function parseColor(input: string | undefined, fallback: RGB): RGB {
  if (!input) return fallback;
  const s = input.trim().toLowerCase();
  let m = /^#([0-9a-f]{3,8})$/.exec(s);
  if (m) {
    const h = m[1];
    if (h.length === 3 || h.length === 4) {
      return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)];
    }
    if (h.length === 6 || h.length === 8) {
      return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
    }
    return fallback;
  }
  m = /^rgba?\(\s*([\d.]+%?)[\s,]+([\d.]+%?)[\s,]+([\d.]+%?)/.exec(s);
  if (m) {
    const ch = (v: string) => (v.endsWith('%') ? (parseFloat(v) / 100) * 255 : parseFloat(v));
    return [clamp255(ch(m[1])), clamp255(ch(m[2])), clamp255(ch(m[3]))];
  }
  // Named colours, hsl(), etc: let the browser resolve it.
  if (typeof document !== 'undefined' && document.body) {
    probe ??= document.createElement('span');
    probe.style.color = '';
    probe.style.color = s;
    if (probe.style.color) {
      probe.style.display = 'none';
      document.body.appendChild(probe);
      const resolved = getComputedStyle(probe).color;
      probe.remove();
      const r = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/.exec(resolved);
      if (r) return [clamp255(+r[1]), clamp255(+r[2]), clamp255(+r[3])];
      const c = /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)/.exec(resolved);
      if (c) return [clamp255(+c[1] * 255), clamp255(+c[2] * 255), clamp255(+c[3] * 255)];
    }
  }
  return fallback;
}

export function hex(c: RGB): string {
  return '#' + c.map((v) => clamp255(v).toString(16).padStart(2, '0')).join('');
}

export function rgba(c: RGB, a: number): string {
  return `rgba(${clamp255(c[0])}, ${clamp255(c[1])}, ${clamp255(c[2])}, ${a})`;
}

/** Linear blend: t = 0 → a, t = 1 → b. */
export function mix(a: RGB, b: RGB, t: number): RGB {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
}

export function luminance(c: RGB): number {
  const f = (v: number) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]);
}

export function contrast(a: RGB, b: RGB): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

export function toHsl(c: RGB): [number, number, number] {
  const r = c[0] / 255, g = c[1] / 255, b = c[2] / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d === 0) return [0, 0, l];
  const s = d / (1 - Math.abs(2 * l - 1));
  let h: number;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [(h * 60 + 360) % 360, s, l];
}

export function fromHsl(h: number, s: number, l: number): RGB {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let rgb: [number, number, number];
  if (h < 60) rgb = [c, x, 0];
  else if (h < 120) rgb = [x, c, 0];
  else if (h < 180) rgb = [0, c, x];
  else if (h < 240) rgb = [0, x, c];
  else if (h < 300) rgb = [x, 0, c];
  else rgb = [c, 0, x];
  return [(rgb[0] + m) * 255, (rgb[1] + m) * 255, (rgb[2] + m) * 255];
}

/** Push fg away from bg (towards black or white) until the contrast ratio is met. */
export function ensureContrast(fg: RGB, bg: RGB, min: number): RGB {
  if (contrast(fg, bg) >= min) return fg;
  const pole: RGB = luminance(bg) > 0.35 ? [0, 0, 0] : [255, 255, 255];
  for (let t = 0.08; t <= 1.0001; t += 0.08) {
    const c = mix(fg, pole, t);
    if (contrast(c, bg) >= min) return c;
  }
  return pole;
}
