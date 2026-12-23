import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  AnthropicProvider,
  GeminiProvider,
  OPENAI_PRESETS,
  OpenAIChatProvider,
  ProviderError,
  apiKeyProviders,
  defaultRegistry,
  redact,
  scrubSecrets,
  parseRetryAfter,
  type ApiKeyProvider,
  type ApiProviderOptions,
  MockProvider,
  type ProviderActivity,
  type ProviderRequest,
} from '../src/index.ts';
import { FakeApi, type Reply } from './fixtures/api/fake-server.ts';
import * as A from './fixtures/api/anthropic.ts';
import * as O from './fixtures/api/openai.ts';
import * as OR from './fixtures/api/openrouter.ts';
import * as N from './fixtures/api/nebius.ts';
import * as G from './fixtures/api/gemini.ts';

/**
 * Every API-key provider is tested against a local fake server with recorded,
 * doc-sourced replies. No test talks to a real service or needs a real key.
 */

const REPLY = ['Here is the page.\n<file path="index.html">\n<h1>Hi</h1>\n', '</file>\n<report>{"status":"done","summary":"Made the page."}</report>'];
const FULL = REPLY.join('');

interface Spec {
  name: string;
  key: string;
  keyEnv: string;
  make(api: FakeApi, env: NodeJS.ProcessEnv, opts?: ApiProviderOptions): ApiKeyProvider;
  gen: { method: string; path: RegExp };
  ping: { method: string; path: RegExp; ok: unknown };
  ok(parts: string[]): Reply;
  /** Proves the key went in the right header. */
  authOf(headers: Record<string, string | string[] | undefined>): string | undefined;
  unauthorized: Reply;
  rate: Reply;
  server: Reply;
  context: Reply;
  malformed: Reply;
  partial: Reply;
  empty: Reply;
  truncated: Reply;
  body(b: Record<string, unknown>): { system: string; user: string; model: string };
}

const fast = { retryBaseMs: 5, maxRetryDelayMs: 20, timeoutMs: 5000 };
const json = (status: number, body: unknown, headers?: Record<string, string>): Reply => ({ status, json: body, headers });

const openaiBody = (b: Record<string, unknown>) => {
  const msgs = b.messages as { role: string; content: string }[];
  return { system: msgs.find((m) => m.role === 'system')!.content, user: msgs.find((m) => m.role === 'user')!.content, model: String(b.model) };
};

