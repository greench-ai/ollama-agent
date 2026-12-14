import assert from "node:assert/strict";
import test from "node:test";
import { MultiProvider, splitQualified } from "../src/core/provider-registry.ts";

/** Stub a global fetch so each host returns a distinct model list. */
function withHosts(
  hosts: Record<string, { models?: string[]; fail?: boolean }>,
  run: () => Promise<void>,
): () => Promise<void> {
  return async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL) => {
      const url = new URL(String(input));
      const spec = hosts[url.origin];
      if (!spec || spec.fail) throw new Error(`connect ECONNREFUSED ${url.origin}`);
      if (url.pathname === "/api/tags") {
        return new Response(
          JSON.stringify({
            models: (spec.models ?? []).map((name) => ({ name, size: 1 })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/props") {
        return new Response(
          JSON.stringify({ default_generation_settings: { n_ctx: 4096 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (url.pathname === "/v1/models") {
        return new Response(
          JSON.stringify({
            data: (spec.models ?? []).map((id) => ({ id, meta: { n_ctx: 4096 } })),
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
      await run();
    } finally {
      globalThis.fetch = original;
    }
  };
}

test("splitQualified uses @ and rejects awkward input", () => {
  assert.deepEqual(splitQualified("local@canna-v17.1:latest"), {
    backend: "local",
    model: "canna-v17.1:latest",
  });
  assert.deepEqual(splitQualified("cpp@a/b-c"), { backend: "cpp", model: "a/b-c" });
  assert.equal(splitQualified("nope"), undefined);
  assert.equal(splitQualified("@x"), undefined);
  assert.equal(splitQualified("x@"), undefined);
});

test("all backends appear in one model list, namespaced by backend", () =>
  withHosts(
    {
      "http://local.test": { models: ["canna-v17.1:latest", "qwen3.8:27b"] },
      "http://cloud.test": { models: ["deepseek-v4.1-flash"] },
      "http://cpp.test": { models: ["/models/Qwen4-35B.gguf"] },
    },
    async () => {
      const multi = new MultiProvider({
        backends: [
          { name: "local", kind: "ollama", host: "http://local.test" },
          {
            name: "cloud",
            kind: "ollama",
            host: "http://cloud.test",
            apiKey: "k",
          },
          { name: "cpp", kind: "llamacpp", host: "http://cpp.test" },
        ],
      });

      const names = (await multi.listModels()).map((model) => model.name);
      assert.deepEqual(names.sort(), [
        "cloud@deepseek-v4.1-flash",
        "cpp@/models/Qwen4-35B.gguf",
        "local@canna-v17.1:latest",
        "local@qwen3.8:27b",
      ]);
    },
  )());

test("a dead backend does not hide the others, and is reported", () =>
  withHosts(
    {
      "http://local.test": { models: ["canna"] },
      "http://cloud.test": { fail: true },
    },
    async () => {
      const multi = new MultiProvider({
        backends: [
          { name: "local", kind: "ollama", host: "http://local.test" },
          { name: "cloud", kind: "ollama", host: "http://cloud.test" },
        ],
      });

      const names = (await multi.listModels()).map((model) => model.name);
      assert.deepEqual(names, ["local@canna"]);
      assert.equal(multi.errors.length, 1);
      assert.equal(multi.errors[0].backend, "cloud");
      assert.match(multi.errors[0].message, /ECONNREFUSED/);
    },
  )());

test("chat routes to the backend named in the model", () =>
  withHosts(
    {
      "http://local.test": { models: ["canna"] },
      "http://cpp.test": { models: ["qw"] },
    },
    async () => {
      const seen: string[] = [];
      const multi = new MultiProvider({
        backends: [
          { name: "local", kind: "ollama", host: "http://local.test" },
          { name: "cpp", kind: "llamacpp", host: "http://cpp.test" },
        ],
      });
      await multi.listModels();

      const original = globalThis.fetch;
      globalThis.fetch = (async (input: string | URL) => {
        seen.push(new URL(String(input)).pathname);
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
              controller.close();
            },
          }),
          { status: 200 },
        );
      }) as typeof fetch;
      try {
        for await (const _ of multi.chat({
          model: "cpp@qw",
          messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
          tools: [],
        })) {
          // drain
        }
      } finally {
        globalThis.fetch = original;
      }

      assert.deepEqual(seen, ["/v1/chat/completions"]);
    },
  )());

test("an unqualified name works when only one backend offers it", () =>
  withHosts(
    {
      "http://local.test": { models: ["canna"] },
      "http://cpp.test": { models: ["qw"] },
    },
    async () => {
      const multi = new MultiProvider({
        backends: [
          { name: "local", kind: "ollama", host: "http://local.test" },
          { name: "cpp", kind: "llamacpp", host: "http://cpp.test" },
        ],
      });
      await multi.listModels();

      const ctx = await multi.contextWindow("qw");
      assert.equal(ctx, 4096);
    },
  )());

test("an ambiguous unqualified name is refused with the options listed", () =>
  withHosts(
    {
      "http://local.test": { models: ["shared"] },
      "http://cloud.test": { models: ["shared"] },
    },
    async () => {
      const multi = new MultiProvider({
        backends: [
          { name: "local", kind: "ollama", host: "http://local.test" },
          { name: "cloud", kind: "ollama", host: "http://cloud.test" },
        ],
      });
      await multi.listModels();
      await assert.rejects(
        () => multi.contextWindow("shared"),
        /exists on several backends/,
      );
    },
  )());

test("duplicate or @-containing backend names are rejected at construction", () => {
  assert.throws(
    () =>
      new MultiProvider({
        backends: [
          { name: "x", kind: "ollama", host: "http://a.test" },
          { name: "x", kind: "ollama", host: "http://b.test" },
        ],
      }),
    /Duplicate backend name/,
  );
  assert.throws(
    () =>
      new MultiProvider({
        backends: [{ name: "a@b", kind: "ollama", host: "http://a.test" }],
      }),
    /may not contain "@"/,
  );
  assert.throws(() => new MultiProvider({ backends: [] }), /at least one/);
});

test("disabled backends are skipped entirely", () =>
  withHosts(
    {
      "http://local.test": { models: ["canna"] },
    },
    async () => {
      const multi = new MultiProvider({
        backends: [
          { name: "local", kind: "ollama", host: "http://local.test" },
          { name: "off", kind: "ollama", host: "http://off.test", disabled: true },
        ],
      });
      assert.deepEqual(multi.backendNames, ["local"]);
      const names = (await multi.listModels()).map((model) => model.name);
      assert.deepEqual(names, ["local@canna"]);
    },
  )());
