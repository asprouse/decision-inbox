// Builds the answer key with the strongest model: three independent readings of each frozen
// session, merged with the existing draft. Items every source agrees on are trusted; the rest
// are flagged for you to settle. The same model later grades briefs against the key.
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FIXTURES, STATUSES } from "./evalset.mjs";

export const KEY_MODEL = process.env.DECISIONS_KEY_MODEL || "claude-fable-5-1";
const RUNS = 3;

const ITEM = {
  type: "object",
  properties: {
    item: { type: "string", description: "Under 15 words, specific (name PRs, tickets, flags)." },
    status: { type: "string", enum: STATUSES },
    minor: { type: "boolean", description: "Small housekeeping: cleanup, cosmetic, optional nice-to-haves." },
    evidence: { type: "string", description: "An exact quote, 5-40 words, copied from the transcript, showing the item and its status." },
    note: { type: "string", description: "Why this status; for other_session or waiting_on_others, who has it." },
  },
  required: ["item", "status", "minor", "evidence", "note"],
};

const READ = `You are building an answer key for a tool that tells an engineer what their Claude Code session is waiting on them for. Read the whole transcript below and list every open item as of its end: asks of the engineer, proposed next steps, unresolved questions, things waiting on other people, work handed to another session or agent, and items that were open earlier but are now resolved (mark those done).

Statuses:
- waiting_on_you: only the engineer can move it (a decision, approval, answer, or an action only they can take, such as merging or reviewing). A question only the engineer can settle counts even when phrased as unknown ("who owns X?").
- other_session: handed to another session, workspace or agent that now owns it.
- waiting_on_others: waiting on a named other person or external event (a reviewer, CI, a customer, a running background agent).
- done: resolved or no longer relevant by the end.

One item per independent thing: split bundles; no duplicates. Evidence must be an exact quote from the transcript. Be exhaustive: this is the reference other tools are graded against.`;

const MERGE = `Several independent readings of the same session each listed its open items. Line them up: group the items that refer to the same open thing, even when worded differently, and give each group one canonical wording. For each group record which readings found it and the status each gave. Keep every group, including those found by only one reading.`;

const MERGED = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          item: { type: "string", description: "Canonical wording, under 15 words." },
          found_by: { type: "array", items: { type: "string" }, description: "Labels of the readings that list this item." },
          statuses: { type: "array", items: { type: "object", properties: { reading: { type: "string" }, status: { type: "string", enum: STATUSES } }, required: ["reading", "status"] } },
          minor_votes: { type: "integer", description: "How many readings marked it minor." },
          evidence: { type: "string", description: "The best exact quote among the readings." },
          note: { type: "string", description: "One sentence: what it is and why, or where the readings disagree." },
        },
        required: ["item", "found_by", "statuses", "minor_votes", "evidence", "note"],
      },
    },
  },
  required: ["items"],
};

