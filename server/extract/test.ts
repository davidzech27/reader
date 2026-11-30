/**
 * Extraction tests.
 *   npx tsx server/extract/test.ts          block conversion on the HTML fixtures (no network, no browser)
 *   npx tsx server/extract/test.ts --e2e    + the HTTP endpoints against a local fixture server:
 *                                           SSRF guard, browser fallback, theme, asset proxy, cache.
 */
import { createReadStream, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { blockSpeechText, isTextBlock, tokenize } from '../../shared/contracts.ts';
import type { Block, ReaderDocument } from '../../shared/contracts.ts';
import { extractArticle, htmlToBlocks, parseSrcset } from './blocks.ts';
import { isBlockedIp } from './net.ts';
import { parseFontFaces, schemeFor } from './theme.ts';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');
const PAGE = 'https://example.com/posts/keeper';

let passed = 0;
const failures: string[] = [];
function check(name: string, cond: unknown, detail?: unknown): void {
  if (cond) passed++;
  else {
    failures.push(name);
    console.error(`  FAIL ${name}${detail !== undefined ? `\n       got: ${JSON.stringify(detail)?.slice(0, 600)}` : ''}`);
  }
}
function eq(name: string, got: unknown, want: unknown): void {
  check(name, JSON.stringify(got) === JSON.stringify(want), got);
}
const load = (name: string) => extractArticle(readFileSync(join(FIXTURES, name), 'utf8'), PAGE)!;
const kinds = (blocks: Block[]) => blocks.map((b) => b.kind).join(' ');
const text = (b: Block | undefined) => (b && isTextBlock(b) ? blockSpeechText(b) : '');
const assetOf = (src: string) => new URL(src, 'http://reader.local').searchParams.get('url');

function unit(): void {
  console.log('article.html');
  {
    const a = load('article.html');
    const b = a.blocks;
    eq('title without site suffix', a.title, "The Keeper's Journal");
    eq('metadata', [a.byline, a.siteName, a.publishedAt, a.lang, a.dir], ['Ada Marsh', 'Example Review', '2024-03-05T08:30:00.000Z', 'en-GB', 'ltr']);
    eq(
      'block kinds in reading order',
      kinds(b),
      'paragraph heading paragraph quote quote paragraph listItem listItem listItem listItem listItem listItem listItem rule heading paragraph code image table paragraph',
    );
    eq('stable ids b0..bn', b.map((x) => x.id), b.map((_, i) => `b${i}`));
    check('title not repeated as a block', !b.some((x) => x.kind === 'heading' && text(x) === "The Keeper's Journal"));
    check('nav/footer chrome dropped', !b.some((x) => /Privacy|About/.test(text(x))));
    const lede = b[0] as any;
    eq('nested marks', lede.inlines.filter((i: any) => i.marks).map((i: any) => [i.text, i.marks]), [['plainly', ['em']], ['never ', ['strong']], ['once', ['em', 'strong']]]);
    eq('link resolved absolute', lede.inlines.find((i: any) => i.href)?.href, 'https://example.com/archive/tins?x=1#top');
    check('citation marker [1] dropped', !text(lede).includes('[1]') && text(lede).endsWith('a biscuit tin.'));
    eq('heading level + edit-section junk removed', [(b[1] as any).level, text(b[1])], [2, 'A day on the rock']);
    eq('blockquote paragraphs', [text(b[3]), text(b[4])], ['The lamp does not care whether you slept.', 'It only cares that it is lit.']);
    eq(
      'list items: ordered/position/depth (start=3, nested ul)',
      b.filter((x) => x.kind === 'listItem').map((x: any) => [x.ordered, x.position, x.depth, text(x)]),
      [
        [true, 3, 0, 'Trim the wicks before 06:00.'], [true, 4, 0, 'Wind the clockwork.'],
        [false, 1, 1, 'Check the weights'], [false, 2, 1, 'Oil the governor'],
        [true, 5, 0, 'Log the weather.'], [false, 1, 0, 'Oil'], [false, 2, 0, 'Tinned milk'],
      ],
    );
    eq('inline code mark', (b[6] as any).inlines[1], { text: '06:00', marks: ['code'] });
    eq('code block', b[16], { id: 'b16', kind: 'code', text: 'def entry(day):\n    return f"{day}: wind N, lamp lit"', language: 'python' });
    const img = b[17] as any;
    eq('image proxied + dimensions', [assetOf(img.src), img.alt, img.width, img.height], ['https://example.com/img/lighthouse.jpg', 'A lighthouse at dusk', 800, 533]);
    check('image src goes through /api/asset with referer hint', img.src.startsWith('/api/asset?url=') && img.src.endsWith('&ref=https%3A%2F%2Fexample.com'));
    eq('srcset rewritten', img.srcset.split(', ').map((c: string) => [assetOf(c.split(' ')[0]), c.split(' ')[1]]), [
      ['https://example.com/img/lighthouse-400.jpg', '400w'], ['https://example.com/img/lighthouse-800.jpg', '800w'],
    ]);
    eq('figcaption -> caption inlines', img.caption, [
      { text: 'The light at dusk, photographed from the ' }, { text: 'supply boat', href: 'https://boats.example.org/supply' }, { text: '.' },
    ]);
    const table = (b[18] as any).html as string;
    check('table sanitized (no script/handlers/styles/js: urls)', !/script|onclick|style|javascript|alert/i.test(table), table);
    check('table keeps structure, colspan, scope, safe links', /<th scope="col">Year<\/th>/.test(table) && /<td colspan="2"><a href="https:\/\/example.com\/totals">All years<\/a><\/td>/.test(table) && /<strong>logged<\/strong>/.test(table), table);
    check('no empty blocks', b.every((x) => !isTextBlock(x) || text(x).length > 0));
    const words = tokenize({ blocks: b });
    check('tokenize() yields contiguous words', words.length > 200 && words.every((w, i) => w.index === i));
  }

  console.log('lazy.html');
  {
    const b = load('lazy.html').blocks;
    const imgs = b.filter((x) => x.kind === 'image') as any[];
    eq('lazy images resolved (data-src, data-srcset, noscript, picture; base href honoured)', imgs.map((i) => [assetOf(i.src), i.alt]), [
      ['https://cdn.example.net/site/photos/one.jpg', 'One'],
      ['https://cdn.example.net/site/photos/two-1200.jpg', 'Two'],
      ['https://images.example.org/three.jpg', 'Three'],
      ['https://cdn.example.net/site/photos/four.jpg', 'Four'],
      ['https://cdn.example.net/site/photos/four.jpg?w=1200&crop=1', 'Four again'],
    ]);
    eq('data-srcset candidates', imgs[1].srcset.split(', ').map((c: string) => c.split(' ')[1]), ['480w', '1200w', '2400w']);
    eq('picture <source> srcset', imgs[3].srcset.split(', ').map((c: string) => assetOf(c.split(' ')[0])), [
      'https://cdn.example.net/site/photos/four.avif', 'https://cdn.example.net/site/photos/four@2x.avif',
    ]);
    check('tracking pixel + icon dropped', !imgs.some((i) => /pixel|share/.test(i.src)));
    check('emoji image becomes text', text(b[b.length - 1]).startsWith('Smile 🙂 and go on.'));
  }

  console.log('embeds.html');
  {
    const b = load('embeds.html').blocks;
    const e = b.filter((x) => x.kind === 'embed') as any[];
    eq('embed types', e.map((x) => x.embedType), ['iframe', 'video', 'audio', 'iframe']);
    eq('youtube iframe keeps original absolute URL', [e[0].src, e[0].title, e[0].width, e[0].height], ['https://www.youtube.com/embed/dQw4w9WgXcQ', 'A talk about lighthouses', 560, 315]);
    eq('video: mp4 source preferred, proxied, poster proxied', [assetOf(e[1].src), assetOf(e[1].poster), e[1].width], ['https://example.com/media/clip.mp4', 'https://example.com/media/poster.jpg', 640]);
    eq('audio: relative src resolved, figcaption as title', [assetOf(e[2].src), e[2].title], ['https://example.com/posts/media/foghorn.mp3', 'The foghorn, recorded in 1962']);
    eq('lazy iframe (data-src)', e[3].src, 'https://player.vimeo.com/video/123456');
    check('ad + about:blank iframes dropped', !JSON.stringify(b).includes('doubleclick') && !JSON.stringify(b).includes('about:blank'));
  }

  console.log('brlayout.html');
  {
    const a = load('brlayout.html');
    const b = a.blocks;
    eq('<br><br> runs split into paragraphs through a layout table', kinds(b), 'paragraph paragraph paragraph paragraph paragraph paragraph paragraph');
    eq('first paragraph', text(b[0]), 'March 2021');
    check('title banner image not repeated', !b.some((x) => x.kind === 'image'));
    eq('single <br> kept as newline inside the block', (b[5] as any).inlines.map((i: any) => i.text), ['[1] The tins were biscuit tins.', '\n', 'They rusted.']);
    eq('speech text collapses the newline', text(b[5]), '[1] The tins were biscuit tins. They rusted.');
  }

  console.log('fragments');
  {
    const opts = { baseUrl: PAGE };
    eq('whitespace collapsed, empty blocks dropped', htmlToBlocks('<p>  a\n   b <b> c</b>  </p><p>&nbsp;</p><div> </div><h2></h2>', opts), [
      { id: 'b0', kind: 'paragraph', inlines: [{ text: 'a b ' }, { text: 'c', marks: ['strong'] }] },
    ]);
    eq('bare text + inline siblings form one paragraph', kinds(htmlToBlocks('<div>Hello <a href="x">there</a> friend<p>Next</p></div>', opts)), 'paragraph paragraph');
    eq('rules: no leading/trailing/duplicate', kinds(htmlToBlocks('<hr><p>a</p><hr><hr><p>b</p><hr>', opts)), 'paragraph rule paragraph');
    eq('unsafe link schemes dropped', (htmlToBlocks('<p><a href="javascript:alert(1)">x</a></p>', opts)[0] as any).inlines, [{ text: 'x' }]);
    eq('hidden content skipped', htmlToBlocks('<p>seen</p><p hidden>no</p><p style="display:none">no</p>', opts).length, 1);
    eq('li with two paragraphs', htmlToBlocks('<ol><li><p>one</p><p>more</p></li><li>two</li></ol>', opts).map((x: any) => [x.kind, x.position]), [['listItem', 1], ['paragraph', undefined], ['listItem', 2]]);
    eq('pre with <br> and data-lang', htmlToBlocks('<pre data-lang="JS">a<br>b</pre>', opts)[0], { id: 'b0', kind: 'code', text: 'a\nb', language: 'js' });
    eq('srcset with commas inside URLs', parseSrcset('https://x/a,w_300.jpg 300w, https://x/b,w_600.jpg 600w').map((c) => [c.url, c.w]), [['https://x/a,w_300.jpg', 300], ['https://x/b,w_600.jpg', 600]]);
    eq('srcset without spaces after commas', parseSrcset('a.jpg 1x,b.jpg 2x').map((c) => c.url), ['a.jpg', 'b.jpg']);
  }

  console.log('theme helpers');
  {
    const css = readFileSync(join(FIXTURES, 'themed.css'), 'utf8');
    const faces = parseFontFaces(css, 'https://site.example/css/themed.css', (u) => `P:${u}`);
    eq('@font-face: woff2 preferred, URLs resolved against the sheet + proxied', faces, [
      { family: 'Fixture Serif', src: 'P:https://site.example/css/fonts/serif.woff2', format: 'woff2', weight: '400', style: 'normal', unicodeRange: 'U+0000-00FF' },
      { family: 'Fixture Display', src: 'P:https://site.example/css/fonts/display.woff2?v=3', format: 'woff2', weight: '700 900' },
    ]);
    eq('data: font urls with semicolons survive', parseFontFaces('@font-face{font-family:X;src:url(data:font/woff2;base64,AAAA) format("woff2")}', PAGE, (u) => u)[0]?.src, 'data:font/woff2;base64,AAAA');
    eq('colour scheme from background luminance', [schemeFor('#101418'), schemeFor('#fbfaf7'), schemeFor('rgb(30, 30, 46)')], ['dark', 'light', 'dark']);
  }

  console.log('ssrf ranges');
  {
    const bad = ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.100.100.200', '0.0.0.0', '224.0.0.1', '255.255.255.255',
      '::1', '::', 'fe80::1', 'fd00:ec2::254', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '64:ff9b::7f00:1', 'ff02::1', 'not-an-ip'];
    const good = ['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:4700:4700::1111', '1.1.1.1'];
    eq('private/loopback/link-local/metadata blocked', bad.filter((ip) => !isBlockedIp(ip)), []);
    eq('public addresses allowed', good.filter((ip) => isBlockedIp(ip)), []);
  }
}

