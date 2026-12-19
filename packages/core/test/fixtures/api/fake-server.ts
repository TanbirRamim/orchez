import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';
import type { AddressInfo } from 'node:net';

/**
 * A scripted HTTP server on 127.0.0.1 for the API-provider tests. The real SDKs talk to
 * it over a real socket, so their own request building, SSE parsing, timeouts and abort
 * handling are exercised exactly as against the live service. Nothing leaves the machine.
 */
export type Reply =
  | { status: number; json: unknown; headers?: Record<string, string> }
  | { status?: number; sse: string; headers?: Record<string, string>; /** Send the body in pieces this far apart. */ chunkDelayMs?: number }
  | { status: number; raw: string; contentType?: string; headers?: Record<string, string> }
  /** Accept the request and never answer. */
  | { hang: true }
  /** Send headers and part of the stream, then go silent. */
  | { hangAfter: string };

export interface Recorded {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: unknown;
}

interface Route {
  method: string;
  path: RegExp;
  replies: Reply[];
}

export class FakeApi {
  readonly requests: Recorded[] = [];
  private routes: Route[] = [];
  private server: Server;
  private sockets = new Set<Socket>();
  url = '';

  constructor() {
    this.server = createServer((req, res) => this.handle(req, res));
    this.server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this;
  }

  /** Queue replies for a route. The last one repeats once the queue is used up. */
  on(method: string, path: RegExp, ...replies: Reply[]): this {
    this.routes.unshift({ method, path, replies });
    return this;
  }

  reset() {
    this.routes = [];
    this.requests.length = 0;
  }

  calls(path: RegExp) {
    return this.requests.filter((r) => path.test(r.url));
  }

  async close() {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((r) => this.server.close(() => r()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body: unknown = raw;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      // keep text
    }
    this.requests.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
    const route = this.routes.find((r) => r.method === req.method && r.path.test(req.url ?? ''));
    if (!route) {
      res.writeHead(599, { 'content-type': 'application/json' }).end(JSON.stringify({ error: `no fake route for ${req.method} ${req.url}` }));
      return;
    }
    const reply = route.replies.length > 1 ? route.replies.shift()! : route.replies[0];
    if ('hang' in reply) return;
    if ('hangAfter' in reply) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(reply.hangAfter);
      return;
    }
    if ('json' in reply) {
      res.writeHead(reply.status, { 'content-type': 'application/json', ...reply.headers }).end(JSON.stringify(reply.json));
      return;
    }
    if ('raw' in reply) {
      res.writeHead(reply.status, { 'content-type': reply.contentType ?? 'text/plain', ...reply.headers }).end(reply.raw);
      return;
    }
    res.writeHead(reply.status ?? 200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...reply.headers });
    if (!reply.chunkDelayMs) {
      res.end(reply.sse);
      return;
    }
    const parts = reply.sse.split(/(?<=\n\n)/);
    for (const p of parts) {
      if (res.destroyed) return;
      res.write(p);
      await new Promise((r) => setTimeout(r, reply.chunkDelayMs));
    }
    res.end();
  }
}

/** Format SSE events. `event` lines are only used by Anthropic. */
export function sse(events: ({ event?: string; data: unknown } | string)[]): string {
  return events
    .map((e) => {
      if (typeof e === 'string') return e.endsWith('\n\n') ? e : `${e}\n\n`;
      const data = typeof e.data === 'string' ? e.data : JSON.stringify(e.data);
      return `${e.event ? `event: ${e.event}\n` : ''}data: ${data}\n\n`;
    })
    .join('');
}
