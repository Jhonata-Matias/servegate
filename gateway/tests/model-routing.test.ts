/**
 * Model routing, the model allowlist and the /v1/models catalog.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateInternals } from '../src/generate.js';
import worker from '../src/index.js';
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

function makeEnv(overrides: Partial<Env> = {}): Env {
  return {
    RATE_LIMIT_KV: makeKv(),
    JOBS_KV: makeKv(),
    VIDEOS_KV: makeKv(),
    R2_VIDEOS_BUCKET: {} as R2Bucket,
    GATEWAY_API_KEY: 'test-gateway-key',
    RUNPOD_API_KEY: 'test-runpod-key',
    RUNPOD_ENDPOINT_ID: 'image-endpoint',
    RUNPOD_TEXT_ENDPOINT_ID: 'text-endpoint-id',
    CORS_ALLOWED_ORIGIN: 'https://app.example',
    ...overrides,
  };
}

function makeCtx(): ExecutionContext {
  return {
    waitUntil: vi.fn((p: Promise<unknown>) => { void p; }),
    passThroughOnException: vi.fn(),
    props: {},
  } as unknown as ExecutionContext;
}

function chatRequest(body: unknown, path = '/v1/chat/completions'): Request {
  return new Request(`https://worker.test${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-API-Key': 'test-gateway-key',
    },
    body: JSON.stringify(body),
  });
}

function makeOpenAIUpstreamCompletion(): unknown {
  return {
    id: 'upstream-id-ignored',
    object: 'chat.completion',
    created: 0,
    model: 'ignored',
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: 'ok' },
        finish_reason: 'stop',
      },
    ],
    usage: { total_tokens: 3, prompt_tokens: 2, completion_tokens: 1 },
  };
}

function modelsRequest(path: string): Request {
  return new Request(`https://worker.test${path}`, {
    method: 'GET',
    headers: { 'X-API-Key': 'test-gateway-key' },
  });
}

function stubUpstream(): void {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(makeOpenAIUpstreamCompletion())));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('handleGenerate — routing by model field', () => {
  it('gemma4:e4b hits Serverless URL with Bearer auth', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(makeOpenAIUpstreamCompletion(), { status: 200 })),
    );
    const env = makeEnv();
    const req = chatRequest({
      model: 'gemma4:e4b',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 5,
      stream: false,
    });
    const resp = await worker.fetch(req, env, makeCtx());
    expect(resp.status).toBe(200);
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    expect(fetchMock).toHaveBeenCalledOnce();
    const upstreamUrl = fetchMock.mock.calls[0]![0] as string;
    const upstreamInit = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(upstreamUrl).toContain('text-endpoint-id');
    expect(upstreamUrl).toContain('api.runpod.ai');
    expect((upstreamInit.headers as Record<string, string>).Authorization).toBe('Bearer test-runpod-key');
  });

  it('defaults to gemma4:e4b when model is omitted', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(makeOpenAIUpstreamCompletion(), { status: 200 })),
    );
    const env = makeEnv();
    const req = chatRequest({
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 5,
      stream: false,
    });
    const resp = await worker.fetch(req, env, makeCtx());
    expect(resp.status).toBe(200);
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    const upstreamUrl = fetchMock.mock.calls[0]![0] as string;
    expect(upstreamUrl).toContain('text-endpoint-id');
  });

  it('returns model_not_found for unknown model id (SUPPORTED_MODELS gate)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({}, { status: 200 })));
    const env = makeEnv();
    const req = chatRequest({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 5,
      stream: false,
    });
    const resp = await worker.fetch(req, env, makeCtx());
    expect(resp.status).toBe(404);
    const body = (await resp.json()) as { error: { code: string; type: string } };
    expect(body.error.code).toBe('model_not_found');
    expect(body.error.type).toBe('invalid_request_error');
    const fetchMock = fetch as unknown as ReturnType<typeof vi.fn>;
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns model_not_found for qwen3-coder:30b without calling upstream', async () => {
    stubUpstream();
    const req = chatRequest({ model: 'qwen3-coder:30b', messages: [{ role: 'user', content: 'hi' }] });
    const resp = await worker.fetch(req, makeEnv(), makeCtx());

    expect(resp.status).toBe(404);
    const body = (await resp.json()) as { error: { code: string } };
    expect(body.error.code).toBe('model_not_found');
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('token budget', () => {
  it('gemma4:e4b requests respect the daily token budget', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json(makeOpenAIUpstreamCompletion(), { status: 200 })),
    );
    const today = new Date().toISOString().slice(0, 10);
    const kv = makeKv({ [`tokens:${today}`]: '999999' });
    const env = makeEnv({ RATE_LIMIT_KV: kv });
    const req = chatRequest({
      model: 'gemma4:e4b',
      messages: [{ role: 'user', content: 'hi' }],
      max_tokens: 5,
      stream: false,
    });
    const resp = await worker.fetch(req, env, makeCtx());
    expect(resp.status).toBe(429);
    const body = (await resp.json()) as { error: { code: string } };
    expect(body.error.code).toBe('rate_limit_exceeded');
  });
});

describe('/v1/models catalog', () => {
  it('lists only gemma4:e4b', async () => {
    const resp = await worker.fetch(modelsRequest('/v1/models'), makeEnv(), makeCtx());

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as { data: Array<{ id: string }> };
    expect(body.data.map((m) => m.id)).toEqual(['gemma4:e4b']);
  });

  it('GET /v1/models/gemma4:e4b returns single model', async () => {
    const resp = await worker.fetch(modelsRequest('/v1/models/gemma4:e4b'), makeEnv(), makeCtx());

    expect(resp.status).toBe(200);
    expect(await resp.json()).toMatchObject({ id: 'gemma4:e4b', object: 'model', owned_by: 'servegate' });
  });

  it('GET /v1/models/qwen3-coder:30b returns 404 model_not_found', async () => {
    const resp = await worker.fetch(modelsRequest('/v1/models/qwen3-coder:30b'), makeEnv(), makeCtx());

    expect(resp.status).toBe(404);
    const body = (await resp.json()) as { error: { code: string } };
    expect(body.error.code).toBe('model_not_found');
  });

  it('GET /v1/models/nonexistent returns 404 model_not_found', async () => {
    const env = makeEnv();
    const req = new Request('https://worker.test/v1/models/nonexistent', {
      method: 'GET',
      headers: { 'X-API-Key': 'test-gateway-key' },
    });
    const resp = await worker.fetch(req, env, makeCtx());
    expect(resp.status).toBe(404);
    const body = (await resp.json()) as { error: { code: string } };
    expect(body.error.code).toBe('model_not_found');
  });
});

describe('SUPPORTED_MODELS invariant', () => {
  it('matches the models advertised in /v1/models', async () => {
    const resp = await worker.fetch(modelsRequest('/v1/models'), makeEnv(), makeCtx());
    const body = (await resp.json()) as { data: Array<{ id: string }> };

    expect(body.data.map((m) => m.id)).toEqual(generateInternals.SUPPORTED_MODELS);
  });
});
