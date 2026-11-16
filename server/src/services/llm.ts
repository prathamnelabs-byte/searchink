/**
 * The language-model layer.
 *
 * Two jobs, deliberately separated:
 *   1. answer questions about the user's files, grounded in passages we retrieved
 *   2. answer questions that have nothing to do with the files
 *
 * Which happens is decided by the caller (assistant.ts), not here. This module
 * only knows how to talk to a model and how to report honestly when there is none
 * - a missing model must never look like an empty answer.
 *
 * Provider priority is explicit, never guessed from a stray environment variable:
 *   LLM_PROVIDER=ollama|openai|anthropic|gemini|deepseek|none   (default: auto)
 * "auto" prefers a local Ollama (private, no key), then a configured gateway/key.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { config } from '../config.js';

/**
 * Token accounting for the current request.
 *
 * An answer can be produced by several model calls (a grounded pass, then a
 * rewrite), and threading a counter through every call site would miss one
 * eventually. Request-scoped storage means each call adds itself, wherever it is.
 */
export const usageStore = new AsyncLocalStorage<{ in: number; out: number }>();

function noteUsage(u?: LlmUsage): void {
  const acc = usageStore.getStore();
  if (!acc || !u) return;
  acc.in += u.in || 0;
  acc.out += u.out || 0;
}

export type ProviderName = 'ollama' | 'openai' | 'anthropic' | 'gemini' | 'deepseek' | 'none';

export interface LlmStatus {
  available: boolean;
  provider: ProviderName;
  model: string | null;
  base_url: string | null;
  reason: string | null;
  private: boolean;          // true when nothing leaves the machine
}