const SPECS: Spec[] = [
  {
    name: 'anthropic',
    key: A.KEY,
    keyEnv: 'ANTHROPIC_API_KEY',
    make: (api, env, opts) => new AnthropicProvider({ env, baseURL: api.url, ...fast, ...opts }),
    gen: { method: 'POST', path: /^\/v1\/messages/ },
    ping: { method: 'GET', path: /^\/v1\/models/, ok: A.models },
    ok: (p) => ({ sse: A.stream(p) }),
    // @anthropic-ai/sdk 1.x sends API keys as a bearer token.
    authOf: (h) => h.authorization as string,
    unauthorized: json(401, A.errors[401]),
    rate: json(429, A.errors[429], { 'retry-after': '0' }),
    server: json(529, A.errors[529]),
    context: json(400, A.errors.context),
    malformed: { sse: A.malformedStream },
    partial: { hangAfter: A.partialStream },
    empty: { sse: A.stream(['']) },
    truncated: { sse: A.stream(['<file path="a.txt">\nhalf'], { stopReason: 'max_tokens' }) },
    body: (b) => ({ system: String(b.system), user: String((b.messages as { content: string }[])[0].content), model: String(b.model) }),
  },
  {
    name: 'openai',
    key: O.KEY,
    keyEnv: 'OPENAI_API_KEY',
    make: (api, env, opts) => new OpenAIChatProvider(OPENAI_PRESETS.openai, { env, baseURL: `${api.url}/v1`, ...fast, ...opts }),
    gen: { method: 'POST', path: /^\/v1\/chat\/completions/ },
    ping: { method: 'GET', path: /^\/v1\/models/, ok: O.models },
    ok: (p) => ({ sse: O.stream(p) }),
    authOf: (h) => h.authorization as string,
    unauthorized: json(401, O.errors[401]),
    rate: json(429, O.errors[429], { 'retry-after': '0' }),
    server: json(500, O.errors[500]),
    context: json(400, O.errors.context),
    malformed: { sse: O.malformedStream },
    partial: { hangAfter: O.partialStream },
    empty: { sse: O.stream([]) },
    truncated: { sse: O.stream(['<file path="a.txt">\nhalf'], { finish: 'length' }) },
    body: openaiBody,
  },
  {
    name: 'google',
    key: G.KEY,
    keyEnv: 'GEMINI_API_KEY',
    make: (api, env, opts) => new GeminiProvider({ env, baseURL: api.url, ...fast, ...opts }),
    gen: { method: 'POST', path: /:streamGenerateContent/ },
    ping: { method: 'GET', path: /^\/v1(beta)?\/models\?/, ok: G.models },
    ok: (p) => ({ sse: G.stream(p) }),
    authOf: (h) => h['x-goog-api-key'] as string,
    unauthorized: json(400, G.errors.badKey),
    rate: json(429, G.errors[429]),
    server: json(503, G.errors[503]),
    context: json(400, G.errors.context),
    malformed: { sse: G.malformedStream },
    partial: { hangAfter: G.partialStream },
    empty: { sse: G.stream(['']) },
    truncated: { sse: G.stream(['<file path="a.txt">\nhalf'], { finish: 'MAX_TOKENS' }) },
    body: (b) => {
      const si = b.systemInstruction as { parts: { text: string }[] };
      const contents = b.contents as { parts: { text: string }[] }[];
      return { system: si.parts[0].text, user: contents[0].parts[0].text, model: '' };
    },
  },
  {
    name: 'openrouter',
    key: OR.KEY,
    keyEnv: 'OPENROUTER_API_KEY',
    make: (api, env, opts) => new OpenAIChatProvider(OPENAI_PRESETS.openrouter, { env, baseURL: `${api.url}/api/v1`, ...fast, ...opts }),
    gen: { method: 'POST', path: /^\/api\/v1\/chat\/completions/ },
    ping: { method: 'GET', path: /^\/api\/v1\/key/, ok: OR.key },
    ok: (p) => ({ sse: OR.stream(p) }),
    authOf: (h) => h.authorization as string,
    unauthorized: json(401, OR.errors[401]),
    rate: json(429, OR.errors[429], { 'retry-after': '0' }),
    server: json(502, OR.errors[502]),
    context: json(400, OR.errors.context),
    malformed: { sse: O.malformedStream },
    partial: { hangAfter: O.partialStream },
    empty: { sse: O.stream([]) },
    truncated: { sse: O.stream(['x'], { finish: 'length' }) },
    body: openaiBody,
  },
  {
    name: 'nebius',
    key: N.KEY,
    keyEnv: 'NEBIUS_API_KEY',
    make: (api, env, opts) => new OpenAIChatProvider(OPENAI_PRESETS.nebius, { env, baseURL: `${api.url}/v1/`, ...fast, ...opts }),
    gen: { method: 'POST', path: /^\/v1\/chat\/completions/ },
    ping: { method: 'GET', path: /^\/v1\/models/, ok: N.models },
    ok: (p) => ({ sse: N.stream(p) }),
    authOf: (h) => h.authorization as string,
    unauthorized: json(401, N.errors[401]),
    rate: json(429, { detail: 'Rate limit exceeded' }, { 'retry-after': '0' }),
    server: json(500, { detail: 'Internal Server Error' }),
    context: json(400, O.errors.context),
    malformed: { sse: O.malformedStream },
    partial: { hangAfter: O.partialStream },
    empty: { sse: O.stream([]) },
    truncated: { sse: O.stream(['x'], { finish: 'length' }) },
    body: openaiBody,
  },
];

let api: FakeApi;
before(async () => {
  api = await new FakeApi().start();
});
after(async () => {
  await api.close();
});
beforeEach(() => api.reset());

const req = (extra: Partial<Parameters<ApiKeyProvider['run']>[0]> = {}) => ({ system: 'You are the Builder.', prompt: 'Build the page.', ...extra });
const isStopped = (e: unknown) => e instanceof ProviderError && e.message === 'Stopped';

