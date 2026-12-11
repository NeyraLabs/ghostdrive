/**
 * The node as a model host for the user's own devices. It answers `POST /v1/ai/chat` with either
 *   - Ollama on this machine (default: http://127.0.0.1:11434, model `auto`: the largest Qwen 3.5 this machine's memory
 *     runs well, among the ones Ollama has), so prompts never leave the machine;
 *   - any OpenAI-compatible endpoint with a key the user gave the node, for devices that cannot run a model.
 * Browsers reach it with the node's API token, so nothing else on the network can use the user's model or key.
 */
import { totalmem } from 'node:os';
import { z } from 'zod';

export const aiConfigSchema = z.object({
  kind: z.enum(['ollama', 'openai']).default('ollama'),
  baseUrl: z.string().default('http://127.0.0.1:11434'),
  apiKey: z.string().default(''),
  model: z.string().default('auto'),
});

/**
 * Qwen 3.5 by the memory it wants on a Mac or PC (weights plus a working context, with room left for the system and the
 * app): 9B from 32 GB, 4B from 16 GB, 2B from 8 GB, 0.8B below. Measured with MLX on Apple silicon: 4B ~27 tok/s,
 * 9B ~16 tok/s .
 */
const LADDER: readonly { readonly gb: number; readonly model: string }[] = [
  { gb: 32, model: 'qwen3.5:9b' }, { gb: 16, model: 'qwen3.5:4b' }, { gb: 8, model: 'qwen3.5:2b' }, { gb: 0, model: 'qwen3.5:0.8b' },
];

/**
 * The model `auto` means on this machine: the largest rung that fits its memory and that Ollama already has (an
 * `-mlx` build counts), else the largest smaller one Ollama has; with none installed, the rung to `ollama pull`.
 */
export function fitModel(installed: readonly string[], totalGB: number): string {
  const has = (m: string): string | undefined => installed.find((n) => n === m || n === `${m}-mlx` || n === `${m}:latest`);
  const fits = LADDER.filter((r) => totalGB >= r.gb);
  for (const r of fits) { const n = has(r.model); if (n) return n; }
  return fits[0]?.model ?? 'qwen3.5:0.8b';
}
export type AiConfig = z.infer<typeof aiConfigSchema>;

export interface AiMessage { readonly role: 'system' | 'user' | 'assistant'; readonly content: string }
export interface AiChatOptions {
  readonly maxTokens?: number; readonly temperature?: number; readonly json?: boolean; readonly signal?: AbortSignal;
  /** true: let a thinking model (qwen3.5) reason first. Default false, so the token budget goes to the answer. */
  readonly think?: boolean;
  /**
   * Another model already in this node's Ollama (an embedding app may ask for its own judge). Never pulled: a
   * model Ollama does not have fails the call. Ignored for an OpenAI-compatible upstream, so a key is only ever
   * billed for the model the person configured.
   */
  readonly model?: string;
}
export interface AiReply { readonly content: string; readonly model: string; readonly usage?: { readonly prompt: number; readonly completion: number } }
export interface AiStatus { readonly ok: boolean; readonly kind: AiConfig['kind']; readonly model: string; readonly error?: string }

const messageSchema = z.object({ role: z.enum(['system', 'user', 'assistant']), content: z.string().max(200_000) });
export const chatRequestSchema = z.object({
  messages: z.array(messageSchema).min(1).max(80),
  max_tokens: z.number().int().min(16).max(16_384).optional(),
  temperature: z.number().min(0).max(2).optional(),
  json: z.boolean().optional(),
  /** An Ollama model name like `qwen3:8b` or `library/model:tag`. */
  model: z.string().regex(/^[a-z0-9][a-z0-9._/-]{0,62}(:[a-z0-9._-]{1,40})?$/i).optional(),
});

export class AiUpstreamError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export class AiUpstream {
  constructor(readonly config: AiConfig, private readonly fetchImpl: typeof fetch = fetch, private readonly memoryGB = totalmem() / 2 ** 30) {}

  private get base(): string { return this.config.baseUrl.replace(/\/+$/, ''); }

  private resolved: string | null = null;
  /** The Ollama model to use: the configured one, or for `auto` the fitted one (looked up once, then cached). */
  private async model(): Promise<string> {
    if (this.config.model !== 'auto') return this.config.model;
    if (this.resolved) return this.resolved;
    const names = await this.installed().catch(() => [] as string[]);
    const m = fitModel(names, this.memoryGB);
    if (names.length) this.resolved = m;
    return m;
  }

  private async installed(): Promise<string[]> {
    const res = await this.fetchImpl(`${this.base}/api/tags`, { signal: AbortSignal.timeout(3000) });
    const data = (await res.json()) as { models?: { name?: unknown }[] };
    return (data.models ?? []).map((m) => String(m.name ?? ''));
  }

