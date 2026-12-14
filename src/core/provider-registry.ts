import type {
  ChatRequest,
  ModelInfo,
  Provider,
  ProviderEvent,
} from "./types.ts";
import { LlamaCppProvider } from "./llama-cpp.ts";
import { OllamaProvider } from "./ollama.ts";

/**
 * Several backends behind one Provider.
 *
 * The agent core takes exactly one `Provider`. A machine like nzxt runs three at
 * once — a local Ollama daemon, Ollama Cloud, and a llama-server with a big
 * model — and until now the user could only pick one per launch, so the model
 * picker never showed the others.
 *
 * Models are exposed as `<backend>@<model>`, e.g.
 *
 *     local@canna-v17.1:latest
 *     cloud@deepseek-v4.1-flash
 *     cpp@Qwen4-35B-A3B
 *
 * `@` is the separator because model names already contain `/` and `:` (Ollama
 * uses `namespace/name:tag`), so those would be ambiguous. The qualified name
 * is also recorded in a map, so routing never depends on parsing the string.
 */

export type BackendKind = "ollama" | "llamacpp";

export interface BackendConfig {
  /** Short name shown in the model picker. Must be unique. */
  name: string;
  kind: BackendKind;
  /** Base URL of the backend. */
  host: string;
  /** Bearer token, for Ollama Cloud or a llama-server started with --api-key. */
  apiKey?: string;
  /**
   * For `llamacpp`: the model name to send. llama-server serves one model and
   * ignores the field, but older builds reject an empty one.
   */
  model?: string;
  /** Skip this backend without deleting its config. */
  disabled?: boolean;
}

export interface MultiProviderOptions {
  backends: BackendConfig[];
  /** Per-request attempts for transient failures. */
  maxAttempts?: number;
}

/** Where a qualified model name actually goes. */
interface Route {
  backend: string;
  model: string;
  provider: Provider;
}

interface ProviderConfigLike {
  host: string;
  apiKey?: string;
  maxAttempts?: number;
  model?: string;
}

function createProvider(config: BackendConfig, maxAttempts?: number): Provider {
  if (config.kind === "llamacpp") {
    const options: ProviderConfigLike = { host: config.host };
    if (config.apiKey) options.apiKey = config.apiKey;
    if (config.model) options.model = config.model;
    if (typeof maxAttempts === "number") options.maxAttempts = maxAttempts;
    return new LlamaCppProvider(options);
  }
  const options: ProviderConfigLike = { host: config.host };
  if (config.apiKey) options.apiKey = config.apiKey;
  if (typeof maxAttempts === "number") options.maxAttempts = maxAttempts;
  return new OllamaProvider(options);
}

/** `<backend>@<model>` split for display purposes only. */
export function splitQualified(
  qualified: string,
): { backend: string; model: string } | undefined {
  const at = qualified.indexOf("@");
  if (at <= 0 || at === qualified.length - 1) return undefined;
  return {
    backend: qualified.slice(0, at),
    model: qualified.slice(at + 1),
  };
}

export class MultiProvider implements Provider {
  readonly name = "multi";

  private backends: BackendConfig[];
  private providers = new Map<string, Provider>();
  private routes = new Map<string, Route>();
  /** Failures from the last listModels(), so the UI can say what is down. */
  private lastErrors: Array<{ backend: string; message: string }> = [];

  constructor(options: MultiProviderOptions) {
    this.backends = options.backends.filter((backend) => !backend.disabled);
    if (this.backends.length === 0) {
      throw new Error("MultiProvider needs at least one enabled backend.");
    }
    const seen = new Set<string>();
    for (const backend of this.backends) {
      if (seen.has(backend.name)) {
        throw new Error(`Duplicate backend name "${backend.name}".`);
      }
      if (backend.name.includes("@")) {
        throw new Error(`Backend name "${backend.name}" may not contain "@".`);
      }
      seen.add(backend.name);
      this.providers.set(backend.name, createProvider(backend, options.maxAttempts));
    }
  }

