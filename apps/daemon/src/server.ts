import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { clearServedPorts, fileManagerCommand, writeServedPorts } from '@orchez/core';
import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import {
  Engine,
  SettingsError,
  Store,
  UnsafePathError,
  Workspace,
  dbPath,
  defaultRegistry,
  findEntryPage,
  handBackSteps,
  orchezHome,
  readBytesNoFollow,
  runReport,
  runUsage,
  startSiteServer,
  sweepTempDirs,
  validateSettings,
  validateTeamSize,
  type ProviderRegistry,
  type SiteServer,
} from '@orchez/core';

export const DEFAULT_PORT = 4317;
/**
 * The built web app. In a clone: apps/web/dist. In the npm package the bundle sits in dist/
 * and the app in web/. Only used when the caller doesn't pass `webDist`: the desktop app's
 * single executable has no meaningful import.meta.url, so it always passes its own folder.
 * A function, not a constant, so that loading this module never needs import.meta.url.
 */
export function defaultWebDist(): string {
  const fromSource = import.meta.url.endsWith('.ts');
  return resolve(dirname(fileURLToPath(import.meta.url)), fromSource ? '../../web/dist' : '../web');
}

/** /api/health's version when the caller doesn't pass one: apps/daemon/package.json in a clone, the orchez package's own when bundled. */
function packageVersion(): string {
  return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

class HttpError extends Error {
  constructor(
    readonly status: 400 | 403 | 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

async function body<T = Record<string, unknown>>(c: Context): Promise<T> {
  try {
    return (await c.req.json()) as T;
  } catch {
    throw new HttpError(400, 'Expected a JSON body.');
  }
}

const str = (v: unknown, field: string, opts: { optional?: boolean; max?: number } = {}): string | undefined => {
  if (v === undefined || v === null) {
    if (opts.optional) return undefined;
    throw new HttpError(400, `"${field}" is required.`);
  }
  if (typeof v !== 'string') throw new HttpError(400, `"${field}" must be text.`);
  if (opts.max && v.length > opts.max) throw new HttpError(400, `"${field}" is too long.`);
  return v;
};

const taskKind = (v: unknown): 'work' | 'check' | undefined => {
  if (v === undefined || v === null) return undefined;
  if (v !== 'work' && v !== 'check') throw new HttpError(400, '"kind" must be "work" or "check".');
  return v;
};

/**
 * The HTTP API. The daemon owns the engine; the web UI (and anything else) is just a
 * client. Only reachable from this machine: requests must come to a localhost Host
 * (defeats DNS rebinding) and every change needs a custom header, which a foreign web
 * page cannot send without a CORS preflight that we never approve.
 */
export interface AppOptions {
  webDist?: string | null;
  /** Reported by /api/health, so a desktop app can tell which Orchez it found on a port. */
  version?: string;
  /**
   * The user started the daemon with --allow-shell. Only then may a run be given shell
   * access over the API: a request alone is never consent.
   */
  allowShell?: boolean;
  /** Opens a folder in the desktop's file manager. Tests replace it. */
  opener?: (path: string) => Promise<void>;
}

/**
 * Open a folder with the system's file manager, without a shell. explorer is a GUI program,
 * so no console window appears; windowsHide would hide the folder window itself.
 */
export function openFolder(path: string): Promise<void> {
  return new Promise((res, rej) => {
    let cmd;
    try {
      cmd = fileManagerCommand(path);
    } catch (err) {
      rej(err);
      return;
    }
    const child = spawn(cmd.command, cmd.args, { stdio: 'ignore', detached: true, windowsHide: false });
    child.once('error', rej);
    child.once('spawn', () => {
      child.unref();
      res();
    });
  });
}

/**
 * "Open the page": each run's result folder gets its own read-only server on 127.0.0.1 with
 * its own port, started on first use. A page is never same-origin with the app or with
 * another run's page.
 */
export class SiteServers {
  private servers = new Map<string, Promise<SiteServer>>();
  private bound = new Map<string, number>();

  /** `onChange` hears when a server starts or stops listening. */
  constructor(private onChange: () => void = () => undefined) {}

  /** The ports of the page servers that are up. */
  ports(): number[] {
    return [...this.bound.values()];
  }

  open(runId: string, folder: string): Promise<SiteServer> {
    let s = this.servers.get(runId);
    if (!s) {
      s = startSiteServer(folder);
      const started = s;
      started.then((x) => {
        if (this.servers.get(runId) !== started) return;
        this.bound.set(runId, x.port);
        this.onChange();
      }, () => this.servers.delete(runId));
      this.servers.set(runId, s);
    }
    return s;
  }

  async close(runId?: string) {
    const ids = runId ? [runId] : [...this.servers.keys()];
    for (const id of ids) {
      const s = this.servers.get(id);
      this.servers.delete(id);
      if (this.bound.delete(id)) this.onChange();
      await s?.then((x) => x.close()).catch(() => undefined);
    }
  }
}

/**
 * The live event streams (a run page left open). The server can't close while one is open,
 * and each one reads the database, so shutting down ends them first and waits until they
 * have stopped reading.
 */
export class EventStreams {
  private ac = new AbortController();
  private live = new Set<Promise<void>>();

  get signal(): AbortSignal {
    return this.ac.signal;
  }

  /** Runs one stream's loop and keeps it until it ends. */
  track(loop: Promise<void>): Promise<void> {
    const p = loop.finally(() => this.live.delete(p));
    this.live.add(p);
    return p;
  }

  /** Tells every stream to end; `ended` waits for their loops to return. */
  endAll(): void {
    this.ac.abort();
  }

  async ended(): Promise<void> {
    await Promise.allSettled([...this.live]);
  }
}

export function createApp(engine: Engine, opts: AppOptions & { sites?: SiteServers; streams?: EventStreams } = {}) {
  const app = new Hono();
  const { store } = engine;
  const sites = opts.sites ?? new SiteServers();
  const streams = opts.streams ?? new EventStreams();

  app.use('*', async (c, next) => {
    const host = (c.req.header('host') ?? '').replace(/:\d+$/, '');
    if (!LOCAL_HOSTS.has(host)) return c.json({ error: 'Orchez only answers on localhost.' }, 403);
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
      if (c.req.header('x-orchez') !== '1') return c.json({ error: 'Missing x-orchez header.' }, 403);
      const origin = c.req.header('origin');
      if (origin) {
        try {
          if (!LOCAL_HOSTS.has(new URL(origin).hostname) && new URL(origin).hostname !== '[::1]') {
            return c.json({ error: 'Cross-origin requests are not allowed.' }, 403);
          }
        } catch {
          return c.json({ error: 'Bad origin.' }, 403);
        }
      }
    }
    await next();
  });

  app.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
    if (err instanceof SettingsError) return c.json({ error: err.message }, err.forbidden ? 403 : 400);
    if (err instanceof UnsafePathError) return c.json({ error: 'That file is not part of the result.' }, 400);
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return c.json({ error: 'No such file.' }, 404);
    const msg = err.message || 'Something went wrong.';
    const status = /^No (run|agent|task)/.test(msg) ? 404 : /Another (Orchez )?process|Cannot start|already done|already running|largest budget|^Stop the run|changed elsewhere|has no open question|^Planning failed for this run|^Only a run whose planning failed/.test(msg) ? 409 : 400;
    return c.json({ error: msg }, status);
  });

  const run = (c: Context) => {
    const r = store.getRun(c.req.param('id')!);
    if (!r) throw new HttpError(404, 'No such run.');
    return r;
  };

  const allowShell = !!opts.allowShell;
  const version = opts.version ?? packageVersion();
  app.get('/api/health', (c) => c.json({ ok: true, version, allowShell }));
  app.get('/api/providers', async (c) => c.json(await engine.providers.describe()));
  /** "Test connection": a free request that proves the key and endpoint work. Never throws. */
  app.post('/api/providers/:id/test', async (c) => {
    const id = c.req.param('id')!;
    if (!engine.providers.has(id)) throw new HttpError(404, `Unknown provider ${id}.`);
    return c.json(await engine.providers.test(id));
  });
  app.get('/api/runs', (c) => c.json(store.listRuns()));

  // Working in the person's own project: check a folder before a run starts in it.
  app.post('/api/projects/inspect', async (c) => {
    const b = await body(c);
    return c.json(await engine.inspectProject(str(b.path, 'path', { max: 4096 })!));
  });
  /** Projects earlier runs worked in, newest first, that are still there. */
  app.get('/api/projects/recent', (c) => {
    const seen = new Map<string, { root: string; name: string; lastUsed: number }>();
    for (const r of store.listRuns()) {
      if (r.project && !seen.has(r.project.root) && existsSync(r.project.root)) seen.set(r.project.root, { root: r.project.root, name: r.project.name, lastUsed: r.createdAt });
    }
    return c.json([...seen.values()].slice(0, 8));
  });

  app.post('/api/runs', async (c) => {
    const b = await body(c);
    const task = str(b.task, 'task', { max: 20_000 })!.trim();
    if (!task) throw new HttpError(400, 'Describe the job first.');
    const providerId = str(b.providerId, 'providerId')!;
    if (!engine.providers.has(providerId)) throw new HttpError(400, `Unknown provider ${providerId}.`);
    const created = await engine.createRun({
      task,
      providerId,
      model: str(b.model, 'model', { optional: true, max: 200 })?.trim() || null,
      teamSize: validateTeamSize(b.teamSize),
      settings: validateSettings(b.settings, { allowShell }),
      project: str(b.project, 'project', { optional: true, max: 4096 }) || null,
      wait: false,
    });
    return c.json(created, 202);
  });

  app.get('/api/runs/:id', (c) => c.json(store.snapshot(run(c).id)));

  app.patch('/api/runs/:id', async (c) => {
    const r = run(c);
    const b = await body(c);
    const title = str(b.title, 'title', { optional: true, max: 120 })?.trim();
    // validate everything before changing anything
    const settings = b.settings !== undefined ? validateSettings(b.settings, { allowShell }) : undefined;
    if (title) store.updateRun(r.id, { title });
    if (settings) engine.updateSettings(r.id, settings, { allowShell });
    return c.json(store.getRun(r.id));
  });

  app.delete('/api/runs/:id', async (c) => {
    const id = run(c).id;
    const r = engine.deleteRun(id);
    await sites.close(id);
    return c.json({ ok: true, ...r });
  });

  /**
   * The honest finish: what was checked and how, what wasn't, what the team asks of you,
   * whether there is a page to open, and what the agents of this run can do.
   */
  app.get('/api/runs/:id/report', (c) => {
    const r = run(c);
    const ws = new Workspace(r.workspace);
    const page = existsSync(ws.repo) ? findEntryPage(ws.repo, ws.listResult().map((f) => f.path)) : null;
    const abilities = engine.providers.has(r.providerId) ? engine.abilities(engine.providers.get(r.providerId), r.settings) : null;
    return c.json({ ...runReport(store, r.id), page, abilities });
  });

  // A screenshot from a page try (interact.ts): <run>/checks/<check>/<n>.jpg, nothing else.
  app.get('/api/runs/:id/checks/:check/:shot', (c) => {
    const r = run(c);
    const check = c.req.param('check')!;
    const shot = c.req.param('shot')!;
    if (!/^[a-z0-9-]{1,48}$/.test(check) || !/^\d{1,3}\.jpg$/.test(shot)) throw new HttpError(404, 'No such screenshot.');
    let bytes: Buffer | 'too-large' | null = null;
    try {
      bytes = readBytesNoFollow(join(r.workspace, 'checks', check, shot));
    } catch {
      // missing, or not readable: the same answer
    }
    if (!bytes || bytes === 'too-large') throw new HttpError(404, 'No such screenshot.');
    return c.body(new Uint8Array(bytes), 200, { 'content-type': 'image/jpeg', 'x-content-type-options': 'nosniff', 'cache-control': 'private, max-age=3600', 'content-security-policy': "default-src 'none'" });
  });

  app.post('/api/runs/:id/site', async (c) => {
    const r = run(c);
    const ws = new Workspace(r.workspace);
    const page = existsSync(ws.repo) ? findEntryPage(ws.repo, ws.listResult().map((f) => f.path)) : null;
    if (!page) throw new HttpError(404, "There's no web page in the result yet.");
    const site = await sites.open(r.id, ws.repo);
    return c.json({ url: `${site.origin}${page.split('/').map(encodeURIComponent).join('/')}`, page });
  });

  /** What the run used so far: planning and every turn. */
  app.get('/api/runs/:id/usage', (c) => {
    const r = run(c);
    // How the person pays decides what the figure means: API-equivalent on a subscription, billed on a key.
    const billing = engine.providers.has(r.providerId) ? engine.providers.get(r.providerId).billing : null;
    return c.json({ ...runUsage(store, r.id), billing });
  });

  // A run in the person's project: what changed, one file's diff, and the branch it goes back as.
  app.get('/api/runs/:id/changes', async (c) => {
    const r = run(c);
    if (!r.project) throw new HttpError(404, 'This run doesn’t work in a project of yours.');
    return c.json({ ...(await engine.projectChanges(r.id)), handback: r.project.handback, steps: handBackSteps(r.project) });
  });
  app.get('/api/runs/:id/diff', async (c) => {
    const path = str(c.req.query('path'), 'path', { max: 1000 })!;
    return c.json(await engine.projectFileDiff(run(c).id, path));
  });
  app.post('/api/runs/:id/handback', async (c) => c.json(await engine.handBack(run(c).id)));

  // The result: a file list, a text preview, and "open the folder" for people who don't use a terminal.
  app.get('/api/runs/:id/files', (c) => c.json(new Workspace(run(c).workspace).listResult()));
  app.get('/api/runs/:id/file', (c) => {
    const path = str(c.req.query('path'), 'path', { max: 1000 })!;
    return c.json(new Workspace(run(c).workspace).readResult(path));
  });
  app.post('/api/runs/:id/open', async (c) => {
    const folder = join(run(c).workspace, 'main');
    if (!existsSync(folder)) throw new HttpError(404, 'The result folder does not exist yet.');
    await (opts.opener ?? openFolder)(folder);
    return c.json({ ok: true, path: folder });
  });

  app.post('/api/runs/:id/start', async (c) => {
    const r = run(c);
    // No body (or an empty one) just starts; a body must be a JSON object.
    const text = await c.req.text();
    let b: Record<string, unknown> = {};
    if (text.trim()) {
      try {
        b = JSON.parse(text);
      } catch {
        throw new HttpError(400, 'Expected a JSON body.');
      }
      if (!b || typeof b !== 'object' || Array.isArray(b)) throw new HttpError(400, 'Expected a JSON object.');
    }
    const addTurns = b.addTurns ?? undefined;
    if (addTurns !== undefined && (typeof addTurns !== 'number' || !Number.isInteger(addTurns) || addTurns < 1 || addTurns > 1000)) {
      throw new HttpError(400, '"addTurns" must be a whole number from 1 to 1000.');
    }
    if (addTurns !== undefined && r.status === 'running') throw new HttpError(409, 'The run is already running. Change its budget instead.');
    engine.start(r.id, { addTurns }).catch(() => undefined);
    // start() sets the status synchronously; report the fresh state
    await new Promise((res) => setTimeout(res, 10));
    return c.json(store.getRun(r.id));
  });
  // Planning failed (a bad key, a used-up limit): plan the same job again once that is fixed.
  app.post('/api/runs/:id/plan', async (c) => c.json(await engine.replan(run(c).id, { wait: false }), 202));
  app.post('/api/runs/:id/pause', (c) => c.json(engine.pause(run(c).id)));
  app.post('/api/runs/:id/stop', (c) => c.json(engine.stop(run(c).id)));

  app.post('/api/runs/:id/agents', async (c) => {
    const b = await body(c);
    const name = str(b.name, 'name', { max: 60 })!.trim();
    if (!name) throw new HttpError(400, 'Give the agent a name.');
    return c.json(await engine.addAgent(run(c).id, { name, role: str(b.role, 'role', { optional: true, max: 300 }) }), 201);
  });

  app.patch('/api/runs/:id/agents/:agentId', async (c) => {
    const b = await body(c);
    const patch = {
      name: str(b.name, 'name', { optional: true, max: 60 }),
      role: str(b.role, 'role', { optional: true, max: 300 }),
      prompt: str(b.prompt, 'prompt', { optional: true, max: 50_000 }),
      providerId: b.providerId === null ? null : str(b.providerId, 'providerId', { optional: true }),
      model: b.model === null ? null : str(b.model, 'model', { optional: true, max: 200 }),
    };
    if (b.rev !== undefined && (typeof b.rev !== 'number' || !Number.isInteger(b.rev))) throw new HttpError(400, '"rev" must be a whole number.');
    return c.json(await engine.updateAgent(run(c).id, c.req.param('agentId')!, patch as never, { expectRev: b.rev as number | undefined }));
  });

  app.delete('/api/runs/:id/agents/:agentId', async (c) => {
    await engine.removeAgent(run(c).id, c.req.param('agentId')!);
    return c.json({ ok: true });
  });

  app.post('/api/runs/:id/tasks', async (c) => {
    const b = await body(c);
    return c.json(
      engine.addTask(run(c).id, {
        title: str(b.title, 'title', { max: 200 })!,
        description: str(b.description, 'description', { optional: true, max: 5000 }),
        kind: taskKind(b.kind),
        assignee: str(b.assignee, 'assignee', { optional: true }) ?? null,
        reviewer: str(b.reviewer, 'reviewer', { optional: true }) ?? null,
      }),
      201,
    );
  });

  app.patch('/api/runs/:id/tasks/:taskId', async (c) => {
    const b = await body(c);
    const status = str(b.status, 'status', { optional: true });
    if (status && !['todo', 'doing', 'review', 'changes', 'done', 'blocked'].includes(status)) throw new HttpError(400, 'Unknown status.');
    return c.json(
      engine.updateTask(run(c).id, c.req.param('taskId')!, {
        title: str(b.title, 'title', { optional: true, max: 200 }),
        description: str(b.description, 'description', { optional: true, max: 5000 }),
        assignee: b.assignee === null ? null : str(b.assignee, 'assignee', { optional: true }),
        reviewer: b.reviewer === null ? null : str(b.reviewer, 'reviewer', { optional: true }),
        status: status as never,
      }),
    );
  });

  /** The person answers a task's question: recorded on the task, sent to its owner, task requeued. */
  app.post('/api/runs/:id/tasks/:taskId/answer', async (c) => {
    const b = await body(c);
    const text = str(b.body, 'body', { max: 10_000 })!.trim();
    if (!text) throw new HttpError(400, 'The answer is empty.');
    return c.json(engine.answerTask(run(c).id, c.req.param('taskId')!, text));
  });

  app.post('/api/runs/:id/messages', async (c) => {
    const b = await body(c);
    const text = str(b.body, 'body', { max: 10_000 })!.trim();
    if (!text) throw new HttpError(400, 'The message is empty.');
    return c.json(engine.postMessage(run(c).id, { to: str(b.to, 'to', { optional: true }) || 'all', body: text }), 201);
  });

  /**
   * Live activity. Replays everything after `after` (or Last-Event-ID), then tails the
   * events table. Polling the table (not just in-process events) means runs driven by
   * the CLI in another terminal show up here too.
   */
  app.get('/api/runs/:id/events', (c) => {
    const r = run(c);
    let after = Number(c.req.header('last-event-id') ?? c.req.query('after') ?? 0) || 0;
    return streamSSE(c, (stream) =>
      streams.track(
        (async () => {
          let closed = false;
          stream.onAbort(() => {
            closed = true;
          });
          // The daemon is shutting down: end the stream so the server can close.
          const { signal } = streams;
          if (signal.aborted) return;
          const stop = () => void stream.abort();
          signal.addEventListener('abort', stop, { once: true });
          try {
            let idle = 0;
            while (!closed && !signal.aborted) {
              const batch = store.eventsAfter(r.id, after, 500);
              for (const e of batch) {
                await stream.writeSSE({ id: String(e.seq), event: 'event', data: JSON.stringify(e) });
                after = e.seq;
              }
              if (!batch.length && ++idle % 40 === 0) await stream.writeSSE({ event: 'ping', data: '{}' });
              if (batch.length) idle = 0;
              await stream.sleep(batch.length === 500 ? 0 : 250);
            }
          } finally {
            signal.removeEventListener('abort', stop);
          }
        })(),
      ),
    );
  });

  // Anything else under /api is a mistake, not a page.
  app.all('/api/*', (c) => c.json({ error: 'No such API route.' }, 404));

  if (opts.webDist && existsSync(opts.webDist)) {
    const root = resolve(opts.webDist);
    const isFile = (p: string) => {
      try {
        return statSync(p).isFile();
      } catch {
        return false;
      }
    };
    app.get('/assets/*', (c) => {
      let p = '';
      try {
        p = resolve(root, '.' + decodeURIComponent(new URL(c.req.url).pathname));
      } catch {
        return c.text('Not found', 404);
      }
      if (!p.startsWith(root + sep) || !isFile(p)) return c.text('Not found', 404);
      return serveStatic({ root })(c, async () => undefined) as never;
    });
    app.get('*', (c) => {
      const p = resolve(root, '.' + new URL(c.req.url).pathname);
      if (p.startsWith(root + sep) && isFile(p)) {
        return serveStatic({ root })(c, async () => undefined) as never;
      }
      return c.html(readFileSync(join(root, 'index.html'), 'utf8'));
    });
  } else {
    app.get('/', (c) =>
      c.text('Orchez daemon is running. The web UI is not built yet: run `pnpm --filter @orchez/web build`, or `pnpm dev` for development.'),
    );
  }

  return app;
}

