import { randomUUID } from "node:crypto";
import type {
  ChatRequest,
  Message,
  ModelInfo,
  Provider,
  ProviderEvent,
  ToolCall,
} from "./types.ts";

export interface OllamaConfig {
  /** Base URL, e.g. http://127.0.0.1:11434 or https://ollama.com */
  host: string;
  /** Bearer token for Ollama Cloud. Omit for a local daemon. */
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

/** An error that carries enough context to decide whether to retry it. */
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

/** Parse a Retry-After header into milliseconds, when it is a delta-seconds value. */
function retryAfterFrom(headers: Headers): number | undefined {
  const raw = headers.get("retry-after");
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 10_000);
  const date = Date.parse(raw);
  if (Number.isFinite(date)) {
    return Math.min(Math.max(date - Date.now(), 0), 10_000);
  }
  return undefined;
}

/** Abortable sleep, so a cancelled turn does not wait out a backoff. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("This operation was aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new Error("This operation was aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function describeNetworkError(error: unknown): string {
  const reason = error instanceof Error ? error.message : String(error);
  return `Could not reach Ollama (${reason}).`;
}

/**
 * Preserve the actionable "is it running?" hint from the original error, but
 * never re-wrap a message that already carries it.
 */
function wrapNetworkError(error: unknown, host: string, _path: string): Error {
  const base = error instanceof Error ? error.message : String(error);
  if (base.startsWith("Ollama ")) return error as Error;
  const trimmed = base.replace(/^Could not reach Ollama \(/, "").replace(/\)\.$/, "");
  return new Error(
    `Could not reach Ollama at ${host} (${trimmed}). Is it running? Try: ollama serve`,
  );
}


type OllamaMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  images?: string[];
  tool_name?: string;
  tool_calls?: Array<{ function: { name: string; arguments: unknown } }>;
};

/** Normalize the many shapes a host may be configured with. */
export function normalizeHost(raw: string): string {
  let host = raw.trim();
  if (!host) return "http://127.0.0.1:11434";
  if (!/^https?:\/\//i.test(host)) host = `http://${host}`;
  return host.replace(/\/+$/, "");
}

/**
 * Convert the internal Anthropic-shaped conversation into Ollama chat messages.
 * Exported for tests: this mapping is the part most likely to drift between
 * Ollama versions.
 */
export function toOllamaMessages(
  messages: Message[],
  system?: string,
): OllamaMessage[] {
  const out: OllamaMessage[] = [];
  if (system && system.trim()) out.push({ role: "system", content: system });

  for (const message of messages) {
    if (message.role === "user") {
      const toolResults = message.content.filter((b) => b.type === "tool_result");
      if (toolResults.length > 0) {
        const toolImages: Array<{ data: string; name?: string; tool?: string }> = [];
        for (const block of toolResults) {
          if (block.type !== "tool_result") continue;
          out.push({
            role: "tool",
            content: block.content,
            ...(block.name ? { tool_name: block.name } : {}),
          });
          for (const image of block.images ?? []) {
            toolImages.push({ data: image.data, name: image.name, tool: block.name });
          }
        }
        // Ollama attaches images to user messages, not tool messages. Append a
        // user turn so the model can see images returned by a tool.
        if (toolImages.length > 0) {
          const label = toolImages
            .map((image, index) => `${image.name ?? `image ${index + 1}`}${image.tool ? ` (from ${image.tool})` : ""}`)
            .join(", ");
          out.push({
            role: "user",
            content: `Images returned by tool results: ${label}`,
            images: toolImages.map((image) => image.data),
          });
        }
        continue;
      }
      const userText = message.content
        .filter((b) => b.type === "text")
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("\n");
      const fileText = message.content
        .map((block) =>
          block.type === "file"
            ? `--- Attached file: ${block.name} (${block.mimeType}) ---\n${block.content}\n--- End of ${block.name} ---`
            : "",
        )
        .filter(Boolean)
        .join("\n\n");
      const text = [userText, fileText].filter(Boolean).join("\n\n");
      const images = message.content
        .filter((b) => b.type === "image")
        .map((b) => (b.type === "image" ? b.data : ""));
      out.push({
        role: "user",
        content: text,
        ...(images.length > 0 ? { images } : {}),
      });
      continue;
    }

    if (message.role === "assistant") {
      const text = message.content
        .filter((b) => b.type === "text")
        .map((b) => (b.type === "text" ? b.text : ""))
        .join("");
      const calls = message.content.filter((b) => b.type === "tool_use");
      const entry: OllamaMessage = { role: "assistant", content: text };
      if (calls.length > 0) {
        entry.tool_calls = calls.map((block) => {
          if (block.type !== "tool_use") throw new Error("unreachable");
          return { function: { name: block.name, arguments: block.input } };
        });
      }
      // Thinking blocks are intentionally dropped: Ollama does not accept them
      // back as input, and replayed reasoning would only waste context.
      out.push(entry);
      continue;
    }
  }
  return out;
}

const MAX_ARGUMENT_PREVIEW = 500;

/** Abort a stream that goes this long without a chunk. */
const STREAM_IDLE_TIMEOUT_MS = 180_000;

/**
 * Turn a model's argument payload into a tool input object.
 *
 * Ollama usually sends an object, but weak local models often emit malformed
 * or truncated JSON. Returning `{}` here used to surface as a confusing
 * "missing required parameter" from deep inside a tool; now the failure is
 * described so the agent can hand it back to the model to correct.
 */
function parseArguments(
  raw: unknown,
): { input: Record<string, unknown>; error?: string } {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return { input: raw as Record<string, unknown> };
  }
  if (raw === undefined || raw === null) {
    return { input: {} };
  }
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
        error:
          `Arguments were not valid JSON (${reason}). ` +
          `Received: ${preview(trimmed)}`,
      };
    }
  }
  return {
    input: {},
    error: `Arguments must be a JSON object; got ${typeof raw}.`,
  };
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

