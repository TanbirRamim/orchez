import type { Provider, ProviderActivity, ProviderAvailability, ProviderRequest, ProviderResult, ProviderUsage } from '../types.ts';
import { ProviderError } from '../types.ts';

/**
 * Shared plumbing for the API-key providers (Anthropic, OpenAI, Gemini, OpenRouter,
 * Nebius and any OpenAI-compatible server).
 *
 * Each subclass only knows how to make one streamed request with its official SDK and
 * how to read that SDK's errors. Everything else is decided here, once, so the five
 * providers behave the same way:
 *
 * - Keys come from environment variables, read when needed. They are never logged, and
 *   every error message is passed through `redact` before it leaves this file.
 * - The SDKs' own retries are switched off. We retry 429, 5xx and connection failures
 *   ourselves, at most `maxRetries` times with exponential backoff (honouring
 *   Retry-After), and say so in the activity feed. A failed request of that kind is
 *   not billed. We never retry once any part of the reply has arrived, after a
 *   timeout, or for anything else, because those can cost money.
 * - An attempt is cancelled when the service sends nothing for `timeoutMs` (an idle
 *   timeout: a long reply that keeps streaming is never cut off), or after
 *   `totalTimeoutMs` in all. Aborting `req.signal` (pause/stop) cancels the request in
 *   flight, including a backoff wait.
 * - Anything that goes wrong becomes a `ProviderError` with a sentence a person can act
 *   on. The engine turns that into a paused run, never a crash.
 */

export type FailureKind =
  | 'auth'
  | 'permission'
  | 'billing'
  | 'rate'
  | 'server'
  | 'network'
  | 'timeout'
  | 'context'
  | 'not-found'
  | 'bad-request'
  | 'malformed'
  | 'empty'
  | 'truncated'
  | 'refused'
  | 'aborted';

export interface Failure {
  kind: FailureKind;
  status?: number;
  /** What the service said, already short. Redacted later. */
  message?: string;
  retryAfterMs?: number;
}

/** Thrown by provider code for problems found in a 200 reply (cut off, refused, empty...). */
export class ReplyProblem extends Error {
  constructor(readonly failure: Failure) {
    super(failure.message ?? failure.kind);
    this.name = 'ReplyProblem';
  }
}

export interface ApiProviderOptions {
  /** Where keys and settings come from. Defaults to process.env. */
  env?: NodeJS.ProcessEnv;
  /** Override the endpoint (tests, proxies). */
  baseURL?: string;
  /** Inject a fetch implementation (tests). */
  fetch?: typeof fetch;
  /** Cancel an attempt when nothing arrives for this long. Default 10 minutes, or ORCHEZ_API_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Cancel an attempt after this long, however much is still arriving. Default 60 minutes, or ORCHEZ_API_TOTAL_TIMEOUT_MS. */
  totalTimeoutMs?: number;
  /** Retries after the first attempt for 429/5xx/connection errors. Default 3. */
  maxRetries?: number;
  /** First backoff delay; doubles each retry, with jitter. Default 1000 ms. */
  retryBaseMs?: number;
  /** Upper bound on one backoff wait, including Retry-After. Default 30 s. */
  maxRetryDelayMs?: number;
}

export interface CallContext {
  model: string;
  key: string;
  req: ProviderRequest;
  signal: AbortSignal;
  timeoutMs: number;
  /** Feed every streamed text delta here. It also counts as a sign of life. */
  onText: (delta: string) => void;
  /** Call for every chunk the stream delivers, text or not: it resets the idle timeout. */
  alive: () => void;
}

export interface CallResult {
  text: string;
  usage?: ProviderUsage;
}

