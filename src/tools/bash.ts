import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { TOOL_MARKER_ENV, sweepMarkedProcesses } from "./process-sweep.ts";
import type { Tool, ToolResult } from "../core/types.ts";
import { optionalNumber, optionalString, requireString, truncate } from "./shared.ts";

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_CAPTURE = 1_000_000;

/**
 * Does this command deliberately detach work the harness cannot follow?
 *
 * `nohup`, `setsid`, `disown`, and a trailing `&` all hand a job to the init system. The
 * command then returns immediately and the tool reports success, while the real work
 * carries on unobserved - which is precisely how sixteen leaked worker pools accumulated
 * on 2026-12-20. Detecting it at the call site is the only reliable moment: afterwards
 * nothing distinguishes the leak from normal background activity.
 */
export function detectDetachment(command: string): string[] {
  const reasons: string[] = [];
  // Strip heredoc bodies FIRST. Order matters: stripping quotes first turns `<<'EOF'`
  // into `<<''`, which destroys the delimiter and leaves the body intact - the exact
  // mistake that made the first version of this check miss heredocs entirely.
  let code = command.replace(
    // A terminator may be followed by end-of-line, end-of-string, or a command separator
    // (`EOF; echo ok` and `EOF && x` are both valid). Requiring a newline missed those and
    // left the body in place, so its contents were scanned as shell code.
    /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?[\s\S]*?(?:^|\n)\1[ \t]*(?=[\n;]|&&|\|\||$)/m,
    "<<HEREDOC",
  );
  // Then strip quoted strings, so `echo "nohup"` and `grep 'setsid'` do not trip it.
  code = code
    .replace(/'(?:[^'\\]|\\.)*'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""');

  if (/\bsetsid\b/.test(code)) reasons.push("setsid (starts a new session)");
  if (/\bnohup\b/.test(code)) reasons.push("nohup (ignores SIGHUP)");
  if (/\bdisown\b/.test(code)) reasons.push("disown (removes it from job control)");
  // A trailing `&`, or `&` before a separator, backgrounds the preceding command.
  // A single `&` backgrounds a command; `&&` is just an AND-list and must not match.
  // `& wait`, `& echo done` and a bare trailing `&` all background something, so the
  // pattern anchors on the operator rather than on end-of-line.
  // Exclude the redirect forms: `2>&1`, `&>file`, `>&file` all contain `&` but start no
  // background job.
  if (/(?<!&)&(?![&>])(?!\s*>)/.test(code) && !/\d?>\s*&\s*\d/.test(code)) {
    reasons.push("trailing & (background job)");
  }
  return reasons;
}

interface ProcessOutput {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /**
   * Set when the deadline expired and we stopped waiting without a `close` event.
   * That means a descendant survived the kill, and whatever it still holds is outside
   * this tool's control.
   */
  abandoned: boolean;
  /**
   * Names of descendants that had left the process group and were killed by the sweep.
   * Non-empty means `kill(-pgid)` alone would have leaked them.
   */
  escaped: string[];
  /** The per-spawn marker, so the caller can reap detached work after a clean exit. */
  markerId: string;
}

/** How long to wait for `close` after killing the process group, before giving up. */
const KILL_GRACE_MS = 5_000;

function runCommand(
  command: string,
  cwd: string,
  timeoutMs: number,
): Promise<ProcessOutput> {
  return new Promise((resolve, reject) => {
    let timedOut = false;
    let settled = false;

    // `detached: true` puts the child in its own process group so a single
    // kill(-pid) reaches every descendant. Without it, Node's `killSignal` kills only
    // the direct bash, and a grandchild such as `ssh` survives holding the stdout pipe -
    // which means `close` never fires and the tool waits forever. That is exactly what
    // froze the session on 2026-12-19 for nearly two hours.
    // Mark every descendant with a unique id. A group kill cannot reach a process that
    // moved to another group - one did exactly that on 2026-12-19 and burned a core for
    // 91 minutes - so the marker plus a /proc sweep is the reliable way to find it.
    const markerId = randomUUID();
    const child = spawn("/bin/bash", ["-lc", command], {
      cwd,
      env: { ...process.env, [TOOL_MARKER_ENV]: markerId },
      detached: true,
    });

    /**
     * Kill the whole group, then fall back to the pid alone. Negative pid means
     * "process group", which is the only form that reaches grandchildren.
     */
    const terminate = (signal: NodeJS.Signals): void => {
      const pid = child.pid;
      if (pid === undefined) return;
      try {
        process.kill(-pid, signal);
      } catch {
        // Group already gone or never created; try the leader on its own.
        try {
          child.kill(signal);
        } catch {
          /* nothing left to kill */
        }
      }
    };

    let stdout = "";
    let stderr = "";
    let graceTimer: NodeJS.Timeout | undefined;

    const settle = (code: number | null, signal: NodeJS.Signals | null, abandoned: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (graceTimer) clearTimeout(graceTimer);
      resolve({ code, signal, stdout, stderr, timedOut, abandoned, escaped, markerId });
    };

    let escaped: string[] = [];

    const deadline = setTimeout(() => {
      timedOut = true;
      terminate("SIGKILL");
      // Anything that left the process group survives the kill above. Sweep for the
      // environment marker and kill those too, remembering their names.
      const swept = sweepMarkedProcesses(markerId);
      escaped = swept.names;
      // Do not trust `close` to arrive: a descendant can hold the pipe open forever.
      // Wait a short grace period for a clean exit, then stop waiting regardless.
      graceTimer = setTimeout(() => settle(null, "SIGKILL", true), KILL_GRACE_MS);
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_CAPTURE) stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_CAPTURE) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      if (graceTimer) clearTimeout(graceTimer);
      reject(error);
    });
    child.on("close", (code, signal) => settle(code, signal, false));
  });
}

