// Each session's questions for you, kept as records with stable ids and an explicit lifecycle, and
// the one place its state is worked out.
//
// Facts come from the transcript (turns: your prompts, what the agent wrote, when a turn ended)
// and from what you do in the inbox. A model is asked two narrow things only: when a turn ends,
// what it asks you (extract); when you reply in the terminal, which open questions that settles
// (settle). Everything else is bookkeeping:
//   - a question opens in the turn that asks it, and moves up when a later turn asks it again;
//   - answering from the inbox closes exactly the questions you answered;
//   - hiding keeps a question open but out of sight until a later turn asks it again;
//   - one unanswered for EXPIRES of your prompts drops below the rest.
// Stored per session in ~/.decision-inbox/sessions/<id>.json.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { HOME } from "./config.mjs";
import { extract, settle } from "./extract.mjs";

const DIR = join(HOME, "sessions");
const V = 1;
export const EXPIRES = 15;
const DECISION_FIELDS = ["title", "question", "context", "facts", "options", "recommended", "reason", "quote", "refs", "tier"];

async function load(id) {
  try {
    const s = JSON.parse(await readFile(join(DIR, `${id}.json`), "utf8"));
    return s.v === V ? s : null;
  } catch {
    return null;
  }
}

async function save(s) {
  await mkdir(DIR, { recursive: true });
  const p = join(DIR, `${s.id}.json`);
  await writeFile(`${p}.tmp`, JSON.stringify(s, null, 2));
  await rename(`${p}.tmp`, p);
}

// Per-session serialization: an action from the page and a scan never interleave on one file.
const locks = new Map();
function locked(id, fn) {
  const run = (locks.get(id) ?? Promise.resolve()).then(fn, fn);
  locks.set(id, run.catch(() => {}));
  return run;
}
async function update(id, fn) {
  return locked(id, async () => {
    const s = await load(id);
    if (!s) throw new Error(`no session ${id}`);
    const out = await fn(s);
    await save(s);
    return out;
  });
}

const note = (s, type, data = {}) => (s.log = [...(s.log ?? []).slice(-199), { at: new Date().toISOString(), type, ...data }]);
const norm = (t) => String(t ?? "").replace(/\s+/g, " ").trim();
const openAsks = (s) => s.asks.filter((a) => a.status === "open");
const hidden = (a) => a.hiddenAt != null && a.raisedAt <= a.hiddenAt;