for (const s of SPECS) {
  describe(`${s.name} provider`, () => {
    const env = () => ({ [s.keyEnv]: s.key });

    test('streams a reply: text, usage, request shape, key in the right header, live file activity', async () => {
      api.on(s.gen.method, s.gen.path, s.ok(REPLY));
      const acts: ProviderActivity[] = [];
      const res = await s.make(api, env()).run(req({ onActivity: (a) => acts.push(a) }));
      assert.equal(res.text, FULL);
      assert.ok((res.usage?.inputTokens ?? 0) > 0, 'input tokens reported');
      assert.ok((res.usage?.outputTokens ?? 0) > 0, 'output tokens reported');
      const [call] = api.calls(s.gen.path);
      const b = s.body(call.body as Record<string, unknown>);
      assert.equal(b.system, 'You are the Builder.');
      assert.equal(b.user, 'Build the page.');
      assert.match(String(s.authOf(call.headers)), new RegExp(s.key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.ok(
        acts.some((a) => a.kind === 'tool' && a.summary === 'Writing index.html'),
        'file block surfaced while streaming',
      );
      assert.ok(acts.some((a) => a.summary.startsWith('Thinking with ')));
    });

    test('uses the model the run asks for', async () => {
      api.on(s.gen.method, s.gen.path, s.ok(['ok']));
      await s.make(api, env()).run(req({ model: 'custom-model-x' }));
      const [call] = api.calls(s.gen.path);
      const sent = s.name === 'google' ? decodeURIComponent(call.url) : String((call.body as { model: string }).model);
      assert.match(sent, /custom-model-x/);
    });

    test('a bad key is a clear, non-retried error that never contains the key', async () => {
      api.on(s.gen.method, s.gen.path, s.unauthorized);
      await assert.rejects(s.make(api, env()).run(req()), (e: ProviderError) => {
        assert.match(e.message, /rejected the API key/);
        assert.match(e.message, new RegExp(s.keyEnv));
        assert.ok(!e.message.includes(s.key));
        assert.equal(e.retryable, false);
        return true;
      });
      assert.equal(api.calls(s.gen.path).length, 1, 'no retry on 401');
    });

    test('429 then success: retries with backoff and says so', async () => {
      api.on(s.gen.method, s.gen.path, s.rate, s.ok(['fine']));
      const acts: ProviderActivity[] = [];
      const res = await s.make(api, env()).run(req({ onActivity: (a) => acts.push(a) }));
      assert.equal(res.text, 'fine');
      assert.equal(api.calls(s.gen.path).length, 2);
      assert.ok(acts.some((a) => a.kind === 'status' && /rate limiting this key\. Retrying in \d+s \(attempt 2 of 4\)/.test(a.summary)));
    });

    test('a persistent server error gives up after the retry budget', async () => {
      api.on(s.gen.method, s.gen.path, s.server);
      await assert.rejects(s.make(api, env(), { maxRetries: 2 }).run(req()), (e: ProviderError) => {
        assert.match(e.message, /server problem \(\d{3}\) after 3 tries/);
        assert.equal(e.retryable, true);
        return true;
      });
      assert.equal(api.calls(s.gen.path).length, 3);
    });

    test('a hung request times out with a readable error and is not retried', async () => {
      api.on(s.gen.method, s.gen.path, { hang: true });
      const started = Date.now();
      await assert.rejects(s.make(api, env(), { timeoutMs: 300 }).run(req()), /did not finish within 0s/);
      assert.ok(Date.now() - started < 4000);
      assert.equal(api.calls(s.gen.path).length, 1);
    });

    test('a stream that goes silent half way times out too, and says it went quiet', async () => {
      api.on(s.gen.method, s.gen.path, s.partial);
      await assert.rejects(s.make(api, env(), { timeoutMs: 400 }).run(req()), /stopped sending its reply and was silent for 0s/);
    });

    test('a long reply that keeps streaming is not cut off: the timeout is for silence, not for the whole reply', async () => {
      // 12 text pieces 150 ms apart take longer than the 1500 ms timeout, but nothing is ever quiet
      // for that long. The gap is wide on purpose: a busy machine can stall a 150 ms timer by a
      // second and the test still means what it says.
      const pieces = ['<file path="index.html">\n', ...Array.from({ length: 10 }, (_, i) => `<p>line ${i}</p>\n`), '</file>\n<report>{"status":"done","summary":"Slow but fine."}</report>'];
      const ok = s.ok(pieces) as { sse: string };
      api.on(s.gen.method, s.gen.path, { sse: ok.sse, chunkDelayMs: 150 });
      const started = Date.now();
      const res = await s.make(api, env(), { timeoutMs: 1500 }).run(req());
      assert.ok(Date.now() - started > 1500, 'the reply really took longer than the timeout');
      assert.match(res.text, /<p>line 9<\/p>/);
      assert.match(res.text, /Slow but fine/);
    });

    test('a reply that never ends is still cancelled at the total limit', async () => {
      const pieces = Array.from({ length: 30 }, (_, i) => `piece ${i} `);
      const ok = s.ok(pieces) as { sse: string };
      api.on(s.gen.method, s.gen.path, { sse: ok.sse, chunkDelayMs: 100 });
      await assert.rejects(s.make(api, env(), { timeoutMs: 400, totalTimeoutMs: 900 }).run(req()), /did not finish within 1s/);
      assert.equal(api.calls(s.gen.path).length, 1, 'a timeout is never retried');
    });

    test('pause/stop aborts the request in flight', async () => {
      api.on(s.gen.method, s.gen.path, { hang: true });
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 100);
      const started = Date.now();
      await assert.rejects(s.make(api, env()).run(req({ signal: ac.signal })), isStopped);
      assert.ok(Date.now() - started < 3000);
    });

    test('malformed JSON in the stream is reported, not thrown raw', async () => {
      api.on(s.gen.method, s.gen.path, s.malformed);
      await assert.rejects(s.make(api, env()).run(req()), (e: Error) => e instanceof ProviderError && /could not read|empty reply/.test(e.message));
    });

    test('context-length errors say what to do', async () => {
      api.on(s.gen.method, s.gen.path, s.context);
      await assert.rejects(s.make(api, env()).run(req()), /too long for .*context window/);
      assert.equal(api.calls(s.gen.path).length, 1);
    });

    test('an empty reply pauses the run instead of passing nothing on', async () => {
      api.on(s.gen.method, s.gen.path, s.empty);
      await assert.rejects(s.make(api, env()).run(req()), /sent an empty reply/);
    });

    test('a reply cut off at the output limit is an error, not a half-written file', async () => {
      api.on(s.gen.method, s.gen.path, s.truncated);
      await assert.rejects(s.make(api, env()).run(req()), /hit its output limit/);
    });

    test('no key: not available, refuses to run, and Test connection explains without a request', async () => {
      const p = s.make(api, {});
      const av = await p.available();
      assert.equal(av.ok, false);
      assert.match(av.detail, new RegExp(s.keyEnv));
      await assert.rejects(p.run(req()), new RegExp(`Set ${s.keyEnv}`));
      const t = await p.testConnection();
      assert.equal(t.ok, false);
      assert.match(t.detail, /No API key/);
      assert.equal(api.requests.length, 0);
    });

    test('with a key: available, and Test connection makes one free request', async () => {
      api.on(s.ping.method, s.ping.path, json(200, s.ping.ok));
      const p = s.make(api, env());
      assert.equal((await p.available()).ok, true);
      const t = await p.testConnection();
      assert.equal(t.ok, true, t.detail);
      assert.match(t.detail, /^Connected/);
      assert.equal(api.calls(s.gen.path).length, 0, 'Test connection never generates tokens');
      assert.equal(api.calls(s.ping.path).length, 1);
    });

    test('Test connection with a bad key fails gracefully', async () => {
      api.on(s.ping.method, s.ping.path, s.unauthorized);
      const t = await s.make(api, env()).testConnection();
      assert.equal(t.ok, false);
      assert.match(t.detail, /rejected the API key/);
      assert.ok(!t.detail.includes(s.key));
    });
  });
}

describe('anthropic specifics', () => {
  const env = { ANTHROPIC_API_KEY: A.KEY };
  test('defaults to claude-sonnet-5-5 with streaming, max_tokens and refusal fallback', async () => {
    api.on('POST', /^\/v1\/messages/, { sse: A.stream(['ok']) });
    const p = new AnthropicProvider({ env, baseURL: api.url, ...fast });
    assert.equal(p.defaultModel, 'claude-sonnet-5-5');
    await p.run(req());
    const [call] = api.calls(/^\/v1\/messages/);
    const b = call.body as Record<string, unknown>;
    assert.equal(b.model, 'claude-sonnet-5-5');
    assert.equal(b.stream, true);
    assert.equal(b.max_tokens, 64000);
    assert.equal(b.fallbacks, 'default');
    assert.match(String(call.headers['anthropic-beta']), /server-side-fallback-2026-07-01/);
    assert.equal(call.headers.authorization, `Bearer ${A.KEY}`);
  });

  test('model and fallbacks are configurable from the environment', async () => {
    api.on('POST', /^\/v1\/messages/, { sse: A.stream(['ok']) });
    const p = new AnthropicProvider({
      env: { ...env, ORCHEZ_ANTHROPIC_MODEL: 'claude-opus-5-5', ORCHEZ_ANTHROPIC_FALLBACKS: 'off' },
      baseURL: api.url,
      ...fast,
    });
    await p.run(req());
    const b = api.calls(/^\/v1\/messages/)[0].body as Record<string, unknown>;
    assert.equal(b.model, 'claude-opus-5-5');
    assert.equal(b.fallbacks, undefined);
  });

  test('an overloaded error inside the stream after text arrived is not retried (it would bill twice)', async () => {
    api.on('POST', /^\/v1\/messages/, { sse: A.midStreamOverloaded }, { sse: A.stream(['never']) });
    await assert.rejects(new AnthropicProvider({ env, baseURL: api.url, ...fast }).run(req()), /server problem \(529\)/);
    assert.equal(api.calls(/^\/v1\/messages/).length, 1);
  });

  test('a refusal stop reason is a readable error with its category', async () => {
    api.on('POST', /^\/v1\/messages/, {
      sse: A.stream(['I can'], { stopReason: 'refusal', stopDetails: { type: 'refusal', category: 'cyber', explanation: null } }),
    });
    await assert.rejects(new AnthropicProvider({ env, baseURL: api.url, ...fast }).run(req()), /declined to answer \(safety category: cyber\)/);
  });

  test('low credit is reported as billing and not retried', async () => {
    api.on('POST', /^\/v1\/messages/, json(400, A.errors.billing));
    await assert.rejects(new AnthropicProvider({ env, baseURL: api.url, ...fast }).run(req()), /out of credit/);
    assert.equal(api.calls(/^\/v1\/messages/).length, 1);
  });

  test('an unknown model is a 404 that names the model', async () => {
    api.on('POST', /^\/v1\/messages/, json(404, A.errors[404]));
    await assert.rejects(
      new AnthropicProvider({ env, baseURL: api.url, ...fast }).run(req({ model: 'claude-nonexistent' })),
      /does not know the model "claude-nonexistent"/,
    );
  });

  test('Retry-After is honoured, within the cap', async () => {
    api.on('POST', /^\/v1\/messages/, json(429, A.errors[429], { 'retry-after': '0.15' }), { sse: A.stream(['ok']) });
    const started = Date.now();
    await new AnthropicProvider({ env, baseURL: api.url, retryBaseMs: 1, maxRetryDelayMs: 1000 }).run(req());
    assert.ok(Date.now() - started >= 140, 'waited for Retry-After');
  });

  test('stopping during the backoff wait stops at once', async () => {
    api.on('POST', /^\/v1\/messages/, json(429, A.errors[429], { 'retry-after': '20' }));
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 100);
    const started = Date.now();
    await assert.rejects(new AnthropicProvider({ env, baseURL: api.url, retryBaseMs: 1, maxRetryDelayMs: 30_000 }).run(req({ signal: ac.signal })), isStopped);
    assert.ok(Date.now() - started < 2000);
    assert.equal(api.calls(/^\/v1\/messages/).length, 1);
  });

  test('an unreachable host is a connection error, retried, then reported', async () => {
    const p = new AnthropicProvider({ env, baseURL: 'http://127.0.0.1:9', ...fast, maxRetries: 1 });
    const acts: ProviderActivity[] = [];
    await assert.rejects(p.run(req({ onActivity: (a) => acts.push(a) })), /Could not reach Anthropic API after 2 tries/);
    assert.ok(acts.some((a) => /could not be reached\. Retrying/.test(a.summary)));
  });
});

