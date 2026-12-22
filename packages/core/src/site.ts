import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { closeSync, existsSync, fstatSync, readSync, realpathSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import type { AddressInfo } from 'node:net';
import { READ_CHECK, UnsafePathError, openNoFollow, resolveInside } from './safe-path.ts';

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

/**
 * Would Chrome show this file of the folder, rather than download it? By the type the site
 * server sends for it: pages, text, JSON, images and media show; anything else downloads.
 */
export function opensAsPage(path: string): boolean {
  let name = path.replace(/[?#].*$/, '');
  if (name === '' || name.endsWith('/')) name += 'index.html';
  const type = TYPES[extname(name).toLowerCase()];
  return !!type && /^(?:text\/(?:html|plain|css|javascript)|application\/json|image\/|audio\/|video\/|application\/pdf)/.test(type);
}

/**
 * The page and the files it loads by itself, read from its markup: scripts, stylesheets, and the
 * images, frames, audio and video it shows, as paths in the folder. Missing ones count too (git
 * still knows who deleted or renamed them). Not the pages it links to, its icon or canonical
 * link, and not modules a script imports: the files a try really loaded (`PageTry.served`) say
 * more, when there is one.
 */
export function pageFiles(root: string, entry: string): string[] {
  const { code, media } = pageFilesByKind(root, entry);
  return [...code, ...media];
}

/** `pageFiles`, as code and data (the page, scripts, styles, frames) and media (images, audio, video). */
export function pageFilesByKind(root: string, entry: string): { code: string[]; media: string[] } {
  const code = new Set([entry]);
  const media = new Set<string>();
  for (const { tag, ref } of markupRefs(root, entry)) {
    if (tag === 'link' || tag === 'script' || tag === 'iframe') code.add(ref);
    else media.add(ref);
    if (code.size + media.size >= 50) break;
  }
  return { code: [...code], media: [...media] };
}

/** The icons the page names (`<link rel="icon">`, apple-touch-icon): Chrome fetches them by itself. */
export function pageIcons(root: string, entry: string): string[] {
  return markupRefs(root, entry, true).map((r) => r.ref);
}

/** Paths in the folder the entry page's markup loads, with the tag that loads each; with `icons`, only its icons. */
function markupRefs(root: string, entry: string, icons = false): { tag: string; ref: string }[] {
  const abs = sitePath(root, `/${encodeURI(entry)}`);
  const bytes = abs ? readBytesNoFollow(abs) : null;
  if (!bytes || bytes === 'too-large') return [];
  const base = new URL(`http://page.invalid/${encodeURI(entry)}`);
  const html = bytes.toString('utf8');
  const out: { tag: string; ref: string }[] = [];
  for (const m of html.matchAll(/<(script|img|iframe|source|video|audio|link)\b([^>]*)>/gi)) {
    const tag = m[1].toLowerCase();
    const attr = (a: string) => new RegExp(`(?:^|\\s)${a}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(m[2]);
    const value = (x: RegExpExecArray | null) => (x ? (x[1] ?? x[2] ?? x[3] ?? '') : '');
    let ref: string;
    if (tag === 'link') {
      const rel = value(attr('rel'));
      const icon = /(?:^|\s)(?:icon|apple-touch-icon(?:-precomposed)?|mask-icon)(?:\s|$)/i.test(rel);
      if (icons ? !icon : !/(?:^|\s)stylesheet(?:\s|$)/i.test(rel)) continue;
      ref = value(attr('href'));
    } else if (icons) continue;
    else ref = value(attr('src'));
    const path = folderPath(root, ref, base);
    if (path && !out.some((o) => o.ref === path)) out.push({ tag, ref: path });
  }
  return out;
}

/**
 * The path in the folder a reference names, if it could be served from it: one that exists, or
 * one that is missing (a file deleted or renamed). Not other origins, hidden names, or links.
 */
function folderPath(root: string, ref: string, base: URL): string | null {
  if (!ref) return null;
  let u: URL;
  try {
    u = new URL(ref, base);
  } catch {
    return null;
  }
  if (u.origin !== base.origin) return null;
  return servedName(root, u.pathname);
}

/** The name in the folder of a request's path: one the server sends, or a missing one it would have. Null for anything it refuses. */
function servedName(root: string, pathname: string): string | null {
  let rel: string;
  try {
    // sitePath decodes the path once; the name in the folder is that decoded path.
    rel = decodeURIComponent(pathname).replace(/^\/+/, '');
  } catch {
    return null;
  }
  if (!rel || rel.endsWith('/') || rel.includes('\\') || rel.includes('\0')) return null;
  if (rel.split('/').some((seg) => seg === '' || seg === '.' || seg === '..' || seg.startsWith('.'))) return null;
  if (sitePath(root, pathname)) return rel;
  // Refused for being a link, a folder or outside: not missing. Missing: nothing at that name.
  return existsSync(join(root, rel)) ? null : rel;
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
export async function startSiteServer(
  root: string,
  opts: {
    port?: number;
    isolate?: boolean;
    /**
     * Each file of the folder asked for, by its path in the folder: sent, or missing (404). `dest`
     * is what Chrome said it is for (its Sec-Fetch-Dest: document, script, style, image, empty for
     * fetch, ...), or '' when it didn't say.
     */
    onServe?: (path: string, info: { dest: string; missing: boolean }) => void;
  } = {},
): Promise<SiteServer> {
  let port = 0;
  let real: string | null = null;
  const dest = (req: IncomingMessage) => String(req.headers['sec-fetch-dest'] ?? '').toLowerCase();
  const served = (req: IncomingMessage, abs: string) => {
    if (!opts.onServe) return;
    try {
      real ??= realpathSync(root);
      const rel = relative(real, abs).split(sep).join('/');
      if (rel && !rel.startsWith('..')) opts.onServe(rel, { dest: dest(req), missing: false });
    } catch {
      // not worth failing a page over
    }
  };
  const missing = (req: IncomingMessage, pathname: string) => {
    const rel = opts.onServe ? servedName(root, pathname) : null;
    if (rel) opts.onServe!(rel, { dest: dest(req), missing: true });
  };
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
    const pathname = new URL(req.url ?? '/', 'http://x').pathname;
    const abs = sitePath(root, pathname);
    if (!abs) {
      missing(req, pathname);
      return send(404, 'Not found.');
    }
    let bytes: Buffer | 'too-large' | null;
    try {
      bytes = readBytesNoFollow(abs);
    } catch {
      bytes = null;
    }
    if (bytes === 'too-large') return send(413, 'Too large.');
    if (!bytes) {
      missing(req, pathname);
      return send(404, 'Not found.');
    }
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
    served(req, abs);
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

/** A file's bytes, opened without following a link at its last step (openNoFollow). Null if it isn't a regular file. */
export function readBytesNoFollow(abs: string): Buffer | 'too-large' | null {
  const fd = openNoFollow(abs);
  if (fd === null) return null;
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
