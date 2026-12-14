import assert from "node:assert/strict";
import test from "node:test";
import { parseArgs } from "../src/acp.ts";

/**
 * Defect B regression tests.
 *
 * `parseArgs` used to treat the first positional argument as unknown, so any
 * host that runs the agent with a message (`ollama-agent-acp "do this"`) died
 * with "Unknown argument". It also called `process.exit` from inside the
 * parser for --help/--version, which made those paths untestable.
 *
 * Before the fix, the positional cases below fail with
 *   Error: Unknown argument "fix the bug".
 */

test("a positional argument becomes the one-shot prompt", () => {
  const { options, early } = parseArgs(["--model", "qwen4", "fix the bug"]);
  assert.equal(early, undefined);
  assert.equal(options.model, "qwen4");
  assert.equal(options.prompt, "fix the bug");
});

test("extra positionals continue the same prompt", () => {
  const { options } = parseArgs(["fix", "the", "bug"]);
  assert.equal(options.prompt, "fix the bug");
});

test("flags after the prompt are still parsed", () => {
  const { options } = parseArgs(["do it", "--mode", "bypassPermissions"]);
  assert.equal(options.prompt, "do it");
  assert.equal(options.mode, "bypassPermissions");
});

test("no positional argument leaves prompt undefined, so ACP mode is used", () => {
  const { options } = parseArgs(["--mode", "acceptEdits"]);
  assert.equal(options.prompt, undefined);
});

test("--help and --version return early instead of exiting the process", () => {
  const help = parseArgs(["--help"]);
  assert.deepEqual(help.early, { kind: "help" });

  const version = parseArgs(["--version"]);
  assert.deepEqual(version.early, { kind: "version" });

  const shortVersion = parseArgs(["-v"]);
  assert.deepEqual(shortVersion.early, { kind: "version" });
});

test("an unknown flag is still rejected", () => {
  assert.throws(() => parseArgs(["--not-a-flag"]), /Unknown argument "--not-a-flag"/);
});
