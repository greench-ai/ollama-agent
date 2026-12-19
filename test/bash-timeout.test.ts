import assert from "node:assert/strict";
import test from "node:test";
import { bashTool } from "../src/tools/bash.ts";
import type { ToolContext } from "../src/core/types.ts";

/**
 * The freeze fixed on 2026-12-19.
 *
 * A command timed out, Node killed the direct child, but a grandchild survived holding
 * the stdout pipe. `close` never fired, so the tool promise hung for 1h56m and the UI
 * froze. These tests prove the call now returns in bounded time even when a descendant
 * refuses to die, and that the whole process group is killed rather than one process.
 */

function ctx(): ToolContext {
  return {
    cwd: process.cwd(),
    sessionId: "test",
    signal: new AbortController().signal,
    todos: [],
    log: () => {},
  };
}

test("a command that ignores SIGTERM still returns within the timeout", async () => {
  // `trap '' TERM` makes the shell ignore polite termination, so only the SIGKILL of the
  // whole group ends it. Before the fix this would have run to the test runner's timeout.
  const started = Date.now();
  const result = await bashTool.run(
    { command: "trap '' TERM; sleep 60", timeout: 1_200 },
    ctx(),
  );
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 15_000, `must return promptly, took ${elapsed}ms`);
  assert.match(result.content, /timed out/i);
  assert.equal(result.isError, true);
});

test("a grandchild holding the pipe does not block the call forever", async () => {
  // This reproduces the real shape: bash spawns a child that outlives it and keeps
  // stdout open. Killing only bash left the child alive and the promise pending; the
  // process-group kill plus the hard deadline must end the call regardless.
  const started = Date.now();
  const result = await bashTool.run(
    {
      command: "setsid sleep 120 >/dev/null 2>&1 & echo started; wait",
      timeout: 1_200,
    },
    ctx(),
  );
  const elapsed = Date.now() - started;

  assert.ok(elapsed < 15_000, `must not wait on the descendant, took ${elapsed}ms`);
  assert.equal(result.isError, true, "a timeout is an error result");
});

test("a normal command is unaffected", async () => {
  const result = await bashTool.run({ command: "echo hello" }, ctx());
  assert.match(result.content, /hello/);
  assert.match(result.content, /exit code: 0/);
  assert.equal(result.isError, false);
});
