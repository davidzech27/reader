import { expect, test } from 'bun:test';
import { shorten } from './index.ts';

const words = (n: number, w = 'word') => Array.from({ length: n }, () => w).join(' ');
const version = (sizes: number[]) => ({ title: 'T', sections: sizes.map((n, i) => ({ blockId: `b${i}`, title: `S${i}`, text: words(n) })) });
const never = new AbortController().signal;
/** A stand-in for Claude that answers with the given replies in turn and records what it was asked. */
function claude(...replies: string[]) {
  const asked: { system: string; user: string }[] = [];
  const ask = async (system: string, user: string, onText: (t: string) => void) => { asked.push({ system, user }); onText(replies[Math.min(asked.length - 1, replies.length - 1)]); };
  return { ask, asked };
}

test('merged sections are anchored to the first section they stand for', async () => {
  const c = claude('0|Start and middle|Short one.\n[2]|End|Short two.\n');
  expect(await shorten(version([100, 100, 100]), never, c.ask)).toEqual([{ blockId: 'b0', title: 'Start and middle', text: 'Short one.' }, { blockId: 'b2', title: 'End', text: 'Short two.' }]);
  expect(c.asked[0].user).toContain('=== section [1]: S1 ===');
});

test('END means there is no shorter level; so does a version that is already tiny', async () => {
  expect(await shorten(version([100, 100]), never, claude('END').ask)).toBeNull();
  const c = claude('0|x|y');
  expect(await shorten(version([50, 50]), never, c.ask)).toBeNull();
  expect(c.asked.length).toBe(0); // not even asked
});

test('a reply that barely shortens is not a level', async () => {
  expect(await shorten(version([100, 100]), never, claude(`0|A|${words(90)}\n1|B|${words(90)}`).ask)).toBeNull();
});

test('an unreadable reply gets one more try, then is an error', async () => {
  const c = claude('Sure! Here is a shorter version.', '0|All of it|Short.');
  expect(await shorten(version([100, 100]), never, c.ask)).toEqual([{ blockId: 'b0', title: 'All of it', text: 'Short.' }]);
  expect(c.asked.length).toBe(2);
  await expect(shorten(version([100, 100]), never, claude('no idea').ask)).rejects.toThrow('not with a shorter version');
});

test('lines out of order, repeated or for unknown sections are dropped', async () => {
  expect((await shorten(version([100, 100, 100]), never, claude('1|B|two.\n0|A|one.\n1|B again|x.\n7|Nope|x.\n2|C|three.').ask))!.map((e) => e.blockId)).toEqual(['b1', 'b2']);
});

test('a long version is written in parts, and a part may not end the ladder', async () => {
  const c = claude('END');
  await expect(shorten(version([1500, 1500, 1500]), never, c.ask)).rejects.toThrow();
  expect(c.asked.length).toBeGreaterThan(1);
  expect(c.asked[0].system).not.toContain('END');
  expect(c.asked[0].user).toContain('part 1 of');
});
