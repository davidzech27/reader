/**
 * Archived copies, for pages that are gone (404/410, dead host) or no longer carry the article.
 *
 *   Wayback Machine  https://archive.org/wayback/available?url=…  -> closest capture, then
 *                    /web/<ts>if_/<url>  the page as archived, asset URLs rewritten, no toolbar (browser path)
 *                    /web/<ts>id_/<url>  the original bytes, nothing rewritten (plain-fetch path)
 *                    /cdx/search/cdx     earlier captures with different content, when the closest one is
 *                                        itself the "this page was removed" notice
 *   archive.today    https://archive.ph/newest/<url>  (browser path only: it challenges plain HTTP clients)
 *
 * The reader must look like the original site, never like the archive: archive chrome is removed before
 * extraction and theme measurement, links are turned back into the original addresses, and only images, fonts
 * and media keep pointing at the archived copies (the originals may be gone too).
 *
 * WAYBACK_BASE / WAYBACK_AVAILABILITY_URL / ARCHIVE_TODAY_BASE override the hosts (tests).
 */
import { parseHTML } from 'linkedom';
import { BROWSER_UA, hostSlot, safeFetch } from './net.ts';

export type ArchiveSource = 'wayback' | 'archive.today';

export interface Snapshot {
  source: ArchiveSource;
  /** The archived page's own address, as the archive keys it. */
  original: string;
  /** Wayback capture time, YYYYMMDDhhmmss. */
  ts?: string;
  /** What to open in the browser. */
  openUrl: string;
  /** What to fetch without a browser (Wayback only). */
  rawUrl?: string;
  /** The link shown to the reader. */
  snapshotUrl: string;
  /** ISO 8601. */
  capturedAt?: string;
}

const trim = (s: string) => s.replace(/\/+$/, '');
// Read on use, so tests can point the lookups at a local stand-in.
const wb = () => trim(process.env.WAYBACK_BASE || 'https://web.archive.org');
const wbAvailability = () => process.env.WAYBACK_AVAILABILITY_URL || 'https://archive.org/wayback/available';
const at = () => trim(process.env.ARCHIVE_TODAY_BASE || 'https://archive.ph');

const WB_KNOWN = new Set(['web.archive.org', 'wayback.archive.org', 'archive.org']);
const AT_KNOWN = new Set(['archive.ph', 'archive.today', 'archive.is', 'archive.li', 'archive.md', 'archive.vn', 'archive.fo']);
const isWaybackHost = (host: string) => WB_KNOWN.has(host) || host === new URL(wb()).host;
const isArchiveTodayHost = (host: string) => AT_KNOWN.has(host) || host === new URL(at()).host;

/** Origin to send as Referer for archived assets. */
export const waybackOrigin = () => new URL(wb()).origin;

/* ───────────────────────── URLs ───────────────────────── */

/** `/web/<timestamp>[<modifier>_]/<original>` */
const WB_PATH = /^\/web\/(\d{4,14})((?:[a-z]{2}_)*)\/(.+)$/s;
/** archive.today outbound links: `/o/<snapshot id>/<original>` */
const AT_OUT = /^\/o\/[A-Za-z0-9]+\/(https?:\/.+)$/s;

