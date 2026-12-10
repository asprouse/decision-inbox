// Reads Claude Code transcripts (~/.claude/projects/<cwd-slug>/<session>.jsonl) into turns: each
// prompt you typed, what the agent wrote back, and whether the turn has ended. These are the facts
// everything else is built on; nothing here calls a model.
import { open, readdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const PROJECTS = join(homedir(), ".claude", "projects");

export async function findTranscript(sessionId, cwd) {
  if (cwd) {
    const guess = join(PROJECTS, cwd.replace(/[^A-Za-z0-9]/g, "-"), `${sessionId}.jsonl`);
    if (await exists(guess)) return guess;
  }
  for (const dir of await readdir(PROJECTS)) {
    const p = join(PROJECTS, dir, `${sessionId}.jsonl`);
    if (await exists(p)) return p;
  }
  return null;
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

// Transcripts are append-only and grow to tens of megabytes, so each one is read once and then
// only from where the last read stopped. Entries are kept slim: just the fields used here.
const cache = new Map(); // path → { offset, entries, title, branch }

export async function readEntries(path) {
  const st = await stat(path);
  let c = cache.get(path);
  if (!c || st.size < c.offset) c = { offset: 0, entries: [], title: null, branch: null };
  if (st.size > c.offset) {
    const fh = await open(path, "r");
    try {
      const buf = Buffer.alloc(st.size - c.offset);
      await fh.read(buf, 0, buf.length, c.offset);
      // Stop at the last complete line; a line still being written is read next time.
      const lastNewline = buf.lastIndexOf(0x0a);
      if (lastNewline >= 0) {
        for (const line of buf.subarray(0, lastNewline).toString("utf8").split("\n")) {
          if (!line) continue;
          let e;
          try {
            e = JSON.parse(line);
          } catch {
            continue;
          }
          if (e.type === "ai-title" && e.aiTitle) c.title = e.aiTitle;
          if (e.type === "custom-title" && e.customTitle) c.title = e.customTitle;
          if (e.gitBranch) c.branch = e.gitBranch;
          const slim = slimEntry(e);
          if (slim) c.entries.push(slim);
        }
        c.offset += lastNewline + 1;
      }
    } finally {
      await fh.close();
    }
  }
  cache.set(path, c);
  return c;
}

// Keeps prompts, the agent's text, tool calls (inputs capped; question widgets whole) and which
// calls have results. Drops tool output, thinking, snapshots and other bookkeeping.
const WIDGETS = /^(AskUserQuestion|ExitPlanMode)$/;
function slimEntry(e) {
  if (e.type !== "user" && e.type !== "assistant") return null;
  const c = e.message?.content;
  let content = c;
  if (Array.isArray(c)) {
    content = c
      .map((b) => {
        if (b.type === "text") return { type: "text", text: b.text };
        if (b.type === "tool_result") return { type: "tool_result", tool_use_id: b.tool_use_id };
        if (b.type === "tool_use") return { type: "tool_use", id: b.id, name: b.name, input: WIDGETS.test(b.name) ? b.input : JSON.stringify(b.input ?? {}).slice(0, 2000) };
        return null;
      })
      .filter(Boolean);
  }
  return {
    type: e.type,
    uuid: e.uuid,
    promptId: e.promptId,
    timestamp: e.timestamp,
    isSidechain: e.isSidechain,
    isMeta: e.isMeta,
    promptSource: e.promptSource,
    // The summary a compacted session continues from: written by Claude Code, not a prompt.
    injected: Boolean(e.isCompactSummary || e.isVisibleInTranscriptOnly),
    message: { content, stop_reason: e.message?.stop_reason },
  };
}

// A user entry is a prompt: typed by you (or sent from the inbox), not a tool result, injected
// meta text, or a system message such as a background task's notification.
function promptText(entry) {
  if (entry.type !== "user" || entry.isSidechain || entry.isMeta || entry.injected || entry.promptSource === "system") return null;
  const c = entry.message?.content;
  const text =
    typeof c === "string"
      ? c
      : Array.isArray(c) && !c.some((b) => b.type === "tool_result")
        ? c.filter((b) => b.type === "text").map((b) => b.text).join("\n")
        : null;
  if (!text || text.startsWith("<local-command") || text.startsWith("<command-stdout")) return null;
  return text;
}

// A turn the inbox asked for (an explainer) or /explain: not an answer, and asks nothing.
export const isExplainPrompt = (text) =>
  /^\[decision-inbox explain /.test(text) || /<command-name>\/(decisions:)?explain<\/command-name>/.test(text) || /^\/(decisions:)?explain\b/.test(text);

// The agent's words in an entry, with a question widget's content written out.
function agentText(entry) {
  if (entry.type !== "assistant" || entry.isSidechain || !Array.isArray(entry.message?.content)) return "";
  return entry.message.content
    .map((b) => (b.type === "text" ? b.text : b.type === "tool_use" && WIDGETS.test(b.name) ? `[asks with a ${b.name} widget] ${JSON.stringify(b.input).slice(0, 4000)}` : ""))
    .filter(Boolean)
    .join("\n");
}

// The closing message: the text after the turn's last tool call, the part written for you.
function finalMessage(entries) {
  let parts = [];
  for (const e of entries) {
    if (e.type !== "assistant" || e.isSidechain || !Array.isArray(e.message?.content)) continue;
    for (const b of e.message.content) {
      if (b.type === "tool_use" && !WIDGETS.test(b.name)) parts = [];
      else if (b.type === "text" && b.text.trim()) parts.push(b.text);
    }
  }
  return parts.join("\n\n");
}

// The tool call a stopped session is waiting on: the last one with no result yet.
function pendingTool(entries) {
  const answered = new Set();
  for (const e of entries) {
    const c = e.message?.content;
    if (e.type === "user" && Array.isArray(c)) for (const b of c) if (b.type === "tool_result") answered.add(b.tool_use_id);
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    const c = entries[i].message?.content;
    if (entries[i].type !== "assistant" || entries[i].isSidechain || !Array.isArray(c)) continue;
    const call = c.findLast?.((b) => b.type === "tool_use" && !answered.has(b.id));
    if (call) return { tool: call.name, input: call.input };
  }
  return null;
}

// The session as turns. A turn starts at a prompt and runs until the next one. Its end (endKey)
// is the uuid of its last main-thread entry once that is the agent's end_turn; a turn that goes
// on after a background agent reports back ends again, with a new endKey.
export async function sessionTurns(sessionId, cwd) {
  const path = await findTranscript(sessionId, cwd);
  if (!path) return null;
  const { entries, title, branch } = await readEntries(path);
  const turns = [];
  let cur = null;
  for (const e of entries) {
    const p = promptText(e);
    if (p) {
      cur = { key: e.promptId ?? e.uuid, prompt: p, at: e.timestamp, explain: isExplainPrompt(p), entries: [] };
      turns.push(cur);
    } else if (cur) cur.entries.push(e);
  }
  const out = turns.map((t, n) => {
    const main = t.entries.filter((e) => !e.isSidechain && !e.injected);
    const last = main.at(-1);
    const ended = n < turns.length - 1 || (last?.type === "assistant" && last.message?.stop_reason === "end_turn");
    return {
      key: t.key,
      prompt: t.prompt,
      at: t.at,
      explain: t.explain,
      ended,
      endKey: ended ? (last?.uuid ?? t.key) : null,
      endedAt: ended ? (last?.timestamp ?? t.at) : null,
      text: main.map(agentText).filter(Boolean).join("\n\n"),
      final: finalMessage(main),
    };
  });
  const lastTurn = turns.at(-1);
  return {
    path,
    title,
    branch,
    turns: out,
    // What a blocked session is stopped on, from the turn that's running.
    pendingTool: lastTurn && !out.at(-1).ended ? pendingTool(lastTurn.entries) : null,
    lastAt: entries.at(-1)?.timestamp ?? null,
  };
}