/* ───────────────────────── e2e ───────────────────────── */

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.png': 'image/png',
  '.woff2': 'application/octet-stream', // deliberately generic, like many CDNs
};

async function e2e(): Promise<void> {
  const seen: string[] = [];
  let upgrades = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    seen.push(`${req.method} ${url.pathname}`);
    if (url.pathname === '/to-metadata') return void res.writeHead(302, { location: 'http://169.254.169.254/latest/meta-data/' }).end();
    if (url.pathname === '/to-article') return void res.writeHead(301, { location: '/article.html' }).end();
    if (url.pathname === '/referer.png') {
      // hotlink-protected image: only served when the Referer is the "site"
      if (req.headers.referer !== 'https://site.example/') return void res.writeHead(403).end();
      url.pathname = '/img/pixel.png';
    }
    const file = normalize(join(FIXTURES, url.pathname));
    try {
      if (!file.startsWith(FIXTURES)) throw new Error('outside');
      const size = statSync(file).size;
      const type = MIME[extname(file)] ?? 'application/octet-stream';
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      if (m) {
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
        res.writeHead(206, { 'content-type': type, 'content-length': end - start + 1, 'content-range': `bytes ${start}-${end}/${size}`, 'accept-ranges': 'bytes' });
        return void createReadStream(file, { start, end }).pipe(res);
      }
      res.writeHead(200, { 'content-type': type, 'content-length': size, 'accept-ranges': 'bytes', etag: '"fixture"' });
      createReadStream(file).pipe(res);
    } catch {
      res.writeHead(404).end();
    }
  });
  server.on('upgrade', (_req, socket) => {
    upgrades++;
    socket.destroy();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const { app } = await import('../index.ts');
  const { closeBrowser } = await import('./browser.ts');
  const api = (path: string, url: string, init?: RequestInit) => app.request(`${path}?url=${encodeURIComponent(url)}`, init);
  const errCode = async (r: Response) => [r.status, ((await r.json()) as any)?.error?.code];

  try {
    console.log('e2e: SSRF guard (default settings)');
    delete process.env.ALLOW_LOCAL;
    for (const path of ['/api/extract', '/api/asset']) {
      const cases: [string, number, string][] = [
        [`${origin}/article.html`, 403, 'blocked_host'],
        ['http://localhost/', 403, 'blocked_host'],
        ['http://127.0.0.1/', 403, 'blocked_host'],
        ['http://2130706433/', 403, 'blocked_host'], // decimal 127.0.0.1
        ['http://0x7f.1/', 403, 'blocked_host'],
        ['http://[::1]/', 403, 'blocked_host'],
        ['http://[::ffff:127.0.0.1]/', 403, 'blocked_host'],
        ['http://169.254.169.254/latest/meta-data/', 403, 'blocked_host'],
        ['http://10.0.0.5/', 403, 'blocked_host'],
        ['http://192.168.1.1:8080/', 403, 'blocked_host'],
        ['http://intranet/', 403, 'blocked_host'],
        ['https://example.com:22/', 403, 'blocked_host'],
        ['https://user:pw@example.com/', 400, 'bad_url'],
        ['file:///etc/passwd', 400, 'bad_url'],
        ['ftp://example.com/x', 400, 'bad_url'],
        ['not a url', 400, 'bad_url'],
      ];
      for (const [url, status, code] of cases) eq(`${path} rejects ${url}`, await errCode(await api(path, url)), [status, code]);
    }
    eq('missing url param', await errCode(await app.request('/api/extract')), [400, 'bad_url']);
    check('fixture server untouched while guard is on', seen.length === 0, seen);

    process.env.ALLOW_LOCAL = '1';
    console.log('e2e: redirects are re-validated');
    eq('extract: redirect to metadata address blocked', await errCode(await api('/api/extract', `${origin}/to-metadata`)), [403, 'blocked_host']);
    eq('asset: redirect to metadata address blocked', await errCode(await api('/api/asset', `${origin}/to-metadata`)), [403, 'blocked_host']);
    eq('ALLOW_LOCAL only opens loopback', await errCode(await api('/api/extract', 'http://10.0.0.5/')), [403, 'blocked_host']);

    console.log('e2e: static article (fast path + theme pass)');
    {
      const r = await api('/api/extract', `${origin}/to-article`);
      const doc = (await r.json()) as ReaderDocument;
      eq('200 / static / measured', [r.status, r.headers.get('x-reader-source'), r.headers.get('x-reader-theme'), r.headers.get('x-reader-cache')], [200, 'static', 'measured', 'miss']);
      eq('final URL after redirect', doc.url, `${origin}/article.html`);
      eq('blocks', doc.blocks.length, 20);
      eq('unstyled page measures browser defaults', [doc.theme.colorScheme, doc.theme.background, doc.theme.text], ['light', '#ffffff', '#000000']);
      check('theme pass did not refetch the document or load images', seen.filter((s) => s === 'GET /article.html').length === 1 && !seen.some((s) => s.includes('/img/')), seen);
      const again = await api('/api/extract', `${origin}/to-article`);
      eq('second request served from cache', again.headers.get('x-reader-cache'), 'hit');
    }

    console.log('e2e: JS-rendered shell (browser fallback)');
    {
      seen.length = 0;
      const r = await api('/api/extract', `${origin}/shell.html`);
      const doc = (await r.json()) as ReaderDocument;
      eq('200 / rendered', [r.status, r.headers.get('x-reader-source'), r.headers.get('x-reader-theme')], [200, 'rendered', 'measured']);
      eq('rendered blocks', kinds(doc.blocks ?? []), 'paragraph paragraph paragraph heading paragraph');
      eq('title', doc.title, 'Rendered by script');
      eq('theme measured on rendered DOM', [doc.theme.background, doc.theme.text, doc.theme.link, doc.theme.bodyFont.family], ['#fffdf5', '#2b2b2b', '#0a7d33', 'Verdana, sans-serif']);
      check('browser could not reach the network on its own (no WebSocket, no image request)', upgrades === 0 && !seen.some((s) => /probe/.test(s)), { upgrades, seen });
    }

    console.log('e2e: dark theme + webfonts');
    {
      const r = await api('/api/extract', `${origin}/themed.html`);
      const t = ((await r.json()) as ReaderDocument).theme;
      eq('colours (background found by walking up through transparent ancestors)', [t.colorScheme, t.background, t.text, t.link, t.accent], ['dark', '#101418', '#e6e1d7', '#7fd1ff', '#ff6b35']);
      eq('body font', t.bodyFont, { family: '"Fixture Serif", Georgia, serif', weight: 400, lineHeight: 1.6, letterSpacing: '0.01em' });
      eq('heading font', t.headingFont, { family: '"Fixture Display", "Helvetica Neue", sans-serif', weight: 800, lineHeight: 1.1, letterSpacing: '-0.02em' });
      eq('font faces: only used families, woff2, proxied', t.fontFaces.map((f) => [f.family, f.format, assetOf(f.src), f.weight]), [
        ['Fixture Serif', 'woff2', `${origin}/fonts/serif.woff2`, '400'],
        ['Fixture Display', 'woff2', `${origin}/fonts/display.woff2?v=3`, '700 900'],
      ]);
      const font = await app.request(t.fontFaces[0].src);
      eq('font via /api/asset (octet-stream upstream -> font/woff2, CORS)', [font.status, font.headers.get('content-type'), font.headers.get('access-control-allow-origin')], [200, 'font/woff2', '*']);
      eq('font bytes intact', (await font.text()).slice(0, 4), 'wOF2');
    }

    console.log('e2e: asset proxy');
    {
      const img = await api('/api/asset', `${origin}/img/pixel.png`);
      eq('image 200 + headers', [img.status, img.headers.get('content-type'), img.headers.get('content-length'), img.headers.get('etag'), /max-age=\d+/.test(img.headers.get('cache-control') ?? '')], [200, 'image/png', '70', '"fixture"', true]);
      eq('image bytes', (await img.arrayBuffer()).byteLength, 70);
      const part = await api('/api/asset', `${origin}/img/pixel.png`, { headers: { range: 'bytes=10-19' } });
      eq('Range forwarded -> 206', [part.status, part.headers.get('content-range'), (await part.arrayBuffer()).byteLength], [206, 'bytes 10-19/70', 10]);
      eq('non-asset content type refused', await errCode(await api('/api/asset', `${origin}/article.html`)), [415, 'upstream_error']);
      eq('upstream 404 -> 404', await errCode(await api('/api/asset', `${origin}/img/nope.png`)), [404, 'upstream_error']);
      const hot = await app.request(`/api/asset?url=${encodeURIComponent(`${origin}/referer.png`)}&ref=${encodeURIComponent('https://site.example')}`);
      eq('Referer of the source page is sent (hotlink protection)', hot.status, 200);
      await hot.body?.cancel();
    }

    console.log('e2e: not an article');
    eq('non-HTML -> not_article', await errCode(await api('/api/extract', `${origin}/img/pixel.png`)), [422, 'not_article']);
    eq('upstream 404 -> upstream_error', await errCode(await api('/api/extract', `${origin}/missing.html`)), [502, 'upstream_error']);
  } finally {
    delete process.env.ALLOW_LOCAL;
    await closeBrowser();
    server.close();
    server.closeAllConnections();
  }
}

unit();
if (process.argv.includes('--e2e')) await e2e();
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
