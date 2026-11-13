// The list of open asks for each session: everything the agent asked of you, kept current a few
// messages at a time, and the inbox's decisions come straight from it. Built once over the whole
// conversation (in chunks, so nothing in the middle of a long session is skipped), then updated
// from new messages only: no turn re-reads the transcript. Each ask carries what a decision needs
// (question, options, recommendation) and its tier under the engineer's rule (eval/rule.md).
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { HOME, ROOT } from "./config.mjs";

const DIR = join(HOME, "asks");
const MODEL = process.env.DECISIONS_ASKS_MODEL || "sonnet";
// Bump when the list's shape or prompt changes, so lists are rebuilt.
const ASKS_VERSION = 2;
// How much conversation one call reads when building from scratch.
const CHUNK_CHARS = 100_000;
// An ask left unanswered through this many of your messages has been passed over.
export const EXPIRES = 15;
const STATUSES = ["waiting_on_you", "other_session", "waiting_on_others", "done"];

const TIERS = ["must", "may", "not"];

// What the engineer needs to answer an ask without opening the session. Filled for asks waiting on
// them; left empty otherwise.
const DECISION = {
  title: { type: "string", description: "2-5 words naming it: 'Block-linked rows', 'MySQL CI job'." },
  question: { type: "string", description: "The choice as a plain question, under 20 words, no unexplained labels." },
  facts: { type: "array", items: { type: "string" }, description: "0-3 facts that bear on the choice and aren't already in the context or an option: a person's view in their own words, a number, a risk. Under 20 words each. Usually none." },
  options: {
    type: "array",
    maxItems: 4,
    items: {
      type: "object",
      properties: {
        label: { type: "string", description: "Short name of the answer, in the session's own words where it gave choices." },
        consequence: { type: "string", description: "What happens if it's chosen, in one short sentence (under 20 words) that doesn't restate the label." },
        reply: { type: "string", description: "What the engineer types to give this answer: short, specific, readable next to other answers." },
      },
      required: ["label", "consequence", "reply"],
    },
  },
  recommended: { type: "integer", description: "1-based index of the agent's recommended option; 0 for none." },
  reason: { type: "string", description: "Why that option, in one short sentence that doesn't repeat the option; empty if none." },
  refs: { type: "array", items: { type: "string" }, description: "GitHub PRs and issues it acts on, as owner/repo#number with the real repo. Empty if none." },
};
const DECISION_KEYS = Object.keys(DECISION);
// Optional, so asks that aren't on the engineer can leave it out (requiring it made every read
// fail validation and retry, re-sending the whole input each time).
const DECISION_OBJECT = { type: "object", description: "Only for asks waiting on the engineer: what they need to answer it.", properties: DECISION, required: DECISION_KEYS };

