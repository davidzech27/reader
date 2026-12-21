/**
 * The browser's only way out: a small forward proxy inside this process, on a loopback port.
 *
 * Chromium keeps its own connections (its TLS, its cookies, HTTP/2), so a site sees an ordinary browser and a
 * passed bot check stays passed. But every connection it opens, whatever opened it (a navigation, a redirect, a
 * frame, a script, a web socket), is first put to the same test as a plain fetch: parseTarget + assertPublicHost.
 * A refused host gets its connection dropped. For a direct connection the address that was checked is the address
 * that is dialled, so a name cannot resolve to something else in between.
 *
 * When the environment names an outbound proxy (HTTPS_PROXY / HTTP_PROXY) the tunnel is opened through it.
 */
import { lookup } from 'node:dns/promises';
import net, { isIP } from 'node:net';
import { allowLocal, assertPublicHost, isBlockedIp, isLoopbackIp, parseTarget } from './net.ts';

const MAX_HEAD_BYTES = 64 * 1024;
const CONNECT_TIMEOUT_MS = 15_000;

export interface Guard { port: number; close(): Promise<void> }

const bare = (host: string) => host.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
const isLocal = (host: string) => host === 'localhost' || host.endsWith('.localhost') || isLoopbackIp(host);

/** The outbound proxy the environment asks for, if any (never for loopback). */
function upstreamFor(url: URL): URL | null {
  if (isLocal(bare(url.hostname))) return null;
  const raw = url.protocol === 'https:'
    ? process.env.HTTPS_PROXY || process.env.https_proxy
    : process.env.HTTP_PROXY || process.env.http_proxy;
  if (!raw) return null;
  try { return new URL(raw); } catch { return null; }
}

/** The address to dial for a host that has passed the check: one of the addresses that were checked. */
async function checkedAddress(url: URL): Promise<string> {
  const host = bare(url.hostname);
  if (isIP(host)) return host;
  if (isLocal(host)) return '127.0.0.1';
  const addrs = await lookup(host, { all: true, verbatim: true });
  const ok = (a: string) => !isBlockedIp(a) || (allowLocal() && isLoopbackIp(a));
  if (!addrs.length || !addrs.every((a) => ok(a.address))) throw new Error('blocked');
  return addrs[0].address;
}

function dial(host: string, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port });
    const t = setTimeout(() => s.destroy(new Error('connect timeout')), CONNECT_TIMEOUT_MS);
    s.once('connect', () => { clearTimeout(t); resolve(s); });
    s.once('error', (e) => { clearTimeout(t); reject(e); });
  });
}

/** Read from a socket up to the end of an HTTP head. Resolves with the head and whatever followed it. */
function readHead(socket: net.Socket): Promise<{ head: string; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) {
        if (buf.length > MAX_HEAD_BYTES) done(new Error('head too large'));
        return;
      }
      done(null, { head: buf.subarray(0, end).toString('latin1'), rest: buf.subarray(end + 4) });
    };
    const onEnd = () => done(new Error('closed'));
    const done = (e: Error | null, v?: { head: string; rest: Buffer }) => {
      socket.off('data', onData); socket.off('end', onEnd); socket.off('error', onEnd); socket.off('close', onEnd);
      socket.pause();
      e ? reject(e) : resolve(v!);
    };
    socket.on('data', onData); socket.once('end', onEnd); socket.once('error', onEnd); socket.once('close', onEnd);
    socket.resume();
  });
}

/** Pipe both ways. When the browser hangs up the upstream is dropped at once (a cancelled load stops there too). */
function join(client: net.Socket, up: net.Socket): void {
  client.on('error', () => up.destroy());
  up.on('error', () => client.destroy());
  client.on('close', () => up.destroy());
  up.on('close', () => client.end());
  client.pipe(up); up.pipe(client);
  client.resume(); up.resume();
}

const proxyAuth = (p: URL) => (p.username ? `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(p.username)}:${decodeURIComponent(p.password)}`).toString('base64')}\r\n` : '');

async function serve(client: net.Socket): Promise<void> {
  const { head, rest } = await readHead(client);
  const lines = head.split('\r\n');
  const m = /^([A-Z]+) (\S+) HTTP\/1\.[01]$/.exec(lines[0]);
  if (!m) throw new Error('bad request');
  const [, method, target] = m;

  if (method === 'CONNECT') {
    const port = /:(\d+)$/.exec(target)?.[1] ?? '443';
    // The same rules as any address the reader is given: scheme by port, allowed ports, no private hosts.
    const url = parseTarget(`${port === '80' || port === '8080' ? 'http' : 'https'}://${target}`);
    await assertPublicHost(url);
    const via = upstreamFor(new URL(`https://${url.host}`));
    let up: net.Socket;
    if (via) {
      up = await dial(via.hostname, Number(via.port) || 80);
      up.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n${proxyAuth(via)}\r\n`);
      const answer = await readHead(up);
      if (!/^HTTP\/1\.[01] 2\d\d/.test(answer.head)) { up.destroy(); throw new Error('upstream proxy refused'); }
      if (answer.rest.length) client.write(answer.rest);
    } else {
      up = await dial(await checkedAddress(url), Number(port));
    }
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (rest.length) up.write(rest);
    return join(client, up);
  }

  // Plain HTTP: `GET http://host/path`. One request per connection, so every request is checked.
  const url = parseTarget(target);
  if (url.protocol !== 'http:') throw new Error('bad request');
  await assertPublicHost(url);
  const via = upstreamFor(url);
  const headers = lines.slice(1).filter((l) => !/^(proxy-connection|connection|keep-alive|proxy-authorization)\s*:/i.test(l));
  headers.push('Connection: close');
  let up: net.Socket;
  if (via) {
    up = await dial(via.hostname, Number(via.port) || 80);
    up.write(`${method} ${url.href} HTTP/1.1\r\n${proxyAuth(via)}${headers.join('\r\n')}\r\n\r\n`);
  } else {
    up = await dial(await checkedAddress(url), Number(url.port) || 80);
    up.write(`${method} ${url.pathname}${url.search} HTTP/1.1\r\n${headers.join('\r\n')}\r\n\r\n`);
  }
  if (rest.length) up.write(rest);
  join(client, up);
}

export function startGuard(): Promise<Guard> {
  return new Promise((resolve, reject) => {
    const open = new Set<net.Socket>();
    const server = net.createServer((client) => {
      open.add(client);
      client.once('close', () => open.delete(client));
      client.on('error', () => {});
      // Refused, unreachable or malformed: the connection is simply dropped, which the browser reports as a failed load.
      serve(client).catch(() => client.destroy());
    });
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as net.AddressInfo).port;
      resolve({
        port,
        close: () => new Promise<void>((done) => {
          for (const s of open) s.destroy();
          server.close(() => done());
        }),
      });
    });
  });
}
