// Grades briefs against the answer key: runs the summarizer on each frozen session a few times per
// prompt variant, then matches each brief's decisions to the key's items. The numbers that matter:
// must recall (key items you always want, shown as decisions), "not" items shown anyway, and
// decisions that match nothing in the key.
import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ROOT } from "./config.mjs";
import { classify, INSTRUCTIONS, LIST_INSTRUCTIONS } from "./classify.mjs";
import { FIXTURES, list } from "./evalset.mjs";
import { KEY_MODEL } from "./evalkey.mjs";
import { ageOf } from "./calibrate.mjs";
import * as asks from "./asks.mjs";
import { conversationParts, findTranscript, readEntries } from "./transcript.mjs";

// How much of the end of the conversation the "tail" variant reads; the list covers the rest.
const TAIL_CHARS = 30_000;

// A frozen session's messages as the live inbox saw them: the original transcript, cut at the
// snapshot. Its list of open asks is built once (incrementally, like the inbox) and cached.
async function frozenParts(meta) {
  const path = await findTranscript(meta.sessionId, meta.cwd);
  if (!path) return null;
  const { entries } = await readEntries(path);
  return conversationParts(entries.filter((e) => !e.timestamp || e.timestamp <= meta.frozenAt));
}

function tailOf(parts) {
  const out = [];
  let size = 0;
  for (let i = parts.length - 1; i >= 0 && size < TAIL_CHARS; i--) {
    const t = `### ${parts[i].who === "engineer" ? "Engineer" : "Agent"}\n${parts[i].text}`;
    out.unshift(t);
    size += t.length;
  }
  return `[… earlier messages omitted; the list of open asks covers them …]\n\n${out.join("\n\n")}`;
}

// An ask left unanswered through this many of your messages has been passed over.
const EXPIRES = 15;

const RESULTS = join(ROOT, "eval", "results");

export async function variants() {
  const rule = await readFile(join(ROOT, "eval", "rule.md"), "utf8");
  return {
    current: INSTRUCTIONS,
    listfirst: LIST_INSTRUCTIONS,
    live: LIST_INSTRUCTIONS,
    tail: LIST_INSTRUCTIONS,
    rule: `${INSTRUCTIONS}\n\nThe engineer wrote their own rule for what belongs in their inbox. Where it differs from the above, it wins: leave out what it says never to show, and put what it says to show only if nothing bigger is waiting after everything else.\n\n<rule>\n${rule}\n</rule>`,
  };
}

const GRADE = {
  type: "object",
  properties: {
    decisions: {
      type: "array",
      description: "One entry per brief decision, in order.",
      items: {
        type: "object",
        properties: {
          n: { type: "integer", description: "The decision's 1-based index." },
          key: { type: "array", items: { type: "string" }, description: "The ids of the key items this decision covers; empty if it matches none." },
        },
        required: ["n", "key"],
      },
    },
  },
  required: ["decisions"],
};

const ASKS = {
  type: "object",
  properties: {
    asks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          ask: { type: "string", description: "What the engineer is asked to decide, answer, approve or do, under 20 words, specific." },
          status: { type: "string", enum: ["waiting_on_you", "other_session", "waiting_on_others", "done"] },
          quote: { type: "string", description: "The agent's sentence that raises it, copied exactly, 5-40 words. Use the latest time it was raised." },
        },
        required: ["ask", "status", "quote"],
      },
    },
  },
  required: ["asks"],
};

const LIST = `Read this whole Claude Code session and list every ask of the engineer (the user) that the agent raised: questions, choices, approvals, offers ("want me to…?"), and actions only the engineer can take. Include asks raised early and never answered; an ask the engineer never replied to is still open. For each, say whether it's still waiting on the engineer at the end, handed to another session, waiting on someone else, or done. One entry per independent ask; split bundles. Copy the quote exactly.`;