const UPDATE = {
  type: "object",
  properties: {
    // Written first, so every question in the new messages is accounted for before the list
    // changes: one merged into an older ask's decision was being lost.
    questions: {
      type: "array",
      description: "Every distinct question or choice the new messages put to the engineer, before anything else. A follow-up about the alternative the agent recommends is its own entry only if it needs an answer beyond picking that alternative (who signs in, which of two places it goes); \"should I go ahead with it?\" is the same question as the choice.",
      items: {
        type: "object",
        properties: {
          question: { type: "string", description: "The question, in under 20 words." },
          ask: { type: "string", description: "The id of the ask on the list it is exactly (same question, not just the same topic), or 'new'. Every 'new' one must be in added." },
        },
        required: ["question", "ask"],
      },
    },
    changes: {
      type: "array",
      description: "Asks already on the list that the new messages change: status, tier, or what the decision now looks like (new options, new facts, raised again).",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          status: { type: "string", enum: STATUSES },
          tier: { type: "string", enum: TIERS },
          quote: { type: "string", description: "If the agent raised it again, the new sentence, copied exactly; otherwise empty." },
          context: { type: "string", description: "Only if the new messages change it." },
          decision: { ...DECISION_OBJECT, description: "Only when the ask is newly on the engineer or its options or facts changed: the full new decision." },
        },
        required: ["id", "status", "tier", "quote"],
      },
    },
    added: {
      type: "array",
      description: "New asks raised in the new messages.",
      items: {
        type: "object",
        properties: {
          ask: { type: "string", description: "What the engineer is asked to decide, answer, approve or do, under 20 words, specific (name PRs, tickets, flags)." },
          status: { type: "string", enum: STATUSES },
          tier: { type: "string", enum: TIERS, description: "Under the engineer's rule: must (always show), may (only if nothing bigger is waiting), not (never show)." },
          quote: { type: "string", description: "The agent's sentence that raises it, copied exactly, 5-40 words." },
          context: { type: "string", description: "What it's about, in 1-2 sentences, for someone who has never seen the session: never the options or the recommendation. Define every label in place." },
          decision: DECISION_OBJECT,
        },
        required: ["ask", "status", "tier", "quote", "context"],
      },
    },
    headline: { type: "string", description: "The most important thing waiting on the engineer in this session now, under 12 words; or what the session is doing if nothing is." },
    situation: { type: "string", description: "Where the session stands now, in 1-2 sentences." },
  },
  required: ["questions", "changes", "added", "headline", "situation"],
};

// Reading a lot of conversation at once (building from scratch), only what each ask is and where
// it stands; the decisions are then written for the asks still open, in one small call.
const LIGHT = (() => {
  const strip = (o) => {
    const props = Object.fromEntries(Object.entries(o.properties).filter(([k]) => k !== "decision"));
    return { ...o, properties: props, required: o.required.filter((k) => k in props) };
  };
  const u = structuredClone(UPDATE);
  u.properties.changes.items = strip(u.properties.changes.items);
  u.properties.changes.items.properties.revise = { type: "boolean", description: "True if the new messages change this ask's options or facts, so its decision is written again." };
  u.properties.added.items = strip(u.properties.added.items);
  return u;
})();
// Every read is light, so the questions show in seconds; decisions are written right after.
const LIGHT_NOTE = "\n\nRecord each ask, its status, tier, quote and context only: decisions (options, replies, facts) are written in a second step for the asks still open. Set revise on an ask whose options or facts the new messages change.";

const FILL = {
  type: "object",
  properties: {
    decisions: {
      type: "array",
      items: {
        type: "object",
        properties: { id: { type: "string" }, context: { type: "string", description: "What the decision is about, in 1-2 sentences: background only, never the options, their trade-offs or the recommendation." }, ...DECISION },
        required: ["id", "context", ...DECISION_KEYS],
      },
    },
  },
  required: ["decisions"],
};
const FILL_PROMPT = `Write the decision for exactly the ask named in each <ask>, and only that one: a message often raises several asks, and the others have their own entries or are already settled. For each open ask below, from an engineer's Claude Code session, write the decision they need to answer it from an inbox without opening the session: a plain question, the options the agent gave (or the real choices, if it gave none) with what each would do and the reply that picks it, the recommended one and why, and the facts that bear on it. Use the message each ask was raised in. Restate what it depends on; define every label.

Each part does one job, and nothing is said twice. The context is the background only (what it's about, why it comes up), never the options or the recommendation. The options carry the trade-offs, each in one short sentence that doesn't restate its label. The facts add only what neither says, and are usually none. The reason is one short sentence. Someone should read the question and options and be able to decide.`;

// A read this big is a build, not a turn's update.
const LIGHT_FROM_CHARS = 30_000;

// What counts as a decision, in the engineer's own words: written from their calibration answers.
const RULE = (() => {
  try {
    return readFileSync(join(ROOT, "eval", "rule.md"), "utf8");
  } catch {
    return "";
  }
})();

