// Reads a session and, if it's waiting on the engineer, writes the decision as a brief they
// can act on without opening the session. Runs headless Claude Code, so it uses your login.
import { spawn } from "node:child_process";
import { briefSchema } from "../plugin/mcp/brief-schema.mjs";

// Writing a self-contained brief from a long session needs more than a small model.
const MODEL = process.env.DECISIONS_MODEL || "sonnet";

const SCHEMA = briefSchema(["decision", "approval", "question", "review", "next_step", "fyi", "none"]);

const INSTRUCTIONS = `You triage an engineer's many parallel Claude Code sessions. The inbox exists to keep every session moving: for the session below, find what the engineer has to decide, approve or answer, or, when the agent didn't ask, the obvious next step that moves the work forward.

The engineer answers from the inbox without opening the session and remembers none of it. They read your brief, not the transcript, so every decision must be answerable from the brief alone:
- Split what's being asked into decisions, one per independent choice, in the order the session raises them. A bundled ask ("go with my answers to Q1-Q3, add the CI job, and start a new agent?") is several decisions. When it refers to questions or proposals from earlier in the session (Q1-Q3, "my answers", "option b"), find them in the history and make each its own decision with its real options.
- Each decision carries its own context: what it is, why it needs deciding, and every label defined in place. Put the facts that bear on that choice (people's views in their own words, numbers, risks) with it, not elsewhere.
- Options say what would happen. Mark the one the agent recommended, with its reason.
- Refer to the agent as "the agent" and the engineer as "you". Facts come from the conversation; what it doesn't settle goes in missing.

Other rules:
- A session that reports progress or says it's done usually still has a next move: a PR to merge or review, the next planned task to start, a result to check. That's next_step, with that move as one decision. Use fyi only when nothing at all is left to do.
- If background agents are still running and the conversation names something the engineer can do meanwhile, that's the next_step.
- An offered optional next step ("Want me to...?") is a low-urgency decision.
- The current GitHub state, when given, is newer than the conversation. Drop decisions it has made moot (merging or reviewing a PR that has since merged or closed) and don't present them as open.
- If the session is stopped on a permission prompt, the decision is whether to let it run that tool call: what it would do and why. The engineer answers it in the session.`;

export function classify(session) {
  const body = [
    `Session title: ${session.title ?? "(none)"}`,
    `Repo: ${session.cwd}${session.branch ? ` (branch ${session.branch})` : ""}`,
    `Status: ${session.status}`,
    session.history ? `\n## The conversation so far\n\n${session.history}` : "",
    session.said ? `\n## The agent's last message (the current ask)\n\n${clip(session.said, 12000, true)}` : "",
    session.pendingAsk ? `\nThe agent is showing a ${session.pendingAsk.tool} widget:\n${JSON.stringify(session.pendingAsk.input).slice(0, 4000)}` : "",
    session.pendingTool ? `\nThe session is stopped on a permission prompt in the terminal, asking to run ${session.pendingTool.tool}:\n${JSON.stringify(session.pendingTool.input).slice(0, 3000)}` : "",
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
      ["-p", "--model", MODEL, "--no-session-persistence", "--tools", "", "--setting-sources", "", "--output-format", "json", "--json-schema", JSON.stringify(SCHEMA), INSTRUCTIONS],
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
        resolve(res.structured_output);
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
