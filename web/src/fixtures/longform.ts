import type { ReaderDocument } from '../../../shared/contracts.ts';
import { a, builder, code, em, strong, sup } from './build.ts';
import { machineDiagram, portrait, seaScene, tideWidget } from './art.ts';

const b = builder();

/** Long-form, light, serif magazine piece exercising every block kind. */
export const longform: ReaderDocument = {
  url: 'https://www.themeridianreview.example/2026/11/the-machine-that-knew-the-sea',
  title: 'The Machine That Knew the Sea',
  byline: 'By Ines Calloway',
  siteName: 'The Meridian Review',
  publishedAt: '2026-11-14T09:00:00Z',
  lang: 'en',
  dir: 'ltr',
  theme: {
    colorScheme: 'light',
    background: '#fffdf8',
    text: '#22201d',
    link: '#a3231f',
    accent: '#a3231f',
    bodyFont: { family: 'Charter, "Bitstream Charter", "Iowan Old Style", Georgia, serif', lineHeight: 1.62 },
    headingFont: { family: 'Charter, "Bitstream Charter", "Iowan Old Style", Georgia, serif', weight: 700, lineHeight: 1.16, letterSpacing: '-0.012em' },
    fontFaces: [],
  },
  blocks: [
    b.p(
      'For most of a century, the most reliable way to know what the ocean would do next Tuesday was to turn a brass crank. The crank drove a train of gears, the gears drove a row of pulleys, and a single wire, threaded over every pulley in turn, pulled a pen across a drum of paper. What the pen drew was the future: the height of the water at a particular harbour, hour by hour, for a year that had not happened yet.',
    ),
    b.image(seaScene(), 'A low red sun over a calm sea, with a small lighthouse on the left horizon.', 1600, 1000,
      'Low water at Carrow Point, where the first of the harbour gauges was bolted to the sea wall in 1867. ', em('Illustration for The Meridian Review.')),
    b.p(
      'The people who built these machines did not think of them as computers. The word, in those years, still meant a person, usually a young one, paid by the page to do arithmetic. But a tide predictor did in an afternoon what a room of human computers did in a season, and it did it ',
      em('without'), ' ever understanding a thing about water. That, it turns out, was the whole trick.',
    ),
    b.h(2, 'A sea made of circles'),
    b.p(
      'The tide looks like one motion and is really dozens. The moon drags a bulge of ocean around the planet roughly twice a day; the sun drags a smaller one; and because neither body keeps to a tidy circle, each drags a family of slower, fainter rhythms along behind it. Add the shape of the coast and the depth of the shelf, and every harbour ends up with its own signature. ',
      a('The harmonic method', 'https://en.wikipedia.org/wiki/Theory_of_tides'),
      ' treats that signature as a chord: a handful of pure tones, each with a fixed pitch set by astronomy and a loudness and timing that belong to the place.',
    ),
    b.p(
      'Measure the water somewhere for a year, and you can work out how loud each tone is there. After that the sea, at least at that one sea wall, is ',
      em('semi'), 'predictable forever', sup('1'), ' — you only have to add the tones back up.',
    ),
    b.quote('“The machine has no opinion about the moon. It is told how far to lean, and how often, and it leans.”'),
    b.quote('— from the notebook of a predictor operator, 1911'),
    b.p(
      'Adding them up is the hard part. Each tone is a cosine; a serviceable prediction wants at least ten of them, a good one closer to forty; and a year of hourly heights is eight thousand seven hundred and sixty sums. By hand, with tables, a skilled computer could manage perhaps one harbour in a working year.',
    ),
    b.h(2, 'One wire, many wheels'),
    b.p(
      'The mechanical answer was almost insultingly direct. Give every tone its own wheel, geared to turn at exactly that tone’s speed. Fix a pin off-centre on each wheel, so that as it turns the pin rises and falls. Hang a pulley from each pin. Then run one wire, anchored at one end, over and under every pulley in the row, and tie a pen to the free end.',
    ),
    b.image(machineDiagram(), 'Diagram of seven wheels in two staggered rows with a single wire threaded over and under them, ending in a weighted pen.', 1400, 800,
      'Seven of the constituents, strung together. Real machines carried between ten and sixty-two.'),
    b.p('As the wheels turn, each pulley takes up or pays out a little wire. The pen feels all of it at once. Three things made the design work:'),
    b.li({ ordered: true, position: 1 }, strong('The wire does the addition.'), ' Nothing in the machine ever computes a sum; the sum is simply how much slack is left.'),
    b.li({ ordered: true, position: 2 }, strong('The gears do the astronomy.'), ' A ratio such as 802 to 775 encodes how much slower the moon’s day is than the sun’s. Cut the teeth once and the sky is built in.'),
    b.li({ ordered: true, position: 3 }, strong('The pins do the geography.'), ' Slide a pin outward for a louder tone, rotate its wheel for a later one. Re-pinning the machine for a new harbour took a careful operator about two hours.'),
    b.p('What it could not do was just as specific:'),
    b.li({}, 'It knew nothing about weather. A storm surge arrives unannounced, on top of whatever the pen has drawn.'),
    b.li({}, 'It was only as good as the year of measurements behind it.'),
    b.li({ depth: 1 }, 'A gauge that silted up in March poisoned every prediction made from it.'),
    b.li({ depth: 1 }, 'So did a harbour that was dredged after the measuring was done.'),
    b.li({}, 'It wore. Operators logged the backlash in each gear train the way pilots log engine hours.'),
    b.h(2, 'Try it'),
    b.p('The widget below sums three of the largest tones for an imaginary port. Switch one off and watch how much of the shape was that tone’s doing.'),
    b.embed('iframe', tideWidget(), { title: 'Three constituents, summed', width: 640, height: 360 }),
    b.h(3, 'The same thing in a dozen lines'),
    b.p(
      'Today the whole apparatus fits in a loop. The function below is the brass machine, minus the brass: ',
      code('speed'), ' is a gear ratio, ', code('amp'), ' is how far out the pin sits, and ', code('phase'), ' is how far round the wheel was turned before the crank was touched.',
    ),
    b.code(
      `type Constituent = { name: string; speed: number; amp: number; phase: number };

// Height of the tide, in metres above mean level, t hours after the epoch.
export function height(t: number, port: Constituent[]): number {
  let h = 0;
  for (const c of port) {
    h += c.amp * Math.cos((c.speed * t - c.phase) * (Math.PI / 180));
  }
  return h;
}

const carrowPoint: Constituent[] = [
  { name: 'M2', speed: 28.9841042, amp: 1.62, phase: 141.0 },
  { name: 'S2', speed: 30.0,       amp: 0.54, phase: 183.5 },
  { name: 'K1', speed: 15.0410686, amp: 0.21, phase: 96.2 },
];`,
      'ts',
    ),
    b.p('The numbers in that last array are the only part that is about a place. Everything else is the sky.'),
    b.table(
      `<table><thead><tr><th>Symbol</th><th>What pulls</th><th>Period (hours)</th><th>Speed (°/hour)</th><th>Typical share</th></tr></thead><tbody>
      <tr><td><strong>M2</strong></td><td>Moon, twice daily</td><td>12.42</td><td>28.984</td><td>Largest almost everywhere</td></tr>
      <tr><td><strong>S2</strong></td><td>Sun, twice daily</td><td>12.00</td><td>30.000</td><td>About half of M2</td></tr>
      <tr><td><strong>N2</strong></td><td>Moon’s elliptical orbit</td><td>12.66</td><td>28.440</td><td>A fifth of M2</td></tr>
      <tr><td><strong>K1</strong></td><td>Moon and sun, daily</td><td>23.93</td><td>15.041</td><td>Dominant in some gulfs</td></tr>
      <tr><td><strong>O1</strong></td><td>Moon, daily</td><td>25.82</td><td>13.943</td><td>Pairs with K1</td></tr>
      </tbody></table>`,
    ),
    b.h(2, 'The last operator'),
    b.image(portrait(), 'Silhouette portrait of a person.', 240, 300, 'M. Okafor, photographed at the instrument, 1962.'),
    b.p(
      'Margaret Okafor ran the predictor at the national tidal office for nineteen years, and was, by her own cheerful account, “the last person in the country paid to be accurate to a tenth of a foot by turning a handle.” She kept a card for every port. On each card were the pin settings, the date they were last revised, and, in pencil, anything the numbers could not hold: ',
      em('gauge keeper unreliable since his wife died'), '; ', em('new breakwater, check again in the spring'), '.',
    ),
    b.p(
      'When the office bought an electronic computer in 1964, it ran her tables in eleven minutes. She was asked to check its output against the machine’s for a year, and found them in agreement to the last printed figure — except at one small northern harbour, where the computer was wrong, because nobody had told it about the breakwater.',
    ),
    b.rule(),
    b.p(
      'The predictor itself is in a museum now, behind glass, its wire slack. Once a year a conservator oils the gear trains and turns the crank through a single afternoon’s worth of some long-gone week. The pen still moves. The sea it describes still arrives, more or less, on time.',
    ),
    b.p(sup('1'), ' “Forever” within reason. The constituents drift over an 18.6-year cycle, and coastlines do not hold still.'),
  ],
};
