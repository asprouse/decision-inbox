// The inbox: every herdr agent, with the decision it's waiting on (if any).
// Each session's decisions come from its list of open asks (asks.mjs), updated from new messages
// only and cached by the session's last message, so a turn costs one small model call.
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { basename, join } from "node:path";
import { HOME, ROOT } from "./config.mjs";
import * as herdr from "./herdr.mjs";
import { gitInfo } from "./git.mjs";
import * as github from "./github.mjs";
import { lastTurn } from "./transcript.mjs";
import * as asks from "./asks.mjs";

export { ROOT };
const STATE_DIR = HOME;
const STATE_FILE = join(STATE_DIR, "state.json");
const CONCURRENCY = 4;
// Bump when the classification schema changes, so cached results are redone.
const CLASSIFY_VERSION = 16;

export async function loadState() {
  try {
    return JSON.parse(await readFile(STATE_FILE, "utf8"));
  } catch {
    return { cache: {}, dismissed: {}, snoozed: {}, explaining: {}, log: [] };
  }
}

export async function saveState(state) {
  await mkdir(STATE_DIR, { recursive: true });
  const tmp = `${STATE_FILE}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(state, null, 2));
  await rename(tmp, STATE_FILE);
}

function repoName(cwd) {
  // ~/.herdr/worktrees/<repo>/<worktree> and <repo>/.claude/worktrees/<wt> both name the repo.
  const m = cwd.match(/\.herdr\/worktrees\/([^/]+)\/([^/]+)/) || cwd.match(/([^/]+)\/\.claude\/worktrees\/([^/]+)/);
  return m ? `${m[1]}/${m[2]}` : basename(cwd);
}

const hash = (s) => createHash("sha1").update(s).digest("hex").slice(0, 12);

// Collect sessions from herdr and the transcripts, without calling the model.
export async function collect() {
  const self = process.env.HERDR_PANE_ID;
  const agents = (await herdr.listAgents()).filter(
    (a) => a.agent === "claude" && a.pane_id !== self && !(a.cwd || "").startsWith(ROOT),
  );
  return Promise.all(
    agents.map(async (a) => {
      const sessionId = a.agent_session?.value;
      const turn = sessionId ? await lastTurn(sessionId, a.cwd).catch(() => null) : null;
      const status = a.agent_status;
      const g = await gitInfo(a.cwd);
      return {
        pane: a.pane_id,
        sessionId,
        status,
        cwd: a.cwd,
        repo: repoName(a.cwd || ""),
        title: turn?.title || a.terminal_title_stripped || a.pane_id,
        branch: g ? g.branch : turn?.branch === "HEAD" ? null : turn?.branch,
        github: g?.github ?? null,
        repoName: g?.repo ?? basename(a.cwd || ""),
        worktree: g?.worktree ?? null,
        prompt: turn?.prompt,
        promptAt: turn?.promptAt,
        history: turn?.history,
        parts: turn?.parts ?? [],
        brief: turn?.brief,
        said: turn?.said,
        pendingAsk: turn?.pendingAsk,
        // Blocked: the tool call it's asking permission for, read from the transcript.
        pendingTool: status === "blocked" ? turn?.pendingTool ?? null : null,
        lastAt: turn?.lastAt,
        // What the classification depends on; when it changes we classify again.
        // The decision's identity, and what its summary depends on: the session's last message,
        // and for a blocked session the tool call it's waiting on.
        key: `msg:${turn?.lastUuid}${status === "blocked" && turn?.pendingTool ? `:blocked` : ""}`,
        // Your move even though herdr says working: the turn ended and only background agents run.
        yourMove: status === "working" && Boolean(turn?.turnEnded),
      };
    }),
  );
}

// Saves one session's brief into the latest state, so dismissals and hides made meanwhile survive.
let saving = Promise.resolve();
function saveEntry(sessionId, entry) {
  saving = saving.then(async () => {
    const state = await loadState();
    state.cache[sessionId] = entry;
    await saveState(state);
  });
  return saving;
}

// Returns inbox items. `onProgress` is called as each session's brief is saved.
export async function scan({ classifyNew = true, onProgress } = {}) {
  let state = await loadState();
  const sessions = await collect();
  const now = Date.now();

  const todo = sessions.filter(
    // A working session is read once its turn has ended (background agents may still be running).
    // A brief the session filed is read into its list like any other message, so it's included here.
    // Also one left at "writing options" (a restart between the two steps).
    (s) => (s.status !== "working" || s.yourMove) && (s.said || s.pendingTool || s.pendingAsk || s.brief) && (!isCurrent(state.cache[s.sessionId], s) || stuckDrafting(state.cache[s.sessionId])),
  );

  if (classifyNew && todo.length) {
    let i = 0;
    const worker = async () => {
      while (i < todo.length) {
        const s = todo[i++];
        try {
          const list = await asks.update(s.sessionId, s.parts, {
            log: (m) => console.log(`${s.title}: ${m}`),
            // The questions, shown while their options are written.
            onRead: async (l) => {
              await saveEntry(s.sessionId, { key: s.key, v: CLASSIFY_VERSION, result: withPermission(asks.toBrief(l, s.parts), s.pendingTool), at: new Date().toISOString(), drafting: true });
              await onProgress?.(s);
            },
          });
          const result = withPermission(asks.toBrief(list, s.parts), s.pendingTool);
          await saveEntry(s.sessionId, { key: s.key, v: CLASSIFY_VERSION, result, at: new Date().toISOString() });
        } catch (e) {
          // Keep the last good brief to show while it's retried.
          const old = state.cache[s.sessionId];
          await saveEntry(s.sessionId, { key: s.key, v: CLASSIFY_VERSION, error: e.message, prev: old?.result ?? old?.prev, at: new Date().toISOString() });
        }
        // Each session is shown as soon as it's done, not after the slowest one in this scan.
        await onProgress?.(s);
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    state = await loadState();
  }

  const items = sessions.map((s) => toItem(s, state, now));
  await markStale(items).catch((e) => console.error(`stale check: ${e.message}`));
  return items.sort(byPriority);
}

// A session stopped on a permission prompt is waiting on that first. It's answered in the
// session, so the decision says what the tool call would do; no model call needed.
function withPermission(brief, tool) {
  if (!tool) return brief;
  const input = typeof tool.input === "string" ? tool.input : JSON.stringify(tool.input ?? {}, null, 1);
  const decision = {
    title: "Permission prompt",
    question: `Let the session run ${tool.tool}?`,
    context: `The session is stopped on a permission prompt in the terminal. It wants to run ${tool.tool} with: ${input.slice(0, 1500)}`,
    facts: [],
    options: [],
    recommended: 0,
    reason: "",
    quote: "",
    refs: [],
  };
  return { ...brief, kind: "approval", headline: `Permission: ${tool.tool}`, decisions: [decision, ...brief.decisions], open_items: brief.open_items.map((x) => (x.decision ? { ...x, decision: x.decision + 1 } : x)) };
}

// The actionable text of each decision: its question and options, whatever the brief's format.
// A PR mentioned there is one the decision acts on; context and facts are just background.
function decisionTexts(d) {
  const opts = (os) => (os ?? []).map((o) => `${o.label} ${o.reply}`).join(" ");
  if (Array.isArray(d.decisions)) return d.decisions.map((x) => `${x.title} ${x.question} ${opts(x.options)}`);
  if (Array.isArray(d.asks)) return d.asks.map((x) => `${x.question} ${opts(x.options)}`);
  return [`${d.question} ${opts(d.options)}`];
}

// A decision is stale when it acts on a PR or issue that has since merged or closed: sessions
// don't re-check GitHub, so they keep asking about work that's already done. Sets
// item.stale[n] = [{ ref, state, at, title, url }] for each such decision.
const RECENT_MS = 30 * 24 * 60 * 60_000;
async function markStale(items) {
  const asked = items.filter((i) => i.decision && !["fyi", "none"].includes(i.decision.kind));
  // A decision's own refs when the brief names them; otherwise what its question and options mention.
  const perItem = asked.map((i) => {
    const list = Array.isArray(i.decision.decisions) ? i.decision.decisions : null;
    return decisionTexts(i.decision).map((t, n) => github.explicitRefs(list?.[n]) ?? github.refsIn(t, i.github));
  });
  const all = perItem.flat(2);
  if (!all.length) return;
  const st = await github.states(all);
  asked.forEach((i, k) => {
    const stale = {};
    perItem[k].forEach((refs, n) => {
      // Only recent changes: one closed long ago is a wrong match (another repo's #237), not news.
      const done = refs
        .map((ref) => ({ ref, ...st[ref] }))
        .filter((x) => x.state && x.state !== "OPEN" && x.at && Date.now() - Date.parse(x.at) < RECENT_MS);
      if (done.length) stale[n] = done.map(({ ref, kind, state, at, title, url }) => ({ ref, kind, state, at, title, url }));
    });
    if (Object.keys(stale).length) i.stale = stale;
  });
}

const stuckDrafting = (c) => Boolean(c?.drafting && Date.now() - Date.parse(c.at) > 180_000);
const isCurrent = (cached, s) => cached?.key === s.key && cached.v === CLASSIFY_VERSION;

function toItem(s, state, now) {
  // The list is the source of truth. A brief the session filed in its latest turn is newer than
  // the list until the list has read that turn, so it's shown meanwhile instead of the old brief.
  const listed = state.cache[s.sessionId];
  const cached = s.brief && !isCurrent(listed, s) ? { key: s.key, v: CLASSIFY_VERSION, result: { ...s.brief, source: "session" } } : listed;
  const fresh = isCurrent(cached, s);
  // Stale while revalidating: until the new brief is written, show the last one, marked as
  // being from before the latest message.
  const prev = !fresh ? cached?.result ?? cached?.prev ?? null : null;
  // A failed refresh keeps showing the last good brief too.
  const decision = fresh ? cached.result ?? cached.prev ?? null : prev;
  let inbox;
  if (s.status === "working" && !s.yourMove) inbox = "working";
  else if (!fresh && !prev) inbox = "pending"; // never read yet
  else if (fresh && cached.error && !cached.prev) inbox = "error";
  else if (state.dismissed[s.sessionId] === s.key) inbox = "dismissed";
  else if (state.snoozed[s.sessionId] && Date.parse(state.snoozed[s.sessionId]) > now) inbox = "snoozed";
  else if (["fyi", "none"].includes(decision.kind)) inbox = "quiet";
  else if (decision.kind === "next_step") inbox = "next";
  else inbox = "open";
  return {
    id: s.pane,
    // Stable for one decision: the session plus the message it's waiting on.
    decisionId: s.sessionId ? `${s.sessionId.slice(0, 8)}-${hash(s.key).slice(0, 6)}` : null,
    // Explainers asked for, by decision (ask id): when. One that's been written is dropped by the page.
    explainRequests: Object.fromEntries(Object.entries(state.explaining ?? {}).filter(([k]) => k.startsWith(`${s.sessionId}:`)).map(([k, v]) => [k.slice(s.sessionId.length + 1), v.at])),
    explainPaused: s.explainPaused,
    pane: s.pane,
    sessionId: s.sessionId,
    status: s.status,
    repo: s.repo,
    cwd: s.cwd,
    title: s.title,
    branch: s.branch,
    github: s.github,
    repoName: s.repoName,
    worktree: s.worktree,
    backgroundWork: Boolean(s.yourMove),
    // The session's own last message, shown as written: it's usually the clearest statement of the ask.
    message: s.said ? s.said.slice(-20_000) : null,
    // The turn now running: your last message and when you sent it, from the transcript.
    lastPrompt: s.prompt ? s.prompt.slice(0, 2000) : null,
    turnStartedAt: s.promptAt ?? null,
    // When the decisions shown were written: a turn you started after that is working on your answer.
    briefAt: cached?.at ?? null,
    waitingSince: s.status === "working" && !s.yourMove ? null : s.lastAt,
    key: s.key,
    inbox,
    decision,
    // The brief shown is from an earlier message: a new one is being written, or writing it failed.
    refreshing: !fresh && Boolean(prev) && inbox !== "working",
    // Why: a newer message, or only new summarizing rules for the same message.
    refreshReason: cached?.key?.startsWith("reread:") ? "reread" : cached?.key === s.key ? "rules" : "message",
    refreshFailed: fresh && Boolean(cached.error && cached.prev),
    error: fresh ? cached.error : undefined,
  };
}

const INBOX_ORDER = { open: 0, error: 1, next: 2, pending: 3, snoozed: 4, quiet: 5, dismissed: 6, working: 7 };
const URGENCY = { high: 0, normal: 1, low: 2 };

function byPriority(a, b) {
  return (
    INBOX_ORDER[a.inbox] - INBOX_ORDER[b.inbox] ||
    (a.status === "blocked" ? -1 : 0) - (b.status === "blocked" ? -1 : 0) ||
    (URGENCY[a.decision?.urgency] ?? 1) - (URGENCY[b.decision?.urgency] ?? 1) ||
    (a.waitingSince ?? "").localeCompare(b.waitingSince ?? "")
  );
}

// Answer a decision: type the reply into the session (or press a menu key if it's blocked).
export async function answer(item, { text, queue = false }) {
  // Claude Code queues a prompt sent while it's working; only do that when the caller means to.
  if (item.status === "working" && !queue) throw new Error(`${item.pane} is working; answer once it's idle`);
  if (item.status === "blocked") throw new Error(`${item.pane} is waiting on a prompt in the session; open it in herdr to answer`);
  if (!text) throw new Error("nothing to send");
  await herdr.prompt(item.pane, text);
  const state = await loadState();
  state.log = [...(state.log || []).slice(-499), { at: new Date().toISOString(), pane: item.pane, title: item.title, question: item.decision?.question, sent: text }];
  await saveState(state);
}