describe('openai specifics', () => {
  const env = { OPENAI_API_KEY: O.KEY };
  const make = (extra: NodeJS.ProcessEnv = {}) =>
    new OpenAIChatProvider(OPENAI_PRESETS.openai, { env: { ...env, ...extra }, baseURL: `${api.url}/v1`, ...fast });

  test('asks for usage in the stream; max tokens only when configured, as max_completion_tokens', async () => {
    api.on('POST', /chat\/completions/, { sse: O.stream(['ok']) });
    await make().run(req());
    await make({ ORCHEZ_OPENAI_MAX_TOKENS: '4096' }).run(req());
    const [a, b] = api.calls(/chat\/completions/).map((c) => c.body as Record<string, unknown>);
    assert.deepEqual(a.stream_options, { include_usage: true });
    assert.equal(a.max_completion_tokens, undefined);
    assert.equal(b.max_completion_tokens, 4096);
    assert.equal(a.model, 'gpt-6.2-sol');
  });

  test('insufficient_quota (a 429) is billing, not a rate limit, and is not retried', async () => {
    api.on('POST', /chat\/completions/, json(429, O.errors.quota));
    await assert.rejects(make().run(req()), /out of credit or over its quota/);
    assert.equal(api.calls(/chat\/completions/).length, 1);
  });

  test('a content filter stop is a refusal', async () => {
    api.on('POST', /chat\/completions/, { sse: O.stream(['x'], { finish: 'content_filter' }) });
    await assert.rejects(make().run(req()), /declined to answer/);
  });

  test('leading <think> blocks from reasoning models are dropped', async () => {
    api.on('POST', /chat\/completions/, { sse: O.stream(['<think>plan it</think>\n', 'Answer']) });
    assert.equal((await make().run(req())).text, 'Answer');
  });

  test('a key echoed back in an error is redacted', async () => {
    api.on(
      'POST',
      /chat\/completions/,
      json(401, { error: { message: `Incorrect API key provided: ${O.KEY}.`, type: 'invalid_request_error', code: 'invalid_api_key' } }),
    );
    await assert.rejects(make().run(req()), (e: Error) => !e.message.includes(O.KEY) && !e.message.includes('TESTKEY'));
  });
});