export const bashTool: Tool = {
  name: "Bash",
  description:
    "Execute a shell command in the working directory and return its output. " +
    "The working directory is fixed for the session; shell state (variables, " +
    "cd) does not persist between calls. Prefer Read/Grep/Glob over shell " +
    "equivalents. Commands that mutate files require approval.",
  mutating: true,
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string", description: "The command to execute." },
      timeout: {
        type: "integer",
        description: `Optional timeout in milliseconds (max ${MAX_TIMEOUT_MS}).`,
      },
      description: {
        type: "string",
        description: "Short description of what the command does.",
      },
    },
    required: ["command"],
  },

  async run(input, ctx): Promise<ToolResult> {
    const command = requireString(input, "command");
    const requested = optionalNumber(input, "timeout") ?? DEFAULT_TIMEOUT_MS;
    const timeout = Math.min(Math.max(1_000, requested), MAX_TIMEOUT_MS);

    const result = await runCommand(command, ctx.cwd, timeout);
    const sections: string[] = [];
    /** Set when a detached job was found and killed, so the call is flagged as an error. */
    let isDetachedReaped = false;
    if (result.timedOut && result.abandoned) {
      sections.push(
        `Command timed out after ${timeout}ms. Its process group was killed, but a ` +
          `child process did not exit within ${KILL_GRACE_MS}ms, so this call stopped ` +
          `waiting rather than blocking the session. Any output after the kill was ` +
          `lost. Check for stray processes before relying on this result.`,
      );
    } else if (result.timedOut) {
      sections.push(`Command timed out after ${timeout}ms and was killed.`);
    }
    if (result.escaped.length > 0) {
      sections.push(
        `Note: ${result.escaped.join(", ")} had left the command's process group and ` +
          `would have survived the kill; the harness found and killed ` +
          `${result.escaped.length === 1 ? "it" : "them"} by its own marker.`,
      );
    }
    // Tell the model, before the output, that this command detached work. Without this
    // note a backgrounded job looks like a clean success and the model repeats it.
    const detachReasons = detectDetachment(command);
    if (detachReasons.length > 0) {
      sections.push(
        `Warning: this command detached work (${detachReasons.join(", ")}). ` +
          `The command returned but anything it launched is now outside this session: ` +
          `its output will not come back here and it counts against the machine's CPU ` +
          `until something else stops it. Do not re-issue this to "check progress" - ` +
          `read the log file or query the process directly instead.`,
      );
      // Reap whatever the command left behind. Harmless when nothing is running.
      const orphans = sweepMarkedProcesses(result.markerId);
      if (orphans.names.length > 0) {
        sections.push(
          `Reaped ${orphans.names.length} detached process(es): ${orphans.names.join(", ")}.`,
        );
        isDetachedReaped = true;
      }
    }
    sections.push(`exit code: ${result.code ?? "signal " + (result.signal ?? "unknown")}`);
    if (result.stdout.trim()) sections.push(`stdout:\n${truncate(result.stdout, 40_000)}`);
    if (result.stderr.trim()) sections.push(`stderr:\n${truncate(result.stderr, 20_000)}`);
    if (!result.stdout.trim() && !result.stderr.trim()) sections.push("(no output)");
    void optionalString(input, "description");

    return {
      content: sections.join("\n"),
      isError:
        result.timedOut || isDetachedReaped || (result.code !== null && result.code !== 0),
    };
  },
};