const squash = (s) => s.replace(/[*\`_>#]/g, "").replace(/\s+/g, " ").trim();

// The first pass: every open ask, each with how many of your messages have gone by since.
async function listAsks(history, said) {
  const transcript = `${history}\n\n### Agent\n${said}`;
  const r = await new Promise((ok, fail) => {
    const p = spawn("claude", ["-p", "--model", "sonnet", "--effort", "medium", "--no-session-persistence", "--tools", "", "--setting-sources", "", "--output-format", "json", "--json-schema", JSON.stringify(ASKS), LIST], { cwd: process.env.TMPDIR || "/tmp", env: { ...process.env, DECISION_INBOX_CLASSIFIER: "1" } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("close", () => { try { const r = JSON.parse(out); if (r.is_error || !r.structured_output) throw new Error(r.result); ok({ ...r.structured_output, cost: r.total_cost_usd, secs: r.duration_ms / 1000 }); } catch (e) { fail(new Error(`list: ${e.message} ${out.slice(0, 200)}`)); } });
    p.stdin.end(`<transcript>\n${transcript}\n</transcript>\n\nList the asks now.`);
  });
  const flat = squash(transcript.replaceAll("### Engineer", "\u0001"));
  const turns = [...flat.matchAll(/\u0001/g)].map((m) => m.index);
  const asks = r.asks.map((a) => {
    const q = squash(a.quote);
    const at = flat.lastIndexOf(q.slice(Math.max(0, Math.floor(q.length / 2) - 20), Math.floor(q.length / 2) + 20));
    const since = at < 0 ? null : turns.filter((t) => t > at).length;
    return { ...a, since };
  });
  const ledger = asks
    .filter((a) => a.status !== "done")
    .map((a) => `- [${a.status}${a.since == null ? "" : a.since >= EXPIRES ? `, expired: ${a.since} of the engineer's messages since` : `, ${a.since} of the engineer's messages since`}] ${a.ask} — "${a.quote}"`)
    .join("\n");
  return { asks, ledger, cost: r.cost, secs: r.secs };
}

function judge(prompt, body) {
  return new Promise((ok, fail) => {
    const p = spawn("claude", ["-p", "--model", KEY_MODEL, "--effort", "medium", "--no-session-persistence", "--tools", "", "--setting-sources", "", "--output-format", "json", "--json-schema", JSON.stringify(GRADE), prompt], { cwd: process.env.TMPDIR || "/tmp", env: { ...process.env, DECISION_INBOX_CLASSIFIER: "1" } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("close", () => {
      try {
        const r = JSON.parse(out);
        if (r.is_error || !r.structured_output) throw new Error(r.result || "no structured output");
        ok({ ...r.structured_output, cost: r.total_cost_usd });
      } catch (e) {
        fail(new Error(`grade: ${e.message} ${out.slice(0, 200)}`));
      }
    });
    p.stdin.end(body);
  });
}

// Which key items each decision covers. Only the decisions count: that's what the inbox shows.
async function grade(key, brief) {
  const keyList = key.items.map((x) => `- ${x.id} [${x.status}${x.tier ? `, ${x.tier}` : ""}] ${x.item}`).join("\n");
  const decisions = (brief.decisions ?? []).map((d, i) => `${i + 1}. ${d.title}: ${d.question}\n   ${d.context}`).join("\n");
  const prompt = `Match a brief's decisions to an answer key of open items from the same session. For each decision, list the key items it covers: the same open thing, even if worded differently or bundled. A decision can cover several items; an item counts as covered only if the decision actually asks about it. If a decision matches nothing, give an empty list.`;
  return judge(prompt, `<key>\n${keyList}\n</key>\n\n<decisions>\n${decisions || "(none)"}\n</decisions>\n\nMatch them now.`);
}

function score(key, brief, g, ages) {
  const byId = new Map(key.items.map((x) => [x.id, x]));
  const covered = new Set(g.decisions.flatMap((d) => d.key).filter((id) => byId.has(id)));
  const must = key.items.filter((x) => x.tier === "must");
  return {
    decisions: brief.decisions?.length ?? 0,
    must: must.length,
    mustHit: must.filter((x) => covered.has(x.id)).length,
    mustMissed: must.filter((x) => !covered.has(x.id)).map((x) => x.item),
    recent: must.filter((x) => (ages[x.id]?.promptsAfter ?? 0) < EXPIRES).length,
    recentHit: must.filter((x) => (ages[x.id]?.promptsAfter ?? 0) < EXPIRES && covered.has(x.id)).length,
    may: key.items.filter((x) => x.tier === "may" && covered.has(x.id)).length,
    notShown: key.items.filter((x) => x.tier === "not" && covered.has(x.id)).map((x) => x.item),
    offKey: g.decisions.filter((d) => !d.key.some((id) => byId.get(id)?.status === "waiting_on_you")).map((d) => brief.decisions[d.n - 1]?.title),
  };
}

async function pool(tasks, n) {
  const out = [];
  let next = 0;
  await Promise.all(Array.from({ length: n }, async () => { while (next < tasks.length) { const k = next++; out[k] = await tasks[k]().catch((e) => ({ error: e.message })); } }));
  return out;
}

export async function run({ runs = 3, only = null, concurrency = 6, log = console.log } = {}) {
  const v = await variants();
  const names = only?.length ? only : Object.keys(v);
  const fixtures = (await list()).filter((f) => f.key);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  await mkdir(join(RESULTS, stamp), { recursive: true });
  const ages = {};
  for (const f of fixtures) {
    ages[f.name] = {};
    for (const x of f.key.items.filter((x) => x.tier === "must")) ages[f.name][x.id] = await ageOf(f.meta, x.evidence);
  }
  // Each frozen session's list, built once and shared by the runs (its cost is reported apart).
  const lists = {};
  if (names.some((n) => n === "live" || n === "tail"))
    await Promise.all(
      fixtures.map(async (f) => {
        const parts = await frozenParts(f.meta);
        const list = await asks.update(`eval-${f.name}`, parts, { log: (m) => log(`  ${f.meta.title.slice(0, 28)}: ${m}`) });
        lists[f.name] = { parts, list };
        log(`  ${f.meta.title.slice(0, 28)}: list of ${list.asks.length} asks, $${list.cost.toFixed(2)}`);
      }),
    );
  const tasks = [];
  for (const f of fixtures)
    for (const variant of names)
      for (let k = 1; k <= runs; k++)
        tasks.push(async () => {
          const dir = join(FIXTURES, f.name);
          const [history, said] = await Promise.all([readFile(join(dir, "history.txt"), "utf8"), readFile(join(dir, "said.txt"), "utf8")]);
          let first = variant === "listfirst" ? await listAsks(history, said) : null;
          let shown = history;
          if (variant === "live" || variant === "tail") {
            const { parts, list } = lists[f.name];
            first = { ledger: asks.ledgerText(list, parts), asks: asks.withAges(list, parts), cost: 0, secs: 0 };
            if (variant === "tail") shown = tailOf(parts);
          }
          const brief = await classify({ ...f.meta, history: shown, said, ledger: first?.ledger }, { instructions: v[variant] });
          const g = await grade(f.key, brief);
          const s = { fixture: f.name, variant, run: k, secs: brief._run.secs + (first?.secs ?? 0), cost: brief._run.cost + (first?.cost ?? 0), gradeCost: g.cost, ...score(f.key, brief, g, ages[f.name]) };
          await writeFile(join(RESULTS, stamp, `${f.name}.${variant}.${k}.json`), JSON.stringify({ ...s, asks: first?.asks, brief, grade: g }, null, 2));
          log(`  ${variant.padEnd(8)} ${f.meta.title.slice(0, 28).padEnd(28)} #${k}: must ${s.mustHit}/${s.must} (recent ${s.recentHit}/${s.recent}) · may ${s.may} · not ${s.notShown.length} · off-key ${s.offKey.length} · ${s.decisions} decisions · ${s.secs.toFixed(0)}s`);
          return s;
        });
  const results = await pool(tasks, concurrency);
  await writeFile(join(RESULTS, stamp, "summary.json"), JSON.stringify(results, null, 2));
  return { stamp, results };
}
