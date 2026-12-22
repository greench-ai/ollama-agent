import { randomUUID } from "node:crypto";
import type {
  ChatRequest,
  ContentBlock,
  Message,
  ModelInfo,
  Provider,
  ProviderEvent,
  ToolCall,
} from "./types.ts";

/**
 * llama.cpp server provider.
 *
 * Talks to a running `llama-server` over its HTTP API — the same binary that
 * serves `/v1/chat/completions` on a llama.cpp build. This is deliberately an
 * HTTP client and not an FFI binding: `llama-server` is already the supported
 * integration point, it can run on a different machine (e.g. the 3090 box),
 * and it means the agent needs no native build step.
 *
 * Two differences from the Ollama provider matter:
 *
 *  1. **Tool arguments stream in fragments.** Ollama sends a tool call once with
 *     complete `arguments`; llama.cpp emits OpenAI-style deltas keyed by
 *     `index`, where `function.arguments` arrives piecemeal and
 *     `function.name` may arrive on any fragment. Fragments are accumulated
 *     per index and emitted as one `tool_call` event at the end of the turn.
 *  2. **There is no `/api/show`.** Context length and model identity come from
 *     `/props` and `/v1/models` instead.
 */

export interface LlamaCppConfig {
  /** Base URL of a running llama-server, e.g. http://127.0.0.1:8081 */
  host: string;
  /**
   * Model name to report in `/v1/chat/completions`. llama-server serves one
   * model per process and ignores the field, but older builds reject an empty
   * one, so this is used as a fallback when the request omits a model.
   */
  model?: string;
  /** Sent as `Authorization: Bearer …` when the server uses `--api-key`. */
  apiKey?: string;
  /** Extra headers, merged after auth. */
  headers?: Record<string, string>;
  /** Attempts for a retryable failure (default 4, i.e. three retries). */
  maxAttempts?: number;
  /** Base backoff in ms; doubles per attempt with jitter (default 250). */
  retryBaseMs?: number;
  /** Upper bound on a single backoff wait (default 4000). */
  retryMaxDelayMs?: number;
}

/** Status codes worth retrying: transient server and rate-limit failures. */
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

/** Network-level failures Node surfaces when a socket dies mid-flight. */
const RETRYABLE_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENETUNREACH",
  "ENETDOWN",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_HEADERS_TIMEOUT",
]);

const MAX_ARGUMENT_PREVIEW = 400;

/** Abort a stream that goes this long without a chunk. Generous: one slow token is fine. */
const STREAM_IDLE_TIMEOUT_MS = 180_000;

class RetryableError extends Error {
  readonly retryAfterMs?: number;

  constructor(message: string, retryAfterMs?: number) {
    super(message);
    this.retryAfterMs = retryAfterMs;
  }
}

function errorCode(error: unknown): string | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === "string") return code;
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

function isAbort(error: unknown): boolean {
  return (
    (error instanceof Error && error.name === "AbortError") ||
    errorCode(error) === "ABORT_ERR"
  );
}

function retryAfterFrom(headers: Headers): number | undefined {
  const raw = headers.get("retry-after");
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 10_000);
  const date = Date.parse(raw);
  if (Number.isFinite(date)) return Math.min(Math.max(date - Date.now(), 0), 10_000);
  return undefined;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("This operation was aborted"));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new Error("This operation was aborted"));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function describeNetworkError(error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return `Could not reach llama.cpp (${reason}).`;
}

function wrapNetworkError(error: unknown, host: string): Error {
  const base = error instanceof Error ? error.message : String(error);
  if (base.startsWith("llama.cpp ")) return error as Error;
  const trimmed = base.replace(/^Could not reach llama\.cpp \(/, "").replace(/\)\.$/, "");
  return new Error(
    `Could not reach llama.cpp at ${host} (${trimmed}). ` +
      `Is llama-server running? Try: llama-server -m <model.gguf> --port 8081`,
  );
}

/** Normalize a host string; llama.cpp's default port is 8080, not 11434. */
export function normalizeLlamaCppHost(raw: string): string {
  let host = raw.trim();
  if (!host) return "http://127.0.0.1:8080";
  if (!/^https?:\/\//i.test(host)) host = `http://${host}`;
  return host.replace(/\/+$/, "");
}

type OpenAIMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: OpenAIToolCall[] }
  | { role: "tool"; content: string; tool_call_id: string };

type OpenAIToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

/**
 * Convert the internal conversation into OpenAI-shaped messages.
 *
 * Differences from the Ollama mapping worth knowing:
 *  - a tool result needs a `tool_call_id`, not a `tool_name`;
 *  - no message may carry an empty `content` on an assistant turn that has
 *    `tool_calls`, so assistant text is filled with `""` rather than omitted;
 *  - llama.cpp has no image slot on tool messages, so images returned by tools
 *    are collected into one follow-up user turn, the same trick the Ollama
 *    provider uses.
 */
export function toLlamaCppMessages(
  messages: Message[],
  system?: string,
): OpenAIMessage[] {
  const out: OpenAIMessage[] = [];
  if (system && system.trim()) out.push({ role: "system", content: system });

  for (const message of messages) {
    if (message.role === "system") {
      const text = textOf(message.content);
      if (text) out.push({ role: "system", content: text });
      continue;
    }

    if (message.role === "user") {
      const toolResults = message.content.filter((b) => b.type === "tool_result");
      if (toolResults.length > 0) {
        for (const block of toolResults) {
          if (block.type !== "tool_result") continue;
          out.push({
            role: "tool",
            content: block.content,
            tool_call_id: block.tool_use_id,
          });
        }
        const images = toolResults.flatMap((block) =>
          block.type === "tool_result" ? (block.images ?? []) : [],
        );
        if (images.length > 0) {
          out.push({
            role: "user",
            content:
              "Images returned by tool results: " +
              images
                .map((image, index) => image.name ?? `image ${index + 1}`)
                .join(", ") +
              ". (This server exposes images to the model only on user turns.)",
          });
        }
        continue;
      }

      const text = textOf(message.content);
      const files = message.content
        .filter((b) => b.type === "file")
        .map((b) =>
          b.type === "file"
            ? `--- Attached file: ${b.name} (${b.mimeType}) ---\n${b.content}\n--- End of ${b.name} ---`
            : "",
        )
        .filter(Boolean)
        .join("\n\n");
      const combined = [text, files].filter(Boolean).join("\n\n");
      if (combined) out.push({ role: "user", content: combined });
      continue;
    }

    // assistant
    const text = textOf(message.content);
    const toolUses = message.content.filter((b) => b.type === "tool_use");
    if (toolUses.length > 0) {
      out.push({
        role: "assistant",
        content: text,
        tool_calls: toolUses.map((block) =>
          block.type === "tool_use"
            ? {
                id: block.id,
                type: "function" as const,
                function: {
                  name: block.name,
                  arguments: JSON.stringify(block.input ?? {}),
                },
              }
            : {
                id: "call_missing",
                type: "function" as const,
                function: { name: "unknown", arguments: "{}" },
              },
        ),
      });
      continue;
    }
    if (text) out.push({ role: "assistant", content: text });
  }

  return out;
}

function textOf(blocks: ContentBlock[]): string {
  return blocks
    .filter((block) => block.type === "text")
    .map((block) => (block.type === "text" ? block.text : ""))
    .join("\n");
}

function parseArguments(
  raw: unknown,
): { input: Record<string, unknown>; error?: string } {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return { input: raw as Record<string, unknown> };
  }
  if (raw === undefined || raw === null) return { input: {} };
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "") return { input: {} };
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { input: parsed as Record<string, unknown> };
      }
      return {
        input: {},
        error: `Arguments must be a JSON object; got ${describeJson(parsed)}.`,
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        input: {},
        error: `Arguments were not valid JSON (${reason}). Received: ${preview(trimmed)}`,
      };
    }
  }
  return { input: {}, error: `Arguments must be a JSON object; got ${typeof raw}.` };
}

function describeJson(value: unknown): string {
  if (Array.isArray(value)) return "an array";
  if (value === null) return "null";
  return typeof value;
}

function preview(text: string): string {
  if (text.length <= MAX_ARGUMENT_PREVIEW) return text;
  return `${text.slice(0, MAX_ARGUMENT_PREVIEW)}… (${text.length} chars)`;
}

