import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { Agent, type AgentEvent } from "./core/agent.ts";
import {
  agentCatalogPrompt,
  loadAgentDefinitions,
} from "./core/agent-definitions.ts";
import { loadSkills } from "./core/skills.ts";
import { HooksEngine } from "./core/hooks.ts";
import { OllamaProvider } from "./core/ollama.ts";
import {
  PERMISSION_MODES,
  PermissionEngine,
  type AskOutcome,
  type PermissionMode,
} from "./core/permissions.ts";
import { Session } from "./core/session.ts";
import {
  assertDirectory,
  loadProjectInstructions,
} from "./core/project.ts";
import { buildSystemPrompt } from "./core/prompt.ts";
import type { ImageAttachment, Tool } from "./core/types.ts";
import { loadMcpConfig } from "./mcp/config.ts";
import { McpManager } from "./mcp/manager.ts";
import { allTools } from "./tools/index.ts";

/**
 * Read from package.json rather than duplicated here: a stale literal made
 * `--version` disagree with the released artifact, which is exactly what the
 * auto-updater compares.
 */
function readVersion(): string {
  try {
    const here = path.dirname(pathToFileURL(process.argv[1] ?? "").pathname);
    // Works for both dist/acp.mjs (../package.json) and src/acp.ts (../package.json).
    for (const candidate of [
      path.join(here, "..", "package.json"),
      path.join(here, "package.json"),
    ]) {
      const raw = readFileSync(candidate, "utf8");
      const parsed = JSON.parse(raw) as { version?: unknown };
      if (typeof parsed.version === "string") return parsed.version;
    }
  } catch {
    // Fall through to the released default below.
  }
  return "0.3.0";
}

const VERSION = readVersion();
const PROTOCOL_VERSION = 1;

interface AcpOptions {
  model?: string;
  host?: string;
  apiKey?: string;
  cwd: string;
  mode: PermissionMode;
  numCtx?: number;
  think: boolean;
  mcpConfig?: string;
  noMcp: boolean;
  /**
   * A one-shot prompt supplied as a positional argument. Hosts that drive an
   * agent by executing it with a message (`tool --acp "do this"`) use this
   * instead of speaking the ACP JSON-RPC protocol over stdin/stdout.
   */
  prompt?: string;
}

interface AcpSession {
  id: string;
  session: Session;
  agent: Agent;
  permission: PermissionEngine;
  mode: PermissionMode;
  controller?: AbortController;
  pendingPermissions: Set<string>;
  messageId?: string;
  toolCounter: number;
}

type JsonObject = Record<string, unknown>;

/** A one-shot invocation the caller can fix; reported without a stack trace. */
class OneShotUsageError extends Error {}

/** Result of parsing argv: options plus the informational flags that exit early. */
interface ParsedArgs {
  options: AcpOptions;
  /** Set when `--help` or `--version` was asked for; the caller prints and exits. */
  early?: { kind: "help" } | { kind: "version" };
}

export function parseArgs(argv: string[]): ParsedArgs {
  const options: AcpOptions = {
    cwd: process.cwd(),
    mode: "default",
    think: false,
    noMcp: false,
  };
  let early: ParsedArgs["early"];
  const take = (index: number, flag: string): string => {
    const value = argv[index + 1];
    if (!value) throw new Error(`Missing value for ${flag}`);
    return value;
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case "--model":
      case "-m":
        options.model = take(index, arg);
        index += 1;
        break;
      case "--host":
        options.host = take(index, arg);
        index += 1;
        break;
      case "--api-key":
        options.apiKey = take(index, arg);
        index += 1;
        break;
      case "--cwd":
        options.cwd = take(index, arg);
        index += 1;
        break;
      case "--mode": {
        const mode = take(index, arg) as PermissionMode;
        if (!PERMISSION_MODES.includes(mode)) {
          throw new Error(`Unknown mode "${mode}".`);
        }
        options.mode = mode;
        index += 1;
        break;
      }
      case "--num-ctx": {
        const value = Number(take(index, arg));
        if (!Number.isFinite(value) || value <= 0) {
          throw new Error("--num-ctx must be positive.");
        }
        options.numCtx = Math.floor(value);
        index += 1;
        break;
      }
      case "--think":
        options.think = true;
        break;
      case "--mcp-config":
        options.mcpConfig = take(index, arg);
        index += 1;
        break;
      case "--no-mcp":
        options.noMcp = true;
        break;
      case "--help":
        early = { kind: "help" };
        break;
      case "--version":
      case "-v":
        early = { kind: "version" };
        break;
      default: {
        if (arg.startsWith("-")) {
          throw new OneShotUsageError(`Unknown argument "${arg}".`);
        }
        // The first positional argument is the one-shot prompt; anything after
        // it continues the same prompt so an unquoted host command still works.
        options.prompt =
          options.prompt === undefined ? arg : `${options.prompt} ${arg}`;
        break;
      }
    }
  }
  return { options, early };
}

