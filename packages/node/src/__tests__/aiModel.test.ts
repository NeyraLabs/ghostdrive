import { describe, expect, it } from 'vitest';
import { AiUpstream, aiConfigSchema, chatRequestSchema } from '../ai.js';

describe('the model named in the node\'s AI config', () => {
  it('accepts an Ollama model name and refuses anything else', () => {
    const msg = [{ role: 'user', content: 'hi' }];
    expect(chatRequestSchema.safeParse({ messages: msg, model: 'qwen3:8b' }).success).toBe(true);
    expect(chatRequestSchema.safeParse({ messages: msg, model: 'library/llama-guard3:1b' }).success).toBe(true);
    expect(chatRequestSchema.safeParse({ messages: msg, model: '../../etc/passwd' }).success).toBe(false);
    expect(chatRequestSchema.safeParse({ messages: msg, model: 'x y' }).success).toBe(false);
  });

  it('asks Ollama for that model, and an OpenAI-compatible key only ever for the configured one', async () => {
    const seen: string[] = [];
    const fake = (async (_url: string, init: { body: string }) => {
      seen.push((JSON.parse(init.body) as { model: string }).model);
      return new Response(JSON.stringify({ message: { content: '{"verdict":"allow"}' }, choices: [{ message: { content: 'ok' } }] }), { status: 200 });
    }) as unknown as typeof fetch;
    await new AiUpstream(aiConfigSchema.parse({ model: 'qwen3.5:4b' }), fake).chat([{ role: 'user', content: 'x' }], { model: 'qwen3:8b' });
    await new AiUpstream(aiConfigSchema.parse({ model: 'qwen3.5:4b' }), fake).chat([{ role: 'user', content: 'x' }]);
    await new AiUpstream(aiConfigSchema.parse({ kind: 'openai', model: 'paid-model', apiKey: 'k', baseUrl: 'https://x.example' }), fake).chat([{ role: 'user', content: 'x' }], { model: 'qwen3:8b' });
    expect(seen).toEqual(['qwen3:8b', 'qwen3.5:4b', 'paid-model']);
  });
});

describe('an openai endpoint with no model named', () => {
  it('is not ready on the Ollama "auto" default, and chat refuses before calling upstream', async () => {
    let called = 0;
    const fake = (async () => { called += 1; return new Response('{}', { status: 200 }); }) as unknown as typeof fetch;
    const ai = new AiUpstream(aiConfigSchema.parse({ kind: 'openai', apiKey: 'k', baseUrl: 'https://x.example' }), fake);
    expect(await ai.status()).toMatchObject({ ok: false, kind: 'openai', model: 'auto' });
    await expect(ai.chat([{ role: 'user', content: 'x' }])).rejects.toThrow(/no model configured/);
    expect(called).toBe(0);
    const named = new AiUpstream(aiConfigSchema.parse({ kind: 'openai', model: 'paid-model', apiKey: 'k', baseUrl: 'https://x.example' }), fake);
    expect(await named.status()).toMatchObject({ ok: true, kind: 'openai', model: 'paid-model' });
  });
});

describe('the node model fitted to this machine', () => {
  const tags = (names: string[]) => (async (url: string, init?: { body?: string }) => {
    if (String(url).endsWith('/api/tags')) return new Response(JSON.stringify({ models: names.map((name) => ({ name })) }), { status: 200 });
    const b = JSON.parse(init!.body!) as { model: string; think: boolean };
    return new Response(JSON.stringify({ model: b.model, message: { content: `think=${b.think}` } }), { status: 200 });
  }) as unknown as typeof fetch;

  it('picks the largest Qwen 3.5 that fits memory and that Ollama has', async () => {
    const { fitModel } = await import('../ai.js');
    expect(fitModel(['qwen3.5:9b', 'qwen3.5:4b', 'qwen3.5:0.8b'], 64)).toBe('qwen3.5:9b');
    expect(fitModel(['qwen3.5:9b', 'qwen3.5:4b'], 18)).toBe('qwen3.5:4b');
    expect(fitModel(['qwen3.5:2b-mlx', 'qwen3.5:0.8b'], 16)).toBe('qwen3.5:2b-mlx');
    expect(fitModel([], 24)).toBe('qwen3.5:4b');
    expect(fitModel(['qwen3.5:9b'], 8)).toBe('qwen3.5:2b');
  });

  it('auto reports and uses the fitted model, and chat answers without a thinking pass', async () => {
    const ai = new AiUpstream(aiConfigSchema.parse({}), tags(['qwen3.5:9b', 'qwen3.5:2b']), 16);
    expect(await ai.status()).toMatchObject({ ok: true, model: 'qwen3.5:2b' });
    expect(await ai.chat([{ role: 'user', content: 'x' }])).toMatchObject({ model: 'qwen3.5:2b', content: 'think=false' });
  });

  it('a configured model missing from Ollama is not ready, even when another tag of it is there', async () => {
    const ai = new AiUpstream(aiConfigSchema.parse({ model: 'qwen3.5:4b' }), tags(['qwen3.5:0.8b']), 32);
    expect(await ai.status()).toMatchObject({ ok: false, model: 'qwen3.5:4b' });
  });
});