/** Context length out of a llama.cpp `/props` payload. */
export function contextWindowFromProps(body: {
  default_generation_settings?: { n_ctx?: unknown };
}): number | undefined {
  const nCtx = body.default_generation_settings?.n_ctx;
  if (typeof nCtx === "number" && Number.isFinite(nCtx) && nCtx > 0) {
    return Math.floor(nCtx);
  }
  return undefined;
}

/** One accumulated in-flight tool call while streaming. */
interface PartialToolCall {
  id?: string;
  name?: string;
  arguments: string;
}

/**
 * Wrap a byte stream so reading it fails when no chunk arrives for `idleMs`.
 *
 * A provider that has accepted a request and then gone quiet is indistinguishable from one
 * that is thinking hard, so the only safe rule is a generous idle deadline: long enough for
 * a slow token, short enough that the user is not left staring at a frozen window.
 *
 * The abort is per-read, not per-request: every chunk that arrives resets the clock, so a
 * slow but live generation is never cut off.
 */
async function* withIdleDeadline(
  stream: AsyncIterable<Uint8Array>,
  idleMs: number,
  label: string,
): AsyncGenerator<Uint8Array> {
  const iterator = stream[Symbol.asyncIterator]();
  for (;;) {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new Error(
            `${label} sent nothing for ${Math.round(idleMs / 1000)}s; the stream is ` +
              `stalled and the turn was aborted. The model server may be wedged or the ` +
              `connection dropped without an error.`,
          ),
        );
      }, idleMs);
      timer.unref?.();
    });
    try {
      const next = await Promise.race([iterator.next(), timeout]);
      if (next.done) return;
      yield next.value;
    } catch (error) {
      // Stop the underlying read so the socket is not left open.
      void iterator.return?.();
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
}

export class LlamaCppProvider implements Provider {
  readonly name = "llamacpp";
  private host: string;
  private defaultModel?: string;
  private apiKey?: string;
  private headers: Record<string, string>;
  private maxAttempts: number;
  private retryBaseMs: number;
  private retryMaxDelayMs: number;
  private contextCache = new Map<string, number | undefined>();
  private modelCache?: ModelInfo[];

  constructor(config: LlamaCppConfig) {
    this.host = normalizeLlamaCppHost(config.host);
    this.defaultModel = config.model;
    this.apiKey = config.apiKey;
    this.headers = config.headers ?? {};
    this.maxAttempts = Math.max(1, config.maxAttempts ?? 4);
    this.retryBaseMs = Math.max(0, config.retryBaseMs ?? 250);
    this.retryMaxDelayMs = Math.max(0, config.retryMaxDelayMs ?? 4_000);
  }

  get baseUrl(): string {
    return this.host;
  }

  /**
   * Mirror of OllamaProvider.showModel, so the CLI can ask either provider the
   * same question. llama-server serves exactly one model, so this reuses the
   * listModels entry rather than issuing a separate request.
   */
  async showModel(model: string): Promise<ModelInfo | undefined> {
    const models = await this.listModels();
    return models.find((entry) => entry.name === model) ?? models[0];
  }

