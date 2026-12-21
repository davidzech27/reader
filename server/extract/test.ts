/**
 * Extraction tests.
 *   bun server/extract/test.ts          block conversion on the HTML fixtures (no network, no browser)
 *   bun server/extract/test.ts --e2e    + the HTTP endpoints against a local fixture server: SSRF guard,
 *                                       page loading through headless Chromium, theme, asset proxy, cache.
 *                                       Needs Chromium (`bunx playwright install chromium`, or CHROMIUM_PATH).
 */
import { createReadStream, mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { blockSpeechText, isTextBlock, tokenize } from '../../shared/contracts.ts';
import type { Block, ReaderDocument } from '../../shared/contracts.ts';
import {
  archivedAssetUrl, archiveTodayContent, parseWayback, timestampToIso, unwrapArchiveUrl, waybackSnapshot,
} from './archive.ts';
import { extractArticle, htmlToBlocks, parseSrcset } from './blocks.ts';
import { ReaderError } from './net.ts';
import { archivable, extractArchived } from './pipeline.ts';
import { decide } from './routes.ts';
import type { RouteState } from './routes.ts';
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
    eq('<br><br> runs split into paragraphs through a layout table', kinds(b), 'paragraph paragraph paragraph paragraph heading paragraph paragraph');
    check('a footnote mark in <font> stays in its paragraph', text(b[1]).endsWith('counted tins. [1]'), text(b[1]));
    eq('a paragraph that is only a bold label is a heading', text(b[4]), 'Notes');
    check('a footnote mark links to its note inside the reader', (b[1] as any).inlines.some((i: any) => i.href === '#f1n') && (b[5] as any).anchors?.includes('f1n'), b[5]);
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
    eq('an inline element the page shows on its own line is not run into the words before it', htmlToBlocks('<h3>1. Memory is not one system<em data-reader-own-line="">and almost nothing impairs all of it</em></h3><p><span data-reader-own-line="">One line</span><span data-reader-own-line="">and another</span> then the rest</p>', opts).map((b: any) => [b.kind, b.inlines.map((i: any) => i.text)]), [
      ['heading', ['1. Memory is not one system', '\n', 'and almost nothing impairs all of it']],
      ['paragraph', ['One line', '\n', 'and another', '\n', 'then the rest']],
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


/* ───────────────────────── Wayback stand-in ───────────────────────── */

const WB = 'https://web.archive.org';
const TS = '20240312101500';

/**
 * Rewrites a page the way the Wayback Machine replays it (modelled on its documented behaviour, not captured
 * from it): src/href/srcset/poster become /web/<ts><modifier>/<absolute original>, its scripts and stylesheet
 * are added to <head>, and — unless `frame` (the if_ form) — its toolbar is inserted at the top of <body>.
 * Lazy-loading data-* attributes are left alone, as on the real thing.
 */
function wrapWayback(html: string, original: string, ts: string, o: { frame?: boolean; prefix?: string; local?: boolean } = {}): string {
  const prefix = o.prefix ?? '';
  // `local`: keep the archive's scripts on the page's own host, so a browser test makes no outside requests.
  const [inc, stat] = o.local ? ['/_static/js/includes', '/_static'] : ['//archive.org/includes', 'https://web-static.archive.org/_static'];
  const MODS: Record<string, string> = { img: 'im_', source: 'im_', video: 'im_', audio: 'im_', link: 'cs_', script: 'js_', iframe: 'if_', a: '', base: '' };
  const baseHref = /<base\b[^>]*\bhref=["']?([^"'\s>]+)/i.exec(html)?.[1];
  const base = baseHref ? new URL(baseHref, original).href : original;
  const wrap = (raw: string, mod: string) => {
    if (!raw.trim() || /^(data:|#|mailto:|javascript:|about:|blob:)/i.test(raw.trim())) return raw;
    try { return `${prefix}/web/${ts}${mod}/${new URL(raw.trim(), mod === '' && /^<base/i.test(tagNow) ? original : base).href}`; } catch { return raw; }
  };
  let tagNow = '';
  let out = html.replace(/<(img|source|video|audio|link|script|iframe|a|base)\b[^>]*>/gi, (tag, name: string) => {
    const mod = MODS[name.toLowerCase()];
    tagNow = tag;
    return tag.replace(/(?<![-\w])(src|href|poster|srcset)=("[^"]*"|'[^']*'|[^\s>]+)/gi, (_m, attr: string, val: string) => {
      const v = /^["']/.test(val) ? val.slice(1, -1) : val;
      if (attr.toLowerCase() !== 'srcset') return `${attr}="${wrap(v, mod)}"`;
      return `${attr}="${v.split(',').map((c) => c.trim().replace(/^\S+/, (u) => wrap(u, mod))).join(', ')}"`;
    });
  });
  const head = `<script src="${inc}/athena.js" type="text/javascript"></script>
<script type="text/javascript">window.addEventListener('DOMContentLoaded',function(){try{var v=archive_analytics.values;v.service='wb';}catch(e){}});</script>
<script type="text/javascript" src="${stat}/js/bundle-playback.js?v=1" charset="utf-8"></script>
<script type="text/javascript" src="${stat}/js/wombat.js?v=1" charset="utf-8"></script>
<script>window.RufflePlayer=window.RufflePlayer||{};</script>
<script type="text/javascript">window.__wm=window.__wm||{init(){},wombat(){},rw(){},bt(){}};__wm.init("https://web.archive.org/web");__wm.wombat("${original}","${ts}","https://web.archive.org/","web","https://web-static.archive.org/_static/","1");</script>
<link rel="stylesheet" type="text/css" href="${prefix}/_static/css/banner-styles.css?v=1" />
<link rel="stylesheet" type="text/css" href="${prefix}/_static/css/iconochive.css?v=1" />
<!-- End Wayback Rewrite JS Include -->
`;
  const toolbar = `<!-- BEGIN WAYBACK TOOLBAR INSERT -->
<script>__wm.rw(0);</script>
<div id="wm-ipp-base" lang="en" style="display:block;direction:ltr;"><div id="wm-ipp"><div id="donato"><p>Please donate to the Internet Archive. We ask only once a year, and we need your help to keep the Wayback Machine online for the many people who rely on it every single day of the week.</p></div>
<div id="wm-ipp-inside"><a href="/web/" title="Wayback Machine home page">The Wayback Machine</a> <a href="/web/20240101000000*/${original}"><strong>731 captures</strong></a> <span>12 Mar 2024 - 9 Nov 2026</span></div></div></div><div id="wm-ipp-print">The Wayback Machine - ${WB}/web/${ts}/${original}</div>
<script type="text/javascript">__wm.bt(700,27,25,2,"web","${original}","${ts}",1996,"https://web-static.archive.org/_static/",["https://web-static.archive.org/_static/css/banner-styles.css?v=1"], false);__wm.rw(1);</script>
<!-- END WAYBACK TOOLBAR INSERT -->
`;
  out = out.replace(/<head\b[^>]*>/i, (m) => m + head);
  if (!o.frame) out = out.replace(/<body\b[^>]*>/i, (m) => m + toolbar);
  return out + `\n<!--\n     FILE ARCHIVED ON 10:15:00 Mar 12, 2024 AND RETRIEVED FROM THE\n     INTERNET ARCHIVE ON 08:00:00 Dec 14, 2026.\n-->`;
}

/** What plain extraction produced, with every proxied asset moved to its archived copy. */
function expectArchived(value: unknown, ts: string, wb = WB): unknown {
  return JSON.parse(JSON.stringify(value).replace(/\/api\/asset\?url=([^&"\s,]+)&ref=[^"\s,\\]+/g, (_m, u: string) =>
    `/api/asset?url=${encodeURIComponent(`${wb}/web/${ts}im_/${decodeURIComponent(u)}`)}&ref=${encodeURIComponent(wb)}`));
}

/** A page in archive.today's shape (synthetic: the real service cannot be reached from the test machine). */
function archiveTodayPage(archive: string, site = 'https://example.com'): string {
  const body = readFileSync(join(FIXTURES, 'themed.html'), 'utf8').replace(/^[\s\S]*<body>/, '').replace(/<\/body>[\s\S]*$/, '')
    .replace(/href="\/(\w+)"/g, `href="${archive}/o/AbC12/${site}/$1"`);
  return `<!doctype html><html lang="en"><head><title>Night Watch</title><style>body{font-family:Arial;background:#EEE;color:#333}a{color:#1D2D40}</style></head><body><center>
<div id="HEADER" style="background:#fff;font-family:Arial"><form><input name="q" value="${site}/posts/keeper"></form>
<table><tr><td>archive.today webpage capture</td><td>Saved from <a href="${site}/posts/keeper">example.com</a></td><td><time itemprop="pubdate" datetime="2024-03-12T10:15:00Z">12 Mar 2024 10:15:00 UTC</time></td></tr>
<tr><td>All snapshots from host example.com</td><td><a href="/AbC12/share">share</a> <a href="/AbC12/abuse">report bug or abuse</a> Buy me a coffee</td></tr></table></div>
<div id="CONTENT" style="width:1028px"><div class="html1" style="width:1024px"><div class="body" style="background-color:rgb(16,20,24);color:rgb(230,225,215);font-family:'Times New Roman'">${body}</div></div></div>
<div id="FOOTER">archive.today</div></center></body></html>`;
}

function archiveUnit(): void {
  console.log('archived copies: URLs');
  {
    eq('wayback URL taken apart', parseWayback(`${WB}/web/${TS}if_/https://example.com/a?b=1#c`), { ts: TS, mod: 'if_', original: 'https://example.com/a?b=1#c' });
    eq('scheme-less and collapsed originals repaired', [parseWayback(`${WB}/web/2016/example.com/a`)?.original, parseWayback(`http://web.archive.org/web/${TS}/http:/example.com/a`)?.original], ['http://example.com/a', 'http://example.com/a']);
    eq('archive path resolved against the original site is still recognised', parseWayback(`https://example.com/web/${TS}im_/https://cdn.example.com/a.png`), { ts: TS, mod: 'im_', original: 'https://cdn.example.com/a.png' });
    eq('ordinary URLs are not archive URLs', [parseWayback('https://example.com/web/2016/about'), parseWayback('https://example.com/web/design/http://x.test/'), parseWayback(`${WB}/details/foo`)], [null, null, null]);
    eq('links unwrapped to the original', [
      unwrapArchiveUrl(`${WB}/web/${TS}/https://example.com/next?page=2`),
      unwrapArchiveUrl(`https://example.com/web/${TS}/https://other.example/x`),
      unwrapArchiveUrl('https://archive.ph/o/AbC12/https://example.com/next?page=2'),
      unwrapArchiveUrl('https://example.com/plain'),
      unwrapArchiveUrl('mailto:a@example.com'),
    ], ['https://example.com/next?page=2', 'https://other.example/x', 'https://example.com/next?page=2', 'https://example.com/plain', 'mailto:a@example.com']);
    const snap = waybackSnapshot('https://example.com/post', TS);
    eq('snapshot URL forms (if_ to open, id_ raw, plain link)', [snap.openUrl, snap.rawUrl, snap.snapshotUrl, snap.capturedAt], [
      `${WB}/web/${TS}if_/https://example.com/post`, `${WB}/web/${TS}id_/https://example.com/post`, `${WB}/web/${TS}/https://example.com/post`, '2024-03-12T10:15:00.000Z',
    ]);
    eq('assets always come from the archive', [
      archivedAssetUrl('https://example.com/a.png', snap),
      archivedAssetUrl(`${WB}/web/20230101000000im_/https://example.com/a.png`, snap),
      archivedAssetUrl(`https://example.com/web/20230101000000cs_/https://example.com/f.woff2`, snap),
      archivedAssetUrl(`${WB}/web/${TS}/https://example.com/a.png`, snap),
      archivedAssetUrl('data:image/png;base64,AAAA', snap),
    ], [
      `${WB}/web/${TS}im_/https://example.com/a.png`, `${WB}/web/20230101000000im_/https://example.com/a.png`,
      `${WB}/web/20230101000000cs_/https://example.com/f.woff2`, `${WB}/web/${TS}im_/https://example.com/a.png`, 'data:image/png;base64,AAAA',
    ]);
    eq('partial timestamps', [timestampToIso('2016'), timestampToIso('20160111110916')], ['2016-01-01T00:00:00.000Z', '2016-01-11T11:09:16.000Z']);
    eq('which live failures send us to the archives', [
      archivable(new ReaderError('upstream_error', 'x.test responded with HTTP 404')), archivable(new ReaderError('upstream_error', 'x.test responded with HTTP 410')),
      archivable(new ReaderError('upstream_error', 'x.test responded with HTTP 503')), archivable(new ReaderError('upstream_error', 'x.test responded with HTTP 403')),
      archivable(new ReaderError('fetch_failed', 'dns')), archivable(new ReaderError('not_article', 'x')), archivable(new ReaderError('blocked_host', 'x')), archivable(new Error('x')),
    ], ['gone', 'gone', 'gone', null, 'gone', 'empty', null, null]);
  }

  console.log('archived copies: a Wayback replay extracts exactly like the page it wraps');
  for (const name of ['article.html', 'embeds.html', 'lazy.html', 'brlayout.html', 'themed.html']) {
    const html = readFileSync(join(FIXTURES, name), 'utf8');
    const plain = extractArticle(html, PAGE)!;
    const want = expectArchived(plain, TS);
    for (const [label, o] of [['toolbar form', {}], ['if_ form', { frame: true }], ['if_ form, absolute archive URLs', { frame: true, prefix: WB }]] as const) {
      const wrapped = wrapWayback(html, PAGE, TS, o);
      const got = extractArchived(wrapped, waybackSnapshot(PAGE, TS), new URL(PAGE), `${WB}/web/${TS}if_/${PAGE}`).article;
      eq(`${name} · ${label}`, got, want);
      const all = JSON.stringify(got);
      check(`${name} · ${label}: nothing of the archive in the text or links`, !/Wayback|captures|donate|Internet Archive/i.test(all) && !/"href":"[^"]*archive\.org/.test(all), all.match(/.{0,60}(Wayback|captures|donate|archive\.org).{0,60}/i)?.[0]);
    }
    // id_ form: the original bytes, resolved against the original address.
    eq(`${name} · id_ form (raw bytes)`, extractArchived(html, waybackSnapshot(PAGE, TS), new URL(PAGE), `${WB}/web/${TS}id_/${PAGE}`).article, want);
  }
  {
    const html = readFileSync(join(FIXTURES, 'article.html'), 'utf8');
    const a = extractArchived(wrapWayback(html, PAGE, TS), waybackSnapshot(PAGE, TS), new URL(PAGE), '').article!;
    const img = a.blocks.find((b) => b.kind === 'image') as any;
    check('images load from the capture, with the archive as Referer', assetOf(img.src)?.startsWith(`${WB}/web/${TS}im_/https://`) && img.src.endsWith(`&ref=${encodeURIComponent(WB)}`), img.src);
    eq('links are the original addresses', (a.blocks[0] as any).inlines.find((i: any) => i.href)?.href, 'https://example.com/archive/tins?x=1#top');
  }

  console.log('archived copies: archive.today (synthetic page in its documented shape)');
  {
    const page = archiveTodayPage('https://archive.ph');
    const inner = archiveTodayContent(page)!;
    eq('capture time read from the header', inner.capturedAt, '2024-03-12T10:15:00.000Z');
    const snap = { source: 'archive.today' as const, original: PAGE, openUrl: `https://archive.ph/newest/${PAGE}`, snapshotUrl: `https://archive.ph/newest/${PAGE}` };
    const r = extractArchived(page, snap, new URL(PAGE), 'https://archive.ph/AbC12');
    const all = JSON.stringify(r.article);
    eq('title + blocks from the snapshot container only', [r.article?.title, kinds(r.article?.blocks ?? [])], ['Night Watch', 'paragraph heading paragraph paragraph']);
    check('nothing of the wrapper extracted', !/archive\.today|Saved from|snapshots|coffee|abuse/i.test(all), all.slice(0, 300));
    eq('outbound links unwrapped', (r.article!.blocks[0] as any).inlines.filter((i: any) => i.href).map((i: any) => i.href), ['https://example.com/a', 'https://example.com/b']);
    eq('snapshot link is the resolved snapshot', [r.snap.snapshotUrl, r.snap.capturedAt], ['https://archive.ph/AbC12', '2024-03-12T10:15:00.000Z']);
    eq('a challenge page is not a snapshot', archiveTodayContent('<html><body><h1>One more step</h1><div class="g-recaptcha"></div></body></html>'), null);
  }
}

function routeUnit(): void {
  console.log('routes: which of the three wins');
  const ok: RouteState<string> = { status: 'ok', value: 'x' }, wait: RouteState<string> = { status: 'pending' }, no: RouteState<string> = { status: 'failed' };
  const final: RouteState<string> = { status: 'failed', final: true };
  const r = (live: RouteState<string> | undefined, wayback: RouteState<string>, today: RouteState<string>) => ({ live, wayback, 'archive.today': today });
  // default: an archived copy before the live page
  eq('default: Wayback wins the moment it has the page, whatever the others are doing', decide('archive', r(wait, ok, wait)), { win: 'wayback' });
  eq('default: a loaded live page waits while an archive is still looking', decide('archive', r(ok, wait, no)), 'wait');
  eq('default: archive.today waits for Wayback, which is preferred', decide('archive', r(ok, wait, ok)), 'wait');
  eq('default: archive.today wins once Wayback has failed', decide('archive', r(ok, no, ok)), { win: 'archive.today' });
  eq('default: the live page wins at once when both archives have failed', decide('archive', r(ok, no, no)), { win: 'live' });
  eq('default: after the head start, a loaded live page is not kept waiting', decide('archive', r(ok, wait, wait), true), { win: 'live' });
  eq('default: after the head start, a live page still loading changes nothing', decide('archive', r(wait, wait, no), true), 'wait');
  eq('default: a gone live page leaves the archives all the time they need', decide('archive', r(no, wait, no), true), 'wait');
  eq('default: a refused live page still gives the archives their head start', [decide('archive', r(final, wait, wait)), decide('archive', r(final, wait, wait), true)], ['wait', 'fail']);
  eq('default: an archived copy makes up even for a refused live page', decide('archive', r(final, no, ok)), { win: 'archive.today' });
  eq('default: nothing anywhere', decide('archive', r(no, no, no)), 'fail');
  // live=1: the live page before the archives
  eq('live: the live page wins the moment it loads', decide('live', r(ok, wait, wait)), { win: 'live' });
  eq('live: a ready archived copy waits for the live page, which is preferred', decide('live', r(wait, ok, ok), true), 'wait');
  eq('live: the copy that was loading alongside is used as soon as the live page is gone', decide('live', r(no, ok, wait)), { win: 'wayback' });
  eq('live: gone, Wayback failed, archive.today has it', decide('live', r(no, no, ok)), { win: 'archive.today' });
  eq('live: a refused live page ends the load; the archives are not an answer to that', decide('live', r(final, ok, wait)), 'fail');
  // archived=1: no live page at all
  eq('archive-only: Wayback, then archive.today, never the live page', [decide('archive-only', r(undefined, wait, ok)), decide('archive-only', r(undefined, no, ok)), decide('archive-only', r(ok, no, no))], ['wait', { win: 'archive.today' }, 'fail']);
}

/* ───────────────────────── e2e ───────────────────────── */

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.png': 'image/png',
  '.woff2': 'application/octet-stream', // deliberately generic, like many CDNs
};


const TS1 = '20240312101501';
/** Stylesheet the stand-in archive adds to every replay: as hostile to measurement as it could possibly be. */
const ARCHIVE_CSS = `html, body, body * { background: #ff00ff !important; color: #00ff00 !important; font-family: "Archive Sans", Arial !important; letter-spacing: 3px !important; }
a { color: #0000ee !important; }
@font-face { font-family: "Archive Sans"; src: url(/_static/fonts/archive-sans.woff2) format("woff2"); }`;

/**
 * The fixture server as the archives. Live pages under /gone/ are 404; their copies are:
 *   /wayback/available           closest capture at TS (redirects to the "actual" capture TS1), except /gone/today/ and /gone/never
 *   /web/<ts>if_/<url>           replayed page (under /gone/hostile/ with the toolbar left in, the worst case)
 *   /web/<ts>id_/<url>           original bytes;  cs_ = stylesheet with url()s rewritten;  im_ etc = the file
 *   /newest/<url>                archive.today: /gone/today/* redirects to the snapshot /AbC12, anything else is 404
 * Requests that are taken and never answered (see below) are noted as DROPPED when the other side hangs up.
 */
function archiveRoutes(rawPath: string, url: URL, res: import('node:http').ServerResponse, origin: string): boolean {
  const send = (status: number, type: string, body: string | Buffer, headers: Record<string, string> = {}) => (res.writeHead(status, { 'content-type': type, ...headers }).end(body), true);
  if (url.pathname.startsWith('/gone/')) return send(404, 'text/html', '<h1>Not Found</h1><p>The page you are looking for has been removed.</p>');
  // /held/<page>: the page loads, and both archives take the request and never answer it.
  if (/^\/(wayback\/available|newest\/)/.test(url.pathname) && rawPath.includes('held')) return true;
  if (url.pathname.startsWith('/stuck/')) return true; // /stuck/<page>: Wayback has it, and the page itself never answers
  if (url.pathname === '/wayback/available') {
    const u = url.searchParams.get('url') ?? '';
    const has = /\/(gone|stuck)\/(?!today\/|never)/.test(u);
    return send(200, 'application/json', JSON.stringify(has
      ? { url: u, archived_snapshots: { closest: { status: '200', available: true, url: `http://web.archive.org/web/${TS}/${u}`, timestamp: TS } } }
      : { url: u, archived_snapshots: {} }));
  }
  if (url.pathname === '/cdx/search/cdx') return send(200, 'application/json', '[["timestamp","original"]]');
  if (url.pathname === '/_static/css/banner-styles.css') return send(200, 'text/css', ARCHIVE_CSS);
  if (url.pathname.startsWith('/_static/')) return send(404, 'text/plain', '');
  if (url.pathname.startsWith('/newest/')) {
    return /\/gone\/today\//.test(rawPath) ? send(302, 'text/plain', '', { location: '/AbC12' }) : send(404, 'text/html', '<h1>No results</h1>');
  }
  if (url.pathname === '/AbC12') return send(200, 'text/html; charset=utf-8', archiveTodayPage(origin, `${origin}/gone/today`));
  const m = /^\/web\/(\d{14})([a-z]{2}_)?\/(https?:\/\/.+)$/.exec(rawPath);
  if (!m) return false;
  const [, ts, mod = '', orig] = m;
  if (ts === TS) return send(302, 'text/plain', '', { location: `/web/${TS1}${mod}/${orig}` });
  const o = new URL(orig);
  const rel = o.pathname.replace(/^\/(?:stuck|gone)\/(hostile\/|today\/)?/, '');
  let file: Buffer;
  try { file = readFileSync(join(FIXTURES, normalize(rel))); } catch { return send(404, 'text/html', '<h1>Wayback Machine has not archived that URL.</h1>'); }
  if (mod === 'id_') return send(200, MIME[extname(rel)] ?? 'application/octet-stream', file);
  if (extname(rel) === '.html') {
    return send(200, 'text/html; charset=utf-8', wrapWayback(file.toString('utf8'), orig, ts, { frame: mod === 'if_' && !o.pathname.includes('/hostile/'), local: true }));
  }
  if (mod === 'cs_') {
    return send(200, 'text/css', file.toString('utf8').replace(/url\(\s*(["']?)([^"')]+)\1\s*\)/g, (_m, _q, u: string) => `url(/web/${ts}im_/${new URL(u, orig).href})`));
  }
  return send(200, MIME[extname(rel)] ?? 'application/octet-stream', file);
}

async function e2e(): Promise<void> {
  const seen: string[] = [];
  let upgrades = 0;
  let origin = '';
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    seen.push(`${req.method} ${url.pathname}`);
    res.on('close', () => { if (!res.writableEnded) seen.push(`DROPPED ${url.pathname}`); });
    if (archiveRoutes(req.url ?? '/', url, res, origin)) return;
    if (url.pathname.startsWith('/held/')) url.pathname = url.pathname.slice(5);
    const page = (body: string) => void res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><html><head><title>Frame</title></head>${body}</html>`);
    // /check/<page>: a bot check stands in front of the page until the browser carries the cookie its button sets.
    if (url.pathname.startsWith('/check/')) {
      if (!/(^|; )person=1/.test(req.headers.cookie ?? '')) {
        return void res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' }).end(`<!doctype html><html><head><title>Just a moment...</title></head><body style="margin:0"><h1>Verify you are human</h1>
<input style="position:fixed;left:20px;top:20px;width:200px;height:30px;box-sizing:border-box"><input type="checkbox" style="position:fixed;left:300px;top:20px">
<iframe class="g-recaptcha" src="/check-widget" style="position:fixed;left:0;top:100px;width:100%;height:200px;border:0"></iframe></body></html>`);
      }
      url.pathname = url.pathname.slice(6);
    }
    // The check itself is a frame with a picture in it, as real ones are; its button only works once the picture has loaded.
    if (url.pathname === '/check-widget') return page(`<body style="margin:0"><button disabled style="position:fixed;inset:0;width:100%;height:100%" onclick="document.cookie='person=1; path=/'; parent.location.reload()">I am a person <img src="/img/pixel.png" onload="this.parentNode.disabled = false"></button><textarea style="position:fixed;z-index:1;left:10px;top:150px;width:100px;height:20px;box-sizing:border-box;padding:0"></textarea></body>`);
    // /framed/*: pages with no text of their own, around a frame that has the article.
    const full = 'style="border:0;position:fixed;left:0;top:0;width:100vw;height:100vh"';
    if (url.pathname === '/framed/same') return page(`<body style="margin:0"><iframe src="/themed.html" ${full}></iframe></body>`);
    if (url.pathname === '/framed/cross') return page(`<body style="margin:0"><iframe sandbox="allow-scripts" src="${origin.replace('127.0.0.1', 'localhost')}/themed.html" ${full}></iframe></body>`);
    // …and one with a little of its own, as hosts of user documents have: a title bar, buttons, a notice.
    if (url.pathname === '/framed/host') return page(`<body style="margin:0"><header style="height:80px"><h1>Night Watch</h1><button>Copy link</button><button>Sign in</button><button>Duplicate</button></header>
<iframe sandbox="allow-scripts" src="${origin.replace('127.0.0.1', 'localhost')}/themed.html" style="border:0;position:fixed;left:0;top:80px;width:100vw;height:calc(100vh - 80px)"></iframe>
<footer><p>Content is user-generated and unverified. By using it, you agree others may see what you submit.</p><p>Content is user-generated and unverified. By using it, you agree others may see what you submit. <a href="/more">Learn more</a> or report.</p></footer></body>`);
    if (url.pathname === '/framed/nested') return page(`<body style="margin:0"><iframe src="/framed/same" ${full}></iframe></body>`);
    if (url.pathname === '/framed/set') return page(`<frameset cols="20%,80%"><frame src="/framed/menu"><frame src="/themed.html"></frameset>`);
    if (url.pathname === '/framed/menu') return page(`<body><a href="/themed.html">Night Watch</a></body>`);
    if (url.pathname === '/framed/small') return page(`<body style="margin:0"><p>Nothing here.</p><iframe src="/themed.html" style="border:0;width:300px;height:200px"></iframe></body>`);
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
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // The archives are played by the fixture server too: nothing in this run leaves the machine.
  process.env.WAYBACK_BASE = origin;
  process.env.WAYBACK_AVAILABILITY_URL = `${origin}/wayback/available`;
  process.env.ARCHIVE_TODAY_BASE = origin;

  process.env.EXTRACT_RPM = '1000'; // this run makes more requests than one reader would in a minute
  process.env.READER_DB = ':memory:'; // saved articles and history stay out of the real database
  process.env.READER_PROFILE = mkdtempSync(join(tmpdir(), 'reader-profile-')); // and the browser's cookies out of the real profile
  const { app } = await import('../index.ts');
  const { clearCaches } = await import('./pipeline.ts');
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

    console.log('e2e: static article');
    {
      const r = await api('/api/extract', `${origin}/to-article`);
      const doc = (await r.json()) as ReaderDocument;
      eq('200 / browser / measured', [r.status, r.headers.get('x-reader-source'), r.headers.get('x-reader-theme'), r.headers.get('x-reader-cache')], [200, 'browser', 'measured', 'miss']);
      eq('final URL after redirect', doc.url, `${origin}/article.html`);
      eq('blocks', doc.blocks.length, 20);
      eq('unstyled page measures browser defaults', [doc.theme.colorScheme, doc.theme.background, doc.theme.text], ['light', '#ffffff', '#000000']);
      const again = await api('/api/extract', `${origin}/to-article`);
      eq('second request served from cache', again.headers.get('x-reader-cache'), 'hit');
      clearCaches(); // as after a restart, or once the ten minutes are up
      const kept = await api('/api/extract', `${origin}/to-article`);
      eq('later it comes from the saved copy, unchanged', [kept.headers.get('x-reader-cache'), JSON.stringify(await kept.json())], ['saved', JSON.stringify(doc)]);
      const anew = await app.request(`/api/extract?fresh=1&url=${encodeURIComponent(`${origin}/to-article`)}`);
      eq('fresh=1 loads the page again', anew.headers.get('x-reader-cache'), 'miss');
    }

    console.log('e2e: JS-rendered shell');
    {
      seen.length = 0;
      const r = await api('/api/extract', `${origin}/shell.html`);
      const doc = (await r.json()) as ReaderDocument;
      eq('200 / browser', [r.status, r.headers.get('x-reader-source'), r.headers.get('x-reader-theme')], [200, 'browser', 'measured']);
      eq('rendered blocks', kinds(doc.blocks ?? []), 'paragraph paragraph paragraph heading paragraph');
      eq('title', doc.title, 'Rendered by script');
      eq('theme measured on rendered DOM', [doc.theme.background, doc.theme.text, doc.theme.link, doc.theme.bodyFont.family], ['#fffdf5', '#2b2b2b', '#0a7d33', 'Verdana, sans-serif']);
    }

    console.log("e2e: layout that only the page's styles decide");
    {
      const doc = (await (await app.request(`/api/extract?live=1&url=${encodeURIComponent(`${origin}/ownline.html`)}`)).json()) as ReaderDocument;
      eq('a subtitle the styles put on its own line stays on its own line; an ordinary <em> stays in the run', doc.blocks?.filter((b) => b.kind === 'heading').map((b: any) => b.inlines.map((i: any) => i.text)), [
        ['1. Memory is not one system', '\n', 'and almost nothing impairs all of it'], ['2. Encoding and ', 'retrieval', ' differ'],
      ]);
      check('the mark used for it does not leak into the document', !JSON.stringify(doc).includes('data-reader'), JSON.stringify(doc).match(/.{0,60}data-reader.{0,60}/)?.[0]);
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


    console.log('e2e: archived copies (the fixture server plays the archives)');
    {
      const archiveHits = () => seen.filter((x) => /wayback|\/web\/|newest|cdx/.test(x));
      check('by default the archives are asked first, even for pages that load', archiveHits().length > 0, archiveHits());
      // All three routes at once: nobody waits for anybody to fail, and the losers are stopped.
      const until = async (cond: () => boolean) => { for (let i = 0; i < 40 && !cond(); i++) await new Promise((r) => setTimeout(r, 50)); return cond(); };
      const has = (re: RegExp) => seen.some((x) => re.test(x));
      seen.length = 0;
      let t = performance.now();
      const lv = await app.request(`/api/extract?live=1&url=${encodeURIComponent(`${origin}/held/article.html`)}`);
      let took = performance.now() - t;
      eq('live=1: 200 from the live page', [lv.status, lv.headers.get('x-reader-source')], [200, 'browser']);
      await lv.body?.cancel();
      check('live=1: both archives were asked alongside the live page', has(/^GET \/wayback\/available/) && has(/^GET \/newest\//), seen);
      check('live=1: the live page did not wait for archives that never answer', took < 6000, took);
      check('live=1: the archive lookups are dropped once the live page has won', await until(() => has(/^DROPPED \/wayback\/available/) && has(/^DROPPED \/newest\//)), seen);
      const afterWin = seen.length;
      await new Promise((r) => setTimeout(r, 600));
      check('live=1: and nothing more is asked of the archives afterwards', seen.slice(afterWin).filter((x) => /^GET/.test(x)).length === 0, seen.slice(afterWin));

      seen.length = 0;
      t = performance.now();
      const st = await api('/api/extract', `${origin}/stuck/themed.html`);
      took = performance.now() - t;
      eq('default: the archived copy is used while the live page is still loading', [st.status, st.headers.get('x-reader-source')], [200, 'wayback+browser']);
      await st.body?.cancel();
      check('default: the live page was asked alongside the archives', has(/^GET \/stuck\/themed\.html/), seen);
      check('default: the archived copy did not wait for the live page to give up', took < 8000, took);
      check('default: the live load is dropped once the archive has won', await until(() => has(/^DROPPED \/stuck\/themed\.html/)), seen);
      const live = (await (await api('/api/extract', `${origin}/themed.html`)).json()) as ReaderDocument;
      const strip = (t: any) => ({ ...t, fontFaces: t.fontFaces.map((f: any) => ({ ...f, src: '' })) });
      for (const [label, path] of [['if_ replay', '/gone/themed.html'], ['replay with the toolbar and a hostile archive stylesheet left in', '/gone/hostile/themed.html']] as const) {
        const page = `${origin}${path}`;
        const r = await api('/api/extract', page);
        const doc = (await r.json()) as ReaderDocument;
        eq(`${label}: 200 / wayback+browser / measured`, [r.status, r.headers.get('x-reader-source'), r.headers.get('x-reader-theme')], [200, 'wayback+browser', 'measured']);
        eq(`${label}: keeps the original address, says it is archived`, [doc.url, doc.archived], [page, { source: 'wayback', snapshotUrl: `${origin}/web/${TS1}/${page}`, capturedAt: '2024-03-12T10:15:01.000Z' }]);
        eq(`${label}: theme is the site's own, identical to the live page`, strip(doc.theme), strip(live.theme));
        eq(`${label}: fonts come from the capture`, doc.theme.fontFaces.map((f) => assetOf(f.src)), [`${origin}/web/${TS1}im_/${origin}${dirname(path)}/fonts/serif.woff2`, `${origin}/web/${TS1}im_/${origin}${dirname(path)}/fonts/display.woff2?v=3`]);
        eq(`${label}: same text as the live page`, doc.blocks.map(text), live.blocks.map(text));
        eq(`${label}: links are original addresses`, (doc.blocks[0] as any).inlines.filter((i: any) => i.href).map((i: any) => i.href), [`${origin}/a`, `${origin}/b`]);
        const rest = JSON.stringify({ ...doc, archived: undefined, theme: { ...doc.theme, fontFaces: [] } }); // (its own archive note and font addresses aside)
        check(`${label}: nothing of the archive in the document`, !/Wayback|captures|donate|Archive Sans|ff00ff|00ff00|\/web\/\d{14}/i.test(rest), rest.match(/.{0,80}(Wayback|captures|donate|Archive Sans|ff00ff|00ff00|\/web\/\d{14}).{0,80}/i)?.[0]);
        const font = await app.request(doc.theme.fontFaces[0].src);
        eq(`${label}: archived font loads through /api/asset`, [font.status, (await font.text()).slice(0, 4)], [200, 'wOF2']);
      }

      const today = `${origin}/gone/today/themed.html`;
      const r = await api('/api/extract', today);
      const doc = (await r.json()) as ReaderDocument;
      eq('archive.today: 200 / archive.today+browser / default theme', [r.status, r.headers.get('x-reader-source'), r.headers.get('x-reader-theme')], [200, 'archive.today+browser', 'fallback']);
      eq('archive.today: original address + snapshot link', [doc.url, doc.archived], [today, { source: 'archive.today', snapshotUrl: `${origin}/AbC12`, capturedAt: '2024-03-12T10:15:00.000Z' }]);
      eq('archive.today: never its colours or fonts', [doc.theme.background, doc.theme.text, doc.theme.link, doc.theme.bodyFont.family], ['#ffffff', '#1c1b19', '#1a56c4', 'Georgia, "Iowan Old Style", "Times New Roman", serif']);
      eq('archive.today: snapshot text only, links unwrapped', [doc.title, doc.blocks.map(text), (doc.blocks[0] as any).inlines.filter((i: any) => i.href).map((i: any) => i.href)], ['Night Watch', live.blocks.map(text), [`${origin}/gone/today/a`, `${origin}/gone/today/b`]]);

      seen.length = 0;
      eq('gone and never archived -> the original error', await errCode(await api('/api/extract', `${origin}/gone/never.html`)), [502, 'upstream_error']);
      const lookups = seen.filter((x) => /wayback|newest|cdx/.test(x)).length;
      eq('…and the archives are not asked again for a while', [await errCode(await api('/api/extract', `${origin}/gone/never.html`)), seen.filter((x) => /wayback|newest|cdx/.test(x)).length], [[502, 'upstream_error'], lookups]);
    }

    console.log('e2e: a page that is only a wrapper is read from its frame');
    {
      const liveOf = (path: string) => app.request(`/api/extract?live=1&url=${encodeURIComponent(`${origin}${path}`)}`);
      const live = (await (await liveOf('/themed.html')).json()) as ReaderDocument;
      const strip = (t: any) => ({ ...t, fontFaces: t.fontFaces.map((f: any) => ({ ...f, src: '' })) });
      for (const [label, path, frameOrigin] of [
        ['a frame filling the page', '/framed/same', origin], ['a sandboxed frame from another origin', '/framed/cross', origin.replace('127.0.0.1', 'localhost')],
        ['a frame inside a frame', '/framed/nested', origin], ['a host page with a title bar and a notice of its own around the frame', '/framed/host', origin.replace('127.0.0.1', 'localhost')], ['an old frameset: the wide frame, not the menu', '/framed/set', origin],
      ] as const) {
        const r = await liveOf(path);
        const doc = (await r.json()) as ReaderDocument;
        eq(`${label}: 200 / browser / the site's own look`, [r.status, r.headers.get('x-reader-source'), r.headers.get('x-reader-theme') !== 'fallback'], [200, 'browser', true]);
        eq(`${label}: the frame's article, under the address that was asked for`, [doc.url, doc.title, doc.blocks?.map(text)], [`${origin}${path}`, live.title, live.blocks.map(text)]);
        eq(`${label}: links resolve against the frame`, (doc.blocks?.[0] as any)?.inlines.filter((i: any) => i.href).map((i: any) => i.href), [`${frameOrigin}/a`, `${frameOrigin}/b`]);
        eq(`${label}: the look is measured inside the frame`, doc.theme && strip(doc.theme), strip(live.theme));
      }
      eq('a small frame on an empty page is an embed, not the article', await errCode(await liveOf('/framed/small')), [422, 'not_article']);
    }

    console.log('e2e: a bot check waits for a person, and is passed through the reader');
    {
      const { tapPoint } = await import('../../web/src/check/tap.ts');
      const page = `${origin}/check/article.html`;
      const pending = async () => ((await (await app.request('/api/checks')).json()) as { checks: { id: string; host: string; width: number; height: number }[] }).checks;
      const until = async <T>(get: () => Promise<T | undefined | false>) => { for (let i = 0; i < 100; i++) { const v = await get(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } return undefined; };
      eq('no check is waiting to begin with', await pending(), []);
      // Someone opens the page and leaves before passing the check: the load and its check go with them.
      const leaving = new AbortController();
      const left = Promise.resolve(app.request(`/api/extract?live=1&url=${encodeURIComponent(page)}`, { signal: leaving.signal })).catch(() => null);
      check('a check comes up for them', !!(await until(async () => (await pending())[0])));
      leaving.abort();
      check('when they leave, the check is withdrawn', await until(async () => (await pending()).length === 0), await pending());
      await left;
      const loading = app.request(`/api/extract?live=1&url=${encodeURIComponent(page)}`);
      const c = await until(async () => (await pending())[0]);
      eq('the check is offered, with the site that asks and the article it stands in front of', c && [c.host, (c as any).article, c.width, c.height], [new URL(origin).host, page, 420, 640]);
      const pic = await app.request(`/api/checks/${c!.id}/picture`);
      const jpeg = new Uint8Array(await pic.arrayBuffer());
      eq('a picture of the checked tab (JPEG)', [pic.status, pic.headers.get('content-type'), jpeg[0], jpeg[1], jpeg.length > 2000], [200, 'image/jpeg', 0xff, 0xd8, true]);
      eq('with where a person could type in it, frames included (so a phone can open its keyboard there)', JSON.parse(pic.headers.get('x-reader-fields') ?? 'null'), [{ x: 20, y: 20, width: 200, height: 30 }, { x: 10, y: 250, width: 100, height: 20 }]);
      const post = (id: string, input: unknown) => app.request(`/api/checks/${id}/input`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(input) });
      eq('input that is not a tap, text or a key is refused', [(await post(c!.id, { type: 'eval', code: '1' })).status, (await post(c!.id, 'x')).status], [404, 400]);
      eq('keys: the ones for typing and moving the cursor, nothing that leaves the page', [(await post(c!.id, { type: 'key', key: 'Escape' })).status, (await post(c!.id, { type: 'key', key: 'ArrowLeft' })).status, (await post(c!.id, { type: 'key', key: 'F5' })).status, (await post(c!.id, { type: 'key', key: 'Control+L' })).status], [204, 204, 404, 404]);
      // The person taps the middle of the button, on a picture drawn at half size.
      const tap = tapPoint(c!, { left: 20, top: 50, width: 210, height: 320 }, 20 + 105, 50 + 100);
      // …as a pointer does it: moved there, pressed, released.
      eq('the pointer is played in the tab: moved, pressed, released', [(await post(c!.id, { type: 'move', x: 5, y: 5 })).status, (await post(c!.id, { type: 'move', ...tap })).status, (await post(c!.id, { type: 'down', ...tap })).status, (await post(c!.id, { type: 'up', ...tap })).status], [204, 204, 204, 204]);
      const r = await loading;
      eq('once the person is through, the article loads', [r.status, r.headers.get('x-reader-source'), ((await r.json()) as ReaderDocument).title], [200, 'browser', "The Keeper's Journal"]);
      eq('and the check is over', [await pending(), (await app.request(`/api/checks/${c!.id}/picture`)).status, (await post(c!.id, { type: 'tap', x: 1, y: 1 })).status], [[], 404, 404]);
      const again = await app.request(`/api/extract?live=1&fresh=1&url=${encodeURIComponent(page)}`);
      eq('the browser remembers: the same site does not ask again', [again.status, await pending()], [200, []]);
      await again.body?.cancel();
    }

    {
      // A Wayback copy of a page that had a check on it is a picture of a check: nobody is asked to pass it.
      const pending = async () => ((await (await app.request('/api/checks')).json()) as { checks: unknown[] }).checks.length;
      let asked = 0;
      const watch = setInterval(async () => { asked += await pending(); }, 200);
      const t = performance.now();
      const r = await api('/api/extract', `${origin}/gone/turnstile.html`);
      clearInterval(watch);
      eq('an archived page with a check box on it asks nobody anything', [r.status, asked, performance.now() - t < 20_000], [502, 0, true]);
      await r.body?.cancel();
    }

    console.log('e2e: the browser can only reach the network through the guard');
    {
      const { startGuard } = await import('./guard.ts');
      const { connect } = await import('node:net');
      const guard = await startGuard();
      const ask = (head: string) => new Promise<string>((resolve) => {
        let got = '';
        const s = connect(guard.port, '127.0.0.1', () => s.write(head));
        s.on('data', (d) => { got += d.toString('latin1'); if (/\r\n\r\n/.test(got)) s.destroy(); });
        s.on('close', () => resolve(got.split('\r\n')[0] || 'dropped'));
        s.on('error', () => {});
        setTimeout(() => s.destroy(), 5000);
      });
      const port = new URL(origin).port;
      eq('private and metadata addresses are dropped, whatever the browser was doing', [
        await ask('CONNECT 169.254.169.254:443 HTTP/1.1\r\nHost: 169.254.169.254:443\r\n\r\n'),
        await ask('CONNECT 10.0.0.5:443 HTTP/1.1\r\nHost: 10.0.0.5:443\r\n\r\n'),
        await ask('GET http://192.168.1.1/ HTTP/1.1\r\nHost: 192.168.1.1\r\n\r\n'),
        await ask('GET http://intranet/ HTTP/1.1\r\nHost: intranet\r\n\r\n'),
        await ask('CONNECT example.com:22 HTTP/1.1\r\nHost: example.com:22\r\n\r\n'),
      ], ['dropped', 'dropped', 'dropped', 'dropped', 'dropped']);
      eq('an allowed address goes through (loopback, with ALLOW_LOCAL)', [
        await ask(`GET ${origin}/article.html HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`),
        await ask(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`),
      ], ['HTTP/1.1 200 OK', 'HTTP/1.1 200 Connection Established']);
      delete process.env.ALLOW_LOCAL;
      eq('and loopback is dropped without it', await ask(`GET ${origin}/article.html HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`), 'dropped');
      process.env.ALLOW_LOCAL = '1';
      await guard.close();
    }

    console.log('e2e: not an article');
    eq('non-HTML -> not_article', await errCode(await api('/api/extract', `${origin}/img/pixel.png`)), [422, 'not_article']);
    eq('upstream 404 -> upstream_error', await errCode(await api('/api/extract', `${origin}/missing.html`)), [502, 'upstream_error']);
  } finally {
    delete process.env.ALLOW_LOCAL;
    for (const k of ['WAYBACK_BASE', 'WAYBACK_AVAILABILITY_URL', 'ARCHIVE_TODAY_BASE']) delete process.env[k];
    await closeBrowser();
    server.close();
    server.closeAllConnections();
  }
}

unit();
archiveUnit();
routeUnit();
if (process.argv.includes('--e2e')) await e2e();
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
