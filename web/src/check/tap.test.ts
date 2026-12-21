import { expect, test } from 'bun:test';
import { onField, tapPoint } from './tap.ts';

const check = { width: 420, height: 640 };

test('a tap on the picture at its natural size is the same point in the tab', () => {
  expect(tapPoint(check, { left: 0, top: 0, width: 420, height: 640 }, 210, 200)).toEqual({ x: 210, y: 200 });
});
test('a picture shown smaller, and moved, still maps to the tab\'s own pixels', () => {
  expect(tapPoint(check, { left: 15, top: 90, width: 210, height: 320 }, 15 + 105, 90 + 100)).toEqual({ x: 210, y: 200 });
});
test('a tap outside the picture lands on its edge', () => {
  expect(tapPoint(check, { left: 10, top: 10, width: 420, height: 640 }, 0, 9999)).toEqual({ x: 0, y: 640 });
});

test('a tap on a text field, or a finger-width beside it, counts as on the field', () => {
  const fields = [{ x: 20, y: 20, width: 200, height: 30 }];
  expect([onField(fields, { x: 100, y: 35 }), onField(fields, { x: 224, y: 54 }), onField(fields, { x: 100, y: 80 }), onField([], { x: 100, y: 35 })]).toEqual([true, true, false, false]);
});
