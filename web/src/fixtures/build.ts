import type { Block, Inline, Mark } from '../../../shared/contracts.ts';

/** Terse inline builders for hand-written fixtures. A bare string is a plain run. */
export type Run = string | Inline;
export const em = (text: string): Inline => ({ text, marks: ['em'] });
export const strong = (text: string): Inline => ({ text, marks: ['strong'] });
export const code = (text: string): Inline => ({ text, marks: ['code'] });
export const sup = (text: string, href?: string): Inline => ({ text, marks: ['sup'], href });
export const a = (text: string, href: string, marks?: Mark[]): Inline => ({ text, href, marks });

const runs = (parts: Run[]): Inline[] => parts.map((p) => (typeof p === 'string' ? { text: p } : p));

/** Block builders that hand out sequential ids ("b0", "b1", …) like the extractor does. */
export function builder() {
  let n = 0;
  const id = () => `b${n++}`;
  return {
    p: (...parts: Run[]): Block => ({ id: id(), kind: 'paragraph', inlines: runs(parts) }),
    h: (level: number, ...parts: Run[]): Block => ({ id: id(), kind: 'heading', level, inlines: runs(parts) }),
    quote: (...parts: Run[]): Block => ({ id: id(), kind: 'quote', inlines: runs(parts) }),
    li: (opts: { ordered?: boolean; position?: number; depth?: number }, ...parts: Run[]): Block =>
      ({ id: id(), kind: 'listItem', ordered: opts.ordered ?? false, position: opts.position, depth: opts.depth ?? 0, inlines: runs(parts) }),
    image: (src: string, alt: string, width: number, height: number, ...caption: Run[]): Block =>
      ({ id: id(), kind: 'image', src, alt, width, height, caption: caption.length ? runs(caption) : undefined }),
    embed: (embedType: 'iframe' | 'video' | 'audio', src: string, extra: { title?: string; poster?: string; width?: number; height?: number } = {}): Block =>
      ({ id: id(), kind: 'embed', embedType, src, ...extra }),
    code: (text: string, language?: string): Block => ({ id: id(), kind: 'code', text, language }),
    table: (html: string): Block => ({ id: id(), kind: 'table', html }),
    rule: (): Block => ({ id: id(), kind: 'rule' }),
  };
}
