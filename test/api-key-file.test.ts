import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { backendsFromEnv } from "../src/core/settings.ts";

/**
 * API keys must not live in the environment.
 *
 * The leak on 2026-12-20: OLLAMA_AGENT_BACKENDS was a JSON blob carrying
 * `"apiKey": "<cloud token>"`, and that variable is inherited by every process a tool
 * spawns — so `tr \0 \n < /proc/<pid>/environ` printed the token. A file path is not a
 * secret; the file's contents never enter a child's environment.
 */

async function keyFile(contents: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "keyfile-"));
  const file = path.join(dir, "cloud.key");
  await writeFile(file, contents, { mode: 0o600 });
  return file;
}

test("an apiKeyFile is read at load time", async () => {
  const file = await keyFile("secret-token-value\n");
  const env = {
    OLLAMA_AGENT_BACKENDS: JSON.stringify([
      { name: "cloud", kind: "ollama", host: "https://ollama.com", apiKeyFile: file },
    ]),
  };

  const backends = backendsFromEnv(env);
  assert.equal(backends.length, 1);
  assert.equal(backends[0].apiKey, "secret-token-value", "the key is resolved from the file");
});

test("an inline apiKey still works, so migration is not forced", () => {
  const env = {
    OLLAMA_AGENT_BACKENDS: JSON.stringify([
      { name: "cloud", kind: "ollama", host: "https://ollama.com", apiKey: "inline" },
    ]),
  };
  assert.equal(backendsFromEnv(env)[0].apiKey, "inline");
});

test("a missing key file keeps the backend instead of dropping it", () => {
  const env = {
    OLLAMA_AGENT_BACKENDS: JSON.stringify([
      {
        name: "cloud",
        kind: "ollama",
        host: "https://ollama.com",
        apiKeyFile: "/nonexistent/path/key",
      },
    ]),
  };
  const backends = backendsFromEnv(env);
  assert.equal(backends.length, 1, "the backend survives a bad key path");
  assert.equal(backends[0].apiKey, undefined, "no key was invented");
});

test("a config using apiKeyFile carries no secret in the environment value", async () => {
  const secret = "super-secret-do-not-leak";
  const file = await keyFile(secret);
  const raw = JSON.stringify([
    { name: "cloud", kind: "ollama", host: "https://ollama.com", apiKeyFile: file },
  ]);

  // The whole point: the environment value is safe to print, paste into a log, or read
  // from /proc by any process running as this user.
  assert.equal(
    raw.includes(secret),
    false,
    "the environment value must not contain the token",
  );

  const backends = backendsFromEnv({ OLLAMA_AGENT_BACKENDS: raw });
  assert.equal(backends[0].apiKey, secret, "and the key still arrives at the provider");
});
