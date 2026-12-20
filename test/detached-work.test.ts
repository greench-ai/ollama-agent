import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { bashTool, detectDetachment } from "../src/tools/bash.ts";
import type { ToolContext } from "../src/core/types.ts";

/**
 * Detached-work guard, 2026-12-20.
 *
 * The model issued `setsid nohup python3 ... &` sixteen times in one session. Each call
 * *succeeded* in seconds while leaving 10-12 workers behind, so no timeout could ever
 * catch it. These tests pin the detection, the warning, and the reap.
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

test("detectDetachment spots the real shapes", () => {
  assert.deepEqual(detectDetachment("ls -la"), []);
  assert.deepEqual(detectDetachment("cargo build 2>&1"), []);

  assert.ok(detectDetachment("nohup ./server &").length > 0);
  assert.ok(detectDetachment("setsid python3 job.py").length > 0);
  assert.ok(detectDetachment("sleep 100 &").length > 0);
  assert.ok(detectDetachment("./x & disown").length > 0);

  // The exact command that leaked on nzxt.
  const real =
    "cd /home/greench/ollama-agent/wallet-check && setsid nohup python3 -u " +
    "wallet-password/sweep_all.py 10 </dev/null > /tmp/sweep_all.log 2>&1 & sleep 15; pgrep -fc sweep_all";
  const reasons = detectDetachment(real);
  assert.ok(reasons.length >= 2, `expected setsid and & to be reported, got ${reasons.join(", ")}`);
});

test("detectDetachment ignores the words inside quotes and heredocs", () => {
  // A commit message or a heredoc body mentioning nohup is not a detached job.
  assert.deepEqual(detectDetachment(`echo "nohup is a command"`), []);
  assert.deepEqual(detectDetachment(`grep -r 'setsid' src/`), []);
  assert.deepEqual(detectDetachment("cat > /tmp/a.txt <<'EOF'\nnohup sleep 1 &\nEOF"), []);
});

test("a detaching command is reported as an error and its process is reaped", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "detach-"));
  const started = Date.now();
  const result = await bashTool.run(
    { command: "setsid nohup sleep 300 >/dev/null 2>&1 & echo spawned", timeout: 20_000 },
    ctx(dir),
  );
  const elapsed = Date.now() - started;

  // The command itself finishes fast; that is exactly why a timeout never caught it.
  assert.ok(elapsed < 15_000, `the command completes quickly, took ${elapsed}ms`);

  assert.match(result.content, /detached work/i, `must warn about detachment: ${result.content.slice(0, 200)}`);
  assert.match(result.content, /Reaped \d+ detached process/i, "must report what it reaped");
  assert.equal(result.isError, true, "a leaked-then-reaped command must not read as success");
});

test("a normal command reports no detachment and stays successful", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "nobg-"));
  const result = await bashTool.run({ command: "echo plain" }, ctx(dir));
  assert.doesNotMatch(result.content, /detached work/i);
  assert.doesNotMatch(result.content, /Reaped/i);
  assert.equal(result.isError, false);
});

test("no marked process survives a detaching command", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "detach2-"));
  // A unique token in the command line, so the assertion cannot see a sleeper left by a
  // different test or a concurrent run. The first version grepped `sleep 240` globally
  // and passed alone while failing in the full suite.
  const token = `probe${Date.now()}${Math.floor(Math.random() * 1000)}`;
  await bashTool.run(
    {
      command: `setsid nohup sh -c "sleep 240 # ${token}" >/dev/null 2>&1 & echo go`,
      timeout: 20_000,
    },
    ctx(dir),
  );
  const { execSync } = await import("node:child_process");
  let remaining = "";
  for (let i = 0; i < 12; i += 1) {
    remaining = execSync(
      `ps -eo args --no-headers | grep -c "[s]leep 240 # ${token}" || true`,
    )
      .toString()
      .trim();
    if (remaining === "0") break;
    await new Promise((r) => setTimeout(r, 300));
  }
  assert.equal(remaining, "0", "the detached sleep must not survive the call");
});
