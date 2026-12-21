import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { closeSync, constants, existsSync, fstatSync, openSync, readSync } from 'node:fs';
import { extname, join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { READ_CHECK, UnsafePathError, resolveInside } from './safe-path.ts';

/**
 * Serves one result folder on 127.0.0.1, read-only, so a web page the team built can be
 * opened over http (localStorage and relative links work, which a file:// URL can't promise)
 * and so Orchez can render it for a reviewer.
 *
 * What it refuses:
 * - anything but GET and HEAD;
 * - a Host other than 127.0.0.1 or localhost on its own port (DNS rebinding);
 * - hidden files and folders (.git, .team, .env, …), `..`, links anywhere on the path, and
 *   anything whose real location is outside the folder; the final open refuses links too.
 *
 * Each server has its own port, so a page is never same-origin with the Orchez app or with
 * another run's page: it can't read the app's API (which also needs a header no page can
 * send cross-origin) or another run's files and storage.
 */

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
};

const MAX_FILE = 25 * 1024 * 1024;

/** The page a folder opens on: index.html at the top, else the only (or first) .html file at the top. */
export function findEntryPage(root: string, files: string[]): string | null {
  const top = files.filter((f) => !f.includes('/') && /\.html?$/i.test(f)).sort();
  if (top.some((f) => f.toLowerCase() === 'index.html')) return top.find((f) => f.toLowerCase() === 'index.html')!;
  if (top.length) return top[0];
  // A site in a subfolder, like public/ or site/: one level down only.
  const nested = files.filter((f) => /^[^/]+\/index\.html?$/i.test(f)).sort();
  return nested[0] ?? (existsSync(join(root, 'index.html')) ? 'index.html' : null);
}

/** Map a URL path to a file inside the root, or null when it must not be served. */
export function sitePath(root: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath.split('?')[0].split('#')[0]);
  } catch {
    return null;
  }
  if (decoded.includes('\\') || decoded.includes('\0')) return null;
  let rel = decoded.replace(/^\/+/, '');
  if (rel === '' || rel.endsWith('/')) rel += 'index.html';
  // Hidden names are never part of a page: .git, .team, .env, .orchez and the like.
  if (rel.split('/').some((seg) => seg === '' || seg.startsWith('.'))) return null;
  // A folder serves its index.html; resolveInside refuses links and anything outside the root.
  for (const candidate of [rel, `${rel}/index.html`]) {
    try {
      return resolveInside(root, candidate, READ_CHECK).abs;
    } catch (err) {
      if (!(err instanceof UnsafePathError && /is a folder/.test(err.message))) return null;
    }
  }
  return null;
}

export interface SiteServer {
  /** http://127.0.0.1:<port>/ */
  origin: string;
  port: number;
  root: string;
  close(): Promise<void>;
}

/**
 * For Orchez's own page check: every load (scripts, styles, images, fonts, frames, workers and
 * their importScripts, fetch, WebSocket) must come from the page's own server. Inline scripts
 * and eval stay allowed, because agent-written pages use them.
 */
export const ISOLATE_CSP =
  "default-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; connect-src 'self'; worker-src 'self' blob:; frame-ancestors 'self'; form-action 'self'";

/**
 * Serve a folder read-only on 127.0.0.1. With `isolate` (Orchez's own page check), the page and
 * its workers may only connect back to this server: no WebSocket, fetch or service worker can
 * reach another local port, such as the Orchez app or another run.
 */
export async function startSiteServer(root: string, opts: { port?: number; isolate?: boolean } = {}): Promise<SiteServer> {
  let port = 0;
  const handle = (req: IncomingMessage, res: ServerResponse) => {
    const send = (status: number, body: string, type = 'text/plain; charset=utf-8') => {
      res.writeHead(status, { 'content-type': type, 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
      res.end(req.method === 'HEAD' ? undefined : body);
    };
    const host = req.headers.host ?? '';
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return send(403, 'This page is only served on this computer.');
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.setHeader('allow', 'GET, HEAD');
      return send(405, 'Read-only.');
    }
    const abs = sitePath(root, new URL(req.url ?? '/', 'http://x').pathname);
    if (!abs) return send(404, 'Not found.');
    let bytes: Buffer | 'too-large' | null;
    try {
      bytes = readBytesNoFollow(abs);
    } catch {
      return send(404, 'Not found.');
    }
    if (bytes === 'too-large') return send(413, 'Too large.');
    if (!bytes) return send(404, 'Not found.');
    res.writeHead(200, {
      'content-type': TYPES[extname(abs).toLowerCase()] ?? 'application/octet-stream',
      'content-length': bytes.length,
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'cross-origin-resource-policy': 'same-origin',
      // Opened from the Orchez app: cut the link back to it (window.opener).
      'cross-origin-opener-policy': 'same-origin',
      'content-security-policy': opts.isolate ? ISOLATE_CSP : "frame-ancestors 'self'",
    });
    res.end(req.method === 'HEAD' ? undefined : bytes);
  };
  const server = createServer(handle);
  await new Promise<void>((res, rej) => {
    server.once('error', rej);
    server.listen(opts.port ?? 0, '127.0.0.1', () => res());
  });
  port = (server.address() as AddressInfo).port;
  return {
    origin: `http://127.0.0.1:${port}/`,
    port,
    root,
    close: () =>
      new Promise<void>((res) => {
        server.closeAllConnections?.();
        server.close(() => res());
      }),
  };
}

/** A file's bytes, opened without following a link at its last step (O_NOFOLLOW). Null if it isn't a regular file. */
export function readBytesNoFollow(abs: string): Buffer | 'too-large' | null {
  let fd: number;
  try {
    fd = openSync(abs, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') return null;
    throw err;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    if (st.size > MAX_FILE) return 'too-large';
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n === 0) break;
      off += n;
    }
    return buf.subarray(0, off);
  } finally {
    closeSync(fd);
  }
}
