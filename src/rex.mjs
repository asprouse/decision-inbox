// The terminal the sessions run in: Rex (https://rex.superlogical.com), through its CLI.
//
// A Claude session is a Rex terminal block whose foreground program is `claude`. Rex reports
// the process ID; Claude Code writes ~/.claude/sessions/<pid>.json with the session's ID, which
// is how a block is tied to its transcript. Its status (working, blocked, done, idle) is what
// Claude Code reports itself with OSC 7501, which Rex keeps per block.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
// Rex's own up-to-date copy (on the PATH in Rex terminals), else the one inside the app.
const CLIS = [join(homedir(), "Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex"), "/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex"];
export const REX = process.env.REX_BIN || CLIS.find((p) => existsSync(p)) || "rex";
const CLAUDE_SESSIONS = join(homedir(), ".claude", "sessions");

export async function rex(args, { json = true, input } = {}) {
  const p = run(REX, ["--autostart=false", ...args], { maxBuffer: 32 * 1024 * 1024, timeout: 15_000 });
  if (input != null) p.child.stdin.end(input);
  const { stdout } = await p;
  return json ? JSON.parse(stdout) : stdout;
}
const api = (method, params) => rex(["api", "call", method, JSON.stringify(params)]);

// Which Rex session holds each block, from the last listing (block.event needs both).
const sessionOf = new Map();

// Claude Code's own record of a running session, by process ID: { sessionId, cwd, name, status }.
async function claudeSession(pid) {
  try {
    return JSON.parse(await readFile(join(CLAUDE_SESSIONS, `${pid}.json`), "utf8"));
  } catch {
    return null;
  }
}

// Rex's program status, in the words the inbox uses.
function statusOf(records) {
  const r = (records ?? []).filter((x) => x.app === "claude-code" || x.effective_app === "claude-code").at(-1) ?? (records ?? []).at(-1);
  const s = r?.state;
  return s === "working" || s === "blocked" || s === "idle" || s === "done" ? s : s === "error" ? "blocked" : "unknown";
}

// Every Claude session running in Rex, shaped as the inbox reads agents:
// { pane_id (block), rex_session, agent: "claude", agent_session: { value }, agent_status, cwd,
//   focused (the focused block of its session's active window), terminal_title_stripped }.
// Listing costs a CLI call per session and two per pane, and a rescan asks several times in a
// row, so callers within a moment of each other share one listing.
const FRESH_MS = 1500;
let last = null; // { at, promise }
export function listAgents({ fresh = false } = {}) {
  if (!fresh && last && Date.now() - last.at < FRESH_MS) return last.promise;
  const promise = listAgentsNow();
  last = { at: Date.now(), promise };
  promise.catch(() => (last = null));
  return promise;
}

async function listAgentsNow() {
  const { sessions = [] } = await rex(["ls", "--json"]);
  const perSession = await Promise.all(
    sessions.map(async (s) => {
      const view = await rex(["session", "inspect", s.session_id, "--json"]).catch(() => null);
      if (!view) return [];
      const blocks = view.windows.flatMap((w) =>
        w.layers.flatMap((l) => l.blocks.filter((b) => b.creator_name === "com.superlogical.terminal").map((b) => ({ ...b, window: w }))),
      );
      const found = await Promise.all(
        blocks.map(async (b) => {
          const proc = await rex(["block", "call", "-s", s.session_id, "-b", b.block_id, "process"]).catch(() => null);
          // Claude in the foreground, or running a tool (then it's an ancestor of the foreground).
          const claude = [proc?.foreground, ...(proc?.ancestors ?? [])].find((p) => p?.name === "claude");
          if (!claude) return null;
          const cs = await claudeSession(claude.pid);
          if (!cs?.sessionId) return null;
          const st = await rex(["block", "call", "-s", s.session_id, "-b", b.block_id, "program_status"]).catch(() => ({}));
          sessionOf.set(b.block_id, s.session_id);
          return {
            pane_id: b.block_id,
            rex_session: s.session_id,
            rex_session_label: s.label,
            agent: "claude",
            agent_session: { value: cs.sessionId },
            agent_status: statusOf(st.records),
            cwd: cs.cwd ?? claude.cwd,
            pid: claude.pid,
            focused: b.window.window_id === view.active_window_id && b.window.focused_block_id === b.block_id,
            terminal_title_stripped: cs.name || b.label || s.label,
          };
        }),
      );
      return found.filter(Boolean);
    }),
  );
  return perSession.flat();
}

async function sessionFor(block) {
  if (!sessionOf.has(block)) await listAgents({ fresh: true });
  const s = sessionOf.get(block);
  if (!s) throw new Error(`no Rex session holds ${block}`);
  return s;
}

// Types a reply into the session and submits it. Pasted, so a reply of several lines arrives as one.
export async function prompt(block, text) {
  const session_id = await sessionFor(block);
  await api("block.event", { session_id, block_id: block, event: { type: "paste", payload: { text } } });
  await new Promise((r) => setTimeout(r, 150));
  await rex(["send-key", "-s", session_id, "-b", block, "enter"], { json: false });
}

// Shows the session's pane in the Rex app and brings the app forward.
export async function focus(block) {
  const session_id = await sessionFor(block);
  await rex(["do", "session.select", `session_id=${session_id}`], { json: false }).catch(() => {});
  await api("session.focus_block", { session_id, block_id: block }).catch(() => {});
  if (process.platform === "darwin") await run("osascript", ["-e", 'tell application "Rex" to activate']).catch(() => {});
}