// Brings a session up to date with its transcript: settles questions your new prompts answered,
// and reads the latest turn once it has ended. Only the latest turn is ever read, so a session
// seen for the first time starts from its last turn.
export async function advance(id, info, { log, onReading } = {}) {
  return locked(id, async () => {
    let s = await load(id);
    const typed = info.turns.filter((t) => !t.explain);
    if (!s) {
      s = { v: V, id, seen: info.turns.map((t) => t.key), prompts: typed.length, asks: [], read: {}, sends: [], explain: {}, headline: "", situation: "", log: [] };
      note(s, "start", { turns: info.turns.length });
    }
    let seen = new Set(s.seen);
    let changed = !s.seen.length;
    // Back after a long gap (the inbox didn't see it for many prompts): what was open then is
    // stale, so start again from the latest turn instead of replaying every reply.
    const unseen = typed.filter((t) => !seen.has(t.key)).length;
    if (s.seen.length && unseen > 5) {
      for (const a of openAsks(s)) Object.assign(a, { status: "moot", closedIn: "catch-up" });
      s.seen.push(...info.turns.map((t) => t.key).filter((k) => !seen.has(k)));
      s.prompts += unseen;
      s.read = {};
      seen = new Set(s.seen);
      changed = true;
      note(s, "caught-up", { skipped: unseen });
    }
    for (const t of info.turns) {
      if (seen.has(t.key)) continue;
      seen.add(t.key);
      s.seen.push(t.key);
      changed = true;
      if (t.explain) continue;
      s.prompts += 1;
      // Sent from the inbox: those questions were closed when you sent it.
      const send = s.sends.find((x) => !x.matched && norm(x.text) === norm(t.prompt));
      if (send) {
        send.matched = t.key;
        note(s, "prompt", { turn: t.key, from: "inbox" });
        continue;
      }
      // Typed in the terminal: ask which open questions it settles.
      const open = openAsks(s);
      note(s, "prompt", { turn: t.key, from: "terminal", open: open.length });
      if (!open.length) continue;
      try {
        const r = await settle({ reply: t.prompt, open });
        for (const a of open) if (r.settled.includes(a.id)) Object.assign(a, { status: "answered", how: "terminal", closedIn: t.key });
        note(s, "settled", { turn: t.key, ids: r.settled, cost: r.cost });
        log?.(`settle: ${r.settled.length} of ${open.length}, ${r.secs.toFixed(0)}s, $${r.cost.toFixed(3)}`);
      } catch (e) {
        note(s, "error", { step: "settle", message: e.message });
        log?.(`settle failed: ${e.message}`);
      }
    }
    if (s.seen.length > 2000) s.seen = s.seen.slice(-1000);
    // The latest turn, once it has ended and wasn't an explain request.
    const last = info.turns.at(-1);
    if (last?.ended && !last.explain && s.read[last.key] !== last.endKey) {
      await save(s);
      // The page shows it's reading while the call runs.
      await onReading?.();
      try {
        const open = openAsks(s);
        const r = await extract({ prompt: last.prompt, text: last.text || last.final, open });
        applyExtract(s, last, r);
        s.error = null;
        log?.(`read turn: ${r.questions.length} questions, ${r.settled.length} settled, ${r.secs.toFixed(0)}s, $${r.cost.toFixed(3)}`);
      } catch (e) {
        s.error = e.message;
        note(s, "error", { step: "extract", message: e.message });
        log?.(`read failed: ${e.message}`);
      }
      s.read = { [last.key]: last.endKey };
      changed = true;
    }
    if (changed) await save(s);
    return s;
  });
}