function pickProvider(): { provider: ProviderName; baseUrl: string | null; apiKey: string | null; model: string | null } {
  const explicit = (config.LLM_PROVIDER || 'auto').toLowerCase();
  const ollama = { provider: 'ollama' as const, baseUrl: config.LLM_BASE_URL || 'http://127.0.0.1:11434', apiKey: null, model: config.LLM_MODEL || config.OLLAMA_MODEL };
  const openaiLike = {
    provider: 'openai' as const,
    // OPENAI_BASE_URL must win over the default: it is what points the
    // OpenAI-compatible client at a local model instead of api.openai.com.
    baseUrl: config.LLM_BASE_URL || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
    apiKey: config.LLM_API_KEY || process.env.OPENAI_API_KEY || null,
    model: config.LLM_MODEL || process.env.OPENAI_MODEL || 'gpt-4o-mini',
  };

  if (explicit === 'none') return { provider: 'none', baseUrl: null, apiKey: null, model: null };
  if (explicit === 'ollama') return ollama;
  if (explicit === 'openai') return openaiLike;
  if (explicit === 'anthropic') {
    return { provider: 'anthropic', baseUrl: config.LLM_BASE_URL || 'https://api.anthropic.com', apiKey: config.LLM_API_KEY || process.env.ANTHROPIC_API_KEY || null, model: config.LLM_MODEL || 'claude-3-5-haiku-latest' };
  }
  if (explicit === 'gemini') {
    return { provider: 'gemini', baseUrl: config.LLM_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta', apiKey: config.LLM_API_KEY || process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || null, model: config.LLM_MODEL || 'gemini-2.0-flash' };
  }
  if (explicit === 'deepseek') {
    return { provider: 'deepseek', baseUrl: config.LLM_BASE_URL || 'https://api.deepseek.com/v1', apiKey: config.LLM_API_KEY || process.env.DEEPSEEK_API_KEY || null, model: config.LLM_MODEL || 'deepseek-chat' };
  }

  // auto: a gateway/key if one is configured, otherwise local Ollama
  if (config.LLM_API_KEY || process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY || process.env.GEMINI_API_KEY) {
    return { ...openaiLike, model: openaiLike.model };
  }
  return ollama;
}

let ollamaChecked: { at: number; ok: boolean } | null = null;

async function ollamaUp(baseUrl: string): Promise<boolean> {
  if (ollamaChecked && Date.now() - ollamaChecked.at < 30_000) return ollamaChecked.ok;
  try {
    const ctl = AbortSignal.timeout(2500);
    const r = await fetch(`${baseUrl.replace(/\/$/, '')}/api/tags`, { signal: ctl });
    const ok = r.ok;
    ollamaChecked = { at: Date.now(), ok };
    return ok;
  } catch {
    ollamaChecked = { at: Date.now(), ok: false };
    return false;
  }
}

export async function llmStatus(): Promise<LlmStatus> {
  const p = pickProvider();
  if (p.provider === 'none') return { available: false, provider: 'none', model: null, base_url: null, reason: 'LLM_PROVIDER=none', private: true };
  if (p.provider === 'ollama') {
    const up = await ollamaUp(p.baseUrl!);
    return {
      available: up, provider: 'ollama', model: p.model, base_url: p.baseUrl, private: true,
      reason: up ? null : 'Ollama is not answering on ' + p.baseUrl + ' - start it with `ollama serve`, or set LLM_PROVIDER=openai with LLM_BASE_URL/LLM_API_KEY',
    };
  }
  const keyless = !p.apiKey;
  // A loopback endpoint IS the local model (Ollama serves an OpenAI-compatible
  // API). Reporting that as "openai" would tell the user their files go to a
  // third party when nothing leaves the machine.
  const local = Boolean(p.baseUrl) && /127\.0\.0\.1|localhost|::1/.test(p.baseUrl ?? '');
  return {
    available: !keyless,
    provider: local ? 'ollama' : p.provider,
    model: p.model,
    base_url: p.baseUrl,
    private: local,
    reason: keyless ? `no API key for ${p.provider} (set LLM_API_KEY)` : (local ? 'through the local OpenAI-compatible endpoint' : null),
  };
}

export interface CompleteInput {
  system: string;
  user: string;
  maxTokens?: number;
  temperature?: number;
}

/** Returns null when no model is available - callers decide what to do about it. */
export interface LlmUsage { in: number; out: number }
export type CompleteResult = { text: string; provider: ProviderName; model: string | null; usage?: LlmUsage };

export async function complete(input: CompleteInput): Promise<CompleteResult | null> {
  const p = pickProvider();
  const status = await llmStatus();
  if (!status.available) return null;
  // 700 was enough for a plain model. A reasoning model (nemotron-3.5) spends
  // its budget thinking first and then returns an empty answer, so the ceiling
  // has to cover the reasoning as well as the reply.
  const maxTokens = input.maxTokens ?? 6000;
  const temperature = input.temperature ?? 0.2;
  const timeout = AbortSignal.timeout((config.LLM_TIMEOUT_S ?? 120) * 1000);

  try {
    if (p.provider === 'ollama') {
      const r = await fetch(`${p.baseUrl!.replace(/\/$/, '')}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: timeout,
        body: JSON.stringify({
          model: p.model,
          stream: false,
          keep_alive: process.env.OLLAMA_KEEP_ALIVE ?? '30m',
          options: { temperature, num_predict: maxTokens },
          messages: [{ role: 'system', content: input.system }, { role: 'user', content: input.user }],
        }),
      });
      if (!r.ok) return null;
      const j = (await r.json()) as {
        message?: { content?: string };
        prompt_eval_count?: number; eval_count?: number;
      };
      const text = j.message?.content?.trim();
      const usage = { in: j.prompt_eval_count ?? 0, out: j.eval_count ?? 0 };
      noteUsage(usage);
      return text ? { text, provider: 'ollama', model: p.model, usage } : null;
    }

    if (p.provider === 'anthropic') {
      const r = await fetch(`${p.baseUrl!.replace(/\/$/, '')}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-api-key': p.apiKey!, 'anthropic-version': '2023-06-01' },
        signal: timeout,
        body: JSON.stringify({ model: p.model, max_tokens: maxTokens, temperature, system: input.system, messages: [{ role: 'user', content: input.user }] }),
      });
      if (!r.ok) return null;
      const j = (await r.json()) as {
        content?: Array<{ text?: string }>;
        usage?: { input_tokens?: number; output_tokens?: number };
      };
      const text = (j.content ?? []).map((c) => c.text ?? '').join('').trim();
      return text ? { text, provider: 'anthropic', model: p.model } : null;
    }

    if (p.provider === 'gemini') {
      const url = `${p.baseUrl!.replace(/\/$/, '')}/models/${p.model}:generateContent?key=${encodeURIComponent(p.apiKey!)}`;
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: timeout,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: input.system }] },
          contents: [{ role: 'user', parts: [{ text: input.user }] }],
          generationConfig: { maxOutputTokens: maxTokens, temperature },
        }),
      });
      if (!r.ok) return null;
      const j = (await r.json()) as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
      const text = (j.candidates?.[0]?.content?.parts ?? []).map((x) => x.text ?? '').join('').trim();
      return text ? { text, provider: 'gemini', model: p.model } : null;
    }

    // openai-compatible (OpenAI, DeepSeek, LiteLLM, vLLM, LM Studio, llama.cpp)
    const r = await fetch(`${p.baseUrl!.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${p.apiKey}` },
      signal: timeout,
      body: JSON.stringify({
        model: p.model, max_tokens: maxTokens, temperature,
        // Reasoning models spend the budget thinking before writing, which on a
        // small cap returns an empty answer. Switch it off: the grounded prompt
        // already contains the evidence, so deliberation buys latency, not accuracy.
        ...(process.env.LLM_DISABLE_THINKING === '0' ? {} : { chat_template_kwargs: { enable_thinking: false } }),
        messages: [{ role: 'system', content: input.system }, { role: 'user', content: input.user }],
      }),
    });
    if (!r.ok) return null;
    const j = (await r.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const text = j.choices?.[0]?.message?.content?.trim();
    // The provider tells us what the call cost; recording an estimate instead
    // would make the usage figures decorative.
    const usage = { in: j.usage?.prompt_tokens ?? 0, out: j.usage?.completion_tokens ?? 0 };
    noteUsage(usage);
    return text ? { text, provider: p.provider, model: p.model, usage } : null;
  } catch {
    return null;
  }
}

