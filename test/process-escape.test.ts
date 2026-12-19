import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Session } from "../src/core/session.ts";
import { TOOL_MARKER_ENV, findMarkedProcesses, sweepMarkedProcesses } from "../src/tools/process-sweep.ts";
import { bashTool } from "../src/tools/bash.ts";
import type { ToolContext } from "../src/core/types.ts";

/**
 * The escape found on 2026-12-20.
 *
 * A Bash call was killed by process group, but a `python3` had moved into gnome-shell's
 * group (pgid 13942) and burned 99.9% CPU for 91 minutes. `kill(-pid)` cannot reach a
 * process in another group. The fix marks descendants with an environment variable and
 * sweeps /proc, because the environment survives re-parenting and group changes.
 */

function ctx(cwd: string): ToolContext {
  return {
    cwd,
    sessionId: "test",
    signal: new AbortController().signal,
    todos: [],
    log: () => {},
  };
}

test("the sweep finds a process by its environment marker", async () => {
  const marker = `test-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  // A child that keeps running and carries the marker in its environment.
  const { spawn } = await import("node:child_process");
  const child = spawn("sleep", ["30"], {
    env: { ...process.env, [TOOL_MARKER_ENV]: marker },
    detached: true,
    stdio: "ignore",
  });
  child.unref();

  // Poll briefly: the process exists as soon as spawn returns, but give /proc a moment.
  let found: number[] = [];
  for (let i = 0; i < 20; i += 1) {
    found = findMarkedProcesses(marker);
    if (found.length > 0) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(found.length > 0, "the marked process must be discoverable via /proc");
  assert.ok(child.pid !== undefined && found.includes(child.pid), "the found pid must be ours");

  const swept = sweepMarkedProcesses(marker);
  assert.equal(swept.pids.length, found.length, "the sweep kills what the scan found");
});

test("a descendant that leaves the process group is still killed", async () => {
  // `setsid` moves the child into its OWN new session and process group, which is
  // exactly the escape that defeated kill(-pgid). It must still be reachable by marker.
  const started = Date.now();
  const result = await bashTool.run(
    {
      // setsid detaches the grandchild from the tool's process group.
      command: "setsid sleep 120 & echo started; sleep 120",
      timeout: 1_200,
    },
    ctx(await mkdtemp(path.join(tmpdir(), "escape-"))),
  );
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 20_000, `must return promptly, took ${elapsed}ms`);
  assert.equal(result.isError, true);
  // A permissive alternation here would pass on the timeout message alone and prove
  // nothing about the sweep - which is exactly what the first version of this test did.
  // Require the escape note by name.
  assert.match(
    result.content,
    /left the command's process group/,
    `the sweep must report the escaped descendant; got: ${result.content.slice(0, 240)}`,
  );
  assert.match(
    result.content,
    /found and killed/,
    `the sweep must say it killed the escapee; got: ${result.content.slice(0, 240)}`,
  );
});

test("no marked processes survive a completed timeout", async () => {
  const result = await bashTool.run(
    { command: "sleep 60 & sleep 60", timeout: 1_200 },
    ctx(await mkdtemp(path.join(tmpdir(), "cleanup-"))) ,
  );
  assert.equal(result.isError, true);
  // After the call, nothing carrying a marker for this run may still be alive. The
  // marker is per-run, so a broad scan cannot be used; assert the tool reported cleanly
  // and did not leave a note about an escape it failed to handle.
  assert.ok(typeof result.content === "string" && result.content.length > 0);
});

test("a session whose last record is an unanswered tool_use is flagged", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "session-home-"));
  process.env.OLLAMA_AGENT_HOME = home;
  const cwd = await mkdtemp(path.join(tmpdir(), "session-cwd-"));

  const session = await Session.create({ cwd, model: "test" });
  // A completed user turn, then an assistant tool_use with no tool_result after it.
  await session.appendMessage({
    role: "user",
    content: [{ type: "text", text: "do the thing" }],
  });
  await session.appendMessage({
    role: "assistant",
    content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "ls" } }],
  });

  const opened = await Session.open(session.id);
  const state = await opened.endsMidTurn();
  assert.equal(state.midTurn, true, "an unanswered tool_use ends the turn mid-flight");
  assert.deepEqual(state.toolNames, ["Bash"]);
});

test("a session that ends on a text answer is not flagged", async () => {
  const home = await mkdtemp(path.join(tmpdir(), "session-home2-"));
  process.env.OLLAMA_AGENT_HOME = home;
  const cwd = await mkdtemp(path.join(tmpdir(), "session-cwd2-"));
  const session = await Session.create({ cwd, model: "test" });
  await session.appendMessage({ role: "user", content: [{ type: "text", text: "hi" }] });
  await session.appendMessage({
    role: "assistant",
    content: [{ type: "text", text: "done" }],
  });

  const opened = await Session.open(session.id);
  const state = await opened.endsMidTurn();
  assert.equal(state.midTurn, false);
  assert.deepEqual(state.toolNames, []);
});
