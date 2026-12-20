import { expect, test } from 'bun:test';
import { tokenize, type ReaderDocument } from '../../../shared/contracts.ts';
import { buildLevel, sectionsFor } from './index.ts';

const para = (id: string, text: string) => ({ id, kind: 'paragraph' as const, inlines: [{ text }] });
const full = {
  url: 'https://example.com/a', title: 'T', theme: {} as ReaderDocument['theme'],
  blocks: [
    para('b0', 'one two three four five six seven eight nine ten'),            // words 0-9
    { id: 'b1', kind: 'heading' as const, level: 2, inlines: [{ text: 'Second part' }] }, // 10-11
    para('b2', 'a b c d e f g h i j k l m n o p q r s t'),                       // 12-31
    { id: 'b3', kind: 'image' as const, src: '/x.png', alt: '' },
    para('b4', 'u v w x y z'),                                                   // 32-37
    para('b5', 'last words here now'),                                           // 38-41
  ],
} as ReaderDocument;
const words = tokenize(full);

const sec = (blockId: string, title: string, depth: 1 | 2 | 3 = 1) => ({ blockId, title, depth });

test('sections: every outline entry; a lead-in is its own section', () => {
  const outline = [{ blockId: 'b1', level: 1 as const, title: 'Second part' }, { blockId: 'b4', level: 1 as const, title: 'Another part' }, { blockId: 'b5', level: 3 as const, title: 'A detail' }];
  expect(sectionsFor(full, outline).map((s) => s.blockId)).toEqual(['b0', 'b1', 'b5']);
  expect(sectionsFor(full, [])).toEqual([{ blockId: 'b0', title: '', depth: 1 }]);
  expect(sectionsFor(full, [{ blockId: 'b0', level: 2, title: 'Only sub-points' }]).map((s) => s.blockId)).toEqual(['b0']);
});

test('sections: a short lead-in is written with its first sub-point; back matter is marked to be left out', () => {
  const outline = [{ blockId: 'b0', level: 1 as const, title: 'Part' }, { blockId: 'b1', level: 2 as const, title: 'First point' }, { blockId: 'b4', level: 2 as const, title: 'Second point' }, { blockId: 'b5', level: 1 as const, title: 'Notes', back: true as const }];
  expect(sectionsFor(full, outline)).toEqual([sec('b0', 'Part'), sec('b4', 'Second point', 2), { ...sec('b5', 'Notes'), skip: true }]);
  // a one-line opening before an entry of the same depth takes that entry's title
  expect(sectionsFor(full, [{ blockId: 'b0', level: 1, title: 'Opening line' }, { blockId: 'b1', level: 1, title: 'The bulk' }, { blockId: 'b5', level: 1, title: 'End' }])).toEqual([sec('b0', 'The bulk'), sec('b5', 'End')]);
});

test('one heading and one paragraph per section; pictures only when asked; a level carries what the next is made from', () => {
  const sections = [sec('b0', ''), sec('b1', 'Second part'), sec('b4', 'A detail', 2)];
  const entries = [{ blockId: 'b4', text: 'It ends.' }, { blockId: 'b0', text: 'Numbers count up.' }, { blockId: 'b1', text: 'Letters run on.' }];
  const c = buildLevel(full, words, 'c', sections, entries, true);
  expect(c.parts).toEqual([{ blockId: 'b0', title: '', text: 'Numbers count up.' }, { blockId: 'b1', title: 'Second part', text: 'Letters run on.' }, { blockId: 'b4', title: 'A detail', text: 'It ends.' }]);
  expect(c.doc.blocks.map((b) => b.id)).toEqual(['c-b0', 'c-b1-h', 'c-b1', 'b3', 'c-b4-h', 'c-b4']);
  expect(c.words.map((w) => w.text).join(' ')).toBe('Numbers count up. Second part Letters run on. A detail It ends.');
  const g = buildLevel(full, words, 'g', sections.slice(0, 2), entries);
  expect(g.doc.blocks.map((b) => b.id)).toEqual(['g-b0', 'g-b1-h', 'g-b1']);
});

test('a place carries across levels in both directions', () => {
  const lv = buildLevel(full, words, 'c', [sec('b0', ''), sec('b1', 'Second part'), sec('b5', 'End')], [{ blockId: 'b0', text: 'Numbers count up.' }, { blockId: 'b1', text: 'Letters run on.' }, { blockId: 'b5', text: 'It ends.' }]);
  // level words: 0-2 "Numbers count up." | 3-4 "Second part" | 5-7 "Letters run on." | 8 "End" | 9-10 "It ends."
  expect(lv.fromFull(0)).toBe(0);
  expect(lv.fromFull(10)).toBe(3);   // the start of the section -> its heading
  expect(lv.fromFull(20)).toBeGreaterThanOrEqual(5);
  expect(lv.fromFull(36)).toBe(7);   // late in the section -> late in its paragraph
  expect(lv.fromFull(41)).toBe(10);
  expect(lv.toFull(0)).toBe(0);
  expect(lv.toFull(3)).toBe(10);
  expect(lv.toFull(9)).toBeGreaterThanOrEqual(38);
  for (let w = 0; w < words.length; w++) {
    const back = lv.toFull(lv.fromFull(w));
    expect(back).toBeLessThanOrEqual(w);
    expect(w - back).toBeLessThan(28);
  }
  for (let w = 0; w < lv.words.length; w++) expect(lv.fromFull(lv.toFull(w))).toBeLessThanOrEqual(w);
});

test('sections nothing was written for are left out', () => {
  const lv = buildLevel(full, words, 'g', [sec('b0', ''), sec('b1', 'Second part'), sec('nope', 'Gone')], [{ blockId: 'b0', text: 'Kept.' }]);
  expect(lv.doc.blocks.map((b) => b.id)).toEqual(['g-b0']);
});