  private requestHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...this.headers,
    };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    return headers;
  }

  async listModels(): Promise<ModelInfo[]> {
    if (this.modelCache) return this.modelCache;
    const response = await this.fetch("/v1/models", { method: "GET" });
    const body = (await response.json()) as {
      data?: Array<{
        id?: string;
        meta?: {
          n_ctx?: unknown;
          n_ctx_train?: unknown;
          n_params?: unknown;
          size?: unknown;
        };
        /** Router mode: per-model measured memory, including the real n_ctx. */
        memory?: {
          status?: unknown;
          min?: { n_ctx?: unknown; devices?: unknown[] };
        };
      }>;
    };
    const models = (body.data ?? [])
      .filter(
        (
          entry,
        ): entry is {
          id: string;
          meta?: Record<string, unknown>;
          memory?: { min?: { n_ctx?: unknown } };
        } => typeof entry.id === "string",
      )
      .map((entry) => {
        // Router mode reports n_ctx under memory.min (meta is absent); a plain
        // single-model server reports it under meta.
        const nCtx = entry.meta?.n_ctx ?? entry.memory?.min?.n_ctx;
        return {
          name: entry.id,
          parameterSize:
            typeof entry.meta?.n_params === "number"
              ? `${Math.round((entry.meta.n_params as number) / 1e9)}B`
              : undefined,
          contextWindow:
            typeof nCtx === "number" && nCtx > 0 ? Math.floor(nCtx) : undefined,
        } satisfies ModelInfo;
      });
    this.modelCache = models;
    return models;
  }

  async contextWindow(model: string): Promise<number | undefined> {
    if (this.contextCache.has(model)) return this.contextCache.get(model);

    // /v1/models first: in router mode /props returns n_ctx = 0 and reports
    // `role: router`, so it cannot describe an individual model. Each entry in
    // /v1/models carries `memory.min.n_ctx`, which is the per-model value.
    try {
      const models = await this.listModels();
      const match = models.find((entry) => entry.name === model);
      if (match?.contextWindow) {
        this.contextCache.set(model, match.contextWindow);
        return match.contextWindow;
      }
    } catch {
      // fall through to /props
    }

    try {
      const response = await this.fetch("/props", { method: "GET" });
      const body = (await response.json()) as {
        role?: unknown;
        default_generation_settings?: { n_ctx?: unknown };
      };
      const value = contextWindowFromProps(body);
      this.contextCache.set(model, value);
      return value;
    } catch {
      // Context probing is best-effort; a failed probe must not fail the turn.
      return undefined;
    }
  }

  /** Backoff for attempt `n` (1-based): exponential, jittered, capped. */
  private backoffMs(attempt: number, retryAfterMs?: number): number {
    if (typeof retryAfterMs === "number") {
      return Math.min(retryAfterMs, this.retryMaxDelayMs);
    }
    const exponential = this.retryBaseMs * 2 ** (attempt - 1);
    const capped = Math.min(exponential, this.retryMaxDelayMs);
    return Math.round(capped * (0.5 + Math.random() * 0.5));
  }

  private async fetch(path: string, init: RequestInit): Promise<Response> {
    const signal = init.signal ?? undefined;
    let lastError: Error | undefined;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      try {
        return await this.fetchOnce(path, init);
      } catch (error) {
        if (isAbort(error) || signal?.aborted) throw error;
        const retryable =
          error instanceof RetryableError ||
          (error instanceof Error && error.name === "ReachError");
        if (!retryable || attempt >= this.maxAttempts) {
          throw wrapNetworkError(error, this.host);
        }
        lastError = wrapNetworkError(error, this.host);
        const retryAfter =
          error instanceof RetryableError ? error.retryAfterMs : undefined;
        await sleep(this.backoffMs(attempt, retryAfter), signal);
      }
    }
    throw lastError ?? new Error(`llama.cpp ${path} could not be reached.`);
  }

  private async fetchOnce(path: string, init: RequestInit): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(`${this.host}${path}`, {
        ...init,
        headers: { ...this.requestHeaders(), ...(init.headers ?? {}) },
      });
    } catch (error) {
      if (isAbort(error)) throw error;
      const code = errorCode(error);
      if (code && RETRYABLE_CODES.has(code)) {
        throw new RetryableError(describeNetworkError(error));
      }
      const reach = new Error(describeNetworkError(error));
      reach.name = "ReachError";
      throw reach;
    }
    if (!response.ok) {
      const text = (await response.text()).slice(0, 800);
      const message = `llama.cpp ${path} returned ${response.status} ${response.statusText}: ${text}`;
      if (RETRYABLE_STATUS.has(response.status)) {
        throw new RetryableError(message, retryAfterFrom(response.headers));
      }
      throw new Error(message);
    }
    return response;
  }

  async *chat(req: ChatRequest): AsyncGenerator<ProviderEvent> {
    const body: Record<string, unknown> = {
      model: req.model || this.defaultModel || "default",
      messages: toLlamaCppMessages(req.messages, req.system),
      stream: true,
      // llama.cpp honours this per request; without it the server streams
      // token counts in the final chunk but no usage object.
      stream_options: { include_usage: true },
    };
    if (req.tools.length > 0) {
      body.tools = req.tools.map((tool) => ({
        type: "function",
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        },
      }));
      body.tool_choice = "auto";
    }
    if (typeof req.temperature === "number") body.temperature = req.temperature;
    // OpenAI-shaped APIs call it max_tokens; llama.cpp maps it onto n_predict.
    // numCtx is a load-time flag on llama-server and cannot be changed per
    // request, so it is deliberately not forwarded here.

    const response = await this.fetch("/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify(body),
      signal: req.signal,
    });
    if (!response.body) throw new Error("llama.cpp returned an empty stream");

    const decoder = new TextDecoder();
    let buffer = "";
    let sawToolCall = false;
    let stopReason: string | undefined;
    let inputTokens: number | undefined;
    let outputTokens: number | undefined;
    let sawDone = false;

    // Accumulate streamed tool-call fragments by index. llama.cpp sends the
    // name on one chunk and the JSON arguments across several; nothing may be
    // emitted until the turn ends and every argument string is complete.
    const partials = new Map<number, PartialToolCall>();

    const stream = withIdleDeadline(
      response.body as unknown as AsyncIterable<Uint8Array>,
      STREAM_IDLE_TIMEOUT_MS,
      "llama.cpp",
    );
    for await (const chunk of stream) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const rawLine = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");

        const line = rawLine.trim();
        if (!line || line.startsWith(":")) continue;
        if (!line.startsWith("data:")) continue;

        const payloadText = line.slice("data:".length).trim();
        if (payloadText === "[DONE]") {
          sawDone = true;
          break;
        }

        let payload: {
          choices?: Array<{
            delta?: {
              content?: string | null;
              reasoning_content?: string | null;
              tool_calls?: Array<{
                index?: number;
                id?: string;
                function?: { name?: string; arguments?: string };
              }>;
            };
            finish_reason?: string | null;
          }>;
          usage?: {
            prompt_tokens?: number;
            completion_tokens?: number;
          };
        };
        try {
          payload = JSON.parse(payloadText);
        } catch {
          continue;
        }

        if (payload.usage) {
          if (typeof payload.usage.prompt_tokens === "number") {
            inputTokens = payload.usage.prompt_tokens;
          }
          if (typeof payload.usage.completion_tokens === "number") {
            outputTokens = payload.usage.completion_tokens;
          }
        }

        for (const choice of payload.choices ?? []) {
          const delta = choice.delta;
          if (delta?.reasoning_content) {
            yield { type: "thinking", text: delta.reasoning_content };
          }
          if (delta?.content) {
            yield { type: "text", text: delta.content };
          }
          for (const fragment of delta?.tool_calls ?? []) {
            const index = typeof fragment.index === "number" ? fragment.index : 0;
            const partial = partials.get(index) ?? { arguments: "" };
            if (fragment.id) partial.id = fragment.id;
            if (fragment.function?.name) partial.name = fragment.function.name;
            if (fragment.function?.arguments) {
              partial.arguments += fragment.function.arguments;
            }
            partials.set(index, partial);
          }
          if (choice.finish_reason) stopReason = choice.finish_reason;
        }
      }
      if (sawDone) break;
    }

    // Emit accumulated tool calls now that the turn has ended. llama.cpp only
    // guarantees complete `arguments` once `finish_reason` is tool_calls.
    const indices = [...partials.keys()].sort((a, b) => a - b);
    for (const index of indices) {
      const partial = partials.get(index);
      if (!partial?.name) continue;
      sawToolCall = true;
      const parsed = parseArguments(partial.arguments);
      const call: ToolCall = {
        id: partial.id ?? `call_${randomUUID().slice(0, 8)}`,
        name: partial.name,
        input: parsed.input,
        ...(parsed.error ? { inputError: parsed.error } : {}),
      };
      yield { type: "tool_call", call };
    }

    yield {
      type: "done",
      stopReason: sawToolCall
        ? "tool_use"
        : stopReason === "length"
          ? "max_tokens"
          : "end_turn",
      usage:
        inputTokens !== undefined || outputTokens !== undefined
          ? { inputTokens, outputTokens }
          : undefined,
    };
  }
}
