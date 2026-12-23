import { spawn, type ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join, win32 } from 'node:path';
import { signalGroup } from './lease.ts';
import { makeTempDir } from './temp.ts';

/**
 * A headless Chrome that Orchez starts for itself, driven over the DevTools protocol with
 * Node's own WebSocket. Used to look at a web page the team built. Never the person's own
 * browser or profile: every start gets a fresh, throwaway profile.
 */

const CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/snap/bin/chromium',
];

/** Chrome (machine-wide or per user), then Edge, which is Chromium and ships with Windows. */
function windowsCandidates(env: NodeJS.ProcessEnv): string[] {
  const roots = [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA].filter((r): r is string => !!r && win32.isAbsolute(r));
  return [
    ...roots.map((r) => win32.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe')),
    ...roots.map((r) => win32.join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe')),
  ];
}

/** Chrome or Chromium on this machine: `ORCHEZ_CHROME`, else the usual install places. */
export function findChrome(
  env: NodeJS.ProcessEnv = process.env,
  opts: { platform?: NodeJS.Platform; exists?: (path: string) => boolean } = {},
): string | null {
  const exists = opts.exists ?? existsSync;
  if (env.ORCHEZ_CHROME) return exists(env.ORCHEZ_CHROME) ? env.ORCHEZ_CHROME : null;
  const places = (opts.platform ?? process.platform) === 'win32' ? windowsCandidates(env) : CANDIDATES;
  return places.find((p) => exists(p)) ?? null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** DevTools ports of the Chromes this process has running, so Orchez's test sandbox can close them. */
const liveDevToolsPorts = new Set<number>();
export function devToolsPorts(): number[] {
  return [...liveDevToolsPorts];
}

type Listener = (params: any) => void;

/** How messages reach Chrome: a WebSocket on its DevTools port, or the pipe Chrome was started with. */
interface CdpTransport {
  send(message: string): void;
  /** The function returned stops listening. */
  onMessage(fn: (message: string) => void): () => void;
  /** The function returned stops listening. */
  onClose(fn: () => void): () => void;
  close(): void;
}

function webSocketTransport(ws: WebSocket): CdpTransport {
  return {
    send: (m) => ws.send(m),
    onMessage: (fn) => {
      const on = (m: MessageEvent) => fn(String(m.data));
      ws.addEventListener('message', on);
      return () => ws.removeEventListener('message', on);
    },
    onClose: (fn) => {
      ws.addEventListener('close', fn);
      return () => ws.removeEventListener('close', fn);
    },
    close: () => ws.close(),
  };
}

/**
 * Splits a stream of text into the messages between NULs. Only each new chunk is searched, and a
 * message's pieces are joined once, so a large message (a screenshot) costs its size, not its square.
 */
export function nulFramer(onMessage: (message: string) => void): (chunk: string) => void {
  let pieces: string[] = [];
  return (chunk) => {
    let start = 0;
    for (let i = chunk.indexOf('\0'); i >= 0; i = chunk.indexOf('\0', start)) {
      pieces.push(chunk.slice(start, i));
      const m = pieces.join('');
      pieces = [];
      if (m) onMessage(m);
      start = i + 1;
    }
    if (start < chunk.length) pieces.push(chunk.slice(start));
  };
}

/** `--remote-debugging-pipe`: Chrome reads messages on its fd 3 and writes on fd 4, each ended by a NUL. */
function pipeTransport(toChrome: Writable, fromChrome: Readable): CdpTransport {
  const closers = new Set<() => void>();
  const readers = new Set<(message: string) => void>();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    for (const fn of [...closers]) fn();
  };
  // A Chrome that exited makes writes fail: that is a closed connection, not a crash of Orchez.
  toChrome.on('error', close);
  fromChrome.on('error', close);
  fromChrome.on('close', close);
  fromChrome.setEncoding('utf8');
  // One framer for the pipe; every view on it (the page's session, the browser's) gets each message.
  fromChrome.on(
    'data',
    nulFramer((m) => {
      for (const fn of [...readers]) fn(m);
    }),
  );
  return {
    send: (m) => {
      if (!closed) toChrome.write(`${m}\0`);
    },
    onMessage: (fn) => {
      readers.add(fn);
      return () => readers.delete(fn);
    },
    onClose: (fn) => {
      closers.add(fn);
      return () => closers.delete(fn);
    },
    close: () => {
      toChrome.end();
      close();
    },
  };
}

/** The last call id on each connection: the views sharing one never reuse an id. */
const lastId = new WeakMap<CdpTransport, number>();

/**
 * One DevTools session on one page. Over a pipe several share the browser's one connection (the
 * page's session and the browser's own view), so a reply is matched on its id and its session.
 */
export class CdpPage {
  private waiting = new Map<number, { res: (v: any) => void; rej: (e: Error) => void; session: string | null }>();
  private listeners = new Map<string, Listener[]>();
  private closed = false;
  private detach: () => void;

  /**
   * `session`: over a pipe, the page's session on the browser's one connection; null for the
   * browser itself. `owns`: closing this closes the connection; a view only stops listening.
   */
  private constructor(
    private conn: CdpTransport,
    private session: string | null = null,
    private owns = true,
  ) {
    const offMessage = conn.onMessage((text) => {
      const msg = JSON.parse(text);
      const from = msg.sessionId ?? null;
      if (msg.id) {
        const w = this.waiting.get(msg.id);
        // Ids are unique on the connection, but a reply from another session isn't this call's.
        // Chrome refuses a call to a session that is gone with an error that names no session:
        // that one is this call's, or it would wait until its time is up.
        if (!w || (w.session !== from && !(msg.error && msg.sessionId === undefined))) return;
        this.waiting.delete(msg.id);
        if (msg.error) w.rej(new Error(msg.error.message));
        else w.res(msg.result);
      } else if (msg.method && from === this.session) {
        for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params);
      }
    });
    const offClose = conn.onClose(() => this.stop());
    this.detach = () => {
      offMessage();
      offClose();
    };
  }

  private stop() {
    this.closed = true;
    for (const w of this.waiting.values()) w.rej(new Error('Chrome closed the connection'));
    this.waiting.clear();
  }

  static async connect(url: string): Promise<CdpPage> {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', () => rej(new Error('could not connect to Chrome')), { once: true });
    });
    return new CdpPage(webSocketTransport(ws));
  }

  /** The browser's own connection over the pipe it was started with; `attachToPage` makes it a page's. */
  static overPipe(toChrome: Writable, fromChrome: Readable): CdpPage {
    return new CdpPage(pipeTransport(toChrome, fromChrome));
  }

  /** Talk to the browser's first page (opening one if there is none) from now on. */
  async attachToPage(): Promise<void> {
    const { targetInfos } = await this.send<{ targetInfos: { targetId: string; type: string }[] }>('Target.getTargets');
    const targetId = targetInfos.find((t) => t.type === 'page')?.targetId ?? (await this.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })).targetId;
    const { sessionId } = await this.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    this.session = sessionId;
  }

  /**
   * The browser itself, on this page's connection: a view with no session, for watching every
   * target (popups, new tabs). Closing the view only detaches it; the connection stays open.
   */
  browserView(): CdpPage {
    if (this.closed) throw new Error('Chrome closed the connection');
    return new CdpPage(this.conn, null, false);
  }

  /** Listen for an event; the function returned stops listening. */
  on(method: string, fn: Listener): () => void {
    this.listeners.set(method, [...(this.listeners.get(method) ?? []), fn]);
    return () => this.listeners.set(method, (this.listeners.get(method) ?? []).filter((f) => f !== fn));
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Chrome closed the connection'));
    const id = (lastId.get(this.conn) ?? 0) + 1;
    lastId.set(this.conn, id);
    const session = this.session;
    this.conn.send(JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) }));
    return new Promise((res, rej) => this.waiting.set(id, { res, rej, session }));
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value as T;
  }

  close() {
    if (this.owns) {
      this.closed = true;
      this.conn.close();
      return;
    }
    if (this.closed) return;
    this.detach();
    this.stop();
  }
}

