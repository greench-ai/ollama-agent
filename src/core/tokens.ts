import type { Message, ToolResultBlock, ContentBlock } from "./types.ts";

/** Longest recap of the original request kept across compaction. */
const MAX_RECAP_CHARS = 400;

/**
 * Characters per token, calibrated rather than assumed.
 *
 * `chars / 4` is right for English prose and holds for ordinary code. It is badly wrong
 * for the material an agent actually accumulates: JSON tool results, hashes, base64,
 * python source echoed back, wallet dumps. Those tokenize far finer than 4 chars each.
 *
 * Measured on a real overflowed session on 2026-12-18: 347,513 characters across 357
 * messages estimated at 86.9 K tokens, while llama.cpp counted 144.5 K for the same
 * conversation - a factor of 1.66. Two independent samples landed on the same figure,
 * so this is a calibration, not a guess.
 *
 * The estimate is used for two things: deciding when to compact, and reporting context
 * usage to the user. Both are better served by a deliberately pessimistic number - an
 * early compaction costs a few dropped turns, a late one costs the whole turn to a hard
 * 400.
 */
const CHARS_PER_TOKEN = 2.4;

/** Rough token estimate, calibrated for tool-heavy agent conversations. */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function blockTokens(block: ContentBlock): number {
  switch (block.type) {
    case "text":
      return estimateTokens(block.text);
    case "thinking":
      return estimateTokens(block.thinking);
    case "image":
      // Vision encoders vary; budget a flat allowance per image.
      return 1_000;
    case "file":
      return estimateTokens(block.content) + 20;
    case "tool_use":
      return estimateTokens(block.name) + estimateTokens(JSON.stringify(block.input));
    case "tool_result":
      return estimateTokens(block.content);
  }
}

export function estimateMessageTokens(message: Message): number {
  return message.content.reduce((sum, block) => sum + blockTokens(block), 8);
}

export function estimateMessages(messages: Message[]): number {
  return messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
}

/**
 * Cost of one request's fixed overhead: the system prompt and every tool schema.
 *
 * These were previously excluded from the budget, so a session with 260 MCP tools
 * could be tens of thousands of tokens over the limit while the estimator reported
 * plenty of room. Compact against the total, or compaction never fires.
 */
export function estimateRequestOverhead(system: string, tools: { name: string; description: string; inputSchema: unknown }[]): number {
  const systemTokens = estimateTokens(system);
  const toolTokens = tools.reduce(
    (sum, tool) =>
      sum +
      estimateTokens(tool.name) +
      estimateTokens(tool.description) +
      estimateTokens(JSON.stringify(tool.inputSchema)),
    // A flat per-tool allowance for the JSON envelope around each schema.
    12,
  );
  return systemTokens + toolTokens;
}

function hasText(message: Message): boolean {
  return message.content.some((block) => block.type === "text" && block.text.trim() !== "");
}

/**
 * Trim the oldest turns until the conversation fits the budget.
 *
 * Cuts are made at a user turn that starts a fresh exchange, so an assistant
 * tool_use is never separated from its tool_result. Very large tool results are
 * truncated first, because they are the usual cause of overflow and dropping
 * them loses less than dropping whole turns.
 *
 * The first user message is always kept when dropping turns: it states the
 * task, and compaction used to discard it, leaving the model working on a goal
 * it could no longer see. Its text is also carried forward as a recap note so
 * the reason for the work survives even if the original is later dropped.
 */