/**
 * The same call, but handing each fragment to `onToken` as it arrives.
 *
 * A local 3B needs 10–30 s for a full answer, and waiting silently for that is
 * what made the assistant feel broken next to a chat product. Streaming turns
 * the same wait into visible progress. It returns exactly what `complete()`
 * returns, so callers keep one code path and only the display changes.
 *
 * Anything that cannot stream (anthropic, gemini, a provider error) falls back
 * to the blocking call and emits the whole text at once.
 */
export async function completeStream(
  input: CompleteInput,
  onToken: (chunk: string) => void,
): Promise<{ text: string; provider: ProviderName; model: string | null } | null> {
  const p = pickProvider();
  const status = await llmStatus();
  if (!status.available) return null;

  const maxTokens = input.maxTokens ?? 700;
  const temperature = input.temperature ?? 0.2;
  const timeout = AbortSignal.timeout((config.LLM_TIMEOUT_S ?? 300) * 1000);

  /** Read an NDJSON / SSE body line by line and pull the delta out of each line. */
  const streamText = async (
    body: ReadableStream<Uint8Array>,
    pick: (line: string) => string | null,
  ): Promise<string> => {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        const piece = pick(line.trim());
        if (piece) { text += piece; onToken(piece); }
      }
    }
    const tail = pick(buffer.trim());
    if (tail) { text += tail; onToken(tail); }
    return text;
  };

  try {
    if (p.provider === 'ollama') {
      const r = await fetch(`${p.baseUrl!.replace(/\/$/, '')}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        signal: timeout,
        body: JSON.stringify({
          model: p.model,
          stream: true,
          keep_alive: process.env.OLLAMA_KEEP_ALIVE ?? '30m',
          options: { temperature, num_predict: maxTokens },
          messages: [{ role: 'system', content: input.system }, { role: 'user', content: input.user }],
        }),
      });
      if (!r.ok || !r.body) throw new Error('ollama stream failed');
      const text = (await streamText(r.body, (line) => {
        if (!line) return null;
        try {
          const j = JSON.parse(line) as { message?: { content?: string } };
          return j.message?.content ?? null;
        } catch { return null; }
      })).trim();
      return text ? { text, provider: 'ollama', model: p.model } : null;
    }

    if (p.provider === 'openai' || p.provider === 'deepseek') {
      const r = await fetch(`${p.baseUrl!.replace(/\/$/, '')}/chat/completions`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${p.apiKey ?? ''}`,
        },
        signal: timeout,
        body: JSON.stringify({
          model: p.model, max_tokens: maxTokens, temperature, stream: true,
          messages: [{ role: 'system', content: input.system }, { role: 'user', content: input.user }],
        }),
      });
      if (!r.ok || !r.body) throw new Error('provider stream failed');
      const text = (await streamText(r.body, (line) => {
        if (!line.startsWith('data:')) return null;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') return null;
        try {
          const j = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: string } }> };
          return j.choices?.[0]?.delta?.content ?? null;
        } catch { return null; }
      })).trim();
      return text ? { text, provider: p.provider, model: p.model } : null;
    }
  } catch {
    /* fall through to the blocking call below */
  }

  const full = await complete(input);
  if (full) onToken(full.text);
  return full;
}
