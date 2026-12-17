import { expect, test } from 'bun:test';
import { linkFor, readLocation } from './link.ts';

const at = (href: string) => { const u = new URL(href, 'http://r'); return readLocation({ pathname: u.pathname, search: u.search }); };

test('an article address is the path, written plainly', () => {
  expect(linkFor('https://paulgraham.com/superlinear.html')).toBe('/https://paulgraham.com/superlinear.html');
  expect(at('/https://paulgraham.com/superlinear.html').url).toBe('https://paulgraham.com/superlinear.html');
});
test("the article's own query survives; the reader's switches are taken out", () => {
  const link = linkFor('https://example.com/a/b?id=7&q=x%20y', new URLSearchParams('live=1&scrub=6'));
  expect(link).toBe('/https://example.com/a/b?id=7&q=x%20y&live=1&scrub=6');
  const back = at(link);
  expect(back.url).toBe('https://example.com/a/b?id=7&q=x%20y');
  expect([back.opts.get('live'), back.opts.get('scrub')]).toEqual(['1', '6']);
});
test('round trip for awkward addresses', () => {
  for (const u of ['https://en.wikipedia.org/wiki/Caf%C3%A9_(disambiguation)', 'http://example.com:8080/x//y/', 'https://substack.com/@richardngo/p-157707561', 'https://example.com/']) expect(at(linkFor(u)).url).toBe(u);
});
test('forgiving input: no scheme, a squeezed slash, an encoded address, the old ?url= form', () => {
  expect(at('/paulgraham.com/greatwork.html').url).toBe('https://paulgraham.com/greatwork.html');
  expect(at('/https:/paulgraham.com/greatwork.html').url).toBe('https://paulgraham.com/greatwork.html');
  expect(at('/https%3A%2F%2Fpaulgraham.com%2Fgreatwork.html').url).toBe('https://paulgraham.com/greatwork.html');
  const old = at('/?url=https%3A%2F%2Fpaulgraham.com%2Fgreatwork.html&scrub=3');
  expect([old.url, old.legacy, old.opts.get('scrub')]).toEqual(['https://paulgraham.com/greatwork.html', true, '3']);
});
test('the front page and things that are not addresses', () => {
  expect(at('/').url).toBeNull();
  expect(at('/favicon.ico').url).toBe('https://favicon.ico/'); // looks like a host; harmless
  expect(at('/nonsense').url).toBeNull();
});
