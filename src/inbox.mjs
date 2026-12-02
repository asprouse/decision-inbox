// The inbox: every Claude session in herdr, with the questions it has open for you.
// Each scan reads the transcripts (incrementally), brings each session's records up to date
// (sessions.advance: at most one small model call per finished turn or terminal reply), and
// derives what the page shows (sessions.view). Actions from the page are recorded as facts.
import { basename, join } from "node:path";
import { ROOT } from "./config.mjs";
import * as herdr from "./herdr.mjs";
import { gitInfo } from "./git.mjs";
import * as github from "./github.mjs";
import * as sessions from "./sessions.mjs";
import { sessionTurns } from "./transcript.mjs";
import * as explainers from "./explainers.mjs";

export { ROOT };
const CONCURRENCY = 4;

function repoName(cwd) {
  // ~/.herdr/worktrees/<repo>/<worktree> and <repo>/.claude/worktrees/<wt> both name the repo.
  const m = cwd.match(/\.herdr\/worktrees\/([^/]+)\/([^/]+)/) || cwd.match(/([^/]+)\/\.claude\/worktrees\/([^/]+)/);
  return m ? `${m[1]}/${m[2]}` : basename(cwd);
}

// Every Claude session in herdr (but this server's own pane and the inbox's own repo), with its turns.
async function collect() {
  const self = process.env.HERDR_PANE_ID;
  const agents = (await herdr.listAgents()).filter((a) => a.agent === "claude" && a.pane_id !== self && !(a.cwd || "").startsWith(ROOT) && a.agent_session?.value);
  return Promise.all(
    agents.map(async (a) => {
      const id = a.agent_session.value;
      const info = await sessionTurns(id, a.cwd).catch(() => null);
      const g = await gitInfo(a.cwd);
      return {
        id,
        info,
        herdr: { status: a.agent_status },
        meta: {
          pane: a.pane_id,
          sessionId: id,
          status: a.agent_status,
          cwd: a.cwd,
          repo: repoName(a.cwd || ""),
          title: info?.title || a.terminal_title_stripped || a.pane_id,
          branch: g ? g.branch : info?.branch === "HEAD" ? null : info?.branch,
          github: g?.github ?? null,
          repoName: g?.repo ?? basename(a.cwd || ""),
          worktree: g?.worktree ?? null,
        },
      };
    }),
  );
}

// The page's items. advance=false only derives them from what's stored (no model calls).
// onProgress runs as each session's records change, so one slow read doesn't hold up the rest.
export async function scan({ advance = true, onProgress } = {}) {
  const all = await collect();
  const live = all.filter((x) => x.info);
  if (advance) {
    let i = 0;
    const worker = async () => {
      while (i < live.length) {
        const x = live[i++];
        try {
          await sessions.advance(x.id, x.info, { log: (m) => console.log(`${x.meta.title}: ${m}`), onReading: onProgress });
        } catch (e) {
          console.error(`${x.meta.title}: ${e.message}`);
        }
        await onProgress?.();
      }
    };
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    // Questions an explainer asks that the inbox didn't have become open questions.
    for (const x of await explainers.list().catch(() => [])) {
      const fresh = x.answers.filter((a) => a.ask === "new");
      if (x.session && fresh.length && live.some((l) => l.id === x.session)) await sessions.adopt(x.session, x.slug, fresh).catch(() => {});
    }
  }
  const items = await Promise.all(
    all.map(async (x) => {
      const s = x.info ? await sessions.get(x.id) : null;
      const v = sessions.view(s, x.info, x.herdr);
      return {
        id: x.meta.pane,
        ...x.meta,
        ...v,
        // Its turn has ended, and herdr says working only because background agents still run.
        backgroundWork: x.herdr.status === "working" && v.state !== "working",
        decisionId: `${x.id.slice(0, 8)}-${(v.endKey ?? "none").slice(0, 6)}`,
      };
    }),
  );
  await markStale(items).catch((e) => console.error(`stale check: ${e.message}`));
  return items.sort(byPriority);
}