export function compactMessages(
  messages: Message[],
  maxTokens: number,
): { messages: Message[]; dropped: number; truncated: number } {
  let current = messages;
  let dropped = 0;
  let truncated = 0;

  if (estimateMessages(current) <= maxTokens) {
    return { messages: current, dropped, truncated };
  }

  // Pass 1: truncate oversized blocks.
  //
  // Originally this touched only tool_result blocks, on the assumption that tool output
  // is the bulk. That is wrong in two cases that both occurred: a user message that
  // pastes a large dump, and an assistant message that echoes one back. Such a block is
  // never dropped by pass 2 either - the opening message is pinned, and an interior cut
  // prefers messages carrying prose - so the loop could not converge and returned a
  // still-oversized conversation that claimed to be compacted.
  const perResultLimit = 4000;
  const perTextLimit = 8_000;
  current = current.map((message) => {
    let changed = false;
    const content = message.content.map((block): ContentBlock => {
      if (block.type === "tool_result") {
        const result = block as ToolResultBlock;
        if (result.content.length <= perResultLimit) return result;
        changed = true;
        truncated += 1;
        return {
          ...result,
          content:
            result.content.slice(0, perResultLimit) +
            `\n\n[truncated ${result.content.length - perResultLimit} chars]`,
        };
      }
      if (block.type === "text" && block.text.length > perTextLimit) {
        changed = true;
        truncated += 1;
        return {
          ...block,
          text:
            block.text.slice(0, perTextLimit) +
            `\n\n[truncated ${block.text.length - perTextLimit} chars of pasted or echoed text]`,
        };
      }
      return block;
    });
    return changed ? { ...message, content } : message;
  });

  // Pass 2: drop whole turns from the front while keeping the opening request.
  //
  // The opening message is held aside, the rest is trimmed, and then the
  // opening message plus a short recap are put back at the head. Doing it in
  // that order keeps the cut simple: the recap is never itself a cut point, so
  // each iteration removes at least one message and the loop must terminate.
  const pinned = openingMessage(current);
  if (pinned && pinned === current[0]) {
    const tail = current.slice(1);
    let trimmed = tail;
    while (estimateMessages([pinned, ...trimmed]) > maxTokens && trimmed.length > 3) {
      let cut = -1;
      // Prefer a cut at a user turn that carries prose: it starts a fresh exchange, so
      // no assistant tool_use is separated from its result.
      for (let i = 1; i < trimmed.length - 1; i += 1) {
        if (trimmed[i].role === "user" && hasText(trimmed[i])) {
          cut = i;
          break;
        }
      }
      // An agent loop is almost entirely tool_result turns, which carry no prose, so the
      // preference above finds nothing and compaction used to give up - leaving a
      // 150 K-token conversation "compacted" at 150 K. Fall back to the oldest safe
      // boundary: a user message, whatever it holds.
      if (cut <= 0) {
        for (let i = 1; i < trimmed.length - 1; i += 1) {
          if (trimmed[i].role === "user") {
            cut = i;
            break;
          }
        }
      }
      // Nothing but assistant messages remain; cut at the first one.
      if (cut <= 0) cut = 1;
      dropped += cut;
      trimmed = trimmed.slice(cut);
    }
    const recap = recapMessage(pinned);
    current = recap ? [pinned, recap, ...trimmed] : [pinned, ...trimmed];
  }

  return { messages: current, dropped, truncated };
}

/** The first user message that carries actual prose, i.e. the stated task. */
function openingMessage(messages: Message[]): Message | undefined {
  for (const message of messages) {
    if (message.role === "user" && hasText(message)) {
      // Only the text blocks; tool results are noise when recapping.
      const text = message.content
        .filter((block): block is Extract<ContentBlock, { type: "text" }> =>
          block.type === "text",
        )
        .map((block) => block.text)
        .join("\n")
        .trim();
      if (!text) return undefined;
      return message;
    }
  }
  return undefined;
}

/** A short note reminding the model what the original request was. */
export function recapMessage(original: Message): Message | undefined {
  if (original.role !== "user") return undefined;
  const text = original.content
    .filter((block): block is Extract<ContentBlock, { type: "text" }> =>
      block.type === "text",
    )
    .map((block) => block.text)
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return undefined;
  const trimmed = text.length > MAX_RECAP_CHARS ? `${text.slice(0, MAX_RECAP_CHARS)}…` : text;
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: `[Context note: the original request was "${trimmed}". Earlier turns were dropped to fit the context window; continue toward that goal.]`,
      },
    ],
  };
}
