#!/usr/bin/env node
// Stop hook: when a turn ends asking the user something without a request_decision brief,
// send the session back once to file it. Never blocks twice in a row, and never in headless runs.
import { readFileSync } from "node:fs";

const allow = () => process.exit(0);

let input;
try {
  input = JSON.parse(readFileSync(0, "utf8"));
} catch {
  allow();
}
if (input.stop_hook_active) allow();
if (process.env.DECISION_INBOX_CLASSIFIER || /sdk|print/i.test(process.env.CLAUDE_CODE_ENTRYPOINT ?? "")) allow();

let entries = [];
try {
  entries = readFileSync(input.transcript_path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
} catch {
  allow();
}

// The turn is everything after the last thing the user typed (not tool results or injected text).
const promptOf = (e) => {
  // Background task notifications and other injected messages are promptSource "system", not you.
  if (e.type !== "user" || e.isSidechain || e.isMeta || e.promptSource === "system") return null;
  const c = e.message?.content;
  if (typeof c === "string") return c;
  if (Array.isArray(c) && !c.some((b) => b.type === "tool_result")) return c.filter((b) => b.type === "text").map((b) => b.text).join("\n") || null;
  return null;
};
let start = -1;
entries.forEach((e, i) => promptOf(e) && (start = i));
const prompt = start >= 0 ? promptOf(entries[start]) : "";
if (/^\[decision-inbox explain /.test(prompt) || /<command-name>\/(decisions:)?explain<\/command-name>/.test(prompt)) allow();

const turn = entries.slice(start + 1).filter((e) => e.type === "assistant" && !e.isSidechain);
const blocks = turn.flatMap((e) => (Array.isArray(e.message?.content) ? e.message.content : []));
if (blocks.some((b) => b.type === "tool_use" && /request_decision$/.test(b.name))) allow();

const lastText = [...blocks].reverse().find((b) => b.type === "text")?.text ?? "";
const ending = lastText.slice(-700);
const asks =
  /\?\s*(\*\*)?\s*$/.test(lastText.trim()) ||
  /\b(want me to|should I|shall I|would you like|do you want|which (one|option|would you|do you)|let me know (if|whether|which)|your call|ok(ay)? to (proceed|merge|push|deploy|go)|go ahead\??|approve)\b/i.test(ending);
if (!asks) allow();

process.stdout.write(
  JSON.stringify({
    decision: "block",
    reason:
      "Your last message waits on the user. They answer from a decision inbox, often without opening this session, so file the brief now: call request_decision once, covering everything you're waiting on, written for someone who hasn't seen this session. Your message above stays as the question in this session, so end your turn with one short line. If you aren't actually waiting on the user, end your turn with one short line instead.",
  }),
);
