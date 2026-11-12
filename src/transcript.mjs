// Reads Claude Code transcripts (~/.claude/projects/<cwd-slug>/<session>.jsonl)
// and pulls out the last turn: what you asked, and what the agent said back.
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

// Keeps what the inbox reads: prompts, the agent's text, tool calls (inputs capped) and which
// calls have results. Drops tool output, thinking, snapshots and other bookkeeping.
const KEEP_INPUT = /request_decision$|^AskUserQuestion$|^ExitPlanMode$/;
function slimEntry(e) {
  if (e.type !== "user" && e.type !== "assistant") return null;
  const c = e.message?.content;
  let content = c;
  if (Array.isArray(c)) {
    content = c
      .map((b) => {
        if (b.type === "text") return { type: "text", text: b.text };
        if (b.type === "tool_result") return { type: "tool_result", tool_use_id: b.tool_use_id };
        if (b.type === "tool_use") {
          const input = KEEP_INPUT.test(b.name) ? b.input : JSON.stringify(b.input ?? {}).slice(0, 3000);
          return { type: "tool_use", id: b.id, name: b.name, input };
        }
        return null;
      })
      .filter(Boolean);
  }
  return {
    type: e.type,
    uuid: e.uuid,
    timestamp: e.timestamp,
    isSidechain: e.isSidechain,
    isMeta: e.isMeta,
    promptSource: e.promptSource,
    message: { content, stop_reason: e.message?.stop_reason },
  };
}