function applyExtract(s, turn, r) {
  const n = s.prompts;
  const byId = new Map(s.asks.map((a) => [a.id, a]));
  let k = s.asks.filter((a) => a.turn === turn.key).length;
  const touched = [];
  // Within a turn, questions keep the order the agent asked them: where each one's quote appears in
  // the turn's text, else its place in the reply. Set on every read, repeats included.
  const squash = (t) => String(t ?? "").replace(/[*`_>#]/g, "").replace(/\s+/g, " ").trim();
  const text = squash(turn.text || turn.final);
  const placeOf = (q, i) => {
    const quote = squash(q.quote);
    const at = quote.length > 12 ? text.indexOf(quote.slice(0, 60)) : -1;
    return at >= 0 ? at : text.length + i;
  };
  for (const [i, q] of r.questions.entries()) {
    const fields = Object.fromEntries(DECISION_FIELDS.map((f) => [f, q[f]]));
    fields.tier = ["must", "may", "not"].includes(fields.tier) ? fields.tier : "must";
    fields.options = Array.isArray(fields.options) ? fields.options.filter((o) => o?.label) : [];
    const same = q.sameAs && byId.get(String(q.sameAs));
    if (same && same.status === "open") {
      Object.assign(same, fields, { raisedAt: n, turn: turn.key, order: placeOf(q, i) });
      touched.push(same.id);
    } else {
      const id = `${turn.key.slice(0, 8)}-${++k}`;
      s.asks.push({ id, ...fields, status: "open", raisedAt: n, turn: turn.key, order: placeOf(q, i) });
      touched.push(id);
    }
  }
  for (const id of r.settled) {
    const a = byId.get(id);
    if (a?.status === "open" && !touched.includes(id)) Object.assign(a, { status: "moot", closedIn: turn.key });
  }
  s.headline = r.headline;
  s.situation = r.situation;
  s.readAt = new Date().toISOString();
  note(s, "read", { turn: turn.key, end: turn.endKey, asked: touched, settled: r.settled, cost: r.cost });
  // Closed questions are kept a while for the log, then dropped.
  const closed = s.asks.filter((a) => a.status !== "open");
  if (closed.length > 200) {
    const drop = new Set(closed.slice(0, closed.length - 200).map((a) => a.id));
    s.asks = s.asks.filter((a) => !drop.has(a.id));
  }
}

// --- What you do in the inbox. Each is a fact recorded as it happens; none calls a model. ---

// You sent an answer from the inbox: it closes the questions it answered, and the prompt it
// becomes is recognised as yours (not a terminal reply to settle).
export const recordSend = (id, { text, askIds = [] }) =>
  update(id, (s) => {
    for (const a of s.asks) if (askIds.includes(a.id) && a.status === "open") Object.assign(a, { status: "answered", how: "inbox" });
    s.sends = [...s.sends.filter((x) => !x.matched).slice(-20), { text, askIds, at: new Date().toISOString() }];
    note(s, "sent", { askIds });
  });

export const hide = (id, askId) =>
  update(id, (s) => {
    const a = s.asks.find((x) => x.id === askId);
    if (a) a.hiddenAt = a.raisedAt;
    note(s, "hidden", { askId });
  });

export const hideAll = (id) =>
  update(id, (s) => {
    for (const a of openAsks(s)) a.hiddenAt = a.raisedAt;
    note(s, "hidden", { all: true });
  });

export const requestExplain = (id, askId) =>
  update(id, (s) => {
    s.explain[askId] = new Date().toISOString();
    note(s, "explain", { askId });
  });

// Read the latest turn again: its questions are dropped and it's read on the next scan.
export const reread = (id) =>
  update(id, (s) => {
    const turn = Object.keys(s.read)[0];
    s.asks = s.asks.filter((a) => !(a.turn === turn && a.status === "open"));
    s.read = {};
    note(s, "reread", { turn });
  });

export const dismiss = (id, endKey) => update(id, (s) => ((s.dismissedAt = endKey), note(s, "dismissed")));
export const snooze = (id, until) => update(id, (s) => ((s.snoozedUntil = until), note(s, "snoozed", { until })));

// --- The view: one function from the facts to what the page shows. ---

// terminal: { status } from Rex (Claude Code's own OSC 7501 report). info: the transcript's turns. s: the stored session (null if new).
export function view(s, info, terminal) {
  const last = info?.turns.at(-1) ?? null;
  const prompts = s?.prompts ?? 0;
  const open = (s ? openAsks(s) : []).filter((a) => !hidden(a) && a.tier !== "not");
  const aged = open.map((a) => ({ ...a, since: prompts - a.raisedAt }));
  const recent = aged.filter((a) => a.since < EXPIRES);
  // Newest turn first; within a turn, in the order the agent asked them.
  const shown = (recent.length ? recent : aged).sort((a, b) => a.since - b.since || (a.order ?? 0) - (b.order ?? 0));
  const reading = Boolean(last?.ended && !last.explain && s?.read?.[last.key] !== last.endKey);
  // The turn running now: yours from the inbox, or one the session started (or you typed).
  // Claude Code's own live report wins: done or idle means no turn is running, whatever the
  // transcript's last entry suggests (a compaction summary, a turn cut off).
  const running = last && !last.ended && !["done", "idle"].includes(terminal.status);
  const answering = Boolean(running && s?.sends.some((x) => x.matched === last.key));
  const state = terminal.status === "blocked" ? "blocked" : running ? "working" : reading ? "reading" : shown.length ? "waiting" : "idle";
  const decisions = shown.map((a) => ({
    askId: a.id,
    title: a.title || a.question,
    question: a.question,
    context: a.context ?? "",
    facts: a.facts ?? [],
    options: a.options ?? [],
    recommended: a.recommended ?? 0,
    reason: a.reason ?? "",
    quote: a.quote ?? "",
    refs: (a.refs ?? []).filter((r) => /^[\w.-]+\/[\w.-]+#\d+$/.test(r)),
    tier: a.tier,
    since: a.since,
    ...(a.since >= EXPIRES ? { expired: a.since } : {}),
  }));
  if (state === "blocked" && info?.pendingTool) decisions.unshift(...blockedOn(info.pendingTool));
  const must = decisions.some((d) => d.tier === "must" || !d.askId);
  const endKey = last?.ended ? last.endKey : null;
  const snoozed = s?.snoozedUntil && Date.parse(s.snoozedUntil) > Date.now();
  const dismissed = Boolean(endKey && s?.dismissedAt === endKey);
  // The list's grouping: open (your move), next (only may-show), working, pending (first read), quiet.
  const inbox =
    dismissed ? "dismissed"
    : snoozed ? "snoozed"
    : decisions.length && !(state === "working" && answering) ? (must ? "open" : "next")
    : state === "working" ? "working"
    : state === "reading" ? "pending"
    : s?.error ? "error"
    : "quiet";
  return {
    state,
    answering,
    inbox,
    refreshing: state === "reading" && decisions.length > 0,
    decision: decisions.length || s?.headline ? { kind: must ? "decision" : decisions.length ? "next_step" : "fyi", headline: s?.headline || decisions[0]?.question || "", situation: s?.situation ?? "", decisions, source: "turn" } : null,
    hiddenCount: (s ? openAsks(s) : []).filter(hidden).length,
    explainRequests: s?.explain ?? {},
    error: s?.error ?? null,
    endKey,
    message: last?.ended ? last.final.slice(-20_000) : null,
    lastPrompt: last?.prompt ? last.prompt.slice(0, 2000) : null,
    turnStartedAt: last?.at ?? null,
    waitingSince: running ? null : (last?.endedAt ?? info?.lastAt ?? null),
  };
}

// What a stopped session is waiting on, as questions answered in the session itself: a question
// widget's own questions and options, a plan to approve, or a permission prompt.
function blockedOn({ tool, input }) {
  const base = { askId: null, facts: [], recommended: 0, reason: "", quote: "", refs: [], since: 0, inSession: true };
  if (tool === "AskUserQuestion" && Array.isArray(input?.questions))
    return input.questions.map((q) => ({
      ...base,
      title: q.header || "Question",
      question: q.question,
      context: "Asked with a question widget in the terminal; answer it there.",
      options: (q.options ?? []).map((o) => ({ label: o.label, consequence: o.description ?? "", reply: o.label })),
    }));
  if (tool === "ExitPlanMode") return [{ ...base, title: "Plan", question: "Approve the session's plan?", context: `It's waiting in the terminal for the plan to be approved: ${String(input?.plan ?? "").slice(0, 1500)}`, options: [] }];
  const text = typeof input === "string" ? input : JSON.stringify(input ?? {}, null, 1);
  return [{ ...base, title: "Permission prompt", question: `Let the session run ${tool}?`, context: `It's stopped on a permission prompt in the terminal; answer it there. It wants to run ${tool} with: ${text.slice(0, 1500)}`, options: [] }];
}

// The session's open questions with their ids, for a session writing an explainer: each decision on
// its page is one of these.
export async function openQuestions(id) {
  const s = await load(id);
  return s ? openAsks(s).map((a) => ({ id: a.id, title: a.title, question: a.question, hidden: hidden(a) })) : [];
}

// Questions an explainer asks that the inbox didn't have (marked "new" on the page): added as open
// questions, once per page and position.
export const adopt = (id, source, items) =>
  update(id, (s) => {
    let added = 0;
    for (const [n, x] of items.entries()) {
      const askId = `x${source.slice(-6).replace(/[^\w]/g, "")}-${n + 1}`;
      if (s.asks.some((a) => a.id === askId)) continue;
      s.asks.push({ id: askId, title: x.title || x.question, question: x.question, context: x.context ?? "", facts: [], options: x.options, recommended: x.recommended, reason: x.reason, quote: "", refs: [], tier: "must", status: "open", raisedAt: s.prompts, turn: `explainer:${source}`, order: n, from: source });
      added++;
    }
    if (added) note(s, "adopted", { source, added });
  });

export async function get(id) {
  return load(id);
}