describe('openrouter specifics', () => {
  const env = { OPENROUTER_API_KEY: OR.KEY };
  const make = () => new OpenAIChatProvider(OPENAI_PRESETS.openrouter, { env, baseURL: `${api.url}/api/v1`, ...fast });

  test('skips keep-alive comments, reads usage.cost, sends the app title', async () => {
    api.on('POST', /chat\/completions/, { sse: OR.stream(REPLY), chunkDelayMs: 5 });
    const res = await make().run(req());
    assert.equal(res.text, FULL);
    assert.equal(res.usage?.costUsd, 0.00123);
    assert.equal(api.calls(/chat\/completions/)[0].headers['x-title'], 'Orchez');
    assert.equal((api.calls(/chat\/completions/)[0].body as { model: string }).model, 'openrouter/auto');
  });

  test('an error chunk inside a 200 stream (finish_reason "error") is retried before any text', async () => {
    api.on('POST', /chat\/completions/, { sse: OR.midStreamError }, { sse: OR.stream(['ok']) });
    assert.equal((await make().run(req())).text, 'ok');
    assert.equal(api.calls(/chat\/completions/).length, 2);
  });

  test('402 means no credits', async () => {
    api.on('POST', /chat\/completions/, json(402, OR.errors[402]));
    await assert.rejects(make().run(req()), /out of credit/);
  });

  test('Test connection checks the key with GET /key, not the public model list', async () => {
    api.on('GET', /\/key/, json(200, OR.key));
    const t = await make().testConnection();
    assert.equal(t.ok, true);
    assert.match(t.detail, /\$7\.50 of its limit left/);
  });
});

