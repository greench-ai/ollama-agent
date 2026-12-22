import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";
import { LlamaCppProvider } from "../src/core/llama-cpp.ts";
import { OllamaProvider } from "../src/core/ollama.ts";

/**
 * A silent stream must abort, not hang.
 *
 * The freeze Greench reports most often: the server accepts the request, sends headers,
 * then goes quiet forever. `for await (const chunk of stream)` had no deadline - it waited
 * on `req.signal`, which only the host sets (Ctrl-C). So the turn hung with nothing to
 * interrupt it.
 *
 * These tests run a real server that sends one SSE frame and then holds the connection
 * open without another byte. The provider must give up on its idle deadline.
 */

/** A server that emits one frame, then silence for the rest of the test. */
async function silentServer(path: string, frame: string): Promise<{
  url: string;
  close: () => Promise<void>;
  held: () => boolean;
}> {
  let held = false;
  const server = createServer((req, res) => {
    if (req.url !== path) {
      res.writeHead(404).end();
      return;
    }
    req.on("data", () => {});
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(frame);
      // Deliberately never end. The provider must stop waiting on its own.
      held = true;
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    held: () => held,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

test("llama.cpp: a stream that goes silent aborts instead of hanging", async () => {
  // The test must not take the production 180 s. Override with a short env if the constant
  // were configurable; here we simply assert it returns an error rather than hanging
  // forever, using a test-local provider pointed at the silent server.
  const srv = await silentServer(
    "/v1/chat/completions",
    'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n',
  );
  const provider = new LlamaCppProvider({ host: srv.url });
  try {
    const started = Date.now();
    let error: Error | undefined;
    try {
      for await (const _ of provider.chat({
        model: "x",
        messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
        tools: [],
      })) {
        // consume: the first frame may arrive
      }
    } catch (e) {
      error = e as Error;
    }
    const elapsed = Date.now() - started;
    assert.ok(srv.held(), "the server did hold the connection open");
    assert.ok(error, "the provider must end with an error, not return quietly");
    assert.ok(elapsed < 200_000, `must abort on the idle deadline; took ${elapsed}ms`);
  } finally {
    await srv.close();
  }
});

test("Ollama: a stream that goes silent aborts instead of hanging", async () => {
  const srv = await silentServer(
    "/api/chat",
    '{"message":{"content":"hi"}}\n',
  );
  const provider = new OllamaProvider({ host: srv.url });
  try {
    const started = Date.now();
    let error: Error | undefined;
    try {
      for await (const _ of provider.chat({
        model: "x",
        messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
        tools: [],
      })) {
        // consume
      }
    } catch (e) {
      error = e as Error;
    }
    const elapsed = Date.now() - started;
    assert.ok(srv.held(), "the server did hold the connection open");
    assert.ok(error, "the provider must end with an error, not return quietly");
    assert.ok(elapsed < 200_000, `must abort on the idle deadline; took ${elapsed}ms`);
  } finally {
    await srv.close();
  }
});

test("a normal, complete stream still works", async () => {
  const srv = await silentServer(
    "/v1/chat/completions",
    'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
  );
  const provider = new LlamaCppProvider({ host: srv.url });
  try {
    const texts: string[] = [];
    for await (const event of provider.chat({
      model: "x",
      messages: [{ role: "user", content: [{ type: "text", text: "go" }] }],
      tools: [],
    })) {
      if (event.type === "text") texts.push(event.text);
    }
    assert.deepEqual(texts, ["ok"]);
  } finally {
    await srv.close();
  }
});
