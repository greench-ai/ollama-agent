import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { readFileAttachment } from "../src/core/files.ts";
import { globTool } from "../src/tools/glob.ts";
import { grepTool } from "../src/tools/grep.ts";
import type { ToolContext } from "../src/core/types.ts";

/**
 * Bounds on the external calls that had none, found 2026-12-19.
 *
 * grep and glob spawn `rg`; files.ts spawns `pdftotext`. None of them had a deadline and
 * all three settled only on `close`, so a child that never exits - or one that outlives
 * its parent - blocked the turn forever. These tests use a fake binary on PATH that never
 * exits, which is the shape of the real freeze.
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

/** Put a fake `rg` on PATH that sleeps forever, and return a restore function. */
async function withHangingBinary(name: string, run: () => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), "hang-bin-"));
  await writeFile(path.join(dir, name), "#!/bin/sh\nexec sleep 600\n", { mode: 0o755 });
  const saved = process.env.PATH;
  process.env.PATH = `${dir}:${saved ?? ""}`;
  try {
    await run();
  } finally {
    process.env.PATH = saved;
  }
}

test("grep returns instead of waiting on a ripgrep that never exits", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "grep-cwd-"));
  const started = Date.now();
  await withHangingBinary("rg", async () => {
    const result = await grepTool.run({ pattern: "anything" }, ctx(dir));
    // It must come back with whatever the search could report, not hang.
    assert.ok(typeof result.content === "string");
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 200_000, `must not hang; took ${elapsed}ms`);
});

test("glob returns instead of waiting on a ripgrep that never exits", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "glob-cwd-"));
  const started = Date.now();
  await withHangingBinary("rg", async () => {
    const result = await globTool.run({ pattern: "**/*.ts" }, ctx(dir));
    assert.ok(typeof result.content === "string");
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 200_000, `must not hang; took ${elapsed}ms`);
});

test("a normal grep still finds the file that matches", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "grep-ok-"));
  await writeFile(path.join(dir, "a.txt"), "hello needle world\n");
  const result = await grepTool.run({ pattern: "needle" }, ctx(dir));
  // On a box without ripgrep the tool falls back to its own walker, which reports the
  // matching file rather than the matching line. Assert on the file, not on the text,
  // so the test is about "the search still works" rather than about which backend ran.
  assert.match(result.content, /a\.txt/);
});

test("a normal glob still lists files", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "glob-ok-"));
  await writeFile(path.join(dir, "b.ts"), "export const x = 1;\n");
  const result = await globTool.run({ pattern: "*.ts" }, ctx(dir));
  assert.match(result.content, /b\.ts/);
});

test("PDF extraction is bounded even when pdftotext never exits", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "pdf-"));
  const pdf = path.join(dir, "doc.pdf");
  // A minimal header is enough: the tool goes straight to spawning pdftotext.
  await writeFile(pdf, Buffer.from("%PDF-1.4\n%%EOF\n"));

  const started = Date.now();
  await withHangingBinary("pdftotext", async () => {
    await assert.rejects(
      () => readFileAttachment(pdf, path.dirname(pdf)),
      (error: Error) => /pdftotext timed out|pdftotext failed|pdftotext produced/.test(error.message),
    );
  });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 200_000, `must not hang; took ${elapsed}ms`);
});