// Ask the session to write an explainer for one decision (an ask in its list). It's shown under
// that decision once written. A session mid-turn gets the request queued after its turn.
export async function requestExplain(item, { askId, title, question }) {
  if (item.status === "blocked") throw new Error(`${item.title} is waiting on a permission prompt; answer it first`);
  if (!askId) throw new Error("which decision?");
  const state = await loadState();
  const key = `${item.sessionId}:${askId}`;
  if (state.explaining?.[key]) return; // already asked
  const cli = join(ROOT, "bin", "decisions.mjs");
  // Plain words rather than /decisions:explain, so sessions started before the plugin can follow it too.
  await herdr.prompt(
    item.pane,
    `[decision-inbox explain ${item.decisionId}] Write a visual explainer for this one decision: "${title}": ${question} Use the decisions:explain skill if you have it, or run \`${cli} explainer guide\` and follow it. Start the page with \`${cli} explainer new "<title>" --session ${item.sessionId} --ask ${askId}\` so the inbox shows it under the decision.`,
  );
  state.explaining = { ...(state.explaining || {}), [key]: { at: new Date().toISOString() } };
  await saveState(state);
}

// Read the session's latest turn again, or with full, its whole conversation from scratch (the
// only full read; everything else reads new messages). The current decisions stay up meanwhile.
export async function reread(item, { full = false } = {}) {
  if (full) await asks.reset(item.sessionId);
  else {
    const turn = await lastTurn(item.sessionId, item.cwd);
    if (turn) await asks.rereadTurn(item.sessionId, turn.parts);
  }
  const state = await loadState();
  const cached = state.cache[item.sessionId];
  if (cached) state.cache[item.sessionId] = { ...cached, key: `reread:${cached.key}` };
  await saveState(state);
}