const RETRYABLE: FailureKind[] = ['rate', 'server', 'network'];
const KEY_PATTERNS: RegExp[] = [
  /sk-ant-[A-Za-z0-9_-]{6,}/g,
  /sk-or-[A-Za-z0-9_-]{6,}/g,
  /sk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{16,}/g,
  /AIza[0-9A-Za-z_-]{20,}/g,
  /(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi,
  /((?:x-api-key|x-goog-api-key|api[_-]?key|authorization)["']?\s*[:=]\s*["']?)[^\s"',&}]{8,}/gi,
  /([?&]key=)[^&\s"']+/gi,
  // user:password@ in a URL
  /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]+(?=@)/gi,
];

/** At least this many characters from the start of a known key count as a leak of it. */
const MIN_KEY_FRAGMENT = 10;

/**
 * Remove anything that looks like a secret, plus the exact keys we know about. A known key
 * is also caught when only its start is there: a service that echoes part of it, or a
 * message cut short in the middle of it.
 */
export function redact(text: string, secrets: (string | undefined | null)[] = []): string {
  let out = text;
  for (const s of secrets) {
    if (!s || s.length < 6) continue;
    out = out.split(s).join('[redacted]');
    if (s.length > MIN_KEY_FRAGMENT) out = redactFragments(out, s);
  }
  for (const re of KEY_PATTERNS) {
    out = out.replace(re, (_m, prefix?: string) => (typeof prefix === 'string' ? `${prefix}[redacted]` : '[redacted]'));
  }
  return out;
}

function redactFragments(text: string, secret: string): string {
  const head = secret.slice(0, MIN_KEY_FRAGMENT);
  let out = '';
  let from = 0;
  for (let i = text.indexOf(head); i >= 0; i = text.indexOf(head, from)) {
    let n = MIN_KEY_FRAGMENT;
    while (n < secret.length && i + n < text.length && text[i + n] === secret[n]) n++;
    out += text.slice(from, i) + '[redacted]';
    from = i + n;
  }
  return out + text.slice(from);
}

/** Environment variables that hold keys for the providers Orchez knows, or that its CLIs would bill with. */
export const SECRET_ENV = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'OPENROUTER_API_KEY',
  'NEBIUS_API_KEY',
  'ORCHEZ_OPENAI_COMPAT_API_KEY',
];

/**
 * `redact` with every key set in the environment. Used on any error text before it is
 * stored (a run's status note, the activity feed), whichever provider it came from.
 */
export function scrubSecrets(text: string, env: NodeJS.ProcessEnv = process.env): string {
  return redact(text, SECRET_ENV.map((n) => env[n]?.trim()));
}

