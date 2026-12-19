import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";

/**
 * Environment variable used to mark a tool's own descendants.
 *
 * The value is unique per spawn. It survives re-parenting and process-group changes, so
 * a /proc walk can find a descendant that escaped `kill(-pgid)`.
 */
export const TOOL_MARKER_ENV = "OLLAMA_AGENT_TOOL_ID";

/** Every live pid whose environment carries `markerEnvValue`. Linux only. */
export function findMarkedProcesses(markerValue: string): number[] {
  const needle = `${TOOL_MARKER_ENV}=${markerValue}`;
  let entries: string[];
  try {
    entries = readdirSync("/proc");
  } catch {
    return []; // not Linux, or /proc unavailable: nothing to sweep
  }
  const found: number[] = [];
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid) continue;
    try {
      const raw = readFileSync(join("/proc", entry, "environ"), "latin1");
      if (raw.split("\0").includes(needle)) found.push(pid);
    } catch {
      // Process vanished, or EACCES on someone else's process. Either way, skip it.
    }
  }
  return found;
}

/**
 * Kill every process still carrying the marker, and report what was killed.
 *
 * Called after the group kill. Anything returned here escaped the group; that is worth
 * knowing, so the caller can say so in the tool result rather than silently tidying up.
 */
export function sweepMarkedProcesses(markerValue: string): {
  pids: number[];
  names: string[];
} {
  const pids = findMarkedProcesses(markerValue);
  const names: string[] = [];
  for (const pid of pids) {
    let name = `pid ${pid}`;
    try {
      name = readFileSync(join("/proc", String(pid), "comm"), "utf8").trim() || name;
    } catch {
      /* keep the pid-only label */
    }
    try {
      process.kill(pid, "SIGKILL");
      names.push(name);
    } catch {
      /* already gone between the scan and the kill */
    }
  }
  return { pids, names };
}

/** Resolve a pid's executable name, for a message that means something to a human. */
export function processName(pid: number): string {
  try {
    return readFileSync(join("/proc", String(pid), "comm"), "utf8").trim() || String(pid);
  } catch {
    try {
      return readlinkSync(join("/proc", String(pid), "exe"));
    } catch {
      return String(pid);
    }
  }
}