// A user entry is a real prompt: typed by you, not a tool result, injected meta text, or a
// system message such as a background task's notification (promptSource "system").
function promptText(entry) {
  if (entry.type !== "user" || entry.isSidechain || entry.isMeta || entry.promptSource === "system") return null;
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

export const isExplainPrompt = (text) =>
  /^\[decision-inbox explain /.test(text) || /<command-name>\/(decisions:)?explain<\/command-name>/.test(text) || /^\/(decisions:)?explain\b/.test(text);

// The brief a session filed with the decisions plugin's request_decision tool, if it did this turn.
function filedBrief(turn) {
  for (let i = turn.length - 1; i >= 0; i--) {
    const c = turn[i].message?.content;
    if (turn[i].type !== "assistant" || turn[i].isSidechain || !Array.isArray(c)) continue;
    const call = c.findLast?.((b) => b.type === "tool_use" && /request_decision$/.test(b.name));
    // Sessions on an older plugin file one question with options; that's one decision. It's only
    // shown until the list has read the turn, which works from the transcript whatever the shape.
    const b = call?.input;
    if (b?.headline && Array.isArray(b.decisions)) return b;
    if (b?.headline && b.question && Array.isArray(b.options))
      return { ...b, decisions: [{ title: b.headline, question: b.question, context: b.context ?? "", facts: b.terms ?? [], options: b.options.map((o) => ({ label: o.label, consequence: o.consequence ?? o.effect ?? "", reply: o.reply ?? o.label })), recommended: b.recommended_option ?? 0, reason: b.recommendation ?? "", quote: "", refs: [] }] };
  }
  return null;
}

function assistantText(entry) {
  if (entry.type !== "assistant" || entry.isSidechain) return "";
  const c = entry.message?.content;
  if (!Array.isArray(c)) return "";
  return c.filter((b) => b.type === "text").map((b) => b.text).join("\n");
}

// The last tool call in the turn that has no result yet: what a blocked session is waiting on
// (a permission prompt, or an AskUserQuestion / ExitPlanMode widget).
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

// Pending AskUserQuestion / ExitPlanMode calls are decisions rendered as widgets.
function pendingToolAsk(entries) {
  const answered = new Set();
  for (const e of entries) {
    const c = e.message?.content;
    if (e.type === "user" && Array.isArray(c)) for (const b of c) if (b.type === "tool_result") answered.add(b.tool_use_id);
  }
  for (let i = entries.length - 1; i >= 0; i--) {
    const c = entries[i].message?.content;
    if (entries[i].type !== "assistant" || !Array.isArray(c)) continue;
    for (const b of c) {
      if (b.type === "tool_use" && ["AskUserQuestion", "ExitPlanMode"].includes(b.name) && !answered.has(b.id)) {
        return { tool: b.name, input: b.input };
      }
    }
  }
  return null;
}

export async function lastTurn(sessionId, cwd) {
  const path = await findTranscript(sessionId, cwd);
  if (!path) return null;
  const { entries, title, branch } = await readEntries(path);

  let promptIdx = -1;
  // An /explain turn explains the decision before it; it isn't a new decision.
  let explainIdx = -1;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const p = promptText(e);
    if (!p) continue;
    if (isExplainPrompt(p)) {
      if (explainIdx < promptIdx) explainIdx = i;
    } else {
      promptIdx = i;
    }
  }
  const end = explainIdx > promptIdx ? explainIdx : entries.length;

  const turn = entries.slice(promptIdx + 1, end);
  const said = finalMessage(turn) || turn.map(assistantText).filter(Boolean).join("\n\n");
  const lastMsg = entries.slice(0, end).reverse().find((e) => (e.type === "assistant" || e.type === "user") && !e.isSidechain);

  return {
    path,
    title,
    branch,
    history: conversation(entries.slice(0, end)),
    parts: conversationParts(entries.slice(0, end)),
    prompt: promptIdx >= 0 ? promptText(entries[promptIdx]) : null,
    // When your last message was sent: the current turn's start.
    promptAt: promptIdx >= 0 ? entries[promptIdx].timestamp : null,
    said,
    pendingAsk: pendingToolAsk(turn),
    pendingTool: pendingTool(turn),
    brief: filedBrief(turn),
    // The main conversation finished its turn, even if background agents are still running.
    turnEnded: lastMsg?.type === "assistant" && lastMsg.message?.stop_reason === "end_turn",
    // The session is in an explain turn for this decision (asked after the last real prompt).
    explaining: explainIdx > promptIdx,
    lastUuid: lastMsg?.uuid ?? null,
    lastAt: lastMsg?.timestamp ?? null,
  };
}

// The agent's closing message: its text after the turn's last tool call. That's the part written
// for you; earlier text in the turn is narration between steps.
function finalMessage(turn) {
  let parts = [];
  for (const e of turn) {
    if (e.type !== "assistant" || e.isSidechain || !Array.isArray(e.message?.content)) continue;
    for (const b of e.message.content) {
      if (b.type === "tool_use") parts = [];
      else if (b.type === "text" && b.text.trim()) parts.push(b.text);
    }
  }
  return parts.join("\n\n");
}

// The conversation as messages, each with the uuid of the entry it came from: what the list of
// open asks is built from, a few new messages at a time.
export function conversationParts(entries) {
  const parts = [];
  for (const e of entries) {
    const p = promptText(e);
    if (p && !isExplainPrompt(p)) parts.push({ uuid: e.uuid, who: "engineer", text: p });
    // Questions asked with a widget (AskUserQuestion, a plan to approve) are asks too, and so is a
    // brief the session filed with request_decision: the list merges it with what it already has.
    const asked = e.type === "assistant" && !e.isSidechain && Array.isArray(e.message?.content) ? e.message.content.filter((b) => b.type === "tool_use" && (["AskUserQuestion", "ExitPlanMode"].includes(b.name) || /request_decision$/.test(b.name))) : [];
    const a = [assistantText(e), ...asked.map((b) => (/request_decision$/.test(b.name) ? `[filed a decision brief] ${JSON.stringify(b.input).slice(0, 8000)}` : `[asks with a ${b.name} widget] ${JSON.stringify(b.input).slice(0, 4000)}`))].filter(Boolean).join("\n");
    if (a) parts.push({ uuid: e.uuid, who: "agent", text: a });
  }
  return parts;
}

// The whole conversation as plain text: your prompts and the agent's replies, without tool
// output. Long sessions keep the opening (what the session is for) and the most recent part.
const HISTORY_CHARS = 90_000;
function conversation(entries) {
  const parts = [];
  for (const e of entries) {
    const p = promptText(e);
    if (p && !isExplainPrompt(p)) parts.push(`### Engineer\n${p}`);
    const a = assistantText(e);
    if (a) parts.push(`### Agent\n${a}`);
  }
  const text = parts.join("\n\n");
  if (text.length <= HISTORY_CHARS) return text;
  const head = text.slice(0, 12_000);
  return `${head}\n\n[… ${text.length - HISTORY_CHARS} characters of the middle of the session omitted …]\n\n${text.slice(-(HISTORY_CHARS - 12_000))}`;
}

// The last `n` exchanges as plain text, for the walkthrough agent to read more context.
export async function recentContext(sessionId, cwd, n = 6) {
  const path = await findTranscript(sessionId, cwd);
  if (!path) return "";
  const { entries } = await readEntries(path);
  const msgs = [];
  for (const e of entries) {
    const p = promptText(e);
    if (p) msgs.push(`## You\n${p}`);
    const a = assistantText(e);
    if (a) {
      if (msgs.length && msgs[msgs.length - 1].startsWith("## Agent")) msgs[msgs.length - 1] += `\n\n${a}`;
      else msgs.push(`## Agent\n${a}`);
    }
  }
  return msgs.slice(-n).join("\n\n");
}
