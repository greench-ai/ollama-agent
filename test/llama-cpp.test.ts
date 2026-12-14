import assert from "node:assert/strict";
import test from "node:test";
import {
  contextWindowFromProps,
  LlamaCppProvider,
  normalizeLlamaCppHost,
  toLlamaCppMessages,
} from "../src/core/llama-cpp.ts";
import type { Message, ProviderEvent } from "../src/core/types.ts";

test("normalizeLlamaCppHost adds a scheme, strips slashes, defaults to 8080", () => {
  assert.equal(normalizeLlamaCppHost("127.0.0.1:8081"), "http://127.0.0.1:8081");
  assert.equal(normalizeLlamaCppHost("https://gpu.lan:8081/"), "https://gpu.lan:8081");
  assert.equal(normalizeLlamaCppHost(""), "http://127.0.0.1:8080");
});

test("contextWindowFromProps reads default_generation_settings.n_ctx", () => {
  assert.equal(contextWindowFromProps({ default_generation_settings: { n_ctx: 32768 } }), 32768);
  assert.equal(contextWindowFromProps({ default_generation_settings: { n_ctx: 0 } }), undefined);
  assert.equal(contextWindowFromProps({}), undefined);
});

test("tool results use tool_call_id and assistant tool calls round-trip", () => {
  const messages: Message[] = [
    { role: "user", content: [{ type: "text", text: "read it" }] },
    {
      role: "assistant",
      content: [
        { type: "text", text: "sure" },
        { type: "tool_use", id: "call_abc", name: "Read", input: { path: "/tmp/x" } },
      ],
    },
    {
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "call_abc", name: "Read", content: "hello" },
      ],
    },
  ];

  const mapped = toLlamaCppMessages(messages, "be brief");

  assert.deepEqual(mapped[0], { role: "system", content: "be brief" });
  assert.deepEqual(mapped[1], { role: "user", content: "read it" });

  const assistant = mapped[2] as {
    role: "assistant";
    content: string;
    tool_calls: Array<{ id: string; function: { name: string; arguments: string } }>;
  };
  assert.equal(assistant.role, "assistant");
  assert.equal(assistant.content, "sure");
  assert.equal(assistant.tool_calls[0].id, "call_abc");
  assert.equal(assistant.tool_calls[0].function.name, "Read");
  assert.deepEqual(JSON.parse(assistant.tool_calls[0].function.arguments), { path: "/tmp/x" });

  // The OpenAI shape keys results by tool_call_id; a `tool_name` field would be ignored.
  assert.deepEqual(mapped[3], { role: "tool", content: "hello", tool_call_id: "call_abc" });
});

test("an assistant turn with tool calls keeps an empty content string", () => {
  const messages: Message[] = [
    {
      role: "assistant",
      content: [{ type: "tool_use", id: "c1", name: "Bash", input: { command: "ls" } }],
    },
  ];
  const mapped = toLlamaCppMessages(messages);
  const assistant = mapped[0] as { content: string; tool_calls: unknown[] };
  assert.equal(assistant.content, "");
  assert.equal(assistant.tool_calls.length, 1);
});

test("streamed tool-call fragments are assembled into one call", async () => {
  // Shape of a real llama.cpp /v1/chat/completions SSE stream: the name lands
  // on the first fragment and the JSON arguments arrive split across three.
  const frames = [
    { choices: [{ delta: { content: "Let me look." }, finish_reason: null }] },
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: "call_1", type: "function", function: { name: "Read" } },
            ],
          },
          finish_reason: null,
        },
      ],
    },
    {
      choices: [
        {
          delta: { tool_calls: [{ index: 0, function: { arguments: '{"pa' } }] },
          finish_reason: null,
        },
      ],
    },
    {
      choices: [
        {
          delta: { tool_calls: [{ index: 0, function: { arguments: 'th":"/tmp/a.t' } }] },
          finish_reason: null,
        },
      ],
    },
    {
      choices: [
        {
          delta: { tool_calls: [{ index: 0, function: { arguments: 'xt"}' } }] },
          finish_reason: null,
        },
      ],
    },
    { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    { choices: [], usage: { prompt_tokens: 11, completion_tokens: 7 } },
  ];

  const sse =
    frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") +
    "data: [DONE]\n\n";

  const provider = new LlamaCppProvider({ host: "http://stub" });
  const events = await collect(provider, sse, [
    { name: "Read", description: "read", inputSchema: { type: "object" } },
  ]);

  const text = events.filter((e) => e.type === "text").map((e) => (e.type === "text" ? e.text : ""));
  assert.deepEqual(text, ["Let me look."]);

  const calls = events.filter((e) => e.type === "tool_call");
  assert.equal(calls.length, 1, "one assembled call, not four fragments");
  const call = calls[0].type === "tool_call" ? calls[0].call : undefined;
  assert.ok(call);
  assert.equal(call.name, "Read");
  assert.equal(call.id, "call_1");
  assert.deepEqual(call.input, { path: "/tmp/a.txt" });

  const done = events.at(-1);
  assert.equal(done?.type, "done");
  assert.equal(done?.type === "done" ? done.stopReason : "", "tool_use");
  assert.deepEqual(done?.type === "done" ? done.usage : undefined, {
    inputTokens: 11,
    outputTokens: 7,
  });
});

test("malformed streamed arguments surface as inputError, not a throw", async () => {
  const frames = [
    {
      choices: [
        {
          delta: {
            tool_calls: [
              { index: 0, id: "c9", type: "function", function: { name: "Bash", arguments: '{"command":' } },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    },
  ];
  const sse = frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join("") + "data: [DONE]\n\n";

  const provider = new LlamaCppProvider({ host: "http://stub" });
  const events = await collect(provider, sse, []);
  const call = events.find((e) => e.type === "tool_call");
  assert.ok(call && call.type === "tool_call");
  assert.equal(call.call.name, "Bash");
  assert.deepEqual(call.call.input, {});
  assert.match(call.call.inputError ?? "", /not valid JSON/);
});

/** Run chat() against a stubbed fetch that streams `sse`. */
async function collect(
  provider: LlamaCppProvider,
  sse: string,
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>,
): Promise<ProviderEvent[]> {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(sse));
          controller.close();
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    )) as typeof fetch;

  try {
    const events: ProviderEvent[] = [];
    for await (const event of provider.chat({
      model: "qwen4",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      tools: tools as never,
    })) {
      events.push(event);
    }
    return events;
  } finally {
    globalThis.fetch = original;
  }
}

test("router mode: n_ctx comes from memory.min, not /props", async () => {
  // In router mode /props reports role=router and n_ctx=0. The per-model value
  // lives in /v1/models under memory.min.n_ctx.
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/models") {
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "ablit",
              memory: { status: "measured", min: { n_ctx: 131072 } },
            },
            { id: "gsq", memory: { status: "measured", min: { n_ctx: 131072 } } },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.pathname === "/props") {
      return new Response(
        JSON.stringify({ role: "router", default_generation_settings: { n_ctx: 0 } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("{}", { status: 200 });
  }) as unknown as typeof fetch;

  try {
    const provider = new LlamaCppProvider({ host: "http://router.test" });
    const models = await provider.listModels();
    assert.equal(models.length, 2);
    assert.equal(models[0].contextWindow, 131072);
    assert.equal(await provider.contextWindow("ablit"), 131072);
  } finally {
    globalThis.fetch = original;
  }
});