/** Extract the maximum context length from an Ollama /api/show payload. */
export function contextWindowFromShow(body: {
  model_info?: Record<string, unknown>;
  context_length?: unknown;
}): number | undefined {
  const lengths = Object.entries(body.model_info ?? {})
    .filter(
      ([key, value]) =>
        (key === "context_length" || key.endsWith(".context_length")) &&
        typeof value === "number" &&
        Number.isFinite(value) &&
        value > 0,
    )
    .map(([, value]) => value as number);
  if (typeof body.context_length === "number" && body.context_length > 0) {
    lengths.push(body.context_length);
  }
  if (lengths.length === 0) return undefined;
  return Math.floor(Math.max(...lengths));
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

export class OllamaProvider implements Provider {
  readonly name = "ollama";
  private host: string;
  private apiKey?: string;
  private headers: Record<string, string>;
  private contextCache = new Map<string, number | undefined>();
  private maxAttempts: number;
  private retryBaseMs: number;
  private retryMaxDelayMs: number;

  constructor(config: OllamaConfig) {
    this.host = normalizeHost(config.host);
    this.apiKey = config.apiKey;
    this.headers = config.headers ?? {};
    this.maxAttempts = Math.max(1, config.maxAttempts ?? 4);
    this.retryBaseMs = Math.max(0, config.retryBaseMs ?? 250);
    this.retryMaxDelayMs = Math.max(0, config.retryMaxDelayMs ?? 4_000);
  }

  get baseUrl(): string {
    return this.host;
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
    const response = await this.fetch("/api/tags", { method: "GET" });
    const body = (await response.json()) as {
      models?: Array<{
        name: string;
        size?: number;
        details?: {
          parameter_size?: string;
          quantization_level?: string;
        };
      }>;
    };
    return (body.models ?? []).map((model) => ({
      name: model.name,
      size: model.size,
      parameterSize: model.details?.parameter_size,
      quantization: model.details?.quantization_level,
    }));
  }

  async showModel(model: string): Promise<ModelInfo | undefined> {
    const response = await this.fetch("/api/show", {
      method: "POST",
      body: JSON.stringify({ model }),
    });
    const body = (await response.json()) as {
      capabilities?: string[];
      details?: { parameter_size?: string; quantization_level?: string };
      model_info?: Record<string, unknown>;
      context_length?: unknown;
    };
    const contextWindow = contextWindowFromShow(body);
    return {
      name: model,
      capabilities: body.capabilities ?? [],
      parameterSize: body.details?.parameter_size,
      quantization: body.details?.quantization_level,
      contextWindow,
    };
  }

  async contextWindow(model: string): Promise<number | undefined> {
    if (this.contextCache.has(model)) return this.contextCache.get(model);
    const info = await this.showModel(model);
    const value = info?.contextWindow;
    this.contextCache.set(model, value);
    return value;
  }

  /** Backoff for attempt `n` (1-based): exponential, jittered, capped. */
  private backoffMs(attempt: number, retryAfterMs?: number): number {
    if (typeof retryAfterMs === "number") {
      return Math.min(retryAfterMs, this.retryMaxDelayMs);
    }
    const exponential = this.retryBaseMs * 2 ** (attempt - 1);
    const capped = Math.min(exponential, this.retryMaxDelayMs);
    // Full jitter: spreads retries when several agents hit the same daemon.
    return Math.round(capped * (0.5 + Math.random() * 0.5));
  }

  /**
   * Send one request, retrying only failures that are safe to repeat: the
   * connection never (or not usefully) produced a body. Auth and payload
   * errors are terminal, and request abort is never retried.
   */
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
          throw wrapNetworkError(error, this.host, path);
        }
        lastError = wrapNetworkError(error, this.host, path);
        const retryAfter =
          error instanceof RetryableError ? error.retryAfterMs : undefined;
        await sleep(this.backoffMs(attempt, retryAfter), signal);
      }
    }
    throw lastError ?? new Error(`Ollama ${path} could not be reached.`);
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
      // An unrecognised transport failure is still worth one more try; a
      // dead socket usually reads the same as an unknown code.
      const reach = new Error(describeNetworkError(error));
      reach.name = "ReachError";
      throw reach;
    }
    if (!response.ok) {
      const text = (await response.text()).slice(0, 800);
      const message = `Ollama ${path} returned ${response.status} ${response.statusText}: ${text}`;
      if (RETRYABLE_STATUS.has(response.status)) {
        throw new RetryableError(message, retryAfterFrom(response.headers));
      }
      throw new Error(message);
    }
    return response;
  }

  /** The request body for a chat turn, shared by streaming and retry logic. */

  async *chat(req: ChatRequest): AsyncGenerator<ProviderEvent> {
    const body: Record<string, unknown> = {
      model: req.model,
      messages: toOllamaMessages(req.messages, req.system),
      stream: true,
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
    }
    const options: Record<string, unknown> = {};
    if (typeof req.temperature === "number") options.temperature = req.temperature;
    if (typeof req.numCtx === "number") options.num_ctx = req.numCtx;
    if (Object.keys(options).length > 0) body.options = options;
    if (req.think) body.think = true;

    const response = await this.fetch("/api/chat", {
      method: "POST",
      body: JSON.stringify(body),
      signal: req.signal,
    });
    if (!response.body) throw new Error("Ollama returned an empty stream");

    const decoder = new TextDecoder();
    let buffer = "";
    let sawToolCall = false;

    const stream = withIdleDeadline(
      response.body as unknown as AsyncIterable<Uint8Array>,
      STREAM_IDLE_TIMEOUT_MS,
      "Ollama",
    );
    for await (const chunk of stream) {
      buffer += decoder.decode(chunk, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (!line) continue;

        let payload: {
          message?: {
            content?: string;
            thinking?: string;
            tool_calls?: Array<{
              function?: { name?: string; arguments?: unknown };
            }>;
          };
          done?: boolean;
          done_reason?: string;
          prompt_eval_count?: number;
          eval_count?: number;
        };
        try {
          payload = JSON.parse(line);
        } catch {
          continue;
        }

        const message = payload.message;
        if (message?.thinking) {
          yield { type: "thinking", text: message.thinking };
        }
        if (message?.content) {
          yield { type: "text", text: message.content };
        }
        for (const raw of message?.tool_calls ?? []) {
          const name = raw.function?.name;
          if (!name) continue;
          sawToolCall = true;
          const parsed = parseArguments(raw.function?.arguments);
          const call: ToolCall = {
            id: `call_${randomUUID().slice(0, 8)}`,
            name,
            input: parsed.input,
            ...(parsed.error ? { inputError: parsed.error } : {}),
          };
          yield { type: "tool_call", call };
        }

        if (payload.done) {
          yield {
            type: "done",
            stopReason: sawToolCall
              ? "tool_use"
              : payload.done_reason === "length"
                ? "max_tokens"
                : "end_turn",
            usage: {
              inputTokens: payload.prompt_eval_count,
              outputTokens: payload.eval_count,
            },
          };
          return;
        }
      }
    }
  }
}