/** A base URL fit to show: no user name, password, query or fragment. */
export function displayUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname === '/' ? '' : u.pathname}`;
  } catch {
    return redact(url);
  }
}

const oneLine = (s: string, n = 300) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

/** Seconds or HTTP date, as sent in Retry-After. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const at = Date.parse(value);
  return Number.isFinite(at) ? Math.max(0, at - now) : undefined;
}

export function retryAfterFrom(headers: Headers | undefined | null): number | undefined {
  if (!headers || typeof headers.get !== 'function') return undefined;
  const ms = Number(headers.get('retry-after-ms'));
  if (Number.isFinite(ms) && ms > 0) return ms;
  return parseRetryAfter(headers.get('retry-after'));
}

const CONTEXT_RE =
  /context[ _-]?(length|window)|prompt is too long|too many tokens|maximum context|exceeds the maximum number of tokens|input token count|reduce the length|context_length_exceeded|request_too_large/i;

/** Classify an HTTP status plus message. Shared by all SDKs once they've given us both. */
export function classifyStatus(status: number, message: string, code?: string | null): Failure {
  const text = `${code ?? ''} ${message}`;
  // Only explicit signals: Gemini's per-minute 429s also mention "quota" and "billing",
  // and those should be retried, not reported as an empty account.
  if (code === 'insufficient_quota' || status === 402 || (status !== 429 && /credit balance|insufficient credits|payment required/i.test(message))) {
    return { kind: 'billing', status, message };
  }
  if (CONTEXT_RE.test(text)) return { kind: 'context', status, message };
  if (status === 401 || /invalid[ _]api[ _]key|API key not valid|API_KEY_INVALID|incorrect api key/i.test(text)) return { kind: 'auth', status, message };
  if (status === 402) return { kind: 'billing', status, message };
  if (status === 403) return { kind: 'permission', status, message };
  if (status === 404) return { kind: 'not-found', status, message };
  if (status === 408) return { kind: 'timeout', status, message };
  if (status === 413) return { kind: 'context', status, message };
  if (status === 429) return { kind: 'rate', status, message };
  if (status >= 500) return { kind: 'server', status, message };
  return { kind: 'bad-request', status, message };
}

/**
 * Link the caller's signal (pause/stop) with an attempt's timeouts: `idleMs` without a sign
 * of life (`alive()`), or `totalMs` in all. `timedOut` tells a timeout apart from a stop,
 * because both look like an abort to the SDK.
 */
function attemptSignal(parent: AbortSignal | undefined, idleMs: number, totalMs = idleMs) {
  const ac = new AbortController();
  let timedOut: 'idle' | 'total' | null = null;
  const onAbort = () => ac.abort(parent?.reason);
  if (parent?.aborted) ac.abort(parent.reason);
  else parent?.addEventListener('abort', onAbort, { once: true });
  const fire = (why: 'idle' | 'total') => () => {
    if (ac.signal.aborted) return;
    timedOut = why;
    ac.abort(new Error('timeout'));
  };
  let idle = setTimeout(fire('idle'), idleMs);
  const total = setTimeout(fire('total'), totalMs);
  return {
    signal: ac.signal,
    get timedOut() {
      return timedOut;
    },
    alive() {
      if (ac.signal.aborted) return;
      clearTimeout(idle);
      idle = setTimeout(fire('idle'), idleMs);
    },
    dispose() {
      clearTimeout(idle);
      clearTimeout(total);
      parent?.removeEventListener('abort', onAbort);
    },
  };
}

function sleep(ms: number, signal: AbortSignal | undefined, providerId: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ProviderError('Stopped', providerId));
    const onAbort = () => {
      clearTimeout(t);
      reject(new ProviderError('Stopped', providerId));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Watches the streamed reply and turns it into a few useful activity lines: one when the
 * reply starts, and one per `<file path="...">` block as the model begins writing it.
 * It never emits per token, so the events table stays small.
 */
class StreamWatch {
  text = '';
  private scanned = 0;
  private seen = new Set<string>();
  constructor(private emit: (a: ProviderActivity) => void) {}

  get received() {
    return this.text.length > 0;
  }

  push = (delta: string) => {
    if (!delta) return;
    if (!this.text) this.emit({ kind: 'status', summary: 'Writing its reply' });
    this.text += delta;
    const from = Math.max(0, this.scanned - 300);
    const re = /<file path="([^"\n]{1,300})">/g;
    re.lastIndex = from;
    let m: RegExpExecArray | null;
    while ((m = re.exec(this.text))) {
      if (!this.seen.has(m[1])) {
        this.seen.add(m[1]);
        this.emit({ kind: 'tool', summary: `Writing ${m[1]}` });
      }
    }
    this.scanned = this.text.length;
  };
}

/** Reasoning models served through OpenAI-compatible APIs sometimes inline their thinking. */
export function stripThinking(text: string): string {
  return text.replace(/^\s*<think>[\s\S]*?<\/think>\s*/i, '');
}

export abstract class ApiKeyProvider implements Provider {
  abstract readonly id: string;
  abstract readonly label: string;
  readonly kind = 'chat' as const;
  readonly billing = 'api-key' as const;
  /** Not yet run against the live service by us; see DECISIONS.md. */
  readonly experimental = true;
  abstract defaultModel: string | null;
  /** Environment variables that may hold the key, first match wins. */
  protected abstract keyEnv: string[];
  /** Where people get a key; shown when none is set. */
  protected abstract keyHelp: string;

  protected env: NodeJS.ProcessEnv;
  protected baseURL?: string;
  protected fetchImpl?: typeof fetch;
  protected timeoutMs: number;
  protected totalTimeoutMs: number;
  protected maxRetries: number;
  protected retryBaseMs: number;
  protected maxRetryDelayMs: number;

  constructor(opts: ApiProviderOptions = {}) {
    this.env = opts.env ?? process.env;
    this.baseURL = opts.baseURL;
    this.fetchImpl = opts.fetch;
    this.timeoutMs = opts.timeoutMs ?? (Number(this.env.ORCHEZ_API_TIMEOUT_MS) || 10 * 60_000);
    this.totalTimeoutMs = Math.max(this.timeoutMs, opts.totalTimeoutMs ?? (Number(this.env.ORCHEZ_API_TOTAL_TIMEOUT_MS) || 60 * 60_000));
    this.maxRetries = opts.maxRetries ?? 3;
    this.retryBaseMs = opts.retryBaseMs ?? 1000;
    this.maxRetryDelayMs = opts.maxRetryDelayMs ?? 30_000;
  }

  /** One streamed request through the official SDK. Throw the SDK's errors as they are. */
  protected abstract call(ctx: CallContext): Promise<CallResult>;
  /** A free request that proves the key works (usually listing models). */
  protected abstract ping(key: string, signal: AbortSignal): Promise<string>;
  /** Turn whatever the SDK threw into a Failure. */
  protected abstract classify(err: unknown): Failure;

  protected key(): string | undefined {
    for (const name of this.keyEnv) {
      const v = this.env[name]?.trim();
      if (v) return v;
    }
    return undefined;
  }

  /** Name of the variable the key was found in, or the one to set. */
  protected keySource(): string {
    return this.keyEnv.find((n) => this.env[n]?.trim()) ?? this.keyEnv[0];
  }

  /** Extra setup this provider needs besides a key (e.g. a base URL). Null when complete. */
  protected missingSetup(): string | null {
    return null;
  }

  protected noKeyMessage(): string {
    return `No API key. Set ${this.keyEnv.join(' or ')} in the environment Orchez runs in, then restart it. ${this.keyHelp}`;
  }

  async available(): Promise<ProviderAvailability> {
    const missing = this.missingSetup();
    if (missing) return { ok: false, detail: missing };
    if (!this.key()) return { ok: false, detail: this.noKeyMessage() };
    return { ok: true, detail: `Key found in ${this.keySource()}. Not checked yet: use Test connection.` };
  }

  async testConnection(): Promise<ProviderAvailability> {
    const missing = this.missingSetup();
    if (missing) return { ok: false, detail: missing };
    const key = this.key();
    if (!key) return { ok: false, detail: this.noKeyMessage() };
    const att = attemptSignal(undefined, 15_000);
    try {
      return { ok: true, detail: redact(await this.ping(key, att.signal), [key]) };
    } catch (err) {
      const f: Failure = att.timedOut ? { kind: 'timeout' } : err instanceof ReplyProblem ? err.failure : this.classify(err);
      return { ok: false, detail: this.explain(f, this.defaultModel ?? 'the model', key, { attempts: 1, timeoutMs: 15_000, idle: false }) };
    } finally {
      att.dispose();
    }
  }

  async run(req: ProviderRequest): Promise<ProviderResult> {
    const missing = this.missingSetup();
    if (missing) throw new ProviderError(missing, this.id);
    const key = this.key();
    if (!key) throw new ProviderError(this.noKeyMessage(), this.id);
    const model = (req.model || this.defaultModel || '').trim();
    if (!model) throw new ProviderError(`${this.label} needs a model id. Pick one when you start the job, or set it in the environment.`, this.id);
    const emit = (a: ProviderActivity) => req.onActivity?.(a);
    emit({ kind: 'status', summary: `Thinking with ${model}` });

    for (let attempt = 1; ; attempt++) {
      if (req.signal?.aborted) throw new ProviderError('Stopped', this.id);
      const att = attemptSignal(req.signal, this.timeoutMs, this.totalTimeoutMs);
      const watch = new StreamWatch(emit);
      const onText = (delta: string) => {
        att.alive();
        watch.push(delta);
      };
      try {
        const out = await this.call({ model, key, req, signal: att.signal, timeoutMs: this.timeoutMs, onText, alive: att.alive });
        // Some SDKs end a stream quietly when it is aborted; a cut-off reply must not pass as complete.
        if (att.signal.aborted) throw new ReplyProblem({ kind: 'aborted' });
        const text = stripThinking(out.text ?? '');
        if (!text.trim()) throw new ReplyProblem({ kind: 'empty' });
        return { text, usage: out.usage };
      } catch (err) {
        att.dispose();
        if (req.signal?.aborted) throw new ProviderError('Stopped', this.id);
        const f: Failure = att.timedOut ? { kind: 'timeout' } : err instanceof ReplyProblem ? err.failure : this.classify(err);
        if (f.kind === 'aborted') throw new ProviderError('Stopped', this.id);
        if (RETRYABLE.includes(f.kind) && !watch.received && attempt <= this.maxRetries) {
          const wait = this.backoff(attempt, f.retryAfterMs);
          const why =
            f.kind === 'rate'
              ? 'is rate limiting this key'
              : f.kind === 'server'
                ? `had a server error${f.status ? ` (${f.status})` : ''}`
                : 'could not be reached';
          emit({
            kind: 'status',
            summary: `${this.label} ${why}. Retrying in ${Math.max(1, Math.round(wait / 1000))}s (attempt ${attempt + 1} of ${this.maxRetries + 1})`,
          });
          await sleep(wait, req.signal, this.id);
          continue;
        }
        throw new ProviderError(
          this.explain(f, model, key, {
            attempts: attempt,
            timeoutMs: att.timedOut === 'total' ? this.totalTimeoutMs : this.timeoutMs,
            idle: att.timedOut === 'idle' && watch.received,
          }),
          this.id,
          RETRYABLE.includes(f.kind) || f.kind === 'timeout',
        );
      } finally {
        att.dispose();
      }
    }
  }

  protected backoff(attempt: number, retryAfterMs?: number): number {
    const exp = this.retryBaseMs * 2 ** (attempt - 1);
    const jittered = exp / 2 + Math.random() * (exp / 2);
    return Math.min(this.maxRetryDelayMs, Math.max(jittered, retryAfterMs ?? 0));
  }

  /** The sentence the person sees on the paused run. */
  protected explain(f: Failure, model: string, key: string, ctx: { attempts: number; timeoutMs: number; idle: boolean }): string {
    // Redact before cutting: a key cut in half by the length limit would no longer match.
    const said = f.message ? oneLine(redact(f.message, [key])) : '';
    const tail = said ? ` The service said: "${said}"` : '';
    const tries = ctx.attempts > 1 ? ` after ${ctx.attempts} tries` : '';
    const msg = ((): string => {
      switch (f.kind) {
        case 'auth':
          return `${this.label} rejected the API key${f.status ? ` (${f.status})` : ''}. Check ${this.keySource()}: the key may be mistyped, revoked or for a different account.`;
        case 'permission':
          return `${this.label} refused the request (403). The key may not have access to ${model}.${tail}`;
        case 'billing':
          return `${this.label} says the account is out of credit or over its quota. Add credit or raise the limit, then resume.${tail}`;
        case 'rate':
          return `${this.label} kept rate limiting this key${tries}. Wait a minute, then resume the run.${tail}`;
        case 'server':
          return `${this.label} had a server problem${f.status ? ` (${f.status})` : ''}${tries}. Try again later.${tail}`;
        case 'network':
          return `Could not reach ${this.label}${tries}. Check the internet connection${this.baseURL ? ` and the address ${displayUrl(this.baseURL)}` : ''}.${tail}`;
        case 'timeout':
          return ctx.idle
            ? `${this.label} stopped sending its reply and was silent for ${Math.round(ctx.timeoutMs / 1000)}s. The request was cancelled; resume the run to try again.`
            : `${this.label} did not finish within ${Math.round(ctx.timeoutMs / 1000)}s. The request was cancelled; resume the run to try again.`;
        case 'context':
          return `The briefing is too long for ${model}'s context window. Pick a model with a larger context, or split the work into smaller tasks.${tail}`;
        case 'not-found':
          return `${this.label} does not know the model "${model}" (404). Check the model id.${tail}`;
        case 'bad-request':
          return `${this.label} rejected the request${f.status ? ` (${f.status})` : ''}.${tail}`;
        case 'malformed':
          return `${this.label} sent a reply Orchez could not read.${tail}`;
        case 'empty':
          return `${model} sent an empty reply. Resume to try again, or pick another model.`;
        case 'truncated':
          return `${model} hit its output limit before finishing the reply. Give the agent a smaller task, or pick a model with a larger output limit.`;
        case 'refused':
          return `${model} declined to answer${said ? ` (${said})` : ''}. Reword the job or the agent's job card, then resume.`;
        case 'aborted':
          return 'Stopped';
      }
    })();
    return redact(msg, [key]);
  }
}
