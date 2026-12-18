import { expect, test } from 'bun:test';
import { tokenize, type ReaderDocument } from '../../../shared/contracts.ts';
import { buildLevel } from './index.ts';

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

test('condensed: summaries replace paragraphs, headings and pictures stay, unsummarised paragraphs go', () => {
  const lv = buildLevel(full, words, 'condensed', [{ blockId: 'b2', text: 'Letters run on.' }, { blockId: 'b0', text: 'Numbers count up.' }, { blockId: 'b5', text: 'It ends.' }]);
  expect(lv.doc.blocks.map((b) => b.id)).toEqual(['c-b0', 'b1', 'c-b2', 'b3', 'c-b5']);
  expect(lv.doc.title).toBe('T');
  expect(lv.words.map((w) => w.text).join(' ')).toBe('Numbers count up. Second part Letters run on. It ends.');
});

test('gist: only the summaries', () => {
  const lv = buildLevel(full, words, 'gist', [{ blockId: 'b0', text: 'First half.' }, { blockId: 'b4', text: 'Second half.' }]);
  expect(lv.doc.blocks.map((b) => b.id)).toEqual(['g-b0', 'g-b4']);
});

test('a place carries across levels in both directions', () => {
  const lv = buildLevel(full, words, 'condensed', [{ blockId: 'b0', text: 'Numbers count up.' }, { blockId: 'b2', text: 'Letters run on.' }, { blockId: 'b5', text: 'It ends.' }]);
  // level words: 0-2 "Numbers count up." | 3-4 heading | 5-7 "Letters run on." | 8-9 "It ends."
  expect(lv.fromFull(0)).toBe(0);
  expect(lv.fromFull(10)).toBe(3);   // the heading maps to itself
  expect(lv.fromFull(12)).toBe(5);   // start of b2 -> start of its summary
  expect(lv.fromFull(36)).toBe(7);   // b4 has no summary: it belongs to the stretch that began at b2
  expect(lv.fromFull(41)).toBe(9);
  expect(lv.toFull(0)).toBe(0);
  expect(lv.toFull(5)).toBe(12);
  expect(lv.toFull(8)).toBe(38);
  // round trip lands in the same stretch
  for (let w = 0; w < words.length; w++) {
    const back = lv.toFull(lv.fromFull(w));
    expect(back).toBeLessThanOrEqual(w);
    expect(w - back).toBeLessThan(26);
  }
  for (let w = 0; w < lv.words.length; w++) expect(lv.fromFull(lv.toFull(w))).toBeLessThanOrEqual(w);
});

test('entries for unknown blocks or headings are ignored', () => {
  const lv = buildLevel(full, words, 'condensed', [{ blockId: 'nope', text: 'x' }, { blockId: 'b1', text: 'Not a heading rewrite' }, { blockId: 'b0', text: 'Kept.' }]);
  expect(lv.doc.blocks.map((b) => b.id)).toEqual(['c-b0', 'b1', 'b3']);
});