describe('nebius and generic OpenAI-compatible', () => {
  test('nebius preset points at the documented Token Factory endpoint and model', () => {
    assert.equal(OPENAI_PRESETS.nebius.baseURL, 'https://api.tokenfactory.nebius.com/v1/');
    const p = new OpenAIChatProvider(OPENAI_PRESETS.nebius, { env: { NEBIUS_API_KEY: N.KEY } });
    assert.equal(p.defaultModel, 'meta-llama/Llama-3.3-70B-Instruct');
    assert.equal(p.billing, 'api-key');
  });

  test('compatible: needs a base URL; says which variable to set', async () => {
    const p = new OpenAIChatProvider(OPENAI_PRESETS.compatible, { env: {} });
    const av = await p.available();
    assert.equal(av.ok, false);
    assert.match(av.detail, /ORCHEZ_OPENAI_COMPAT_BASE_URL/);
    assert.equal((await p.testConnection()).ok, false);
    await assert.rejects(p.run(req()), /ORCHEZ_OPENAI_COMPAT_BASE_URL/);
  });

  test('compatible: rejects a base URL that is not http(s)', async () => {
    const p = new OpenAIChatProvider(OPENAI_PRESETS.compatible, { env: { ORCHEZ_OPENAI_COMPAT_BASE_URL: 'ftp://x' } });
    assert.match((await p.available()).detail, /not a valid http\(s\) URL/);
  });

  test('compatible: works keyless against a local server, but needs a model id', async () => {
    api.on('POST', /^\/v1\/chat\/completions/, { sse: O.stream(['local ok'], { model: 'qwen' }) });
    const env = { ORCHEZ_OPENAI_COMPAT_BASE_URL: `${api.url}/v1` };
    const p = new OpenAIChatProvider(OPENAI_PRESETS.compatible, { env, ...fast });
    const av = await p.available();
    assert.equal(av.ok, true);
    assert.match(av.detail, /no key\. Pick a model/);
    await assert.rejects(p.run(req()), /needs a model id/);
    assert.equal((await p.run(req({ model: 'qwen' }))).text, 'local ok');
    assert.equal(api.calls(/chat\/completions/)[0].headers.authorization, 'Bearer not-needed');
  });

  test('compatible: model from the environment, key sent as a bearer token', async () => {
    api.on('POST', /^\/v1\/chat\/completions/, { sse: O.stream(['ok']) });
    const env = {
      ORCHEZ_OPENAI_COMPAT_BASE_URL: `${api.url}/v1`,
      ORCHEZ_OPENAI_COMPAT_API_KEY: 'compat-secret-123456',
      ORCHEZ_OPENAI_COMPAT_MODEL: 'my-model',
    };
    await new OpenAIChatProvider(OPENAI_PRESETS.compatible, { env, ...fast }).run(req());
    const [call] = api.calls(/chat\/completions/);
    assert.equal(call.headers.authorization, 'Bearer compat-secret-123456');
    assert.equal((call.body as { model: string }).model, 'my-model');
  });

  test('non-OpenAI presets never forward OpenAI organisation headers', async () => {
    const before = { org: process.env.OPENAI_ORG_ID, proj: process.env.OPENAI_PROJECT_ID };
    process.env.OPENAI_ORG_ID = 'org-should-not-leak';
    process.env.OPENAI_PROJECT_ID = 'proj-should-not-leak';
    try {
      api.on('POST', /chat\/completions/, { sse: O.stream(['ok']) });
      await new OpenAIChatProvider(OPENAI_PRESETS.nebius, { env: { NEBIUS_API_KEY: N.KEY }, baseURL: `${api.url}/v1/`, ...fast }).run(req());
      const h = api.calls(/chat\/completions/)[0].headers;
      assert.equal(h['openai-organization'], undefined);
      assert.equal(h['openai-project'], undefined);
    } finally {
      if (before.org === undefined) delete process.env.OPENAI_ORG_ID;
      else process.env.OPENAI_ORG_ID = before.org;
      if (before.proj === undefined) delete process.env.OPENAI_PROJECT_ID;
      else process.env.OPENAI_PROJECT_ID = before.proj;
    }
  });
});