  async status(): Promise<AiStatus> {
    const { kind, apiKey } = this.config;
    if (!this.config.model) return { ok: false, kind, model: '', error: 'no model configured (ghostdrive ai set --model …)' };
    if (kind === 'openai') {
      const model = this.config.model;
      // "auto" is the Ollama default (fit a model to this machine); an OpenAI-compatible endpoint has no such
      // model, so a config switched to openai without naming one is not ready however good its key is.
      if (!model.trim() || model === 'auto') return { ok: false, kind, model, error: 'no model configured for the openai endpoint (ghostdrive ai set --model …)' };
      return apiKey ? { ok: true, kind, model } : { ok: false, kind, model, error: 'no API key configured (ghostdrive ai set --key …)' };
    }
    try {
      const names = await this.installed();
      const model = await this.model();
      // The exact model: "qwen3.5" alone used to match any Qwen 3.5 tag, so a missing 4B read as ready and every
      // chat then failed and fell back to the browser's small model.
      const have = names.some((n) => n === model || n === `${model}:latest`);
      return have ? { ok: true, kind, model } : { ok: false, kind, model, error: `Ollama is running but has no "${model}" (ollama pull ${model})` };
    } catch {
      return { ok: false, kind, model: this.config.model, error: `cannot reach Ollama at ${this.base}` };
    }
  }

  async chat(messages: readonly AiMessage[], opts: AiChatOptions = {}): Promise<AiReply> {
    return this.config.kind === 'ollama' ? this.ollama(messages, opts) : this.openai(messages, opts);
  }

  private async ollama(messages: readonly AiMessage[], opts: AiChatOptions): Promise<AiReply> {
    const body = {
      model: opts.model ?? await this.model(),
      messages,
      stream: false,
      ...(opts.json ? { format: 'json' } : {}),
      // Qwen 3.5 thinks by default: the reasoning pass ate the whole budget and Ollama returned an empty answer, so the
      // app fell back to the browser's small model. Chat answers directly unless a caller asks for thinking.
      think: opts.think ?? false,
      options: { temperature: opts.temperature ?? 0.7, num_predict: opts.maxTokens ?? 1200 },
    };
    const res = await this.post(`${this.base}/api/chat`, body, {}, opts.signal);
    const data = (await res.json().catch(() => ({}))) as { message?: { content?: string }; model?: string; prompt_eval_count?: number; eval_count?: number; error?: string };
    if (!res.ok) throw new AiUpstreamError(502, data.error ?? `Ollama replied ${res.status}`);
    const content = String(data.message?.content ?? '');
    if (!content) throw new AiUpstreamError(502, 'Ollama returned an empty answer');
    return { content, model: data.model ?? body.model, usage: { prompt: data.prompt_eval_count ?? 0, completion: data.eval_count ?? 0 } };
  }

  private async openai(messages: readonly AiMessage[], opts: AiChatOptions): Promise<AiReply> {
    if (!this.config.model.trim() || this.config.model === 'auto') throw new AiUpstreamError(503, 'no model configured for the openai endpoint (ghostdrive ai set --model …)');
    const body: Record<string, unknown> = { model: this.config.model, messages, stream: false, max_tokens: opts.maxTokens ?? 1200 };
    if (opts.temperature !== undefined) body.temperature = opts.temperature;
    if (opts.json) body.response_format = { type: 'json_object' };
    const res = await this.post(`${this.base}/chat/completions`, body, { Authorization: `Bearer ${this.config.apiKey}` }, opts.signal);
    const data = (await res.json().catch(() => ({}))) as {
      choices?: { message?: { content?: string | null } }[]; model?: string;
      usage?: { prompt_tokens?: number; completion_tokens?: number }; error?: { message?: string } | string;
    };
    if (!res.ok) throw new AiUpstreamError(502, (typeof data.error === 'string' ? data.error : data.error?.message) ?? `upstream replied ${res.status}`);
    const content = String(data.choices?.[0]?.message?.content ?? '').trim();
    if (!content) throw new AiUpstreamError(502, 'upstream returned an empty answer');
    return { content, model: data.model ?? this.config.model, usage: { prompt: data.usage?.prompt_tokens ?? 0, completion: data.usage?.completion_tokens ?? 0 } };
  }

  private async post(url: string, body: unknown, headers: Record<string, string>, signal?: AbortSignal): Promise<Response> {
    try {
      return await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: signal ?? AbortSignal.timeout(180_000),
      });
    } catch (err) {
      throw new AiUpstreamError(503, `cannot reach ${this.config.kind} at ${this.base}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
