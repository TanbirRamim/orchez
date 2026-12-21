import { spawn, type ChildProcess } from 'node:child_process';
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

/** One DevTools session on one page. */
export class CdpPage {
  private id = 0;
  private waiting = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
  private listeners = new Map<string, Listener[]>();
  private closed = false;

  private constructor(private ws: WebSocket) {
    ws.addEventListener('message', (m) => {
      const msg = JSON.parse(String(m.data));
      if (msg.id) {
        const w = this.waiting.get(msg.id);
        if (!w) return;
        this.waiting.delete(msg.id);
        if (msg.error) w.rej(new Error(msg.error.message));
        else w.res(msg.result);
      } else if (msg.method) {
        for (const fn of this.listeners.get(msg.method) ?? []) fn(msg.params);
      }
    });
    ws.addEventListener('close', () => {
      this.closed = true;
      for (const w of this.waiting.values()) w.rej(new Error('Chrome closed the connection'));
      this.waiting.clear();
    });
  }

  static async connect(url: string): Promise<CdpPage> {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => {
      ws.addEventListener('open', res, { once: true });
      ws.addEventListener('error', () => rej(new Error('could not connect to Chrome')), { once: true });
    });
    return new CdpPage(ws);
  }

  on(method: string, fn: Listener) {
    this.listeners.set(method, [...(this.listeners.get(method) ?? []), fn]);
  }

  send<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.closed) return Promise.reject(new Error('Chrome closed the connection'));
    const id = ++this.id;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.waiting.set(id, { res, rej }));
  }

  async eval<T = unknown>(expression: string): Promise<T> {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value as T;
  }

  close() {
    this.closed = true;
    this.ws.close();
  }
}

export interface Chrome {
  page: CdpPage;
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
  opts: { bin?: string; timeoutMs?: number; width?: number; height?: number; onSpawn?: (pid: number) => void; signal?: AbortSignal } = {},
): Promise<Chrome> {
  const bin = opts.bin ?? findChrome();
  if (!bin) throw new Error('Chrome was not found. Install Google Chrome or Chromium, or set ORCHEZ_CHROME.');
  const profile = makeTempDir('orchez-chrome-');
  const args = [
    '--headless=new',
    '--remote-debugging-port=0',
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
    child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'], detached: true, windowsHide: true });
  } catch (err) {
    rmSync(profile, { recursive: true, force: true });
    throw err;
  }
  if (child.pid) opts.onSpawn?.(child.pid);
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
    const portFile = join(profile, 'DevToolsActivePort');
    const end = Date.now() + (opts.timeoutMs ?? 30_000);
    while (!existsSync(portFile) || !readFileSync(portFile, 'utf8').includes('\n')) {
      if (opts.signal?.aborted) throw new Error('Stopped');
      if (exited || Date.now() > end) throw new Error(`Chrome did not start: ${exited ?? 'no DevTools port'}${log.trim() ? `\n${log.trim().slice(-500)}` : ''}`);
      await sleep(30);
    }
    const port = readFileSync(portFile, 'utf8').split('\n')[0];
    devPort = Number(port);
    liveDevToolsPorts.add(devPort);
    const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as { type: string; webSocketDebuggerUrl: string }[];
    const target = targets.find((t) => t.type === 'page');
    if (!target) throw new Error('Chrome started without a page');
    const page = await CdpPage.connect(target.webSocketDebuggerUrl);
    return {
      page,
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