const PROMPT = `You keep the list of open asks for one of an engineer's Claude Code sessions: every question, choice, approval, offer ("want me to…?"), proposed next step awaiting their go-ahead, and action only the engineer can take that the agent raised. The engineer answers these from an inbox without opening the session, and remembers none of it. You're given the list so far and the session's next messages. Return only what the new messages change:
- changes: asks on the list that are now answered or done, handed to another session or agent (other_session), now waiting on someone else, back on the engineer, raised again (give the new quote), or whose options or facts changed.
- added: asks first raised in the new messages, one per independent ask (split bundles into their parts, each with its own real options; never offer options that combine answers to different asks). When the agent lays out alternatives (numbered routes, "otherwise we can wait") and then asks a follow-up about the one it recommends, the choice between the alternatives is its own ask, with each alternative as an option. The follow-up is another ask only if it needs its own answer ("who signs in?"); "should I go ahead with option 1?" or "should I build it?" is answered by picking, so it's the same ask. What the agent says it will do ("I'll fix it in #11304") is not an ask. Don't fold a new question into an older ask's decision; add it.
- headline and situation: where the session stands after the new messages.
A message marked [filed a decision brief] is the agent's own summary of what it's waiting on: line its decisions up with the list (an ask already there is a change, with its decision if the brief's options are better; a new one is added). It doesn't settle anything by itself.
An answer with a condition settles the ask ("wait until #254 is reviewed", "after the PR merges"): mark it waiting_on_others if it now waits on a person or event, otherwise done. Never turn the engineer's own answer into a new question for them, and never make an ask out of the agent saying what it will do or waiting to be told ("tell me when it's reviewed and I'll run it"): that waits on the event, not on the engineer.
An ask the engineer hasn't replied to stays open: silence isn't an answer. An engineer's message that settles an ask, even implicitly ("go with your recommendation", starting the work it asked about), makes it done.

For asks waiting on the engineer, include the decision: a plain question, the options the agent gave (or the real choices, if it gave none) with what each would do and the reply that picks it, the recommended one and why, and the facts that bear on it. Restate anything the ask depends on from earlier; define every label. Leave it out for other asks.

Give every ask a tier under the engineer's rule below: must (always show), may (only if nothing bigger is waiting), not (never show, e.g. an edit the agent can make itself).
${RULE ? `\n<rule>\n${RULE}\n</rule>` : ""}`;

// One turn, plain JSON in the reply. Claude Code's --json-schema retries a rejected answer with a
// large hidden context (about 170K tokens a retry), which made most reads cost several times
// what they should; the schema goes in the instructions instead, and the reply is checked here.
function call(body, schema = UPDATE, prompt = PROMPT, attempt = 1) {
  return new Promise((ok, fail) => {
    const env = { ...process.env, DECISION_INBOX_CLASSIFIER: "1" };
    delete env.ANTHROPIC_API_KEY;
    delete env.ANTHROPIC_AUTH_TOKEN;
    const system = `${prompt}\n\nReply with only a JSON object matching this JSON Schema, no prose and no code fence:\n${JSON.stringify(schema)}`;
    const p = spawn("claude", ["-p", "--model", MODEL, "--effort", "medium", "--no-session-persistence", "--max-turns", "1", "--tools", "", "--setting-sources", "", "--output-format", "json", "--system-prompt", system, "Update the list from the input."], { cwd: process.env.TMPDIR || "/tmp", env });
    let out = "";
    p.stdout.on("data", (d) => (out += d));
    p.on("error", fail);
    p.on("close", () => {
      let r;
      try {
        r = JSON.parse(out);
        if (r.is_error) throw new Error(String(r.result).slice(0, 300));
        const text = String(r.result ?? "").trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
        const value = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
        const missing = (schema.required ?? []).filter((k) => !(k in value));
        if (missing.length) throw new Error(`reply is missing ${missing.join(", ")}`);
        for (const [k, v] of Object.entries(schema.properties)) if (v.type === "array" && k in value && !Array.isArray(value[k])) value[k] = [];
        const u = r.usage ?? {};
        ok({ ...value, cost: r.total_cost_usd, secs: r.duration_ms / 1000, tokens: `${(u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0)} in, ${u.output_tokens} out` });
      } catch (e) {
        if (attempt < 2) return call(body, schema, prompt, attempt + 1).then((v) => ok({ ...v, cost: v.cost + (r?.total_cost_usd ?? 0) }), fail);
        fail(new Error(`asks: ${e.message}`));
      }
    });
    p.stdin.end(body);
  });
}

