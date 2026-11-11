// Calibration: instead of reviewing every item, you answer about a dozen cards ("would you want
// this in your inbox?"), each a different kind of item, and the strongest model turns your
// answers into the written rule for what counts as a decision. The rule then builds the key and
// goes into the brief prompt, so both use one definition.
import { spawn } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ROOT } from "./config.mjs";
import { FIXTURES, list } from "./evalset.mjs";

const CARDS = join(FIXTURES, "calibration-cards.json");
const ANSWERS = join(FIXTURES, "calibration-answers.json");
export const RULE = join(ROOT, "eval", "rule.md");
const MODEL = process.env.DECISIONS_KEY_MODEL || "claude-fable-5-1";

function claude(model, effort, prompt, body, schema) {
  return new Promise((ok, fail) => {
    const args = ["-p", "--model", model, "--effort", effort, "--no-session-persistence", "--tools", "", "--setting-sources", "", "--output-format", "json", prompt];
    if (schema) args.splice(-1, 0, "--json-schema", JSON.stringify(schema));
    const p = spawn("claude", args, { cwd: process.env.TMPDIR || "/tmp", env: { ...process.env, DECISION_INBOX_CLASSIFIER: "1" } });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("close", () => {
      try {
        const r = JSON.parse(out);
        if (r.is_error) throw new Error(r.result);
        ok(schema ? r.structured_output : r.result);
      } catch (e) {
        fail(new Error(`${model}: ${e.message} ${out.slice(0, 200)}`));
      }
    });
    p.stdin.end(body);
  });
}

const CARD_SCHEMA = {
  type: "object",
  properties: {
    cards: {
      type: "array",
      items: {
        type: "object",
        properties: {
          ref: { type: "string", description: "The item's reference as given: <fixture>/<id>." },
          kind: { type: "string", description: "The kind of item, in 2-5 words: 'PR to merge', 'wording fix in a proposal', 'owner nobody recorded'. Neutral: never say what the readers thought (minor, disputed, split)." },
          item: { type: "string", description: "The item in plain words, under 15 words." },
          context: { type: "string", description: "One or two sentences anyone can follow without the session: what the work is and what this item asks of the engineer." },
        },
        required: ["ref", "kind", "item", "context"],
      },
    },
  },
  required: ["cards"],
};

// Picks the cards: one per kind of item, favouring the kinds the readings disagreed on.
export async function makeCards(n = 12) {
  const fixtures = await list();
  const items = fixtures.flatMap((f) =>
    ((f.key ?? f.draft)?.items ?? [])
      .filter((x) => x.status === "waiting_on_you")
      .map((x) => ({ ref: `${f.name}/${x.id}`, session: f.meta.title, repo: f.meta.repo, item: x.item, minor: x.minor, flags: x.flags ?? [], evidence: x.evidence, note: x.note })),
  );
  const body = `<items>\n${items.map((x) => `- ref ${x.ref} | session "${x.session}" (${x.repo}) | ${x.item}${x.minor ? " | marked minor" : ""}${x.flags.length ? ` | readers disagreed: ${x.flags.join("; ")}` : ""}\n  quote: "${x.evidence}"\n  note: ${x.note}`).join("\n")}\n</items>\n\nPick the cards now.`;
  const prompt = `These are items several readers thought an engineer's Claude Code sessions were waiting on them for. The engineer will answer, for a few of them, "would you want this in your decision inbox?", to calibrate what counts as a decision. Pick ${n} items, each a clearly different KIND of item, covering the range from obviously yes (a PR only they can merge) to likely no (housekeeping), and especially the kinds readers disagreed on (marked minor by some, found by only some, split status). Spread them across sessions. For each, write the kind and a self-contained context line.`;
  const { cards } = await claude("sonnet", "medium", prompt, body, CARD_SCHEMA);
  const byRef = new Map(items.map((x) => [x.ref, x]));
  const out = cards.filter((c) => byRef.has(c.ref)).map((c) => ({ ...c, session: byRef.get(c.ref).session, repo: byRef.get(c.ref).repo, evidence: byRef.get(c.ref).evidence }));
  await writeFile(CARDS, JSON.stringify({ madeAt: new Date().toISOString(), cards: out }, null, 2));
  return out;
}

export async function state() {
  const cards = await readFile(CARDS, "utf8").then(JSON.parse).catch(() => ({ cards: [] }));
  const answers = await readFile(ANSWERS, "utf8").then(JSON.parse).catch(() => ({}));
  const rule = await readFile(RULE, "utf8").catch(() => "");
  return { cards: cards.cards, answers, rule };
}

export async function saveAnswer(ref, answer, note = "") {
  if (!["yes", "if_nothing_bigger", "no", "high", "low", "drop"].includes(answer)) throw new Error("unknown answer");
  const answers = await readFile(ANSWERS, "utf8").then(JSON.parse).catch(() => ({}));
  answers[ref] = { answer, note, at: new Date().toISOString() };
  await writeFile(ANSWERS, JSON.stringify(answers, null, 2));
  return answers;
}

// Turns your answers into the written rule: what counts as a decision for you.
export async function draftRule() {
  const { cards, answers } = await state();
  const said = { yes: "YES, show me", if_nothing_bigger: "ONLY IF nothing bigger is waiting", no: "NO, not a decision" };
  const body = `<answers>\n${cards
    .filter((c) => answers[c.ref])
    .map((c) => `- [${said[answers[c.ref].answer]}] kind: ${c.kind} | ${c.item}\n  context: ${c.context}${answers[c.ref].note ? `\n  engineer's note: ${answers[c.ref].note}` : ""}`)
    .join("\n")}\n</answers>\n\nWrite the rule now.`;
  const prompt = `An engineer answered, for example items from their Claude Code sessions, whether they want each in their decision inbox. Write the rule those answers imply: what counts as a decision for them, what counts only when nothing bigger is waiting, and what never counts. Generalize from the kinds of item, not the specific examples, and say where the answers leave a case open. Write it as a short markdown document (under 400 words) addressed to the model that writes their briefs, with a few concrete examples. Plain words.`;
  const rule = await claude(MODEL, "high", prompt, body, null);
  await writeFile(RULE, rule.trim() + "\n");
  return rule;
}

