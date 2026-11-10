#!/usr/bin/env node
// MCP server for the decision inbox. Its one tool, request_decision, takes the session's brief
// for a decision the user has to make. The tool does nothing else: Claude Code records the call,
// brief included, in the session's transcript, and the inbox reads it from there.
import { createInterface } from "node:readline";
import { briefProblems, briefSchema } from "./brief-schema.mjs";

const INSTRUCTIONS = `The user runs many Claude Code sessions at once and answers them from a decision inbox, often without opening this session.

Whenever you end a turn waiting on the user to decide, approve, choose or answer something, call request_decision first, then ask in this session as you normally would: the question, the numbered options and what you recommend. The user may answer here or from the inbox, and may have no browser, so this session alone must be enough to decide.

The user answers from the brief alone and remembers none of this session, so make each decision answerable on its own: one decision per independent choice (a bundle like "go with my answers to Q1-Q3 and start the agent?" is several decisions), each with its context, every label defined where it's used, the facts and people's views that bear on it, and what each option would do. Before filing, check the current state of the PRs you're asking about (gh pr view), so you don't ask about one that has already merged or closed. Make one call per turn, covering everything you're waiting on.`;

const TOOL = {
  name: "request_decision",
  description:
    "File the decision you need from the user in their decision inbox, as a self-contained brief. Call it whenever you end a turn waiting on the user to decide, approve, choose or answer something; then ask the question here too, with the numbered options, and end your turn.",
  inputSchema: briefSchema(["decision", "approval", "question", "review"]),
};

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
    const a = params.arguments ?? {};
    const problems = briefProblems(a);
    if (problems.length) return { isError: true, content: [{ type: "text", text: `Not filed: ${problems.join("; ")}.` }] };
    return { content: [{ type: "text", text: "Filed in the decision inbox. Now ask the question in this session too, with the numbered options and your recommendation, since the user may answer here; then end your turn." }] };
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
