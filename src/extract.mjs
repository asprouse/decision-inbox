// The two model calls, both small and both plain JSON in one turn (Claude Code's --json-schema
// retries a rejected answer with a large hidden context). They run on your Claude Code login.
//   extract: when a turn ends, the questions it puts to you, each matched to an open one it repeats.
//   settle:  when you reply in the terminal, which open questions your reply settles.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT } from "./config.mjs";

const EXTRACT_MODEL = process.env.DECISIONS_MODEL || "sonnet";
const SETTLE_MODEL = process.env.DECISIONS_SETTLE_MODEL || "haiku";

// What counts as a decision, in your own words (written from your calibration answers).
const RULE = (() => {
  try {
    return readFileSync(join(ROOT, "eval", "rule.md"), "utf8");
  } catch {
    return "";
  }
})();

function call(model, system, body, effort = "medium") {
  return new Promise((ok, fail) => {
    const env = { ...process.env, DECISION_INBOX_CLASSIFIER: "1" };
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
    const args = ["-p", "--model", model, "--no-session-persistence", "--max-turns", "1", "--tools", "", "--setting-sources", "", "--output-format", "json", "--system-prompt", system, "Answer from the input."];
    if (effort) args.splice(3, 0, "--effort", effort);
    const p = spawn("claude", args, { cwd: process.env.TMPDIR || "/tmp", env });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("error", fail);
    p.on("close", () => {
      try {
        const r = JSON.parse(out);
        if (r.is_error) throw new Error(String(r.result).slice(0, 300));
        const text = String(r.result ?? "").trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
        const value = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
        ok({ value, cost: r.total_cost_usd ?? 0, secs: (r.duration_ms ?? 0) / 1000 });
      } catch (e) {
        fail(new Error(`${model}: ${e.message} ${out.slice(0, 200)}`));
      }
    });
    p.stdin.end(body);
  });
}

const EXTRACT = `An engineer runs many Claude Code sessions and answers them from an inbox, without opening the session and remembering none of it. You're given one turn of a session: the engineer's message that started it, everything the agent wrote back, and the questions already open from earlier turns. Return the questions this turn leaves waiting on the engineer.

What is a question:
- Something only the engineer can settle: a question, a choice, an approval, an offer ("want me to…?"), a proposed next step awaiting their go-ahead, an action only they can take (merge, sign in, grant access).
- Not: what the agent says it will do ("I'll fix it in #11304"), waiting for an event ("tell me when it's reviewed and I'll run it"), work handed to someone else, or anything the agent settled itself.
- When the agent lays out alternatives and asks to go ahead with the one it recommends ("I recommend 1. Should I build it?"), that's one question, the choice. A follow-up is its own question only if it needs its own answer ("and who signs in?").
- One per independent choice: split bundles, never offer options that combine answers to different questions.

For each question:
- sameAs: the id of the open question it repeats (the same choice, even if reworded), or null.
- tier, under the engineer's rule below: must (always show), may (only if nothing bigger is waiting), not (never show).
- title (2-5 words), question (plain, under 20 words), context (1-2 sentences of background: what it's about, labels defined; never the options or the recommendation), facts (0-3, only what neither the context nor the options say; usually none), options (the agent's choices, or the real ones if it gave none: label; consequence in one short sentence that doesn't restate the label; reply, the short text the engineer sends to pick it), recommended (1-based, 0 for none), reason (one short sentence), quote (the agent's sentence that asks it, copied exactly), refs (GitHub PRs/issues it acts on, as owner/repo#number; empty if none).

Also return settled: ids of open questions this turn shows are done or moot (the agent did it, or says it no longer applies). Open questions the turn doesn't mention stay open: return nothing for them.

headline: the most important thing waiting on the engineer now, under 12 words (or what the session is doing, if nothing is). situation: where the session stands, one or two sentences.

Reply with only JSON: {"headline": "", "situation": "", "questions": [{"sameAs": null, "tier": "must", "title": "", "question": "", "context": "", "facts": [], "options": [{"label": "", "consequence": "", "reply": ""}], "recommended": 0, "reason": "", "quote": "", "refs": []}], "settled": []}
${RULE ? `\n<rule>\n${RULE}\n</rule>` : ""}`;

// The questions a finished turn leaves on you. open: [{ id, question }] still open from before.
export async function extract({ prompt, text, open }) {
  const body = `<engineer_message>\n${prompt.slice(0, 4000)}\n</engineer_message>\n\n<agent_turn>\n${text.length > 20_000 ? `…${text.slice(-20_000)}` : text}\n</agent_turn>\n\n<open_questions>\n${open.map((a) => `- ${a.id}: ${a.question}`).join("\n") || "(none)"}\n</open_questions>`;
  const r = await call(EXTRACT_MODEL, EXTRACT, body);
  const v = r.value;
  return {
    headline: String(v.headline ?? ""),
    situation: String(v.situation ?? ""),
    questions: (Array.isArray(v.questions) ? v.questions : []).filter((q) => q?.question),
    settled: (Array.isArray(v.settled) ? v.settled : []).map(String),
    cost: r.cost,
    secs: r.secs,
  };
}

const SETTLE = `An engineer replied to a Claude Code session in its terminal. Below are the questions the session had open, and the reply. Which questions does the reply settle? A reply settles a question when it answers it, decides it, approves or rejects it, or makes it moot, including with a condition ("wait until #254 is reviewed" settles "run the swap now or after review?"). A reply about something else, or a new instruction that leaves a question unanswered, settles nothing. Reply with only JSON: {"settled": ["id", …]}`;

// Which of the open questions a reply typed in the terminal settles.
export async function settle({ reply, open }) {
  const body = `<open_questions>\n${open.map((a) => `- ${a.id}: ${a.question}${a.options?.length ? ` (options: ${a.options.map((o) => o.label).join(" / ")})` : ""}`).join("\n")}\n</open_questions>\n\n<reply>\n${reply.slice(0, 4000)}\n</reply>`;
  const r = await call(SETTLE_MODEL, SETTLE, body, null);
  const ids = new Set(open.map((a) => a.id));
  return { settled: (Array.isArray(r.value.settled) ? r.value.settled : []).map(String).filter((id) => ids.has(id)), cost: r.cost, secs: r.secs };
}