export interface Chrome {
  page: CdpPage;
  /**
   * The browser's own session, for watching every target (popups, new tabs): a view on the
   * pipe, or its own connection where Chrome has a DevTools port. Closing it never closes Chrome
   * or the page's connection.
   */
  browser(): Promise<CdpPage>;
  close(): Promise<void>;
}

/**
 * Start a headless Chrome with a throwaway profile and connect to its first page.
 *
 * Network: everything goes to a proxy that doesn't exist, WebRTC may not send UDP around it,
 * and every name lookup fails, so nothing leaves the machine. Only loopback is exempt (Chrome
 * always bypasses the proxy for it): the caller blocks every loopback request that isn't its
 * own page server, and the page server's CSP stops WebSockets and workers (see render.ts).
 */
export async function launchChrome(
  opts: { bin?: string; timeoutMs?: number; width?: number; height?: number; onSpawn?: (pid: number, profile?: string) => void; signal?: AbortSignal } = {},
): Promise<Chrome> {
  const bin = opts.bin ?? findChrome();
  if (!bin) throw new Error('Chrome was not found. Install Google Chrome or Chromium, or set ORCHEZ_CHROME.');
  const profile = makeTempDir('orchez-chrome-');
  // Over a pipe there is no DevTools port on this computer for anything else (a project's tests)
  // to find and drive. Windows keeps the port: Orchez has no test sandbox of its own there yet.
  const pipe = process.platform !== 'win32';
  const args = [
    '--headless=new',
    pipe ? '--remote-debugging-pipe' : '--remote-debugging-port=0',
    `--user-data-dir=${profile}`,
    `--window-size=${opts.width ?? 1280},${opts.height ?? 800}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-domain-reliability',
    '--no-pings',
    '--mute-audio',
    '--proxy-server=http://127.0.0.1:9',
    // WebRTC would send UDP around the proxy (STUN), and names would be looked up in DNS.
    '--webrtc-ip-handling-policy=disable_non_proxied_udp',
    '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
    'about:blank',
  ];
  let child: ChildProcess;
  try {
    child = spawn(bin, args, { stdio: pipe ? ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] : ['ignore', 'ignore', 'pipe'], detached: true, windowsHide: true });
  } catch (err) {
    rmSync(profile, { recursive: true, force: true });
    throw err;
  }
  if (child.pid) opts.onSpawn?.(child.pid, profile);
  let log = '';
  let exited: string | null = null;
  child.stderr!.on('data', (d: Buffer) => (log = (log + d.toString()).slice(-2000)));
  child.once('exit', (code, signal) => (exited = `exited (${signal ?? code})`));
  child.once('error', (e) => (exited = `could not be started (${e.message})`));
  let devPort = 0;
  const stop = async () => {
    liveDevToolsPorts.delete(devPort);
    if (child.pid && !exited) {
      signalGroup(child.pid, 'SIGKILL');
      const until = Date.now() + 3000;
      while (!exited && Date.now() < until) await sleep(20);
    }
    // On Windows a renderer can hold profile files for a moment after Chrome exits. A folder
    // that won't go is left for the temp sweep; it must not hide why the check stopped.
    try {
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // left behind
    }
  };
  try {
    const end = Date.now() + (opts.timeoutMs ?? 30_000);
    const waitFor = async (ready: () => boolean) => {
      for (;;) {
        if (opts.signal?.aborted) throw new Error('Stopped');
        if (exited || Date.now() > end) throw new Error(`Chrome did not start: ${exited ?? 'no DevTools connection'}${log.trim() ? `\n${log.trim().slice(-500)}` : ''}`);
        if (ready()) return;
        await sleep(30);
      }
    };
    let page: CdpPage;
    if (pipe) {
      page = CdpPage.overPipe(child.stdio[3] as Writable, child.stdio[4] as Readable);
      let attached = false;
      let failed: { error: Error; at: number } | null = null;
      page.attachToPage().then(
        () => (attached = true),
        (error: Error) => (failed = { error, at: Date.now() }),
      );
      await waitFor(() => {
        // A closed pipe usually means Chrome exited: give its exit a moment to be seen, for the reason.
        const f = failed as { error: Error; at: number } | null;
        if (f && Date.now() - f.at > 1000) throw new Error(`Chrome did not start: ${f.error.message}`);
        return attached;
      });
    } else {
      const portFile = join(profile, 'DevToolsActivePort');
      await waitFor(() => existsSync(portFile) && readFileSync(portFile, 'utf8').includes('\n'));
      const port = readFileSync(portFile, 'utf8').split('\n')[0];
      devPort = Number(port);
      liveDevToolsPorts.add(devPort);
      const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
      const target = targets.find((t) => t.type === 'page');
      if (!target) throw new Error('Chrome started without a page');
      page = await CdpPage.connect(target.webSocketDebuggerUrl);
    }
    const port = devPort;
    const browser = async (): Promise<CdpPage> => {
      if (pipe) return page.browserView();
      const url = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(5000) })
        .then((r) => r.json() as Promise<{ webSocketDebuggerUrl?: string }>)
        .then((v) => v.webSocketDebuggerUrl ?? null)
        .catch(() => null);
      if (!url) throw new Error('Chrome did not offer its browser session');
      return CdpPage.connect(url);
    };
    return {
      page,
      browser,
      close: async () => {
        page.close();
        await stop();
      },
    };
  } catch (err) {
    await stop();
    throw err;
  }
}