const squash = (s) => s.replace(/[*`_>#]/g, "").replace(/\s+/g, " ").trim();
const needle = (q) => {
  const s = squash(q);
  const mid = Math.floor(s.length / 2);
  return s.slice(Math.max(0, mid - 20), mid + 20);
};

// The message a quote comes from, searching from the end of [from, to); null if it isn't found.
function locate(parts, quote, from, to) {
  if (!quote) return null;
  const n = needle(quote);
  for (let i = to - 1; i >= from; i--) if (squash(parts[i].text).includes(n)) return i;
  return null;
}

async function load(sessionId) {
  try {
    const l = JSON.parse(await readFile(join(DIR, `${sessionId}.json`), "utf8"));
    if (l.v !== ASKS_VERSION) return null;
    // Asks closed with the old "not open" button: hidden instead, so they can come back.
    for (const a of l.asks) if (a.closedByYou) (a.status = "waiting_on_you"), (a.hiddenAt = a.at), delete a.closedByYou;
    return l;
  } catch {
    return null;
  }
}

async function save(sessionId, list) {
  await mkdir(DIR, { recursive: true });
  const p = join(DIR, `${sessionId}.json`);
  await writeFile(`${p}.tmp`, JSON.stringify(list, null, 2));
  await rename(`${p}.tmp`, p);
}

// Reads parts [from, parts.length) into the list, in chunks of about CHUNK_CHARS.
async function extend(list, parts, from, log, persist, onRead) {
  let i = from;
  while (i < parts.length) {
    let j = i;
    let size = 0;
    while (j < parts.length && (j === i || size + parts[j].text.length < CHUNK_CHARS)) size += parts[j++].text.length;
    const open = list.asks.filter((a) => a.status !== "done");
    const body = `<list>\n${open.map((a) => `- ${a.id} [${a.status}, ${a.tier}] ${a.ask}${a.options?.length ? ` (options: ${a.options.map((o) => o.label).join(" / ")})` : ""}`).join("\n") || "(empty)"}\n</list>\n\n<new_messages>\n${parts
      .slice(i, j)
      .map((p) => `### ${p.who === "engineer" ? "Engineer" : "Agent"}\n${p.text}`)
      .join("\n\n")}\n</new_messages>\n\nReturn the changes now.`;
    const light = true;
    const r = await call(body, LIGHT, PROMPT + LIGHT_NOTE);
    const byId = new Map(list.asks.map((a) => [a.id, a]));
    for (const c of r.changes) {
      const a = byId.get(c.id);
      if (!a) continue;
      a.status = c.status;
      a.tier = c.tier;
      if (c.revise) a.revise = true;
      if (c.context) a.context = c.context;
      if (c.decision) Object.assign(a, c.decision);
      const at = locate(parts, c.quote, i, j);
      if (at != null) (a.at = at), (a.quote = c.quote);
    }
    for (const x of r.added) {
      const id = `a${++list.next}`;
      const { decision, ...ask } = x;
      list.asks.push({ id, ...ask, ...decision, at: locate(parts, x.quote, i, j) ?? j - 1 });
    }
    list.headline = r.headline;
    list.situation = r.situation;
    list.cost += r.cost;
    log?.(`asks: read messages ${i}-${j - 1} of ${parts.length}${light ? " (light)" : ""}: ${r.changes.length} changed, ${r.added.length} added, ${r.secs.toFixed(0)}s, $${r.cost.toFixed(3)}, ${r.tokens}`);
    if (r.questions?.length) log?.(`asks: questions: ${r.questions.map((q) => `${q.question} → ${q.ask}`).join(" | ")}`);
    // Saved after every chunk, so a restart mid-build picks up where it stopped.
    list.count = j;
    list.lastUuid = parts[j - 1].uuid;
    await persist(list);
    i = j;
  }
  // The questions are known now: show them while their decisions are written.
  if (needsFill(list)) await onRead?.(list);
  await fill(list, parts, log, persist);
}

const needsFill = (list) => list.asks.some((a) => a.status === "waiting_on_you" && a.tier !== "not" && (!a.options || a.revise));

// Writes the decision for open asks that don't have one yet (those found by a light read).
async function fill(list, parts, log, persist) {
  const todo = list.asks.filter((a) => a.status === "waiting_on_you" && a.tier !== "not" && (!a.options || a.revise));
  if (!todo.length) return;
  const body = `${todo.map((a) => `<ask id="${a.id}">\n${a.ask}\ncontext: ${a.context}\nquote: "${a.quote}"\n<raised_in>\n${(parts[a.at]?.text ?? "").slice(-6000)}\n</raised_in>\n</ask>`).join("\n\n")}\n\nWrite the decisions now.`;
  const r = await call(body, FILL, FILL_PROMPT);
  const byId = new Map(list.asks.map((a) => [a.id, a]));
  for (const d of r.decisions) {
    const a = byId.get(d.id);
    if (a) {
      for (const k of DECISION_KEYS) a[k] = d[k];
      if (d.context) a.context = d.context;
      delete a.revise;
    }
  }
  list.cost += r.cost;
  log?.(`asks: wrote ${r.decisions.length} decisions, ${r.secs.toFixed(0)}s, $${r.cost.toFixed(3)}, ${r.tokens}`);
  await persist(list);
}

// The current list for a session, reading only messages it hasn't seen. Rebuilt from scratch when
// the transcript no longer matches what was read (a rewritten or different file).
export async function update(sessionId, parts, { log, onRead } = {}) {
  let list = await load(sessionId);
  // Where reading stopped, found by the last message read rather than by count: a change in how
  // the transcript is turned into messages (one that adds or splits some) shifts the count, and
  // shouldn't force reading the whole session again.
  const last = list?.lastUuid ? parts.findLastIndex((p) => p.uuid === list.lastUuid) : -1;
  const matches = list && parts[0]?.uuid === list.firstUuid && (list.count === 0 || last >= 0);
  if (!matches) list = { v: ASKS_VERSION, firstUuid: parts[0]?.uuid ?? null, count: 0, lastUuid: null, next: 0, cost: 0, asks: [] };
  else if (list.count > 0) list.count = last + 1;
  if (list.count < parts.length) {
    await extend(list, parts, list.count, log, (l) => save(sessionId, l), onRead);
  } else {
    // No new messages, but an open ask may still need its decision written (after a repair).
    await fill(list, parts, log, (l) => save(sessionId, l));
  }
  return list;
}

// You hid an ask from the inbox until the agent brings it up again. It stays open in the list, so
// updates keep tracking it; raising it again moves its message (at) past where you hid it.
export async function hide(sessionId, askId) {
  const list = await load(sessionId);
  const a = list?.asks.find((x) => x.id === askId);
  if (!a) throw new Error(`no ask ${askId}`);
  a.hiddenAt = a.at;
  await save(sessionId, list);
}
// Hides every open ask: a clean slate before asking the session what's next. Any it raises again
// in its answer shows again.
export async function hideAll(sessionId) {
  const list = await load(sessionId);
  if (!list) return;
  for (const a of list.asks) if (a.status !== "done") a.hiddenAt = a.at;
  await save(sessionId, list);
}
const hidden = (a) => a.hiddenAt != null && a.at <= a.hiddenAt;

// Reads the latest turn again (everything after your last message), with the list as it stands:
// for a turn the list got wrong. Seconds and a few cents, against a full rebuild.
export async function rereadTurn(sessionId, parts) {
  const list = await load(sessionId);
  if (!list) return;
  const lastPrompt = parts.findLastIndex((p) => p.who === "engineer");
  const from = Math.max(0, lastPrompt + 1);
  if (from >= list.count) return;
  list.count = from;
  list.lastUuid = from > 0 ? parts[from - 1].uuid : null;
  await save(sessionId, list);
}

// Forgets a session's list, so the next update reads the whole conversation again.
export async function reset(sessionId) {
  const { rm } = await import("node:fs/promises");
  await rm(join(DIR, `${sessionId}.json`), { force: true });
}

// How many of your messages have gone by since each ask was last raised.
export function withAges(list, parts) {
  const engineerAt = parts.map((p, i) => (p.who === "engineer" ? i : -1)).filter((i) => i >= 0);
  return list.asks.map((a) => ({ ...a, since: engineerAt.filter((i) => i > a.at).length }));
}

// The list as the brief reads it: open asks, with their age and the context to answer them.
export function ledgerText(list, parts) {
  return withAges(list, parts)
    .filter((a) => a.status !== "done")
    .map((a) => `- [${a.status}, ${a.since >= EXPIRES ? `expired: ${a.since} of the engineer's messages since` : `${a.since} of the engineer's messages since`}] ${a.ask}\n  context: ${a.context}\n  quote: "${a.quote}"`)
    .join("\n");
}

// The inbox's brief, straight from the list: asks the rule always shows, then those it shows only
// when nothing bigger is waiting; expired asks only when nothing recent is. Never-show asks and
// everything not on the engineer go to open_items.
export function toBrief(list, parts) {
  const aged = withAges(list, parts).filter((a) => a.status !== "done");
  const yours = aged.filter((a) => a.status === "waiting_on_you" && a.tier !== "not" && !hidden(a));
  const recent = yours.filter((a) => a.since < EXPIRES);
  const must = recent.filter((a) => a.tier === "must");
  // Grouped by the turn that last raised them, newest turn first (the one you're likely answering);
  // within a turn, must before may, then in the order raised.
  const shown = (recent.length ? recent : yours).sort((a, b) => a.since - b.since || (a.tier === "must" ? 0 : 1) - (b.tier === "must" ? 0 : 1) || a.at - b.at);
  const index = new Map(shown.map((a, n) => [a.id, n + 1]));
  const decisions = shown.map((a) => ({
    askId: a.id,
    since: a.since,
    title: a.title || a.ask,
    question: a.question || a.ask,
    context: a.context,
    facts: a.facts ?? [],
    options: a.options ?? [],
    // Its options are still being written.
    ...(a.options && !a.revise ? {} : { drafting: true }),
    recommended: a.recommended ?? 0,
    reason: a.reason ?? "",
    quote: a.quote ?? "",
    refs: (a.refs ?? []).filter((r) => /^[\w.-]+\/[\w.-]+#\d+$/.test(r)),
    ...(a.since >= EXPIRES ? { expired: a.since } : {}),
  }));
  const note = (a) =>
    a.status === "waiting_on_you"
      ? hidden(a)
        ? "hidden by you until the agent raises it again"
        : a.tier === "not"
        ? "the agent can do this itself"
        : !index.has(a.id) && a.since >= EXPIRES
          ? `expired: asked ${a.since} of your messages ago`
          : ""
      : "";
  return {
    kind: must.length || (!recent.length && yours.length) ? "decision" : decisions.length ? "next_step" : "fyi",
    headline: list.headline || decisions[0]?.question || "nothing waiting on you",
    situation: list.situation ?? "",
    decisions,
    open_items: aged.map((a) => ({ item: a.ask, status: a.status, decision: index.get(a.id) ?? 0, note: note(a) })),
    background: "",
    missing: "",
    urgency: "normal",
    source: "list",
  };
}
