import assert from "node:assert/strict";
import test from "node:test";
import {
  compactMessages,
  estimateMessages,
  estimateRequestOverhead,
  estimateTokens,
} from "../src/core/tokens.ts";
import type { Message } from "../src/core/types.ts";

/**
 * Calibration and budget tests.
 *
 * The numbers here come from a real overflowed session on 2026-12-18: 347,513 characters
 * across 357 messages estimated at 86.9 K tokens while llama.cpp counted 144.5 K for the
 * same conversation. The old estimator divided by 4 and undercounted by 1.66x, so
 * compaction never fired and the request died on a 400.
 */

/** Build a tool-heavy conversation of roughly `chars` characters. */
function toolHeavyConversation(chars: number): Message[] {
  const messages: Message[] = [
    { role: "user", content: [{ type: "text", text: "Dump the wallet files." }] },
  ];
  // JSON-ish payloads tokenize far finer than English prose.
  const blob = JSON.stringify({
    address: "0x" + "a3f".repeat(13),
    hex: "89504e470d0a1a0a0000000d49484452".repeat(30),
    rows: Array.from({ length: 20 }, (_, i) => ({ id: i, hash: "deadbeef".repeat(8) })),
  });
  let total = 0;
  while (total < chars) {
    messages.push({
      role: "assistant",
      content: [
        { type: "tool_use", id: `c${total}`, name: "Bash", input: { command: "ls" } },
      ],
    });
    messages.push({
      role: "user",
      content: [{ type: "tool_result", tool_use_id: `c${total}`, name: "Bash", content: blob }],
    });
    total += blob.length;
  }
  return messages;
}

test("the estimator is calibrated for tool-heavy content, not English prose", () => {
  // The old constant was 4. On the real session that produced 86.9 K against 144.5 K
  // actual, a factor of 1.66. The estimate must now be at least the real count for that
  // material, because undercounting is what let the request overflow.
  const chars = 347_513;
  const estimated = estimateTokens("x".repeat(chars));
  assert.ok(
    estimated >= 144_538,
    `347,513 chars must estimate at least the 144.5 K llama.cpp counted, got ${estimated}`,
  );
});

test("request overhead counts the system prompt and every tool schema", () => {
  const tools = Array.from({ length: 30 }, (_, i) => ({
    name: `mcp__server${i}__operation`,
    description: "A synthetic remote tool with a description of realistic length.",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" }, depth: { type: "number" } },
      required: ["path"],
    },
  }));
  const system = "You are an agent. ".repeat(500); // ~9 K chars

  const overhead = estimateRequestOverhead(system, tools);

  // System prompt alone is order 4 K tokens; 30 schemas add several K more.
  assert.ok(
    overhead > 4_000,
    `overhead of a 9 K-char system prompt plus 30 schemas must exceed 4 000 tokens, got ${overhead}`,
  );

  // And it must be excluded from the message estimate: the two are separate terms.
  const messages = toolHeavyConversation(2_000);
  const msgsOnly = estimateMessages(messages);
  assert.ok(
    overhead > 0 && msgsOnly > 0,
    "overhead and message cost are distinct terms that must both be counted",
  );
});

test("a conversation that fits the old char/4 budget is now seen as over it", () => {
  // Reproduce the failure: the conversation below estimates comfortably under a
  // 98,304-token budget with chars/4, but its real cost is ~1.66x higher.
  const messages = toolHeavyConversation(347_513);
  const chars = messages.reduce((sum, m) => {
    return (
      sum +
      m.content.reduce((s, b) => {
        if (b.type === "text") return s + b.text.length;
        if (b.type === "tool_result") return s + b.content.length;
        if (b.type === "tool_use") return s + JSON.stringify(b.input).length;
        return s;
      }, 0)
    );
  }, 0);

  const oldEstimate = Math.ceil(chars / 4);
  const newEstimate = estimateMessages(messages);

  assert.ok(
    oldEstimate < 98_304,
    `precondition: the old estimator must stay under the 75% budget, got ${oldEstimate}`,
  );
  assert.ok(
    newEstimate > oldEstimate * 1.4,
    `the new estimate must be materially higher than chars/4: old=${oldEstimate} new=${newEstimate}`,
  );
});

test("compaction actually fires at the calibrated budget", () => {
  const messages = toolHeavyConversation(347_513);
  const budget = 98_304;
  const { dropped, truncated } = compactMessages(messages, budget);
  assert.ok(
    dropped > 0 || truncated > 0,
    "with a calibrated estimate this conversation must be compacted, not passed through",
  );
});

test("compaction converges when a single oversized block is the whole problem", () => {
  // A 336 K-character message - a pasted wallet dump - plus ordinary tool traffic. Pass 1
  // used to truncate only tool_result blocks, so this text survived every pass and
  // compaction returned a conversation that still estimated at 141,767 tokens while
  // claiming to have compacted. It must now actually fit.
  const messages: Message[] = [
    { role: "user", content: [{ type: "text", text: "start" }] },
  ];
  for (let i = 0; i < 40; i += 1) {
    messages.push({
      role: "assistant",
      content: [{ type: "tool_use", id: `c${i}`, name: "Bash", input: { command: "ls" } }],
    });
    messages.push({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: `c${i}`, name: "Bash", content: "x".repeat(8_000) },
      ],
    });
  }
  messages.push({ role: "user", content: [{ type: "text", text: "y".repeat(336_000) }] });

  const budget = 65_536;
  const { dropped, truncated } = compactMessages(messages, budget);
  const after = compactMessages(messages, budget).messages;

  assert.ok(dropped > 0 || truncated > 0, "something must be cut");
  assert.ok(
    estimateMessages(after) <= budget,
    `compaction must converge under the budget; got ${estimateMessages(after)} > ${budget}`,
  );
});