export interface DaemonHandle {
  /** The port actually bound (useful with port 0). */
  port: number;
  /** The address actually bound: always 127.0.0.1. */
  host: string;
  /** Where runs and the database live. */
  home: string;
  /** Runs that were running before and were picked back up at start. */
  resumed: string[];
  /** False when the web app isn't built, so the daemon only serves the API. */
  hasWeb: boolean;
  engine: Engine;
  close(): Promise<void>;
}

export async function startDaemon(
  opts: {
    port?: number;
    home?: string;
    providers?: ProviderRegistry;
    quiet?: boolean;
    allowShell?: boolean;
    opener?: (path: string) => Promise<void>;
    /** The built web app to serve; null serves the API only. Defaults to apps/web/dist. */
    webDist?: string | null;
    /** The version /api/health reports. */
    version?: string;
    /** Folders a project may be in (default: the home folder and ORCHEZ_PROJECT_ROOTS). */
    projectRoots?: string[];
  } = {},
): Promise<DaemonHandle> {
  const home = opts.home ?? orchezHome();
  const store = new Store(dbPath(home));
  const port = opts.port ?? Number(process.env.ORCHEZ_PORT ?? DEFAULT_PORT);
  let boundPort = port;
  let listening = false;
  // The test sandbox closes these: a project's tests must never reach Orchez's own API or pages.
  // Written to the home too, for an engine in another process there (`orchez run`).
  const protectedPorts = () => [boundPort, ...sites.ports()];
  const announce = () => {
    if (listening) writeServedPorts(home, protectedPorts());
  };
  const sites = new SiteServers(announce);
  const streams = new EventStreams();
  const engine = new Engine({ store, providers: opts.providers ?? defaultRegistry(), home, projectRoots: opts.projectRoots, protectedPorts });
  const webDist = opts.webDist === undefined ? defaultWebDist() : opts.webDist;
  const app = createApp(engine, { webDist, version: opts.version, allowShell: opts.allowShell, opener: opts.opener, sites, streams });
  const server = await new Promise<ReturnType<typeof serve>>((res, rej) => {
    const s = serve({ fetch: app.fetch, port, hostname: '127.0.0.1' }, () => res(s));
    s.on('error', rej);
  }).catch((err: unknown) => {
    // Nothing has started yet (no recovery, no runs), so closing the database is all there is
    // to undo. The desktop host tries the next port after this.
    store.close();
    throw err;
  });
  const bound = server.address() as { address: string; port: number };
  boundPort = bound.port;
  listening = true;
  announce();
  // Job-card and planner folders left in the temp folder by a daemon that was killed.
  sweepTempDirs();
  const resumed = engine.recover();
  // Keep sweeping: a run whose owner was on another machine, or hung without dying,
  // becomes recoverable once its heartbeat goes stale.
  const sweep = setInterval(() => engine.recover(), 10_000);
  sweep.unref();
  if (!opts.quiet) {
    process.stdout.write(`Orchez is running at http://localhost:${bound.port}\n`);
    process.stdout.write(`State: ${home}\n`);
    if (opts.allowShell) {
      process.stdout.write('Shell access is allowed (--allow-shell): runs you create with it on let agents run any command on your computer, with your permissions.\n');
    }
    if (resumed.length) process.stdout.write(`Resumed ${resumed.length} run(s) that were running before: ${resumed.join(', ')}\n`);
  }
  return {
    port: bound.port,
    host: bound.address,
    home,
    resumed,
    hasWeb: !!webDist && existsSync(join(webDist, 'index.html')),
    engine,
    close: async () => {
      clearInterval(sweep);
      listening = false;
      await sites.close();
      await engine.shutdown();
      // An open run page holds an event stream, and server.close() waits for every
      // connection: end the streams, drop the connections (a write stuck on a client that
      // stopped reading fails then), and let the streams stop reading the database before
      // it closes.
      streams.endAll();
      const closing = new Promise<void>((res) => server.close(() => res()));
      if ('closeAllConnections' in server) server.closeAllConnections();
      await streams.ended();
      await closing;
      // Only now that nothing listens: until then a test run starting must still keep off its ports.
      clearServedPorts(home);
      store.close();
    },
  };
}