// A decision is stale when it acts on a PR or issue that has since merged or closed: sessions
// don't re-check GitHub, so they keep asking about work that's already done. Sets
// item.stale[askId] = [{ ref, state, at, title, url }].
const RECENT_MS = 30 * 24 * 60 * 60_000;
async function markStale(items) {
  const per = items.map((i) =>
    (i.decision?.decisions ?? [])
      .filter((d) => d.askId)
      .map((d) => [d.askId, d.refs?.length ? d.refs : github.refsIn(`${d.title} ${d.question} ${d.options.map((o) => `${o.label} ${o.reply}`).join(" ")}`, i.github)]),
  );
  const all = per.flatMap((xs) => xs.flatMap(([, refs]) => refs));
  if (!all.length) return;
  const st = await github.states(all);
  items.forEach((i, k) => {
    const stale = {};
    for (const [askId, refs] of per[k]) {
      // Only recent changes: one closed long ago is a wrong match (another repo's #237), not news.
      const done = refs.map((ref) => ({ ref, ...st[ref] })).filter((x) => x.state && x.state !== "OPEN" && x.at && Date.now() - Date.parse(x.at) < RECENT_MS);
      if (done.length) stale[askId] = done.map(({ ref, kind, state, at, title, url }) => ({ ref, kind, state, at, title, url }));
    }
    if (Object.keys(stale).length) i.stale = stale;
  });
}

const INBOX_ORDER = { open: 0, error: 1, next: 2, pending: 3, snoozed: 4, quiet: 5, dismissed: 6, working: 7 };
function byPriority(a, b) {
  return (
    INBOX_ORDER[a.inbox] - INBOX_ORDER[b.inbox] ||
    (a.status === "blocked" ? -1 : 0) - (b.status === "blocked" ? -1 : 0) ||
    (a.waitingSince ?? "").localeCompare(b.waitingSince ?? "")
  );
}

// Send your answer: typed into the session. askIds are the questions it answers; they close now.
// A session mid-turn queues it until the turn ends.
export async function answer(item, { text, askIds = [] }) {
  if (item.status === "blocked") throw new Error(`${item.title} is waiting on a prompt in the session; open it in herdr to answer`);
  if (!text?.trim()) throw new Error("nothing to send");
  await herdr.prompt(item.pane, text);
  await sessions.recordSend(item.sessionId, { text, askIds });
}

// Ask the session for an explainer of one question; it's shown under that question once written.
// The request carries the question as the card shows it; the session starts from those options,
// changes them if it finds better, and records its final version in the page (x-answer), which
// then replaces the card's.
export async function requestExplain(item, { askId, title, question }) {
  if (item.status === "blocked") throw new Error(`${item.title} is waiting on a permission prompt; answer it first`);
  if (!askId) throw new Error("which decision?");
  if (item.explainRequests?.[askId]) return;
  const cli = join(ROOT, "bin", "decisions.mjs");
  const d = item.decision?.decisions?.find((x) => x.askId === askId);
  const card = d?.options?.length ? ` The inbox shows it with these options: ${d.options.map((o, k) => `${k + 1}. ${o.label}${o.consequence ? ` (${o.consequence})` : ""}`).join("; ")}${d.recommended ? `, recommending ${d.recommended}` : ""}. Start from them, and change them or the recommendation if you find better.` : "";
  await herdr.prompt(
    item.pane,
    `[decision-inbox explain ${item.decisionId}] Write a visual explainer for this one decision: "${title}": ${question}${card} Use the decisions:explain skill if you have it, or run \`${cli} explainer guide\` and follow it. Start the page with \`${cli} explainer new "<title>" --session ${item.sessionId} --ask ${askId}\` so the inbox shows it under the decision. Its decision uses ask ${askId} (\`${cli} asks\` lists the session's questions), and your final question and options go in the page's x-answer block: the inbox puts them on the card.`,
  );
  await sessions.requestExplain(item.sessionId, askId);
}

export const reread = (item) => sessions.reread(item.sessionId);
export const hideAsk = (item, askId) => sessions.hide(item.sessionId, askId);

// Clear the questions and ask the session what's next. Hidden ones come back if it asks them again.
export const WHATS_NEXT = "What's next? List everything you still need from me: each question with its options and what you recommend.";
export async function whatsNext(item) {
  await sessions.hideAll(item.sessionId);
  await answer(item, { text: WHATS_NEXT });
}

// Dismissed until the session finishes another turn; snoozed for a while.
export const dismiss = (item) => sessions.dismiss(item.sessionId, item.endKey);
export const snooze = (item, minutes = 60) => sessions.snooze(item.sessionId, new Date(Date.now() + minutes * 60_000).toISOString());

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
// often enough to keep it from expiring.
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
      return herdr.setToken(i.pane, "line", text, SIDEBAR_TTL_MS).catch(() => published.delete(i.pane));
    }),
  );
}