function claude(prompt, body, schema, effort = "max") {
  return new Promise((ok, fail) => {
    const p = spawn("claude", ["-p", "--model", KEY_MODEL, "--effort", effort, "--no-session-persistence", "--tools", "", "--setting-sources", "", "--output-format", "json", "--json-schema", JSON.stringify(schema), prompt], { cwd: process.env.TMPDIR || "/tmp", env: { ...process.env, DECISION_INBOX_CLASSIFIER: "1" } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("close", () => {
      try {
        const r = JSON.parse(out);
        if (r.is_error || !r.structured_output) throw new Error(r.result || "no structured output");
        ok({ result: r.structured_output, cost: r.total_cost_usd, secs: r.duration_ms / 1000 });
      } catch (e) {
        fail(new Error(`${KEY_MODEL}: ${e.message} ${out.slice(0, 200)}`));
      }
    });
    p.stdin.end(body);
  });
}

export async function buildKey(name, log = console.log) {
  const dir = join(FIXTURES, name);
  const [history, said, draft] = await Promise.all([readFile(join(dir, "history.txt"), "utf8"), readFile(join(dir, "said.txt"), "utf8"), readFile(join(dir, "draft.json"), "utf8").then(JSON.parse).catch(() => null)]);
  const transcript = `${history}\n\n## The agent's last message\n\n${said}`;
  const verify = (q) => !q || transcript.includes(q.trim()) || history.includes(q.trim()) || said.includes(q.trim());

  // Three independent readings, in parallel. Transcript first, instructions last.
  const readings = await Promise.all(
    Array.from({ length: RUNS }, (_, k) => claude(READ, `<transcript>\n${transcript}\n</transcript>\n\nList the open items now.`, { type: "object", properties: { items: { type: "array", items: ITEM } }, required: ["items"] }).then((r) => ({ label: `fable-${k + 1}`, ...r }))),
  );
  const sources = [...readings.map((r) => ({ label: r.label, items: r.result.items })), ...(draft ? [{ label: "opus-draft", items: draft.items }] : [])];
  for (const r of readings) log(`  ${r.label}: ${r.result.items.length} items, ${r.secs.toFixed(0)}s, $${r.cost.toFixed(2)}`);

  // Merge across all sources, at lower effort: lining up items is easier than finding them.
  const listing = sources.map((s) => `<reading label="${s.label}">\n${s.items.map((x) => `- [${x.status}${x.minor ? ", minor" : ""}] ${x.item} — "${x.evidence}"`).join("\n")}\n</reading>`).join("\n\n");
  const merged = await claude(MERGE, `${listing}\n\nLine these up now.`, MERGED, "high");
  log(`  merge: ${merged.result.items.length} groups, ${merged.secs.toFixed(0)}s, $${merged.cost.toFixed(2)}`);

  // Agreement: found by every source, one status. Anything else is for you to settle.
  const n = sources.length;
  const items = merged.result.items.map((g, k) => {
    const votes = {};
    for (const s of g.statuses) votes[s.status] = (votes[s.status] ?? 0) + 1;
    const [status, top] = Object.entries(votes).sort((a, b) => b[1] - a[1])[0] ?? ["waiting_on_you", 0];
    const found = new Set(g.found_by).size;
    const flags = [];
    if (found < n) flags.push(`found by ${found} of ${n}`);
    if (Object.keys(votes).length > 1) flags.push(`status split: ${Object.entries(votes).map(([s, c]) => `${c} ${s}`).join(", ")}`);
    if (g.minor_votes > 0 && g.minor_votes < found) flags.push(`minor in ${g.minor_votes} of ${found}`);
    if (!verify(g.evidence)) flags.push("quote not found in transcript");
    return { id: `k${k + 1}`, item: g.item, status, minor: g.minor_votes * 2 > found, evidence: g.evidence, note: g.note, agreement: { found, of: n, statusVotes: votes, top }, flags };
  });
  const cost = readings.reduce((a, r) => a + r.cost, 0) + merged.cost;
  const out = { name, drafted_by: `${KEY_MODEL} ×${RUNS} + opus draft, merged`, cost, builtAt: new Date().toISOString(), items };
  await writeFile(join(dir, "draft.json"), JSON.stringify(out, null, 2));
  if (draft) await writeFile(join(dir, "draft-opus.json"), JSON.stringify(draft, null, 2));
  return out;
}

// Applies your written rule (eval/rule.md) to a session: every candidate item from the drafts gets a
// status and, when it's waiting on you, a tier. must: the rule says always show. may: only if nothing
// bigger is waiting. not: the rule says never show. Writes key.json; nothing to review item by item.
const TIERED = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          ref: { type: "string", description: "The candidate's id, or 'new' for an item the candidates missed." },
          item: { type: "string", description: "Under 15 words, specific (name PRs, tickets, flags)." },
          status: { type: "string", enum: STATUSES },
          tier: { type: "string", enum: ["must", "may", "not", "none"], description: "For waiting_on_you: must (always show), may (only if nothing bigger is waiting), not (never show). none for other statuses." },
          evidence: { type: "string", description: "An exact quote, 5-40 words, from the transcript." },
          why: { type: "string", description: "Which part of the rule decides it, in one sentence." },
          unclear: { type: "boolean", description: "True only when the rule doesn't settle this item." },
          merged_into: { type: "string", description: "If this candidate is the same thing as another, that one's ref; otherwise empty." },
        },
        required: ["ref", "item", "status", "tier", "evidence", "why", "unclear", "merged_into"],
      },
    },
  },
  required: ["items"],
};

export async function applyRule(name, rule, log = console.log) {
  const dir = join(FIXTURES, name);
  const [history, said, draft] = await Promise.all([readFile(join(dir, "history.txt"), "utf8"), readFile(join(dir, "said.txt"), "utf8"), readFile(join(dir, "draft.json"), "utf8").then(JSON.parse)]);
  const transcript = `${history}\n\n## The agent's last message\n\n${said}`;
  const candidates = draft.items.map((x) => `- ${x.id} [${x.status}] ${x.item} — "${x.evidence}"`).join("\n");
  const prompt = `You are building the answer key for a tool that tells an engineer what their Claude Code session is waiting on them for. Earlier readers listed candidate open items. Using the whole transcript and the engineer's own rule below, settle each candidate as of the end of the transcript: its status, and for items waiting on the engineer, its tier under the rule. Merge candidates that are the same thing: keep one, and give each duplicate merged_into set to the kept one's ref. Add any open item the candidates missed, with ref 'new'. Status meanings: waiting_on_you (only the engineer can move it), other_session (handed to another session or agent), waiting_on_others (a named person or external event), done (resolved by the end). The transcript is frozen, so you can't check GitHub: judge readiness from what the transcript says.\n\n<rule>\n${rule}\n</rule>`;
  const body = `<transcript>\n${transcript}\n</transcript>\n\n<candidates>\n${candidates}\n</candidates>\n\nSettle every candidate now.`;
  const r = await claude(prompt, body, TIERED, "high");
  const verify = (q) => !q || transcript.includes(q.trim());
  const items = r.result.items.filter((x) => !x.merged_into).map((x, k) => ({ id: x.ref === "new" ? `n${k + 1}` : x.ref, item: x.item, status: x.status, tier: x.status === "waiting_on_you" && x.tier !== "none" ? x.tier : null, evidence: x.evidence, note: x.why, unclear: x.unclear, quoteFound: verify(x.evidence) }));
  const out = { name, builtFrom: "eval/rule.md", model: KEY_MODEL, cost: r.cost, builtAt: new Date().toISOString(), items };
  await writeFile(join(dir, "key.json"), JSON.stringify(out, null, 2));
  const you = items.filter((x) => x.status === "waiting_on_you");
  log(`  ${name}: ${items.length} items · on you: ${you.filter((x) => x.tier === "must").length} must, ${you.filter((x) => x.tier === "may").length} may, ${you.filter((x) => x.tier === "not").length} not · ${items.filter((x) => x.unclear).length} unclear · ${r.secs.toFixed(0)}s $${r.cost.toFixed(2)}`);
  return out;
}