describe('gemini specifics', () => {
  const env = { GEMINI_API_KEY: G.KEY };
  const make = (e: NodeJS.ProcessEnv = env) => new GeminiProvider({ env: e, baseURL: api.url, ...fast });

  test('default model, SSE endpoint, thought parts skipped', async () => {
    api.on('POST', /streamGenerateContent/, { sse: G.stream(['Hello ', 'world'], { thought: 'secret reasoning' }) });
    const res = await make().run(req());
    assert.equal(res.text, 'Hello world');
    const [call] = api.calls(/streamGenerateContent/);
    assert.match(call.url, /^\/v1(beta)?\/models\/gemini-3\.8-flash:streamGenerateContent\?alt=sse/);
    assert.equal(res.usage?.inputTokens, 431);
  });

  test('GOOGLE_API_KEY works too', async () => {
    api.on('POST', /streamGenerateContent/, { sse: G.stream(['ok']) });
    await make({ GOOGLE_API_KEY: G.KEY }).run(req());
    assert.equal(api.calls(/streamGenerateContent/)[0].headers['x-goog-api-key'], G.KEY);
  });

  test('a blocked prompt is a refusal', async () => {
    api.on('POST', /streamGenerateContent/, { sse: G.blockedPrompt });
    await assert.rejects(make().run(req()), /declined to answer \(prompt blocked: PROHIBITED_CONTENT\)/);
  });

  test('a SAFETY finish is a refusal', async () => {
    api.on('POST', /streamGenerateContent/, { sse: G.stream(['x'], { finish: 'SAFETY' }) });
    await assert.rejects(make().run(req()), /declined to answer/);
  });

  test('an API error whose status is ABORTED is reported as the service\'s answer, not as the user pressing Stop', async () => {
    // google.rpc ABORTED is a concurrency conflict (409). Only a real abort is a stop.
    api.on('POST', /streamGenerateContent/, json(409, { error: { code: 409, message: 'The operation was aborted.', status: 'ABORTED' } }));
    await assert.rejects(make().run(req()), (e: ProviderError) => {
      assert.notEqual(e.message, 'Stopped');
      assert.match(e.message, /rejected the request \(409\)\. The service said: "ABORTED: The operation was aborted\."/);
      return true;
    });
  });

  test('a 500 then success retries; an unknown model is a 404', async () => {
    api.on('POST', /streamGenerateContent/, json(500, G.errors[500]), { sse: G.stream(['ok']) });
    assert.equal((await make().run(req())).text, 'ok');
    api.reset();
    api.on('POST', /streamGenerateContent/, json(404, G.errors[404]));
    await assert.rejects(make().run(req({ model: 'gemini-nonexistent' })), /does not know the model "gemini-nonexistent"/);
  });
});

describe('shared behaviour', () => {
  test('redact removes known keys and anything key-shaped', () => {
    const out = redact(`k=${A.KEY} b=Bearer abcdefghijklmnop g=${G.KEY} url=https://x/y?key=SECRET123 own=plain-secret-value`, ['plain-secret-value']);
    for (const leak of [A.KEY, G.KEY, 'abcdefghijklmnop', 'SECRET123', 'plain-secret-value']) assert.ok(!out.includes(leak), leak);
    assert.match(out, /Bearer \[redacted\]/);
    assert.equal(redact('nothing to hide here'), 'nothing to hide here');
  });

  test('a key cut in half by the length limit of an error message is still redacted', async () => {
    // A 99-character key with no known prefix, echoed after 250 characters: the 300-character
    // trim used to cut through it, and the half that was left no longer matched the key.
    const key = 'nb_' + 'A1b2C3d4'.repeat(12);
    api.on('POST', /chat\/completions/, json(403, { error: { message: `${'x'.repeat(250)} bad token ${key}` } }));
    const p = new OpenAIChatProvider(OPENAI_PRESETS.nebius, { env: { NEBIUS_API_KEY: key }, baseURL: `${api.url}/v1`, ...fast, maxRetries: 0 });
    await assert.rejects(p.run(req()), (e: Error) => {
      assert.match(e.message, /refused the request \(403\)/);
      assert.ok(!e.message.includes(key.slice(0, 10)), `no part of the key: ${e.message}`);
      return true;
    });
  });

  test('redact also removes the start of a known key on its own, and passwords in URLs', () => {
    const key = 'nb_' + 'A1b2C3d4'.repeat(12);
    const out = redact(`token ${key.slice(0, 40)}… and http://admin:hunter2secret@127.0.0.1:4599/v1`, [key]);
    assert.ok(!out.includes(key.slice(0, 10)), out);
    assert.ok(!out.includes('hunter2secret') && !out.includes('admin:'), out);
    assert.match(out, /http:\/\/\[redacted\]@127\.0\.0\.1:4599\/v1/);
    assert.equal(redact('a 10-char-ish word like nb_A1b2C3 alone', [key]), 'a 10-char-ish word like nb_A1b2C3 alone', 'shorter than 10 characters is not a leak');
  });

  test('scrubSecrets removes every key set in the environment', () => {
    const env = { OPENROUTER_API_KEY: 'or-unprefixed-secret-0123456789', CODEX_API_KEY: 'codex-secret-abcdefghij' };
    const out = scrubSecrets('said or-unprefixed-secret-0123456789 and codex-secret-abcdefghij', env);
    assert.equal(out, 'said [redacted] and [redacted]');
  });

  test('a password in the base URL is never shown in an error', async () => {
    const p = new OpenAIChatProvider(OPENAI_PRESETS.compatible, {
      env: { ORCHEZ_OPENAI_COMPAT_BASE_URL: 'http://admin:hunter2secret@127.0.0.1:9/v1', ORCHEZ_OPENAI_COMPAT_MODEL: 'm' },
      ...fast,
      maxRetries: 0,
    });
    await assert.rejects(p.run(req()), (e: Error) => {
      assert.match(e.message, /Could not reach/);
      assert.match(e.message, /the address http:\/\/127\.0\.0\.1:9\/v1/);
      assert.ok(!e.message.includes('hunter2secret') && !e.message.includes('admin'), e.message);
      return true;
    });
  });

  test('Retry-After accepts seconds and HTTP dates', () => {
    assert.equal(parseRetryAfter('2'), 2000);
    assert.equal(parseRetryAfter(new Date(10_000).toUTCString(), 4000), 6000);
    assert.equal(parseRetryAfter('soon'), undefined);
  });

  test('all six API providers are registered, billed by API key and marked experimental', async () => {
    const list = apiKeyProviders({ env: {} });
    assert.deepEqual(
      list.map((p) => p.id),
      ['anthropic', 'openai', 'google', 'openrouter', 'nebius', 'openai-compatible'],
    );
    for (const p of list) {
      assert.equal(p.billing, 'api-key');
      assert.equal(p.experimental, true);
      assert.equal((await p.available()).ok, false);
    }
    const info = await defaultRegistry().describe();
    const anthropic = info.find((p) => p.id === 'anthropic')!;
    assert.equal(anthropic.testable, true);
    assert.equal(info.find((p) => p.id === 'mock')!.testable, false);
  });

  test('registry.test falls back to availability for providers without a check', async () => {
    const r = defaultRegistry();
    assert.deepEqual(await r.test('mock'), { ok: true, detail: 'Shows how a run works with stand-in files. No AI is used.' });
  });
});