export async function saveRule(text) {
  await writeFile(RULE, text.trim() + "\n");
  return text;
}

// The second deck: must-show items the briefs missed, each with how long it had gone unanswered,
// to see whether priority fades with turns ignored.
const MISSED = join(FIXTURES, "calibration-missed.json");

const squash = (s) => s.replace(/[*`_>#]/g, "").replace(/\s+/g, " ").trim();

// When the agent last raised the item, and how many of your prompts came after, from the raw transcript.
export async function ageOf(meta, evidence) {
  const { homedir } = await import("node:os");
  const { readdir } = await import("node:fs/promises");
  const base = join(homedir(), ".claude", "projects");
  let path = null;
  for (const d of await readdir(base)) {
    const p = join(base, d, `${meta.sessionId}.jsonl`);
    if (await readFile(p, "utf8").then(() => true, () => false)) path = p;
  }
  if (!path) return null;
  const q = squash(evidence);
  const needle = q.slice(Math.max(0, Math.floor(q.length / 2) - 20), Math.floor(q.length / 2) + 20);
  const entries = (await readFile(path, "utf8")).split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e && e.timestamp && e.timestamp <= meta.frozenAt);
  const text = (e) => { const c = e.message?.content; return typeof c === "string" ? c : Array.isArray(c) ? c.filter((x) => x.type === "text").map((x) => x.text).join("\n") : ""; };
  const isPrompt = (e) => e.type === "user" && !e.isMeta && e.promptSource !== "system" && text(e).trim() && !(Array.isArray(e.message?.content) && e.message.content.some((x) => x.type === "tool_result")) && !text(e).startsWith("<");
  let first = -1, last = -1;
  entries.forEach((e, i) => { if (squash(text(e)).includes(needle)) { if (first < 0) first = i; last = i; } });
  if (last < 0) return null;
  const promptsAfter = entries.slice(last + 1).filter(isPrompt).length;
  const raisedTimes = entries.filter((e) => e.type === "assistant" && squash(text(e)).includes(needle)).length;
  return { firstAt: entries[first].timestamp, lastAt: entries[last].timestamp, promptsAfter, raisedTimes, hoursAgo: Math.round((Date.parse(meta.frozenAt) - Date.parse(entries[last].timestamp)) / 36e5) };
}

export async function makeMissedCards(stamp, perFixture = 3) {
  const results = JSON.parse(await readFile(join(ROOT, "eval", "results", stamp, "summary.json"), "utf8")).filter((r) => !r.error);
  const fixtures = await list();
  const counts = new Map();
  for (const r of results) for (const m of r.mustMissed) counts.set(`${r.fixture}\u0000${m}`, (counts.get(`${r.fixture}\u0000${m}`) ?? 0) + 1);
  const picked = [];
  for (const f of fixtures) {
    const runs = results.filter((r) => r.fixture === f.name).length;
    const items = f.key.items.filter((x) => x.tier === "must").map((x) => ({ x, missed: counts.get(`${f.name}\u0000${x.item}`) ?? 0 })).filter((m) => m.missed).sort((a, b) => b.missed - a.missed).slice(0, perFixture);
    const history = await readFile(join(FIXTURES, f.name, "history.txt"), "utf8");
    for (const { x, missed } of items) {
      const at = history.indexOf(x.evidence.trim());
      picked.push({ ref: `missed:${f.name}/${x.id}`, f, x, missed, runs, snippet: at >= 0 ? history.slice(Math.max(0, at - 1500), at + 1000) : x.evidence, age: await ageOf(f.meta, x.evidence) });
    }
  }
  const body = `<items>\n${picked.map((p) => `<item ref="${p.ref}" session="${p.f.meta.title}">\n${p.x.item}\nquote: "${p.x.evidence}"\n<around>\n${p.snippet}\n</around>\n</item>`).join("\n")}\n</items>\n\nWrite the cards now.`;
  const prompt = `For each item below, an open ask from an engineer's Claude Code session, write a card the engineer can judge in ten seconds without the session: the kind (2-5 words, neutral), the item in plain words (under 15 words), and one or two sentences of context: what the work is and what the ask would have them do or decide. Use one card per item, with its ref.`;
  const { cards } = await claude("sonnet", "medium", prompt, body, CARD_SCHEMA);
  const byRef = new Map(picked.map((p) => [p.ref, p]));
  const out = cards.filter((c) => byRef.has(c.ref)).map((c) => { const p = byRef.get(c.ref); return { ...c, session: p.f.meta.title, repo: p.f.meta.repo, evidence: p.x.evidence, missed: `${p.missed} of ${p.runs} briefs missed it`, age: p.age }; });
  await writeFile(MISSED, JSON.stringify({ madeAt: new Date().toISOString(), from: stamp, cards: out }, null, 2));
  return out;
}

export async function missedState() {
  const cards = await readFile(MISSED, "utf8").then(JSON.parse).catch(() => ({ cards: [] }));
  const answers = await readFile(ANSWERS, "utf8").then(JSON.parse).catch(() => ({}));
  return { cards: cards.cards, answers, rule: "" };
}
