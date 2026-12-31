/**
 * Tool-calling conversations: validation and pass-through to the upstream.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker from '../src/index.js';
import type { Env } from '../src/types.js';

function makeEnv(): Env {
  return {
    RATE_LIMIT_KV: { get: vi.fn(async () => null), put: vi.fn() } as unknown as KVNamespace,
    GATEWAY_API_KEY: 'test-gateway-key',
    RUNPOD_API_KEY: 'test-runpod-key',
    RUNPOD_TEXT_ENDPOINT_ID: 'text-endpoint-id',
  } as unknown as Env;
}

async function send(body: Record<string, unknown>): Promise<Response> {
  const req = new Request('https://worker.test/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-API-Key': 'test-gateway-key' },
    body: JSON.stringify({ stream: false, ...body }),
  });
  return worker.fetch(req, makeEnv());
}

function upstreamBody(): Record<string, unknown> {
  const init = vi.mocked(fetch).mock.calls[0]![1] as RequestInit;
  return JSON.parse(init.body as string) as Record<string, unknown>;
}

const user = { role: 'user', content: 'list files' };
const toolCalls = [
  { id: 'call_1', type: 'function', function: { name: 'list_directory', arguments: '{"path":"/tmp"}' } },
];
const tools = [{ type: 'function', function: { name: 'list_directory', parameters: { type: 'object' } } }];

beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ object: 'chat.completion', model: 'gemma4:e4b', choices: [] })),
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('agentic message support', () => {
  it('forwards a full tool cycle unchanged', async () => {
    const messages = [
      user,
      { role: 'assistant', content: '', tool_calls: toolCalls },
      { role: 'tool', content: 'a.txt', tool_call_id: 'call_1' },
    ];

    const res = await send({ messages });

    expect(res.status).toBe(200);
    expect(upstreamBody().messages).toEqual(messages);
  });

  it('accepts an empty tool result', async () => {
    const res = await send({ messages: [user, { role: 'tool', content: '', tool_call_id: 'call_1' }] });

    expect(res.status).toBe(200);
  });

  it('passes through the upstream tool_calls response', async () => {
    const choices = [{ index: 0, message: { role: 'assistant', content: '', tool_calls: toolCalls }, finish_reason: 'tool_calls' }];
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ object: 'chat.completion', model: 'gemma4:e4b', choices })));

    const res = await send({ messages: [user], tools });

    expect(await res.json()).toMatchObject({ choices });
  });

  it('forwards tools and tool_choice', async () => {
    await send({ messages: [user], tools, tool_choice: 'auto' });

    expect(upstreamBody()).toMatchObject({ tools, tool_choice: 'auto' });
  });

  it('omits an empty tools array', async () => {
    await send({ messages: [user], tools: [] });

    expect(upstreamBody()).not.toHaveProperty('tools');
    expect(upstreamBody()).not.toHaveProperty('tool_choice');
  });

  const rejected: Array<[string, unknown]> = [
    ['empty content without tool data', { role: 'assistant', content: '' }],
    ['empty content with an empty tool_calls array', { role: 'assistant', content: '', tool_calls: [] }],
    ['empty tool result without tool_call_id', { role: 'tool', content: '' }],
    ['null content', { role: 'assistant', content: null, tool_calls: toolCalls }],
    ['unknown role', { role: 'function', content: 'x' }],
  ];

  for (const [name, message] of rejected) {
    it(`rejects ${name}`, async () => {
      const res = await send({ messages: [user, message] });

      expect(res.status).toBe(400);
      expect(fetch).not.toHaveBeenCalled();
    });
  }
});
