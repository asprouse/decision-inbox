#!/usr/bin/env node
// MCP server for the decision inbox. Its one tool, request_decision, takes the session's brief
// for a decision the user has to make. The tool does nothing else: Claude Code records the call,
// brief included, in the session's transcript, and the inbox reads it from there.
import { createInterface } from "node:readline";
import { BRIEF_RULES, briefProblems, briefSchema } from "./brief-schema.mjs";

const INSTRUCTIONS = `The user runs many Claude Code sessions at once and answers them from a decision inbox, often without opening this session.

Whenever you end a turn waiting on the user to decide, approve, choose or answer something, call request_decision first, then ask in this session as you normally would: the question, the numbered options and what you recommend. The user may answer here or from the inbox, and may have no browser, so this session alone must be enough to decide. Before filing, check the current state of the PRs you're asking about (gh pr view), so you don't ask about one that has already merged or closed.

The user answers from the brief alone and remembers none of this session, so make every decision answerable on its own. Make one call per turn, covering everything still waiting on the user, not only this turn's question.

${BRIEF_RULES}`;

const TOOL = {
  name: "request_decision",
  description:
    "File the decision you need from the user in their decision inbox, as a self-contained brief. Call it whenever you end a turn waiting on the user to decide, approve, choose or answer something; then ask the question here too, with the numbered options, and end your turn.",
  // open_items is optional here: the inbox keeps each session's full list of open asks itself.
  inputSchema: (() => {
    const schema = briefSchema(["decision", "approval", "question", "review"]);
    return { ...schema, required: schema.required.filter((k) => k !== "open_items") };
  })(),
};

// Briefs in the older single-question shape (question, options, recommended_option) are one
// decision. Sessions that started before the format changed keep filing them that way.
function normalize(a) {
  const b = { ...a };
  for (const k of ["decisions", "open_items", "options"]) if (typeof b[k] === "string") try { b[k] = JSON.parse(b[k]); } catch {}
  if (!Array.isArray(b.decisions) && b.question) {
    b.decisions = [{ title: b.headline ?? "", question: b.question, context: b.context ?? "", facts: b.terms ?? [], options: b.options ?? [], recommended: b.recommended_option ?? 0, reason: b.recommendation ?? "", quote: "", refs: [] }];
  }
  return b;
}

const send = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...msg })}\n`);

const handlers = {
  initialize: (params) => ({
    protocolVersion: params?.protocolVersion ?? "2025-06-18",
    capabilities: { tools: {} },
    serverInfo: { name: "decisions", version: "0.1.0" },
    instructions: INSTRUCTIONS,
  }),
  "tools/list": () => ({ tools: [TOOL] }),
  "tools/call": (params) => {
    if (params?.name !== TOOL.name) throw Object.assign(new Error(`unknown tool ${params?.name}`), { code: -32602 });
    // Never rejected: the inbox reads the call from the transcript into the session's list of open
    // asks whatever its shape, so refusing it only made sessions retry. Gaps come back as advice.
    const problems = briefProblems(normalize(params.arguments ?? {})).filter((p) => !p.startsWith("open item"));
    const advice = problems.length ? ` For next time: ${problems.join("; ")}.` : "";
    return { content: [{ type: "text", text: `Filed in the decision inbox.${advice} Now ask the question in this session too, with the numbered options and your recommendation, since the user may answer here; then end your turn.` }] };
  },
  ping: () => ({}),
};

createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ id: null, error: { code: -32700, message: "parse error" } });
  }
  if (msg.id === undefined) return; // a notification, e.g. notifications/initialized
  const handler = handlers[msg.method];
  if (!handler) return send({ id: msg.id, error: { code: -32601, message: `no method ${msg.method}` } });
  try {
    send({ id: msg.id, result: handler(msg.params) });
  } catch (e) {
    send({ id: msg.id, error: { code: e.code ?? -32603, message: e.message } });
  }
});