  /** What went wrong at the last listModels(), per backend. */
  get errors(): ReadonlyArray<{ backend: string; message: string }> {
    return this.lastErrors;
  }

  get backendNames(): string[] {
    return [...this.providers.keys()];
  }

  /**
   * Ask every backend for its models, in parallel. One backend being down must
   * not hide the others, so failures are collected instead of thrown.
   */
  async listModels(): Promise<ModelInfo[]> {
    const results = await Promise.all(
      [...this.providers.entries()].map(
        async ([backendName, provider]): Promise<{
          backend: string;
          models: ModelInfo[];
          error?: string;
        }> => {
          try {
            const models = await provider.listModels();
            return { backend: backendName, models };
          } catch (error) {
            return {
              backend: backendName,
              models: [],
              error: error instanceof Error ? error.message : String(error),
            };
          }
        },
      ),
    );

    this.lastErrors = [];
    this.routes.clear();
    const out: ModelInfo[] = [];

    for (const result of results) {
      if (result.error) {
        this.lastErrors.push({ backend: result.backend, message: result.error });
        continue;
      }
      const provider = this.providers.get(result.backend);
      if (!provider) continue;

      for (const model of result.models) {
        const qualified = `${result.backend}@${model.name}`;
        this.routes.set(qualified, {
          backend: result.backend,
          model: model.name,
          provider,
        });
        out.push({ ...model, name: qualified });
      }

      // A llama-server exposes its one model under a long GGUF path. Also offer
      // the short backend name so the picker shows something readable.
      if (provider.name === "llamacpp" && result.models.length === 0) {
        const qualified = `${result.backend}@(server default)`;
        this.routes.set(qualified, {
          backend: result.backend,
          model: "",
          provider,
        });
        out.push({ name: qualified });
      }
    }

    return out;
  }

  /** Resolve a qualified name to the backend that should serve it. */
  private resolve(model: string): Route {
    const direct = this.routes.get(model);
    if (direct) return direct;

    // Accept an unqualified name when exactly one backend offers it, so a
    // hand-typed `-m canna-v17.1` still works.
    const matches = [...this.routes.values()].filter(
      (route) => route.model === model,
    );
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
      const names = [...this.routes.entries()]
        .filter(([, route]) => route.model === model)
        .map(([qualified]) => qualified)
        .join(", ");
      throw new Error(
        `Model "${model}" exists on several backends. Pick one of: ${names}`,
      );
    }

    const parsed = splitQualified(model);
    if (parsed) {
      const provider = this.providers.get(parsed.backend);
      if (!provider) {
        throw new Error(
          `Unknown backend "${parsed.backend}". Configured: ${this.backendNames.join(", ")}.`,
        );
      }
      return { backend: parsed.backend, model: parsed.model, provider };
    }

    const known = [...this.routes.keys()].slice(0, 10).join(", ");
    throw new Error(
      `Unknown model "${model}". Call listModels() first, or use <backend>@<model>.` +
        (known ? ` Known: ${known}` : ""),
    );
  }

  /** Context length for a qualified model, from whichever backend owns it. */
  async contextWindow(model: string): Promise<number | undefined> {
    const route = this.resolve(model);
    if (!route.provider.contextWindow) return undefined;
    return route.provider.contextWindow(route.model);
  }

  /** Richer metadata for a qualified model, used for capability notes. */
  async showModel(model: string): Promise<ModelInfo | undefined> {
    const route = this.resolve(model);
    if (route.provider.showModel) {
      return route.provider.showModel(route.model);
    }
    const models = await route.provider.listModels();
    return models.find((entry) => entry.name === route.model);
  }

  get baseUrl(): string {
    return this.backends.map((backend) => `${backend.name}=${backend.host}`).join(" ");
  }

  async *chat(req: ChatRequest): AsyncGenerator<ProviderEvent> {
    const route = this.resolve(req.model);
    yield* route.provider.chat({ ...req, model: route.model });
  }
}
