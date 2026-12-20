import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { PERMISSION_MODES, type PermissionMode } from "./permissions.ts";
import { agentHome } from "./session.ts";
import {
  validateCustomTheme,
  type CustomTheme,
} from "./theme.ts";

export type ThemeSetting = "system" | "light" | "dark" | "custom";

export interface AppSettings {
  theme: ThemeSetting;
  /** Imported tweakcn theme with mapped light/dark tokens. */
  customTheme?: CustomTheme;
  /** Default model for new sessions and app startup. */
  model?: string;
  /** Default permission mode. */
  mode: PermissionMode;
  showThinking: boolean;
}

export interface SettingsPatch {
  theme?: ThemeSetting;
  customTheme?: CustomTheme | null;
  model?: string;
  mode?: PermissionMode;
  showThinking?: boolean;
}

const DEFAULTS: AppSettings = {
  theme: "system",
  mode: "default",
  showThinking: true,
};

export function settingsPath(): string {
  return path.join(agentHome(), "settings.json");
}

function validTheme(value: unknown): value is ThemeSetting {
  return (
    value === "system" ||
    value === "light" ||
    value === "dark" ||
    value === "custom"
  );
}

export async function loadSettings(): Promise<AppSettings> {
  try {
    const raw = JSON.parse(await readFile(settingsPath(), "utf8")) as Record<
      string,
      unknown
    >;
    const customTheme = validateCustomTheme(raw.customTheme);
    const storedTheme = validTheme(raw.theme) ? raw.theme : DEFAULTS.theme;
    const theme =
      storedTheme === "custom" && !customTheme ? "system" : storedTheme;
    return {
      theme,
      ...(customTheme ? { customTheme } : {}),
      model:
        typeof raw.model === "string" && raw.model.trim()
          ? raw.model.trim()
          : undefined,
      mode:
        typeof raw.mode === "string" &&
        PERMISSION_MODES.includes(raw.mode as PermissionMode)
          ? (raw.mode as PermissionMode)
          : DEFAULTS.mode,
      showThinking: raw.showThinking !== false,
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export async function updateSettings(
  patch: SettingsPatch,
): Promise<AppSettings> {
  const current = await loadSettings();
  const customTheme =
    patch.customTheme === null
      ? undefined
      : patch.customTheme !== undefined
        ? (validateCustomTheme(patch.customTheme) ?? current.customTheme)
        : current.customTheme;
  let theme = validTheme(patch.theme) ? patch.theme : current.theme;
  if (theme === "custom" && !customTheme) theme = "system";
  const next: AppSettings = {
    theme,
    ...(customTheme ? { customTheme } : {}),
    model:
      typeof patch.model === "string"
        ? patch.model.trim() || undefined
        : current.model,
    mode:
      typeof patch.mode === "string" &&
      PERMISSION_MODES.includes(patch.mode as PermissionMode)
        ? (patch.mode as PermissionMode)
        : current.mode,
    showThinking:
      patch.showThinking === undefined
        ? current.showThinking
        : Boolean(patch.showThinking),
  };
  await mkdir(path.dirname(settingsPath()), { recursive: true });
  await writeFile(settingsPath(), JSON.stringify(next, null, 2), "utf8");
  return next;
}


/**
 * One backend the agent should expose to the model picker.
 *
 * Several may be active at once: a machine can run a local Ollama daemon,
 * Ollama Cloud, and a llama-server with a large model simultaneously.
 */
export interface BackendSettings {
  /** Short label used to qualify model names, e.g. "local", "cloud", "cpp". */
  name: string;
  /** "ollama" (local daemon or https://ollama.com) or "llamacpp" (llama-server). */
  kind: "ollama" | "llamacpp";
  /** Base URL. */
  host: string;
  /** Bearer token; for Ollama Cloud or a llama-server started with --api-key. */
  apiKey?: string;
  /**
   * Path to a 0600 file containing the bearer token.
   *
   * Preferred over `apiKey`: the backend list lives in an environment variable, and an
   * environment variable is inherited by every process a tool spawns, so an inline key is
   * readable from /proc by anything running as the same user. A path is not a secret.
   */
  apiKeyFile?: string;
  /** Model to send for llamacpp; llama-server ignores it but older builds reject "". */
  model?: string;
  /** Keep the entry but stop probing it. */
  disabled?: boolean;
}

/** Backends from the environment, so a machine can be configured without a file. */
export function backendsFromEnv(env: NodeJS.ProcessEnv = process.env): BackendSettings[] {
  const raw = env.OLLAMA_AGENT_BACKENDS;
  if (!raw || raw.trim() === "") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const accepted = parsed.filter((entry): entry is BackendSettings => {
      if (!entry || typeof entry !== "object") return false;
      const item = entry as Record<string, unknown>;
      return (
        typeof item.name === "string" &&
        (item.kind === "ollama" || item.kind === "llamacpp") &&
        typeof item.host === "string"
      );
    });
    // Resolve apiKeyFile now, so the key exists only in this process's memory and never in
    // a child's environment.
    return accepted.map((backend) => {
      if (backend.apiKey || !backend.apiKeyFile) return backend;
      try {
        const key = readFileSync(backend.apiKeyFile, "utf8").trim();
        return key ? { ...backend, apiKey: key } : backend;
      } catch {
        // A missing or unreadable key file must not drop the whole backend: the model
        // list is still useful, and the failure shows up as a 401 when that backend is
        // actually used.
        return backend;
      }
    });
  } catch {
    return [];
  }
}
