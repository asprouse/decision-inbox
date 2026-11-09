// Thin wrapper over the herdr CLI. Every call goes through the socket API via `herdr`.
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

async function herdr(args, { json = true } = {}) {
  const { stdout } = await run("herdr", args, { maxBuffer: 32 * 1024 * 1024 });
  if (!json) return stdout;
  return JSON.parse(stdout).result;
}

export async function listAgents() {
  const { agents } = await herdr(["agent", "list"]);
  return agents;
}

export async function prompt(target, text) {
  return herdr(["agent", "prompt", target, text], { json: false });
}

export async function focus(target) {
  return herdr(["agent", "focus", target], { json: false });
}

// Custom pane values show up in herdr's sidebar as $name tokens. They expire after `ttlMs`,
// so if the watcher stops, stale decisions disappear on their own.
export async function setToken(pane, name, value, ttlMs) {
  return herdr(["pane", "report-metadata", pane, "--source", "decision-inbox", "--token", `${name}=${value}`, "--ttl-ms", String(ttlMs)], { json: false });
}

export async function clearToken(pane, name) {
  return herdr(["pane", "report-metadata", pane, "--source", "decision-inbox", "--clear-token", name], { json: false });
}

export async function listWorkspaces() {
  const { workspaces } = await herdr(["workspace", "list"]);
  return workspaces;
}

export async function listPanes(workspace) {
  const { panes } = await herdr(["pane", "list", "--workspace", workspace]);
  return panes;
}

export async function createWorkspace(label, cwd) {
  return herdr(["workspace", "create", "--label", label, "--cwd", cwd, "--no-focus"]);
}

export async function focusWorkspace(id) {
  return herdr(["workspace", "focus", id], { json: false });
}

export async function runInPane(pane, command) {
  return herdr(["pane", "run", pane, command], { json: false });
}