// Hide one decision until the agent brings it up again. The brief is rebuilt from the list
// without a model call.
export async function hideAsk(item, askId) {
  await asks.hide(item.sessionId, askId);
  // Take it out of the brief now. Rebuilding would wait for the next scan, and scans skip a
  // session while its agent is working.
  const state = await loadState();
  const cached = state.cache[item.sessionId];
  for (const k of ["result", "prev"]) if (cached?.[k]) cached[k] = withoutAsk(cached[k], askId);
  await saveState(state);
}

function withoutAsk(brief, askId) {
  const n = (brief.decisions ?? []).findIndex((d) => d.askId === askId);
  if (n < 0) return brief;
  return {
    ...brief,
    decisions: brief.decisions.filter((_, k) => k !== n),
    // open_items point at decisions by 1-based index: the hidden one's item is noted, later ones move up.
    open_items: (brief.open_items ?? []).map((o) => (o.decision === n + 1 ? { ...o, decision: 0, note: "hidden by you until the agent raises it again" } : o.decision > n + 1 ? { ...o, decision: o.decision - 1 } : o)),
  };
}

// Clear the decisions and ask the session what's next: its open asks are hidden (they come back if
// it raises them again) and the question is sent like a reply.
export const WHATS_NEXT = "What's next? List everything you still need from me: each question with its options and what you recommend.";
export async function whatsNext(item) {
  await asks.hideAll(item.sessionId);
  const state = await loadState();
  const cached = state.cache[item.sessionId];
  for (const k of ["result", "prev"]) if (cached?.[k]) cached[k] = { ...cached[k], decisions: [], open_items: (cached[k].open_items ?? []).filter((o) => o.status !== "waiting_on_you") };
  await saveState(state);
  await answer(item, { text: WHATS_NEXT, queue: item.status === "working" });
}