const HELP_TEXT = [
  "usage: ollama-agent-acp [--model m] [--cwd dir] [--mode mode] [--host url] [--no-mcp] [prompt]",
  "  With no prompt, speaks ACP over stdin/stdout.",
  "  With a prompt, runs that one request and exits (exit 0 on success).",
  "",
].join("\n");

class JsonRpcConnection {
  private nextId = 1;
  private pending = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  onRequest?: (id: string | number, method: string, params: JsonObject) => void;
  onNotification?: (method: string, params: JsonObject) => void;

  send(message: JsonObject): void {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  }

  respond(id: string | number, result: unknown): void {
    this.send({ jsonrpc: "2.0", id, result });
  }

  error(id: string | number, code: number, message: string, data?: unknown): void {
    this.send({
      jsonrpc: "2.0",
      id,
      error: { code, message, ...(data === undefined ? {} : { data }) },
    });
  }

  notify(method: string, params: JsonObject): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  request(
    method: string,
    params: JsonObject,
    onId?: (id: string) => void,
  ): Promise<unknown> {
    const id = `agent-${this.nextId}`;
    this.nextId += 1;
    onId?.(id);
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Client request "${method}" timed out.`));
      }, 300_000);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  cancelPending(id: string, result: unknown): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    entry.resolve(result);
  }

  rejectPending(id: string, error: Error): void {
    const entry = this.pending.get(id);
    if (!entry) return;
    this.pending.delete(id);
    clearTimeout(entry.timer);
    entry.reject(error);
  }

  receive(line: string): void {
    if (!line.trim()) return;
    let message: JsonObject;
    try {
      message = JSON.parse(line) as JsonObject;
    } catch {
      return;
    }
    const method = typeof message.method === "string" ? message.method : "";
    if (method && message.id !== undefined && message.id !== null) {
      this.onRequest?.(
        message.id as string | number,
        method,
        (message.params ?? {}) as JsonObject,
      );
      return;
    }
    if (method) {
      this.onNotification?.(method, (message.params ?? {}) as JsonObject);
      return;
    }
    if (message.id !== undefined && message.id !== null) {
      const id = String(message.id);
      const entry = this.pending.get(id);
      if (!entry) return;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      if (message.error) {
        entry.reject(
          new Error(
            typeof (message.error as JsonObject)?.message === "string"
              ? String((message.error as JsonObject).message)
              : "Client request failed.",
          ),
        );
      } else {
        entry.resolve(message.result);
      }
    }
  }

  close(): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error("Connection closed."));
    }
    this.pending.clear();
  }
}

const TOOL_KINDS: Record<string, string> = {
  Read: "read",
  Glob: "search",
  Grep: "search",
  Write: "edit",
  Edit: "edit",
  MultiEdit: "edit",
  Bash: "execute",
  Task: "other",
  Skill: "other",
};

export function toolKind(name: string): string {
  if (TOOL_KINDS[name]) return TOOL_KINDS[name];
  if (name.startsWith("Team")) return "other";
  if (name.startsWith("mcp__") || name.includes("__")) return "other";
  return "other";
}

export function promptText(
  blocks: unknown[],
): { text: string; images: ImageAttachment[] } {
  const parts: string[] = [];
  const images: ImageAttachment[] = [];
  for (const raw of blocks) {
    if (!raw || typeof raw !== "object") continue;
    const block = raw as JsonObject;
    const type = typeof block.type === "string" ? block.type : "";
    if (type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (type === "resource_link") {
      const name = typeof block.name === "string" ? block.name : "resource";
      const uri = typeof block.uri === "string" ? block.uri : "";
      parts.push(`[resource] ${name}${uri ? ` (${uri})` : ""}`);
    } else if (type === "resource") {
      const resource =
        block.resource && typeof block.resource === "object"
          ? (block.resource as JsonObject)
          : block;
      if (typeof resource.text === "string") parts.push(resource.text);
      else {
        const uri = typeof resource.uri === "string" ? resource.uri : "resource";
        parts.push(`[resource] ${uri}`);
      }
    } else if (type === "image") {
      const data = typeof block.data === "string" ? block.data : "";
      const mimeType =
        typeof block.mimeType === "string" ? block.mimeType : "image/png";
      if (data) images.push({ data, mimeType, name: "image" });
    } else if (type === "audio") {
      parts.push("[audio content is not supported]");
    }
  }
  return {
    text: parts.join("\n\n").trim() || (images.length > 0 ? "See the attached image." : ""),
    images,
  };
}

/**
 * Run a single prompt without speaking ACP, for hosts that execute an agent
 * with a message and read its stdout. Progress goes to stderr so stdout stays
 * a clean transcript of the agent's answer.
 *
 * There is no peer to answer `session/request_permission`, so the permission
 * mode decides: `default` and `plan` cannot prompt and are refused up front
 * rather than silently denying every mutation mid-run.
 */
async function runOneShot(params: {
  options: AcpOptions;
  provider: OllamaProvider;
  model: string;
  cwd: string;
  tools: Tool[];
  mcp?: McpManager;
}): Promise<void> {
  const { options, provider, model, cwd } = params;
  const prompt = (options.prompt ?? "").trim();
  if (!prompt) throw new OneShotUsageError("The prompt is empty.");
  if (options.mode === "default" || options.mode === "plan") {
    throw new OneShotUsageError(
      `One-shot mode cannot ask for permission, and --mode ${options.mode} needs to. ` +
        "Re-run with --mode acceptEdits or --mode bypassPermissions.",
    );
  }

  const [instructions, definitions, skills, hooks] = await Promise.all([
    loadProjectInstructions(cwd),
    loadAgentDefinitions(cwd),
    loadSkills(cwd),
    HooksEngine.load(cwd),
  ]);
  const system = buildSystemPrompt({
    cwd,
    toolNames: allTools.map((tool) => tool.name),
    mode: options.mode,
    instructions,
    subagents: [...definitions.keys()],
    extra: [agentCatalogPrompt(definitions)],
  });

  const session = await Session.create({ cwd, model });
  const controller = new AbortController();
  const onSignal = (): void => controller.abort();
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const permission = new PermissionEngine(options.mode, async (request) => {
    process.stderr.write(`[acp] denied ${request.tool}: no peer to ask\n`);
    return "deny";
  });

  const agent = new Agent({
    provider,
    model,
    tools: params.tools,
    permissions: permission,
    session,
    cwd,
    system,
    think: options.think,
    numCtx: options.numCtx,
    agentDefinitions: definitions,
    skills,
    hooks,
    onEvent: (event: AgentEvent) => {
      switch (event.type) {
        case "text":
          process.stdout.write(event.text);
          break;
        case "tool_start":
          process.stderr.write(`[acp] ${event.name}\n`);
          break;
        case "tool_end":
          process.stderr.write(
            `[acp] ${event.name} ${event.isError ? "failed" : "ok"}\n`,
          );
          break;
        case "error":
          process.stderr.write(`[acp] error: ${event.message}\n`);
          break;
        default:
          break;
      }
    },
  });
  agent.signal = controller.signal;

  try {
    await agent.run(prompt);
    if (!controller.signal.aborted) process.stdout.write("\n");
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await agent.close();
    // MCP child processes and their stdio pipes keep the loop alive; this mode
    // owns the process, so close them and exit rather than lingering forever.
    await params.mcp?.close().catch(() => {});
    await new Promise<void>((resolve) => process.stdout.write("", () => resolve()));
  }
}

async function main(): Promise<void> {
  const { options, early } = parseArgs(process.argv.slice(2));
  if (early?.kind === "help") {
    process.stderr.write(HELP_TEXT);
    return;
  }
  if (early?.kind === "version") {
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  const cwd = await assertDirectory(options.cwd);
  const provider = new OllamaProvider({
    host: options.host ?? process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434",
    apiKey: options.apiKey ?? process.env.OLLAMA_API_KEY,
  });
  let model = options.model?.trim() ?? "";
  if (!model) {
    const models = await provider.listModels();
    model = models[0]?.name ?? "";
  }
  if (!model) throw new Error("No Ollama model is available.");

  let mcp: McpManager | undefined;
  if (!options.noMcp) {
    try {
      const config = await loadMcpConfig(options.mcpConfig, cwd);
      if (Object.keys(config.servers).length > 0) {
        mcp = await McpManager.start(config.servers, {
          onLog: (line) => process.stderr.write(`[acp] ${line}\n`),
        });
      }
    } catch (error) {
      process.stderr.write(
        `[acp] MCP config: ${error instanceof Error ? error.message : error}\n`,
      );
    }
  }

  const tools = [...allTools, ...(mcp?.tools ?? [])];
  const sessions = new Map<string, AcpSession>();
  const connection = new JsonRpcConnection();

  const sendUpdate = (session: AcpSession, update: JsonObject): void => {
    connection.notify("session/update", { sessionId: session.id, update });
  };

  const cancelSession = (session: AcpSession): void => {
    session.controller?.abort();
    for (const id of session.pendingPermissions) {
      connection.cancelPending(id, { outcome: "cancelled" });
    }
    session.pendingPermissions.clear();
  };

  const askPermission = async (
    session: AcpSession,
    request: {
      tool: string;
      input: Record<string, unknown>;
      summary: string;
    },
  ): Promise<AskOutcome> => {
    const optionIds = [
      ["allow_once", "Allow once", "allow_once"],
      ["allow_always", "Always allow", "allow_always"],
      ["reject_once", "Reject", "reject_once"],
      ["reject_always", "Always reject", "reject_always"],
    ] as const;
    let requestId = "";
    const promise = connection.request(
      "session/request_permission",
      {
        sessionId: session.id,
        toolCall: {
          toolCallId: `perm-${randomUUID().slice(0, 8)}`,
          title: `${request.tool}${request.summary ? `: ${request.summary}` : ""}`,
          kind: toolKind(request.tool),
          status: "pending",
          rawInput: request.input,
        },
        options: optionIds.map(([optionId, name, kind]) => ({
          optionId,
          name,
          kind,
        })),
      },
      (id) => {
        requestId = id;
        session.pendingPermissions.add(id);
      },
    );
    try {
      const result = (await promise) as JsonObject;
      if (result.outcome !== "selected") return "deny";
      const optionId = typeof result.optionId === "string" ? result.optionId : "";
      if (optionId === "allow_always") return "always";
      if (optionId === "allow_once") return "allow";
      return "deny";
    } catch {
      return "deny";
    } finally {
      session.pendingPermissions.delete(requestId);
    }
  };

  const createSession = async (params: JsonObject): Promise<AcpSession> => {
    const requestedCwd =
      typeof params.cwd === "string" ? params.cwd : "";
    if (!requestedCwd || !path.isAbsolute(requestedCwd)) {
      throw new Error("session/new requires an absolute cwd.");
    }
    const sessionCwd = await assertDirectory(requestedCwd);
    const [instructions, sessionDefinitions, sessionSkills, sessionHooks] =
      await Promise.all([
        loadProjectInstructions(sessionCwd),
        loadAgentDefinitions(sessionCwd),
        loadSkills(sessionCwd),
        HooksEngine.load(sessionCwd),
      ]);
    const system = buildSystemPrompt({
      cwd: sessionCwd,
      toolNames: allTools.map((tool) => tool.name),
      mode: options.mode,
      instructions,
      subagents: [...sessionDefinitions.keys()],
      extra: [agentCatalogPrompt(sessionDefinitions)],
    });
    const session = await Session.create({ cwd: sessionCwd, model });
    const acpSession: AcpSession = {
      id: session.id,
      session,
      agent: undefined as unknown as Agent,
      permission: undefined as unknown as PermissionEngine,
      mode: options.mode,
      pendingPermissions: new Set(),
      toolCounter: 0,
    };
    acpSession.permission = new PermissionEngine(acpSession.mode, (request) =>
      askPermission(acpSession, request),
    );
    acpSession.agent = new Agent({
      provider,
      model,
      tools,
      permissions: acpSession.permission,
      session,
      cwd: sessionCwd,
      system,
      think: options.think,
      numCtx: options.numCtx,
      agentDefinitions: sessionDefinitions,
      skills: sessionSkills,
      hooks: sessionHooks,
      onEvent: (event: AgentEvent) => {
        switch (event.type) {
          case "text": {
            if (!acpSession.messageId) acpSession.messageId = `msg-${randomUUID()}`;
            sendUpdate(acpSession, {
              sessionUpdate: "agent_message_chunk",
              messageId: acpSession.messageId,
              content: { type: "text", text: event.text },
            });
            break;
          }
          case "thinking": {
            if (!acpSession.messageId) acpSession.messageId = `msg-${randomUUID()}`;
            sendUpdate(acpSession, {
              sessionUpdate: "agent_thought_chunk",
              messageId: acpSession.messageId,
              content: { type: "text", text: event.text },
            });
            break;
          }
          case "tool_start": {
            acpSession.messageId = undefined;
            acpSession.toolCounter += 1;
            const toolCallId =
              event.id ?? `tool-${acpSession.toolCounter}-${randomUUID().slice(0, 4)}`;
            sendUpdate(acpSession, {
              sessionUpdate: "tool_call",
              toolCallId,
              title: `${event.name}${event.summary ? `: ${event.summary}` : ""}`,
              kind: toolKind(event.name),
              status: "in_progress",
              rawInput: event.input,
            });
            break;
          }
          case "tool_end": {
            sendUpdate(acpSession, {
              sessionUpdate: "tool_call_update",
              toolCallId:
                event.id ??
                `tool-${acpSession.toolCounter}-${randomUUID().slice(0, 4)}`,
              status: event.isError ? "failed" : "completed",
              content: [
                {
                  type: "content",
                  content: {
                    type: "text",
                    text: event.content.slice(0, 8_000),
                  },
                },
              ],
            });
            break;
          }
          case "error": {
            acpSession.messageId = `msg-${randomUUID()}`;
            sendUpdate(acpSession, {
              sessionUpdate: "agent_message_chunk",
              messageId: acpSession.messageId,
              content: { type: "text", text: `\n[error] ${event.message}` },
            });
            break;
          }
          default:
            break;
        }
      },
    });
    sessions.set(acpSession.id, acpSession);
    return acpSession;
  };

  connection.onNotification = (method, params) => {
    if (method === "session/cancel") {
      const id = typeof params.sessionId === "string" ? params.sessionId : "";
      const session = sessions.get(id);
      if (session) cancelSession(session);
      return;
    }
    if (method === "$/cancel_request") {
      const id = params.requestId;
      if (typeof id === "string" || typeof id === "number") {
        connection.cancelPending(String(id), { outcome: "cancelled" });
      }
    }
  };

  connection.onRequest = (id, method, params) => {
    void (async () => {
      try {
        switch (method) {
          case "initialize": {
            const requested =
              typeof params.protocolVersion === "number"
                ? params.protocolVersion
                : PROTOCOL_VERSION;
            connection.respond(id, {
              protocolVersion:
                requested === PROTOCOL_VERSION ? requested : PROTOCOL_VERSION,
              agentCapabilities: {
                loadSession: false,
                promptCapabilities: {
                  image: true,
                  audio: false,
                  embeddedContext: true,
                },
                mcpCapabilities: { http: false, sse: false },
                sessionCapabilities: { close: true },
              },
              authMethods: [],
              agentInfo: {
                name: "ollama-agent",
                title: "Ollama Agent",
                version: VERSION,
              },
            });
            return;
          }
          case "authenticate":
          case "logout": {
            connection.respond(id, {});
            return;
          }
          case "session/new": {
            const session = await createSession(params);
            const modes = PERMISSION_MODES.map((mode) => ({
              id: mode,
              name: mode,
              description:
                mode === "default"
                  ? "Ask before mutating tools"
                  : mode === "acceptEdits"
                    ? "Allow file edits; ask for commands"
                    : mode === "plan"
                      ? "Read-only planning"
                      : "Allow every tool",
            }));
            connection.respond(id, {
              sessionId: session.id,
              modes: {
                currentModeId: session.mode,
                availableModes: modes,
              },
            });
            return;
          }
          case "session/prompt": {
            const sessionId =
              typeof params.sessionId === "string" ? params.sessionId : "";
            const session = sessions.get(sessionId);
            if (!session) throw new Error(`Unknown session "${sessionId}".`);
            if (session.controller) {
              throw new Error("A prompt is already running for this session.");
            }
            if (!Array.isArray(params.prompt)) {
              throw new Error("session/prompt requires a prompt array.");
            }
            const prompt = promptText(params.prompt);
            if (!prompt.text && prompt.images.length === 0) {
              throw new Error("The prompt is empty.");
            }
            const controller = new AbortController();
            session.controller = controller;
            session.agent.signal = controller.signal;
            try {
              await session.agent.run(
                prompt.text,
                prompt.images.length > 0 ? prompt.images : undefined,
              );
              connection.respond(id, {
                stopReason: controller.signal.aborted ? "cancelled" : "end_turn",
              });
            } catch (error) {
              if (controller.signal.aborted) {
                connection.respond(id, { stopReason: "cancelled" });
              } else {
                connection.error(
                  id,
                  -32603,
                  error instanceof Error ? error.message : String(error),
                );
              }
            } finally {
              session.controller = undefined;
              session.agent.signal = undefined;
              session.messageId = undefined;
            }
            return;
          }
          case "session/set_mode": {
            const sessionId =
              typeof params.sessionId === "string" ? params.sessionId : "";
            const session = sessions.get(sessionId);
            if (!session) throw new Error(`Unknown session "${sessionId}".`);
            const modeId =
              typeof params.modeId === "string" ? params.modeId : "";
            if (!PERMISSION_MODES.includes(modeId as PermissionMode)) {
              throw new Error(`Unknown mode "${modeId}".`);
            }
            session.mode = modeId as PermissionMode;
            session.permission.setMode(session.mode);
            sendUpdate(session, {
              sessionUpdate: "current_mode_update",
              currentModeId: session.mode,
            });
            connection.respond(id, {});
            return;
          }
          case "session/close": {
            const sessionId =
              typeof params.sessionId === "string" ? params.sessionId : "";
            const session = sessions.get(sessionId);
            if (!session) throw new Error(`Unknown session "${sessionId}".`);
            cancelSession(session);
            await session.agent.close();
            sessions.delete(sessionId);
            connection.respond(id, {});
            return;
          }
          default:
            connection.error(id, -32601, `Method not found: ${method}`);
        }
      } catch (error) {
        connection.error(
          id,
          -32603,
          error instanceof Error ? error.message : String(error),
        );
      }
    })();
  };

  process.stderr.write(
    `[acp] ollama-agent ${VERSION} · ${model} · ${cwd}\n`,
  );

  if (options.prompt !== undefined) {
    await runOneShot({ options, provider, model, cwd, tools, mcp });
    // Exit explicitly: a host that execs us reads stdout to EOF, and any
    // lingering handle (MCP pipes, timers in the agent) must not hold it open.
    process.exitCode = 0;
    return;
  }

  const reader = createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });
  reader.on("line", (line) => connection.receive(line));
  reader.on("close", () => {
    for (const session of sessions.values()) {
      cancelSession(session);
    }
    connection.close();
    void mcp?.close();
    process.exit(0);
  });
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    // A host reading our stderr wants the reason, not a stack. Keep the stack
    // for unexpected faults so real bugs stay diagnosable.
    const isExpected = error instanceof OneShotUsageError;
    process.stderr.write(
      isExpected ? `[acp] ${message}\n` : `[acp] ${error instanceof Error ? error.stack ?? message : message}\n`,
    );
    process.exit(isExpected ? 2 : 1);
  });
}
