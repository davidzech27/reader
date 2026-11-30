import { DEFAULT_THEME, type ReaderDocument } from '../../../shared/contracts.ts';
import { builder, em } from './build.ts';
import { toneWav } from './art.ts';

const b = builder();

/** A short note with no detectable site theme: the reader's own defaults, on their own. */
export const short: ReaderDocument = {
  url: 'https://notes.example/on-reading-aloud',
  title: 'On Reading Aloud',
  byline: 'A. Whitlock',
  lang: 'en',
  theme: DEFAULT_THEME,
  blocks: [
    b.p(
      'Until quite recently, to read was to make a sound. Monks murmured over their pages; scholars complained about the din in libraries. Reading silently, eyes only, was unusual enough that people remarked on it when they saw it done.',
    ),
    b.p(
      'Something is lost in the quiet. A sentence heard has a shape that a sentence seen can hide: you notice where it breathes, where it stumbles, where the writer ran out of patience. Editors know this, which is why the oldest advice in the trade is still to read the draft ',
      em('out loud'), ' before you send it.',
    ),
    // "\n" inside a run is a <br> in the source: rendered as a line break, spoken as a space.
    b.quote('Read it aloud, they said,\nand listen for the place\nwhere your own voice ', em('trips'), '.'),
    b.embed('audio', toneWav(), { title: 'A tuning note, to set the pitch' }),
    b.p('So try it with this one. It is only three paragraphs long, and it is nearly over.'),
  ],
};
