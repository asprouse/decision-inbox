// Reads a session and, if it's waiting on the engineer, writes the decision as a brief they
// can act on without opening the session. Runs headless Claude Code, so it uses your login.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./config.mjs";
import { BRIEF_RULES, briefSchema } from "../plugin/mcp/brief-schema.mjs";

// Writing a self-contained brief from a long session needs more than a small model.
const MODEL = process.env.DECISIONS_MODEL || "sonnet";
// Not low: at low effort the model sometimes skips thinking and briefs only the latest message.
const EFFORT = process.env.DECISIONS_EFFORT || "medium";

const SCHEMA = briefSchema(["decision", "approval", "question", "review", "next_step", "fyi", "none"]);

export const INSTRUCTIONS = `You triage an engineer's many parallel Claude Code sessions. The inbox exists to keep every session moving: for the session below, find what's waiting on the engineer (the user) and write it as a brief they can act on without opening the session. They remember none of it, so every decision must be answerable from the brief alone.

${BRIEF_RULES}

Also:
- Refer to the agent as "the agent" and the engineer as "you". Facts come from the conversation.
- A session that reports progress or says it's done usually still has a next move: a PR to merge or review, the next planned task to start, a result to check. That's next_step, with that move as a decision. Use fyi only when nothing at all is left to do.
- If background agents are still running and the conversation names something the engineer can do meanwhile, that's the next_step.
- The current GitHub state, when given, is newer than the conversation. Drop decisions it has made moot (merging or reviewing a PR that has since merged or closed).
- If the session is stopped on a permission prompt, the decision is whether to let it run that tool call: what it would do and why. The engineer answers it in the session.`;

// What counts as a decision, in the engineer's own words: written from their calibration answers.
const RULE = (() => {
  try {
    return readFileSync(join(ROOT, "eval", "rule.md"), "utf8");
  } catch {
    return "";
  }
})();

// The live instructions: the brief is written from the list of open asks (see asks.mjs), under
// the engineer's rule. Asks the rule never shows stay out of the decisions.
export const LIST_INSTRUCTIONS = `${INSTRUCTIONS}

You're also given a list of every open ask found in the whole session, each with how many of the engineer's messages have gone by since it was raised. Check each against the conversation. Every ask still waiting on the engineer that the rule below says to show needs its own decision, whether it was raised in the last message or long before; restate the details it depends on, since the engineer won't remember them. Asks the rule says never to show go in open_items only, never as decisions. Asks marked expired go after all the others, or into open_items alone if the decisions are already many.
${RULE ? `\nThe engineer wrote their own rule for what belongs in their inbox. Where it differs from the above, it wins.\n\n<rule>\n${RULE}\n</rule>` : ""}`;

export function classify(session, { instructions = session.ledger ? LIST_INSTRUCTIONS : INSTRUCTIONS } = {}) {
  const body = [
    `Session title: ${session.title ?? "(none)"}`,
    `Repo: ${session.cwd}${session.branch ? ` (branch ${session.branch})` : ""}`,
    `Status: ${session.status}`,
    session.history ? `\n## The conversation so far\n\n${session.history}` : "",
    session.said ? `\n## The agent's last message (the current ask)\n\n${clip(session.said, 12000, true)}` : "",
    session.pendingAsk ? `\nThe agent is showing a ${session.pendingAsk.tool} widget:\n${JSON.stringify(session.pendingAsk.input).slice(0, 4000)}` : "",
    session.pendingTool ? `\nThe session is stopped on a permission prompt in the terminal, asking to run ${session.pendingTool.tool}:\n${JSON.stringify(session.pendingTool.input).slice(0, 3000)}` : "",
    session.ledger ? `\n## Every open ask in the session, from a first read (check each against the conversation)\n${session.ledger}` : "",
    session.yourMove ? `\nThe agent's turn has ended; background agents it started are still running.` : "",
    session.prStates && Object.keys(session.prStates).length
      ? `\n## Current GitHub state of the PRs and issues mentioned (live, newer than the conversation)\n${Object.entries(session.prStates)
          .filter(([, v]) => v)
          .map(([ref, v]) => `- ${ref}: ${v.state === "MERGED" ? `merged ${v.at}` : v.state === "CLOSED" ? `closed ${v.at}` : "open"} — ${v.title}`)
          .join("\n")}`
      : "",
  ].join("\n");

  return new Promise((resolve, reject) => {
    const child = spawn(
      "claude",
      ["-p", "--model", MODEL, "--effort", EFFORT, "--no-session-persistence", "--tools", "", "--setting-sources", "", "--output-format", "json", "--json-schema", JSON.stringify(SCHEMA), instructions],
      { stdio: ["pipe", "pipe", "pipe"], cwd: process.env.TMPDIR || "/tmp", env: loginOnlyEnv() },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => {
      try {
        const res = JSON.parse(out);
        if (res.is_error || !res.structured_output) throw new Error(res.result || "no structured output");
        resolve(Object.defineProperty(res.structured_output, "_run", { value: { cost: res.total_cost_usd, secs: res.duration_ms / 1000 } }));
      } catch (e) {
        reject(new Error(`classify failed (exit ${code}): ${e.message} ${err.slice(0, 300)}`));
      }
    });
    child.stdin.end(body);
  });
}

// Summaries run on your Claude Code login, never an API key, even if one is set in the
// environment the server was started from.
function loginOnlyEnv() {
  const env = { ...process.env, DECISION_INBOX_CLASSIFIER: "1" };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  return env;
}

function clip(s, n, keepEnd = false) {
  if (s.length <= n) return s;
  return keepEnd ? `…${s.slice(-n)}` : `${s.slice(0, n)}…`;
}