describe('engine integration', () => {
  const report = '<report>{"status":"done","summary":"Wrote it."}</report>';

  test('an API provider drives a real turn: files written and merged, task done', async () => {
    const { setup } = await import('./helpers.ts');
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const anthropic = new AnthropicProvider({ env: { ANTHROPIC_API_KEY: A.KEY }, baseURL: api.url, ...fast });
    const t = setup({ extra: [anthropic] });
    try {
      api.on('POST', /^\/v1\/messages/, { sse: A.stream(['Done.\n<file path="out.txt">\nfrom the api\n</file>\n', report]) });
      const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
      t.store.updateRun(run.id, { providerId: 'anthropic' });
      for (const task of t.store.getTasks(run.id)) t.store.updateTask(run.id, task.id, { reviewer: null });
      await t.engine.start(run.id);
      const r = t.store.getRun(run.id)!;
      assert.equal(r.status, 'done', r.statusNote ?? '');
      assert.equal(readFileSync(join(run.workspace, 'main', 'out.txt'), 'utf8'), 'from the api\n');
      const acts = t.store
        .eventsAfter(run.id, 0, 10_000)
        .filter((e) => e.type === 'turn.activity')
        .map((e) => String(e.data.summary));
      assert.ok(acts.includes('Writing out.txt'));
    } finally {
      await t.cleanup();
    }
  });

  test('a rejected key pauses the run with a readable note, puts the task back, and never stores the key', async () => {
    const { setup } = await import('./helpers.ts');
    const anthropic = new AnthropicProvider({ env: { ANTHROPIC_API_KEY: A.KEY }, baseURL: api.url, ...fast });
    const t = setup({ extra: [anthropic] });
    try {
      api.on('POST', /^\/v1\/messages/, json(401, A.errors[401]));
      const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
      t.store.updateRun(run.id, { providerId: 'anthropic' });
      await t.engine.start(run.id);
      const r = t.store.getRun(run.id)!;
      assert.equal(r.status, 'paused');
      assert.match(r.statusNote ?? '', /rejected the API key/);
      assert.ok(t.store.getTasks(run.id).every((x) => x.status === 'todo'));
      const everything = JSON.stringify(t.store.eventsAfter(run.id, 0, 10_000)) + JSON.stringify(r);
      assert.ok(!everything.includes(A.KEY), 'key must not reach the database');
    } finally {
      await t.cleanup();
    }
  });

  test('a key in any provider\'s error (a CLI, a planner) is removed before the note is stored', async () => {
    const { setup } = await import('./helpers.ts');

    const key = 'or-' + 'Zq9'.repeat(20);
    const saved = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = key;
    // A provider that repeats the key in its error, the way a CLI might print its config.
    class Leaky extends MockProvider {
      override async run(r: ProviderRequest) {
        if (r.textOnly || r.system.includes('You design small teams')) return super.run(r);
        throw new ProviderError(`request failed with key ${key}`, 'leaky');
      }
    }
    const leaky = new Leaky({ id: 'leaky' });
    const t = setup({ extra: [leaky] });
    try {
      const run = await t.engine.createRun({ task: 'job', providerId: 'mock', teamSize: 2 });
      t.store.updateRun(run.id, { providerId: 'leaky' });
      await t.engine.start(run.id);
      const r = t.store.getRun(run.id)!;
      assert.equal(r.status, 'paused');
      assert.match(r.statusNote ?? '', /request failed with key \[redacted\]/);
      const everything = JSON.stringify(t.store.eventsAfter(run.id, 0, 10_000)) + JSON.stringify(r);
      assert.ok(!everything.includes(key.slice(0, 10)), 'no part of the key reaches the database');
    } finally {
      if (saved === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = saved;
      await t.cleanup();
    }
  });
});