function fixOriginal(o: string): string {
  if (/^https?:\/[^/]/i.test(o)) o = o.replace(/^(https?:)\//i, '$1//'); // a collapsed "http:/host"
  return /^https?:\/\//i.test(o) ? o : `http://${o}`;
}

/**
 * Takes a Wayback URL apart. Also recognises a Wayback path that was resolved against the original site
 * (`http://site/web/2016…im_/http://site/a.png`), which is what a root-relative archive URL turns into when the
 * page is resolved against its own address.
 */
export function parseWayback(abs: string): { ts: string; mod: string; original: string } | null {
  let u: URL;
  try { u = new URL(abs); } catch { return null; }
  const m = WB_PATH.exec(u.pathname + u.search + u.hash);
  if (!m) return null;
  if (!isWaybackHost(u.host) && !(m[1].length === 14 && /^https?:\//i.test(m[3]))) return null;
  return { ts: m[1], mod: m[2], original: fixOriginal(m[3]) };
}

/** A link as the original page had it: archive wrappers removed. Anything else is returned unchanged. */
export function unwrapArchiveUrl(abs: string): string {
  const w = parseWayback(abs);
  if (w) return w.original;
  try {
    const u = new URL(abs);
    if (isArchiveTodayHost(u.host)) {
      const m = AT_OUT.exec(u.pathname + u.search + u.hash);
      if (m) return fixOriginal(m[1]);
    }
  } catch {}
  return abs;
}

export function timestampToIso(ts: string): string | undefined {
  const p = ts.padEnd(14, '0');
  const iso = `${p.slice(0, 4)}-${p.slice(4, 6) === '00' ? '01' : p.slice(4, 6)}-${p.slice(6, 8) === '00' ? '01' : p.slice(6, 8)}T${p.slice(8, 10)}:${p.slice(10, 12)}:${p.slice(12, 14)}Z`;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

export function waybackSnapshot(original: string, ts: string): Snapshot {
  return {
    source: 'wayback', original, ts,
    openUrl: `${wb()}/web/${ts}if_/${original}`,
    rawUrl: `${wb()}/web/${ts}id_/${original}`,
    snapshotUrl: `${wb()}/web/${ts}/${original}`,
    capturedAt: timestampToIso(ts),
  };
}

export function archiveTodayLookup(original: string): Snapshot {
  const url = `${at()}/newest/${original}`;
  return { source: 'archive.today', original, openUrl: url, snapshotUrl: url };
}

/**
 * Where an image / font / media file of an archived page should be loaded from: always the archive, because
 * the original host may be gone. URLs that already point into the archive are kept; anything else on a
 * Wayback page is wrapped in the same capture time (Wayback serves the nearest copy it has).
 */
export function archivedAssetUrl(abs: string, snap: Snapshot): string {
  if (!/^https?:/i.test(abs)) return abs;
  const w = parseWayback(abs);
  if (w) return `${wb()}/web/${w.ts}${!w.mod || w.mod === 'if_' || w.mod === 'fw_' ? 'im_' : w.mod}/${w.original}`;
  if (snap.source === 'wayback' && snap.ts) {
    try { if (isWaybackHost(new URL(abs).host)) return abs; } catch { return abs; }
    return `${wb()}/web/${snap.ts}im_/${abs}`;
  }
  return abs;
}

/* ───────────────────────── chrome removal ───────────────────────── */

/** Everything the Wayback Machine adds to a replayed page (toolbar, donation banner, its own CSS and scripts). */
const WAYBACK_CHROME = [
  '#wm-ipp-base', '#wm-ipp', '#wm-ipp-print', '#wm-ipp-inside', '#wm-toolbar', '#wm-capinfo', '#donato', '#donato-base',
  'link[href*="/_static/css/banner-styles"]', 'link[href*="/_static/css/iconochive"]', 'link[href*="web-static.archive.org"]',
  'script[src*="web-static.archive.org"]', 'script[src*="archive.org/includes/"]', 'script[src*="/_static/js/"]',
].join(',');
/** archive.today's page furniture; its snapshot lives in #CONTENT. */
const ARCHIVE_TODAY_CHROME = '#HEADER, #hashtags, #FOOTER, #DIVSHARE, #DIVALREADY, #DIVALREADY2, body > center > div:not(#CONTENT):not(#SOLID)';

export function chromeSelector(source: ArchiveSource): string {
  return source === 'wayback' ? WAYBACK_CHROME : ARCHIVE_TODAY_CHROME;
}

/** Remove the archive's own elements from a parsed document (linkedom or a browser DOM). */
export function cleanArchiveDom(document: any, source: ArchiveSource): void {
  for (const el of Array.from(document.querySelectorAll(chromeSelector(source))) as any[]) el.remove();
  if (source !== 'wayback') return;
  // Inline bootstrap of the replay scripts.
  for (const s of Array.from(document.querySelectorAll('script:not([src])')) as any[]) {
    if (/__wm\.|_wb_wombat|RufflePlayer|archive_analytics/.test(s.textContent ?? '')) s.remove();
  }
}

/** The same removal as an expression to run in the browser tab, before the page is read or measured. */
export function stripChromeExpression(source: ArchiveSource): string {
  return `(() => { let n = 0; document.querySelectorAll(${JSON.stringify(chromeSelector(source))}).forEach((e) => { e.remove(); n++; }); return n; })()`;
}

/**
 * archive.today keeps the snapshot in `#CONTENT`, with every style inlined and its own header around it.
 * Returns just the snapshot's content as a bare document (so nothing of the wrapper can be extracted), or
 * null when the page is not a snapshot (challenge page, "no results").
 */
export function archiveTodayContent(html: string): { html: string; capturedAt?: string } | null {
  const { document } = parseHTML(html);
  const content = document.querySelector('#CONTENT');
  if (!content) return null;
  const body = content.querySelector('.body') ?? content.querySelector('.html1') ?? content;
  if ((body.textContent ?? '').trim().length < 40) return null;
  const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const title = (document.querySelector('title')?.textContent ?? '').trim();
  const lang = document.documentElement?.getAttribute('lang') ?? '';
  const when = document.querySelector('time[itemprop="pubdate"]')?.getAttribute('datetime') ?? document.querySelector('#HEADER time[datetime]')?.getAttribute('datetime');
  const d = when ? new Date(when) : null;
  return {
    html: `<!doctype html><html${/^[\w-]+$/.test(lang) ? ` lang="${lang}"` : ''}><head><meta charset="utf-8"><title>${esc(title)}</title></head><body>${body.innerHTML}</body></html>`,
    capturedAt: d && !Number.isNaN(d.getTime()) ? d.toISOString() : undefined,
  };
}

/* ───────────────────────── lookup ───────────────────────── */

const LOOKUP_TIMEOUT_MS = 7000;

/** One lookup at a time gets a slot per archive host, so several articles opened together do not arrive as a burst. */
async function getJson(url: string, signal?: AbortSignal): Promise<any> {
  await hostSlot(new URL(url).host, signal);
  const timeout = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
  const { res } = await safeFetch(url, { headers: { 'user-agent': BROWSER_UA, accept: 'application/json' }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!res.ok) { await res.body?.cancel().catch(() => {}); throw new Error(`HTTP ${res.status}`); }
  return res.json();
}

function fromSnapshotUrl(snapshotUrl: string, fallbackOriginal: string): Snapshot | null {
  const m = /\/web\/(\d{4,14})(?:[a-z]{2}_)*\/(.+)$/s.exec(snapshotUrl);
  return m ? waybackSnapshot(m[2] ? fixOriginal(m[2]) : fallbackOriginal, m[1]) : null;
}

/** The most recent successful capture the availability API knows, or null. */
export async function waybackClosest(original: string, signal?: AbortSignal): Promise<Snapshot | null> {
  const j = await getJson(`${wbAvailability()}?url=${encodeURIComponent(original)}`, signal);
  const c = j?.archived_snapshots?.closest;
  if (!c?.available || !c.url || !c.timestamp || String(c.status) !== '200') return null;
  return fromSnapshotUrl(String(c.url), original);
}

/** Up to `limit` latest successful captures whose content differs from one another, newest first. */
export async function waybackHistory(original: string, limit = 3, signal?: AbortSignal): Promise<Snapshot[]> {
  const q = new URLSearchParams({ url: original, output: 'json', fl: 'timestamp,original', filter: 'statuscode:200', collapse: 'digest', limit: String(-limit) });
  const rows = await getJson(`${wb()}/cdx/search/cdx?${q}`, signal);
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((r: any) => Array.isArray(r) && /^\d{14}$/.test(r[0]) && /^https?:\/\//i.test(r[1] ?? ''))
    .map((r: any) => waybackSnapshot(String(r[1]), String(r[0])))
    .reverse();
}