export async function dismiss(item) {
  const state = await loadState();
  state.dismissed[item.sessionId] = item.key;
  await saveState(state);
}

export async function snooze(item, minutes = 60) {
  const state = await loadState();
  state.snoozed[item.sessionId] = new Date(Date.now() + minutes * 60_000).toISOString();
  await saveState(state);
}

export function find(items, ref) {
  return items.find((i) => i.id === ref || i.sessionId === ref || i.sessionId?.startsWith(ref));
}

// Give each agent one line in herdr's sidebar, as the $line token: its open decision if it has
// one, otherwise the session's title. Tokens expire, so a stopped server leaves nothing stale.
const SIDEBAR_TTL_MS = 5 * 60_000;

export function sidebarText(item) {
  if (item.inbox === "next") return `› ${item.decision.headline}`;
  if (item.inbox !== "open") return item.title;
  return `${item.status === "blocked" ? "■" : "⚑"} ${item.decision.headline}`;
}

// Each update makes herdr redraw, so a line is sent only when it changes, and otherwise just
// often enough to keep it from expiring. A pane's old $decision token (from an earlier version)
// is cleared once, the first time the pane is seen.
const REFRESH_MS = SIDEBAR_TTL_MS - 60_000;
const published = new Map(); // pane → { text, at }
export async function publish(items) {
  const now = Date.now();
  await Promise.all(
    items.map((i) => {
      const text = sidebarText(i);
      const last = published.get(i.pane);
      if (last && last.text === text && now - last.at < REFRESH_MS) return null;
      published.set(i.pane, { text, at: now });
      return Promise.all([herdr.setToken(i.pane, "line", text, SIDEBAR_TTL_MS), last ? null : herdr.clearToken(i.pane, "decision")]).catch(() => published.delete(i.pane));
    }),
  );
}

// The walkthrough agent lives in its own "Decisions" workspace, reachable from anywhere.
export async function openWalkthrough() {
  const LABEL = "Decisions";
  let ws = (await herdr.listWorkspaces()).find((w) => w.label === LABEL);
  if (!ws) {
    const created = await herdr.createWorkspace(LABEL, ROOT);
    ws = created.workspace ?? created;
  }
  const panes = await herdr.listPanes(ws.workspace_id);
  const running = panes.find((p) => p.agent === "claude");
  if (!running) await herdr.runInPane(panes[0].pane_id, "claude '/decisions'");
  await herdr.focusWorkspace(ws.workspace_id);
  return { workspace: ws.workspace_id, started: !running };
}
