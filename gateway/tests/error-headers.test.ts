/**
 * Every response from the chat handler must emit `x-request-id`, because some
 * OpenAI-compatible clients crash without it.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import { openaiStreamErrorFrame } from '../src/openai-error.js';
import type { Env } from '../src/types.js';

function makeKv(initial: Record<string, string> = {}): KVNamespace & { store: Map<string, string> } {
  const store = new Map(Object.entries(initial));
  return {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    delete: vi.fn(),
    list: vi.fn(),
    getWithMetadata: vi.fn(),
    store,
  } as unknown as KVNamespace & { store: Map<string, string> };
}

function makeEnv(initialTokens?: string): Env {
  return {
    RATE_LIMIT_KV: makeKv(initialTokens ? { 'tokens:2026-04-24': initialTokens } : {}),
    JOBS_KV: makeKv(),
    VIDEOS_KV: makeKv(),
    R2_VIDEOS_BUCKET: {} as R2Bucket,
    GATEWAY_API_KEY: 'test-gateway-key',
    RUNPOD_API_KEY: 'test-runpod-key',
    RUNPOD_ENDPOINT_ID: 'image-endpoint',
    RUNPOD_TEXT_ENDPOINT_ID: 'text-endpoint',
    CORS_ALLOWED_ORIGIN: 'https://app.example',
  };
}

function makeCtx(): ExecutionContext {
  return {
    waitUntil: vi.fn(),
    passThroughOnException: vi.fn(),
    props: {},
  } as unknown as ExecutionContext;
}

function request(body: unknown, init: RequestInit = {}): Request {
  const requestInit: RequestInit = {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': 'test-gateway-key',
      ...(init.headers as Record<string, string> | undefined),
    },
    body: JSON.stringify(body),
  };
  return new Request('https://worker.test/v1/generate', requestInit);
}

function stubJsonUpstream(body: unknown, status = 200): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json(body, {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
    ),
  );
}

const REQUEST_ID_RE = /^chatcmpl-[a-f0-9-]{36}$/;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-04-24T12:00:00Z'));
  vi.restoreAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('error responses include x-request-id', () => {
  it('502 upstream_error (upstream 5xx) carries x-request-id', async () => {
    stubJsonUpstream({ error: 'upstream boom' }, 503);
    const res = await worker.fetch(
      request({ messages: [{ role: 'user', content: 'hi' }], stream: false }),
      makeEnv(),
      makeCtx(),
    );

    expect(res.status).toBe(502);
    expect(res.headers.get('x-request-id')).toMatch(REQUEST_ID_RE);
  });

  it('429 rate_limit_exceeded (token budget exhausted) carries x-request-id', async () => {
    const res = await worker.fetch(
      request({ messages: [{ role: 'user', content: 'hi' }], max_tokens: 2048 }),
      makeEnv('49999'),
      makeCtx(),
    );

    expect(res.status).toBe(429);
    expect(res.headers.get('x-request-id')).toMatch(REQUEST_ID_RE);
  });

  it('401 invalid_api_key (missing auth) carries x-request-id', async () => {
    const req = new Request('https://worker.test/v1/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    const res = await worker.fetch(req, makeEnv(), makeCtx());

    expect(res.status).toBe(401);
    expect(res.headers.get('x-request-id')).toMatch(REQUEST_ID_RE);
  });
});

describe('x-request-id on the remaining response paths', () => {
  const messages = [{ role: 'user', content: 'hi' }];
  const paths = ['/v1/chat/completions', '/v1/generate'];

  function post(path: string, body: string, headers: Record<string, string> = {}): Request {
    return new Request(`https://worker.test${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-gateway-key', ...headers },
      body,
    });
  }

  const errorCases: Array<[string, number, string, Record<string, string>]> = [
    ['invalid JSON', 400, 'not-json{', {}],
    ['missing messages', 400, '{}', {}],
    ['unknown model', 404, JSON.stringify({ model: 'gpt-4o', messages }), {}],
    ['declared body too large', 413, '{}', { 'Content-Length': String(2 * 1024 * 1024 + 1) }],
    ['actual body too large', 413, 'x'.repeat(2 * 1024 * 1024 + 1), {}],
    ['wrong key', 401, JSON.stringify({ messages }), { 'X-API-Key': 'wrong' }],
  ];

  for (const path of paths) {
    for (const [name, status, body, headers] of errorCases) {
      it(`${path}: ${name} (${status})`, async () => {
        const res = await worker.fetch(post(path, body, headers), makeEnv(), makeCtx());

        expect(res.status).toBe(status);
        expect(res.headers.get('x-request-id')).toMatch(REQUEST_ID_RE);
      });
    }

    it(`${path}: upstream network failure (503)`, async () => {
      vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new Error('down'))));
      const res = await worker.fetch(post(path, JSON.stringify({ messages })), makeEnv(), makeCtx());

      expect(res.status).toBe(503);
      expect(res.headers.get('x-request-id')).toMatch(REQUEST_ID_RE);
    });

    it(`${path}: unreadable upstream JSON (502)`, async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response('not json')));
      const res = await worker.fetch(post(path, JSON.stringify({ messages, stream: false })), makeEnv(), makeCtx());

      expect(res.status).toBe(502);
      expect(res.headers.get('x-request-id')).toMatch(REQUEST_ID_RE);
    });

    it(`${path}: JSON success uses the completion id`, async () => {
      stubJsonUpstream({ object: 'chat.completion', model: 'gemma4:e4b', choices: [] });
      const res = await worker.fetch(post(path, JSON.stringify({ messages, stream: false })), makeEnv(), makeCtx());
      const body = (await res.json()) as { id: string };

      expect(res.status).toBe(200);
      expect(res.headers.get('x-request-id')).toBe(body.id);
    });

    it(`${path}: streaming success uses the completion id`, async () => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response('data: {"choices":[]}\n\ndata: [DONE]\n\n')));
      const res = await worker.fetch(post(path, JSON.stringify({ messages })), makeEnv(), makeCtx());
      const requestId = res.headers.get('x-request-id');

      expect(res.status).toBe(200);
      expect(requestId).toMatch(REQUEST_ID_RE);
      expect(await res.text()).toContain(`"id":"${requestId}"`);
    });
  }
});

describe('openaiStreamErrorFrame', () => {
  it('adds the completion id when given one', () => {
    const frame = openaiStreamErrorFrame('upstream_error', 'chatcmpl-abc');

    expect(frame).toContain('"id":"chatcmpl-abc"');
    expect(frame.endsWith('data: [DONE]\n\n')).toBe(true);
  });

  it('omits the id otherwise', () => {
    expect(openaiStreamErrorFrame('upstream_error')).not.toContain('"id"');
  });
});
