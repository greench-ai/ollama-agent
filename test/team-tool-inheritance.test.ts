import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Agent } from "../src/core/agent.ts";
import { builtinAgentDefinitions } from "../src/core/agent-definitions.ts";
import { PermissionEngine } from "../src/core/permissions.ts";
import { Session } from "../src/core/session.ts";
import type { Message, Provider, ProviderEvent, Tool } from "../src/core/types.ts";
import { readTool } from "../src/tools/read.ts";
import { toolSearchTool } from "../src/tools/tool-search.ts";
import { bashTool } from "../src/tools/bash.ts";
import { writeTool } from "../src/tools/write.ts";

/**
 * Defect A regression tests.
 *
 * `createTeamManager` used to read `this.tools`, which after
 * `configureDeferredTools()` holds only the non-deferred subset. A teammate
 * cannot call ToolSearch, so every deferred tool was permanently unreachable.
 * A fresh session worked by accident (construction order populated `this.tools`
 * first); `restore()` did not.
 */

/** A provider that never streams; the tool set is what is under test here. */
const inertProvider: Provider = {
  name: "inert",
  async *chat(): AsyncGenerator<ProviderEvent> {
    yield { type: "done", stopReason: "end_turn" };
  },
  async listModels() {
    return [{ name: "inert" }];
  },
};

/** Build `count` fake MCP-style tools so deferral actually engages. */
function fakeMcpTools(count: number): Tool[] {
  return Array.from({ length: count }, (_, index) => ({
    name: `mcp__srv${index}__op`,
    description: `synthetic remote tool ${index}`,
    inputSchema: { type: "object", properties: {} },
    mutating: false,
    async run() {
      return { content: "ok" };
    },
  }));
}

async function makeAgent(
  tools: Tool[],
  options: { messages?: Message[] } = {},
) {
  const home = await mkdtemp(path.join(tmpdir(), "defect-a-home-"));
  process.env.OLLAMA_AGENT_HOME = home;
  const cwd = await mkdtemp(path.join(tmpdir(), "defect-a-cwd-"));
  const session = await Session.create({ cwd, model: "inert" });

  return new Agent({
    provider: inertProvider,
    model: "inert",
    tools,
    permissions: new PermissionEngine("bypassPermissions"),
    session,
    cwd,
    system: "test system",
    agentDefinitions: builtinAgentDefinitions(),
    messages: options.messages,
    checkpoints: false,
  });
}

/**
 * The tool set handed to teammates. This reads `TeamManager.options.baseTools`
 * — the value createTeamManager actually passed in — rather than the agent's
 * `allToolDefs`, which is reassigned *after* the team manager is built and so
 * would mask the bug entirely.
 */
function teammateTools(agent: Agent): string[] {
  const team = (agent as unknown as {
    team?: { options?: { baseTools?: Tool[] } };
  }).team;
  assert.ok(team, "a lead agent should have built a team manager");
  const baseTools = team.options?.baseTools;
  assert.ok(baseTools, "team manager should have recorded its base tool set");
  return baseTools.map((tool) => tool.name);
}

test("a fresh lead exposes every MCP tool to teammates even when deferral is active", async () => {
  const local: Tool[] = [readTool, writeTool, bashTool, toolSearchTool];
  const remote = fakeMcpTools(40); // comfortably past the deferral threshold
  const agent = await makeAgent([...local, ...remote]);

  // Precondition: deferral really did engage, otherwise this test proves nothing.
  const live = (agent as unknown as { tools: Tool[] }).tools.map((t) => t.name);
  assert.ok(
    live.length < local.length + remote.length,
    `deferral should have parked tools; live=${live.length}`,
  );

  const exposed = teammateTools(agent);
  const missing = remote.filter((tool) => !exposed.includes(tool.name));
  assert.deepEqual(
    missing.map((tool) => tool.name),
    [],
    "every deferred MCP tool must still reach teammates",
  );
});

test("ToolSearch itself is not handed to teammates", async () => {
  const agent = await makeAgent([readTool, writeTool, bashTool, toolSearchTool, ...fakeMcpTools(40)]);
  const exposed = teammateTools(agent);
  assert.equal(
    exposed.includes("ToolSearch"),
    false,
    "a teammate cannot resolve __ tools by name, so it must not receive ToolSearch",
  );
});

test("restore() rebuilds the team from the full set, not the deferred view", async () => {
  // This is the path that actually broke. The constructor runs
  // configureDeferredTools(), which leaves `this.tools` holding only the
  // non-deferred subset. restore() then calls createTeamManager(), so reading
  // `this.tools` there hands teammates the deferred subset — and they cannot
  // call ToolSearch to un-park it.
  const remote = fakeMcpTools(40);
  const agent = await makeAgent([readTool, writeTool, bashTool, toolSearchTool, ...remote]);

  const restored = await Session.create({ cwd: (agent as unknown as { cwd: string }).cwd, model: "inert" });
  agent.restore(restored, [
    { role: "user", content: [{ type: "text", text: "earlier turn" }] },
    { role: "assistant", content: [{ type: "text", text: "earlier reply" }] },
  ]);

  // Precondition: after restore the live set is still the deferred one.
  const live = (agent as unknown as { tools: Tool[] }).tools.map((tool) => tool.name);
  assert.ok(
    live.length < 4 + remote.length,
    `deferral should still be active after restore; live=${live.length}`,
  );

  const exposed = teammateTools(agent);
  const missing = remote.filter((tool) => !exposed.includes(tool.name));
  assert.deepEqual(
    missing.map((tool) => tool.name),
    [],
    "a restored session must not lose MCP tools for teammates",
  );
});
