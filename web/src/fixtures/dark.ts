import type { ReaderDocument } from '../../../shared/contracts.ts';
import { a, builder, code, em, strong } from './build.ts';
import { frameChart, poster } from './art.ts';

const b = builder();

/** Dark-themed, sans-serif engineering blog. */
export const dark: ReaderDocument = {
  url: 'https://northlight.example/blog/four-milliseconds',
  title: 'Four Milliseconds: Notes From Rebuilding Our Text Renderer',
  byline: 'Tomás Reyes-Lindqvist',
  siteName: 'Northlight Engineering',
  publishedAt: '2026-10-02T15:30:00Z',
  lang: 'en',
  theme: {
    colorScheme: 'dark',
    background: '#0f1218',
    text: '#e4e7ee',
    link: '#8cc8ff',
    accent: '#5eead4',
    bodyFont: { family: 'Inter, "Helvetica Neue", Arial, sans-serif', lineHeight: 1.65, letterSpacing: '-0.006em' },
    headingFont: { family: '"Inter Display", Inter, "Helvetica Neue", Arial, sans-serif', weight: 650, lineHeight: 1.14, letterSpacing: '-0.022em' },
    fontFaces: [],
  },
  blocks: [
    b.p(
      'Last spring our editor dropped frames whenever a document crossed about nine thousand words. Not catastrophically: a hitch here, a smeared scroll there. But people who write for a living notice a hitch the way a pianist notices a sticky key, and by June it was the most-reported problem we had.',
    ),
    b.p(
      'This is a write-up of what was slow, what we tried, and the one rule that eventually got a full repaint under ',
      strong('four milliseconds'), ' on a five-year-old phone.',
    ),
    b.h(2, 'Where the time went'),
    b.p(
      'We assumed layout. It is always layout, until you measure. The profile said otherwise: shaping and line breaking were fine, and nearly two thirds of each slow frame was spent ',
      em('repainting text that had not changed'), '. Every keystroke invalidated the paragraph it landed in, and through an old shortcut in our dirty-rect code, every paragraph ', em('after'), ' it as well.',
    ),
    b.image(frameChart(), 'Bar chart of frame times; most bars sit under the 16.6 millisecond line, with a few tall orange spikes.', 1600, 900,
      'Frame times while typing into a 12,000-word document. Orange frames missed the 16.6 ms budget.'),
    b.h(2, 'The rule'),
    b.p('After a few false starts we wrote one sentence on the whiteboard and refused to merge anything that broke it:'),
    b.quote('A change that cannot move a glyph must not cost more than drawing that glyph.'),
    b.p('Almost everything that follows is a consequence. Concretely, it meant three changes:'),
    b.li({}, strong('Colour is not layout.'), ' Selection, spell-check squiggles and the caret now live on their own layer and never touch the text run cache.'),
    b.li({}, strong('Paragraphs are islands.'), ' Each one owns a retained display list keyed by its content hash and its width.'),
    b.li({}, strong('Scroll is a transform.'), ' We stopped re-rasterising on scroll and let the compositor move tiles it already has.'),
    b.h(3, 'The cache key'),
    b.p(
      'The interesting part is the key. Hash too little and you draw stale text; hash too much and you never hit. We landed on the paragraph’s text, its resolved style runs, and the available width rounded to the device pixel — and deliberately ',
      em('not'), ' its position, because moving a paragraph should be free. In code, ', code('layoutKey()'), ' is about as dull as it sounds:',
    ),
    b.code(
      `fn layout_key(p: &Paragraph, width: f32, scale: f32) -> u64 {
    let mut h = FxHasher::default();
    p.text.hash(&mut h);
    for run in &p.style_runs {
        (run.range.start, run.range.end, run.font_id, run.size.to_bits()).hash(&mut h);
    }
    ((width * scale).round() as u32).hash(&mut h);
    h.finish()
}`,
      'rust',
    ),
    b.embed('video', 'data:video/mp4;base64,', { title: 'Layer borders while typing, before and after', poster: poster(), width: 1280, height: 720 }),
    b.h(2, 'What it bought us'),
    b.table(
      `<table><thead><tr><th>Scenario</th><th>Before (p95)</th><th>After (p95)</th></tr></thead><tbody>
      <tr><td>Keystroke, 12k words</td><td>41.8 ms</td><td>3.6 ms</td></tr>
      <tr><td>Select all</td><td>120 ms</td><td>5.1 ms</td></tr>
      <tr><td>Scroll, flung</td><td>22.4 ms</td><td>2.2 ms</td></tr>
      </tbody></table>`,
    ),
    b.p(
      'The numbers are nice. The better result is that the rule is now something a reviewer can hold a patch up against. If you want the gory details, the ',
      a('full design note', 'https://northlight.example/notes/retained-text'),
      ' is public, and we are ', a('hiring', 'https://northlight.example/jobs', ['strong']), ' people who enjoy this sort of thing.',
    ),
  ],
};
