// Decision inbox: lists what herdr's Claude sessions are waiting on, shows each decision
// (the session's own explainer when it has written one), and sends your answer back.
import { marked } from "/vendor/marked/marked.esm.js";
import DOMPurify from "/vendor/dompurify/purify.es.mjs";

const TOKEN = document.querySelector('meta[name="decisions-token"]').content;
// A fallback: the server pushes changes as they happen (see listen()).
const POLL_MS = 10_000;

// picks: the option chosen per ask, per session. drafts: the reply being written, per session.
// notes: your own words per decision, as the answer or added to the picked option.
// unfold: stale decisions you chose to look at anyway.
// sent: what you last sent from the inbox, per session. workingSince: when a session was first
// seen working, for the elapsed timer.
const st = { data: null, sel: null, tab: null, showOther: false, picks: {}, notes: {}, drafts: {}, unfold: {}, sent: {}, workingSince: {}, partial: {}, openExplainers: {} };
const $ = (s) => document.querySelector(s);

// Builds elements without ever parsing data as HTML: everything shown comes from transcripts.
function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) el.append(k instanceof Node ? k : String(k));
  return el;
}

async function api(path, body) {
  const res = await fetch(path, {
    method: body ? "POST" : "GET",
    headers: { "x-decisions-token": TOKEN, "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

function toast(msg, bad = false) {
  const t = h("div", { class: `toast${bad ? " bad" : ""}` }, msg);
  document.body.append(t);
  setTimeout(() => t.remove(), 3500);
}

function ago(iso) {
  if (!iso) return "";
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  return m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
}

// Your move: a decision waiting on you, or the next step that moves the session forward.
const isOpen = (i) => i.inbox === "open" || i.inbox === "error" || i.inbox === "next";
// Being explained: the session is working on your request, and the decision is still waiting on you.
// Explainers: per decision (an ask), shown inline under it, and all of a session's in a list.
const explainerFor = (i, askId) => (i.explainers ?? []).find((x) => askId && x.ask === askId);
// Asked for and not written yet (given up on after half an hour).
const pendingExplain = (i, askId) => {
  const at = i.explainRequests?.[askId];
  return at && !explainerFor(i, askId) && Date.now() - Date.parse(at) < 30 * 60_000 ? at : null;
};
const isExplaining = (i) => Object.keys(i.explainRequests ?? {}).some((a) => pendingExplain(i, a));
const groups = (items) => [
  ["Waiting on you", items.filter((i) => i.inbox === "open" || i.inbox === "error")],
  ["Next step", items.filter((i) => i.inbox === "next")],
  ["Being explained", items.filter((i) => i.inbox === "working" && isExplaining(i))],
  ["Working", items.filter((i) => (i.inbox === "working" && !isExplaining(i)) || (justSent(i) && i.inbox !== "working"))],
  ["Reading", items.filter((i) => i.inbox === "pending")],
  ["Nothing to decide", items.filter((i) => i.inbox === "quiet")],
  ["Snoozed or dismissed", items.filter((i) => (i.inbox === "snoozed" || i.inbox === "dismissed") && !justSent(i))],
];

function dotClass(i) {
  if (justSent(i)) return "working";
  if (i.inbox === "next") return "next";
  if (i.inbox === "working") return "working";
  if (i.inbox !== "open") return "quiet";
  if (i.status === "blocked") return "blocked";
  return i.decision?.urgency || "normal";
}

function selected() {
  return st.data?.items.find((i) => i.sessionId === st.sel) ?? null;
}

function ordered() {
  return groups(st.data?.items ?? []).flatMap(([, xs]) => xs);
}

function select(sessionId) {
  if (st.sel !== sessionId) st.tab = "decide";
  st.sel = sessionId;
  history.replaceState(null, "", sessionId ? `#s=${sessionId}` : "#");
  render();
}

const GLYPH = { high: "●", normal: "●", low: "●", blocked: "■", working: "◐", quiet: "○", next: "›" };

function renderList() {
  const list = $("#list");
  list.replaceChildren();
  for (const [name, xs] of groups(st.data.items)) {
    if (!xs.length) continue;
    list.append(h("div", { class: "group" }, name.toLowerCase(), h("span", { class: "n" }, xs.length)));
    for (const i of xs) {
      const line = isOpen(i) && i.decision ? i.decision.headline : i.title;
      const where = `${i.repoName || i.repo}${i.worktree ? ` ⎇ ${i.worktree}` : i.branch && i.branch !== "main" ? ` ⎇ ${i.branch}` : ""}`;
      list.append(
        h(
          "a",
          { class: `row${i.sessionId === st.sel ? " sel" : ""}`, href: `#s=${i.sessionId}`, title: `${line}\n${where} · ${i.title}`, onclick: (e) => (e.preventDefault(), select(i.sessionId)) },
          h("span", { class: `glyph ${dotClass(i)}`, "data-spin": dotClass(i) === "working" ? "1" : null }, GLYPH[dotClass(i)] ?? "○"),
          h("span", { class: "head" }, line),
          h("span", { class: "age" }, ago(i.waitingSince)),
          h("span", { class: "sub" }, where, i.explainers?.length ? h("span", { class: "xi", title: `${i.explainers.length} explainer${i.explainers.length === 1 ? "" : "s"}` }, " ◆") : null),
        ),
      );
    }
  }
  const open = st.data.items.filter(isOpen).length;
  $("#count").textContent = open ? `${open} to move` : "inbox zero";
  $("#count").className = `count ${open ? "warn" : "good"}`;
  $("#status").textContent = st.data.error ? `herdr: ${st.data.error}` : st.data.scanning ? "scanning…" : st.data.scannedAt ? (Date.now() - Date.parse(st.data.scannedAt) < 60000 ? "scanned just now" : `scanned ${ago(st.data.scannedAt)} ago`) : "starting…";
}

// Turns PR and ticket references into links: full URLs, owner/repo#123, repo#123 (a repo in the
// same GitHub org as the session), #123 (the session's own repo) and Linear ids like QUI-123.
const LINK = /(https?:\/\/[^\s)"'<>]+)|\b([\w.-]+\/[\w.-]+)#(\d+)\b|(?<![\w/.-])([a-z][a-z0-9_.-]{2,})#(\d+)\b|(?<![\w/])#(\d{2,6})\b|\b(QUI-\d+)\b/g;
function githubOwner(i) {
  // The session's own org, or else the org of any session that has a GitHub remote.
  return i.github?.split("/")[0] ?? st.data?.items.find((x) => x.github)?.github.split("/")[0] ?? null;
}
function linkify(text, i) {
  const out = [];
  let last = 0;
  const owner = githubOwner(i);
  for (const m of String(text ?? "").matchAll(LINK)) {
    const [all, url, repo, repoNum, shortRepo, shortNum, num, ticket] = m;
    const href =
      url ??
      (repo
        ? `https://github.com/${repo}/pull/${repoNum}`
        : shortRepo
          ? owner && `https://github.com/${owner}/${shortRepo}/pull/${shortNum}`
          : num
            ? i.github && `https://github.com/${i.github}/pull/${num}`
            : `https://linear.app/meetquinn/issue/${ticket}`);
    if (!href) continue;
    out.push(text.slice(last, m.index), h("a", { href, target: "_blank", rel: "noopener" }, all));
    last = m.index + all.length;
  }
  out.push(String(text ?? "").slice(last));
  return out;
}

// The brief, in the current shape: a situation and a list of self-contained decisions. Older
// briefs (asks, or a single question with options) are read into the same shape.
function briefOf(d) {
  if (!d) return null;
  const fromAsk = (a) => ({
    title: "",
    question: a.question,
    context: "",
    facts: [],
    options: (a.options ?? []).map((o) => ({ label: o.label, consequence: o.consequence ?? o.effect ?? "", reply: o.reply })),
    recommended: a.recommended ?? a.recommended_option ?? 0,
    reason: a.reason ?? a.recommendation ?? "",
    quote: a.quote ?? "",
  });
  const decisions = Array.isArray(d.decisions)
    ? d.decisions
    : Array.isArray(d.asks)
      ? d.asks.map(fromAsk)
      : d.options
        ? [fromAsk({ question: d.question || d.headline, options: d.options, recommended_option: d.recommended_option, recommendation: d.recommendation })]
        : [];
  return {
    kind: d.kind,
    source: d.source,
    headline: d.headline,
    situation: d.situation ?? d.context ?? "",
    decisions: decisions.filter((x) => x?.options?.length),
    background: Array.isArray(d.background) ? d.background : [],
    missing: d.missing ?? "",
    terms: Array.isArray(d.terms) ? d.terms : [],
    elsewhere: (Array.isArray(d.open_items) ? d.open_items : []).filter((o) => o.status === "other_session" || o.status === "waiting_on_others"),
  };
}
// Mid-turn: what you send is queued until the turn ends. Not when only background agents run:
// the turn has ended (herdr still says working), and the session takes a reply at once.
const busy = (i) => i.status === "working" && !i.backgroundWork;
// Working on something you didn't just send (a background agent finished, it went on by itself):
// its open decisions stay up, since nothing has answered them. What you send is queued.
// A turn you started after the decisions were written is working on your answer: not this case.
const answeredSinceBrief = (i) => Boolean(i.turnStartedAt && i.briefAt && Date.parse(i.turnStartedAt) > Date.parse(i.briefAt));
const workingWithDecisions = (i) => i.inbox === "working" && !justSent(i) && !answeredSinceBrief(i) && (briefOf(i.decision)?.decisions.length ?? 0) > 0;
const deciding = (i) => (isOpen(i) || isExplaining(i) || partialOpen(i) || workingWithDecisions(i)) && i.decision && !["fyi", "none"].includes(i.decision.kind);

// Picks: the option chosen per decision. Notes: your own words for a decision, which are the
// answer on their own or are added to the picked option. The reply has one line per decision.
function picksOf(i) {
  return (st.picks[i.sessionId] ??= {});
}
function notesOf(i) {
  return (st.notes[i.sessionId] ??= {});
}
// Partly answered: the decisions you've sent, by identity (indices shift when the brief changes),
// with what you sent. The rest stay open while the session works on those.
const decisionKey = (d) => d.askId ?? d.title ?? d.question;
const sentFor = (i, n) => {
  const p = st.partial[i.sessionId];
  const d = p && briefOf(i.decision)?.decisions[n];
  return d ? p.sent[decisionKey(d)] : undefined;
};
const partialOpen = (i) => {
  const p = st.partial[i.sessionId];
  if (!p || !i.decision) return false;
  // Done once the session has replied and its brief has been rebuilt from that reply.
  if (i.key !== p.key && i.inbox !== "working" && !i.refreshing) return false;
  return briefOf(i.decision).decisions.some((d, n) => !sentFor(i, n) && !staleOf(i, n));
};
const answered = (i, n) => sentFor(i, n) !== undefined || picksOf(i)[n] !== undefined || Boolean(notesOf(i)[n]?.trim());
function answerFor(i, d, n) {
  const k = picksOf(i)[n];
  const reply = k === undefined ? "" : d.options[k].reply;
  const note = notesOf(i)[n]?.trim() ?? "";
  return reply && note ? `${reply} ${/[.!?]$/.test(reply) ? "" : "— "}${note}` : reply || note;
}
function compose(i) {
  const b = briefOf(i.decision);
  const lines = b.decisions.flatMap((d, n) => {
    const a = answerFor(i, d, n);
    return a ? [`${b.decisions.length > 1 && d.title ? `${d.title}: ` : ""}${a}`] : [];
  });
  return lines.join("\n");
}
function pick(i, n, k) {
  const picks = picksOf(i);
  picks[n] = picks[n] === k ? undefined : k;
  st.drafts[i.sessionId] = compose(i);
  render();
}
function acceptRecommended(i) {
  const picks = picksOf(i);
  briefOf(i.decision).decisions.forEach((d, n) => {
    if (!answered(i, n) && !staleOf(i, n) && d.recommended > 0) picks[n] = d.recommended - 1;
  });
  st.drafts[i.sessionId] = compose(i);
  render();
}
// The decision to answer next: the first one without an answer. Number keys answer it.
function nextUndecided(i) {
  return briefOf(i.decision).decisions.findIndex((_, n) => !answered(i, n) && !staleOf(i, n));
}
function answeredCount(i) {
  return briefOf(i.decision).decisions.filter((_, n) => answered(i, n)).length;
}

// Your own words for one decision. Typing updates the reply and the progress in place, without a
// full redraw, so the box keeps focus.
function noteBox(i, d, n) {
  const ta = h("textarea", { rows: 1, class: "note", placeholder: picksOf(i)[n] === undefined ? "or answer in your own words…" : "add to that answer…", disabled: i.status === "blocked" });
  ta.value = notesOf(i)[n] ?? "";
  const fit = () => {
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 240)}px`;
  };
  ta.addEventListener("input", () => {
    notesOf(i)[n] = ta.value;
    st.drafts[i.sessionId] = compose(i);
    fit();
    const block = ta.closest(".dec");
    block?.classList.toggle("done", answered(i, n));
    // The label beside the title: the picked option, with "+ note", or your own answer.
    const top = block?.querySelector(".dec-top");
    let chosen = top?.querySelector(".chosen");
    const k = picksOf(i)[n];
    const label = k !== undefined ? `✓ ${d.options[k].label}${ta.value.trim() ? " + note" : ""}` : ta.value.trim() ? "✎ your answer" : "";
    if (top && label && !chosen) top.append((chosen = h("span", { class: "chosen" })));
    if (chosen) label ? (chosen.textContent = label) : chosen.remove();
    const bar = document.querySelector(".composer textarea");
    if (bar) bar.value = st.drafts[i.sessionId];
    const progress = document.querySelector(".composer .progress");
    if (progress) {
      const total = briefOf(i.decision).decisions.length;
      progress.textContent = `${answeredCount(i)}/${total}`;
      progress.classList.toggle("all", answeredCount(i) === total);
    }
  });
  requestAnimationFrame(fit);
  return h("div", { class: "own" }, h("span", { class: "pen" }, "✎"), ta);
}

// Stale: a PR the decision acts on has merged or closed. Collapsed to what changed, with N/A
// (which answers it by telling the session) unless you choose to look at it anyway.
const staleOf = (i, n) => i.stale?.[n] ?? null;
const staleWords = (x) => `${x.ref.replace(/^[^/]+\//, "")} ${x.state === "MERGED" ? "merged" : "closed"} ${x.at ? `${ago(x.at)} ago` : ""}`.trim();
function markNA(i, n) {
  const s = staleOf(i, n);
  delete picksOf(i)[n];
  notesOf(i)[n] = `N/A: ${s.map((x) => `${x.ref} already ${x.state === "MERGED" ? "merged" : "closed"}`).join(", ")}`;
  st.drafts[i.sessionId] = compose(i);
  render();
}
// One line for the decisions GitHub says are already done: mark them all N/A (your reply tells
// the session), or open them to check a part that might still be live.
function staleFold(i, b, liveCount) {
  const stale = b.decisions.map((_, n) => n).filter((n) => staleOf(i, n));
  if (!stale.length) return null;
  const unfold = (st.unfold[i.sessionId] ??= {});
  const allNA = stale.every((n) => notesOf(i)[n]?.startsWith("N/A"));
  const refs = [...new Set(stale.flatMap((n) => staleOf(i, n).map((x) => x.ref.replace(/^[^/]+\//, ""))))];
  return h(
    "div",
    { class: "stale-banner" },
    h("span", {}, `${liveCount ? `${stale.length} more` : stale.length} ${stale.length === 1 ? "acts" : "act"} on ${refs.join(", ")}, already merged or closed. The session doesn't know yet.${liveCount ? "" : " Nothing else is waiting."}`),
    allNA ? h("span", { class: "chosen" }, "✓ all N/A") : h("button", { class: "btn primary", type: "button", onclick: () => markAllNA(i), title: "Your reply tells the session these are already done" }, "mark all N/A"),
    h("button", { class: "btn ghost", type: "button", onclick: () => ((unfold.staleList = !unfold.staleList), render()) }, unfold.staleList ? "hide" : "show them"),
  );
}

// Hide one decision until the agent brings it up again. Your answers to the ones after it move up
// a place, since the brief drops it.
async function hideAsk(i, d, n) {
  const shift = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => Number(k) !== n).map(([k, v]) => [Number(k) > n ? Number(k) - 1 : Number(k), v]));
  try {
    await api("/api/hide-ask", { id: i.sessionId, ask: d.askId });
    st.picks[i.sessionId] = shift(picksOf(i));
    st.notes[i.sessionId] = shift(notesOf(i));
    toast(`hidden until the agent raises it again: ${d.title}`);
    refresh();
  } catch (e) {
    toast(e.message, true);
  }
}

function markAllNA(i) {
  briefOf(i.decision).decisions.forEach((_, n) => {
    if (staleOf(i, n) && !answered(i, n)) {
      const s = staleOf(i, n);
      notesOf(i)[n] = `N/A: ${s.map((x) => `${x.ref} already ${x.state === "MERGED" ? "merged" : "closed"}`).join(", ")}`;
    }
  });
  st.drafts[i.sessionId] = compose(i);
  render();
}

// One decision, self-contained: question, what it's about, what bears on it, the options.
// pos is where it's shown, which differs from n (its place in the brief) once stale ones move last.
function decisionBlock(i, d, n, total, pos = n) {
  const sentText = sentFor(i, n);
  if (sentText !== undefined)
    return h(
      "section",
      { class: "dec sent done", id: `dec-${n}` },
      h("div", { class: "dec-top" }, total > 1 ? h("span", { class: "num" }, `${pos + 1}/${total}`) : null, h("span", { class: "title" }, linkify(d.title || d.question, i)), h("span", { class: "chosen" }, "✓ sent")),
      h("p", { class: "sent-what" }, sentText),
    );
  const stale = staleOf(i, n);
  const unfold = (st.unfold[i.sessionId] ??= {});
  if (stale && !unfold[n]) {
    const na = notesOf(i)[n]?.startsWith("N/A");
    return h(
      "section",
      { class: `dec stale${answered(i, n) ? " done" : ""}`, id: `dec-${n}` },
      h("div", { class: "dec-top" }, total > 1 ? h("span", { class: "num" }, `${pos + 1}/${total}`) : null, d.title ? h("span", { class: "title" }, linkify(d.title, i)) : null, h("span", { class: "stale-tag" }, "stale"), na ? h("span", { class: "chosen" }, "✓ N/A") : null),
      h("p", { class: "stale-what" }, linkify(d.question, i)),
      h(
        "p",
        { class: "stale-why" },
        stale.map((x, k) => [k ? ", " : "", h("a", { href: x.url, target: "_blank", rel: "noopener", title: x.title }, staleWords(x))]),
        ". The session may not know, and may be asking about something already done.",
      ),
      h(
        "div",
        { class: "stale-actions" },
        na ? null : h("button", { class: "btn", type: "button", onclick: () => markNA(i, n), title: "Answer it as not applicable, telling the session why" }, "N/A"),
        h("button", { class: "btn ghost", type: "button", onclick: () => ((unfold[n] = true), render()) }, "show anyway"),
      ),
    );
  }
  const picks = picksOf(i);
  const current = n === nextUndecided(i);
  return h(
    "section",
    { class: `dec${answered(i, n) ? " done" : ""}${current ? " current" : ""}`, id: `dec-${n}` },
    h("div", { class: "dec-top" }, total > 1 ? h("span", { class: "num" }, `${pos + 1}/${total}`) : null, d.title ? h("span", { class: "title" }, linkify(d.title, i)) : null, d.expired ? h("span", { class: "stale-tag", title: "Nothing more recent is waiting, so this older ask is shown" }, `asked ${d.expired} messages ago`) : null, d.drafting ? h("span", { class: "drafting" }, h("span", { class: "spinner" }), "writing options…") : null, explainControl(i, d), d.askId ? h("button", { class: "close-ask", type: "button", title: "Hide this until the agent brings it up again", onclick: () => hideAsk(i, d, n) }, "⏾ hide") : null, picks[n] !== undefined ? h("span", { class: "chosen" }, `✓ ${d.options[picks[n]].label}${notesOf(i)[n]?.trim() ? " + note" : ""}`) : notesOf(i)[n]?.trim() ? h("span", { class: "chosen" }, "✎ your answer") : null),
    h("h2", { class: "question" }, linkify(d.question, i)),
    d.context ? h("p", { class: "dec-context" }, linkify(d.context, i)) : null,
    d.facts?.length ? h("ul", { class: "facts" }, d.facts.map((f) => h("li", {}, linkify(f, i)))) : null,
    explainerCard(i, d),
    h(
      "ol",
      { class: "menu" },
      d.options.map((o, k) =>
        h(
          "li",
          {},
          h(
            "button",
            { type: "button", class: `opt${d.recommended === k + 1 ? " rec" : ""}${picks[n] === k ? " picked" : ""}`, disabled: i.status === "blocked", title: `sends: ${o.reply}`, onclick: () => pick(i, n, k) },
            h("span", { class: "key" }, current ? k + 1 : picks[n] === k ? "✓" : "·"),
            h("span", { class: "label" }, o.label, d.recommended === k + 1 ? h("span", { class: "tag" }, "recommended") : null),
            o.consequence ? h("span", { class: "effect" }, linkify(o.consequence, i)) : null,
          ),
        ),
      ),
    ),
    noteBox(i, d, n),
    d.reason ? h("p", { class: "why" }, h("span", { class: "dim" }, "why "), linkify(d.reason, i)) : null,
  );
}

// The explainer for a decision, under its context: title and summary, opening the page in place.
function explainerCard(i, d) {
  const x = explainerFor(i, d.askId);
  if (!x) return null;
  const open = st.openExplainers[x.path];
  return h(
    "div",
    { class: `explainer-card${open ? " open" : ""}`, id: `x-${d.askId}` },
    h(
      "button",
      { type: "button", class: "explainer-head", onclick: () => toggleExplainer(x), title: open ? "Close the explainer" : "Open the explainer here" },
      h("span", { class: "x-icon" }, "◆"),
      h("span", { class: "x-text" }, h("b", {}, x.title), x.description ? h("span", { class: "x-desc" }, x.description) : null),
      h("span", { class: "x-toggle" }, open ? "close ▴" : "open here ▾"),
    ),
    // Straight to its own tab, without opening it here first.
    h("a", { class: "x-tab", href: x.path, target: "_blank", rel: "noopener", title: "Open the explainer in its own tab" }, "↗ own tab"),
    open ? explainerView(x) : null,
  );
}

// On a decision: ask for an explainer, see that it's being written, or open the one written.
function explainControl(i, d) {
  if (!d.askId) return null;
  const x = explainerFor(i, d.askId);
  if (x) return null; // the card under the context shows it
  const at = pendingExplain(i, d.askId);
  if (at) return h("span", { class: "drafting", title: `asked ${ago(at)} ago` }, h("span", { class: "spinner" }), "writing explainer…");
  return h("button", { class: "explain-ask", type: "button", title: "Ask the session for a page with diagrams that lays out this decision (e)", onclick: (e) => ((e.currentTarget.disabled = true), explain(i, d)) }, "◇ explain");
}

// The decide tab: the situation, then the decisions, then reference material.
// Working: the session is on it (after your answer, or on its own). A spinner, a rotating word,
// the time it's been at it, what you sent, and the way on to the next waiting session.
const isWorking = (i) => !partialOpen(i) && !workingWithDecisions(i) && ((i.status === "working" && !i.backgroundWork && !isOpen(i) && !isExplaining(i)) || justSent(i));
// Right after a send, until the session's last message changes (it may not show as working yet).
const justSent = (i) => Boolean(st.sent[i.sessionId] && st.sent[i.sessionId].key === i.key && !isExplaining(i));
const WORDS = ["thinking", "reading", "brewing", "churning", "noodling", "cooking", "herding", "untangling", "chewing on it", "tinkering", "spelunking", "pondering"];
function workingView(i) {
  // The turn running now: from your last message in the transcript (herdr says working for as long
  // as background agents run, which can be hours), or from a send the transcript hasn't caught up to.
  const mine = st.sent[i.sessionId];
  const fresh = mine && (!i.turnStartedAt || mine.at > Date.parse(i.turnStartedAt));
  const sent = fresh ? mine : i.lastPrompt ? { text: i.lastPrompt } : null;
  const since = fresh ? mine.at : i.turnStartedAt ? Date.parse(i.turnStartedAt) : (st.workingSince[i.sessionId] ??= Date.now());
  const after = ordered().find((x) => isOpen(x) && x.sessionId !== i.sessionId);
  return h(
    "div",
    { class: "working-view" },
    // Drawn at their current values, so a redraw while it works doesn't reset them.
    h("div", { class: "work-line" }, h("span", { class: "spin", "data-spin": "1" }, FRAMES[tick % FRAMES.length]), h("span", { class: "word", "data-word": "1" }, currentWord()), h("span", { class: "elapsed", "data-since": String(since) }, elapsedText(since))),
    h("h1", { class: "plain" }, i.title),
    h("p", { class: "note" }, sent ? "working on your answer. This page turns into its next decision when it has one." : "working. This page turns into its next decision when it has one."),
    sent ? h("div", { class: "you-sent" }, h("div", { class: "label" }, "you sent"), h("pre", {}, sent.text)) : null,
    after
      ? h("p", { class: "next-up" }, h("span", { class: "dim" }, "next waiting "), h("a", { href: "#", onclick: (e) => (e.preventDefault(), select(after.sessionId)) }, after.decision?.headline ?? after.title), h("kbd", {}, "n"))
      : h("p", { class: "next-up dim" }, "nothing else is waiting on you"),
  );
}

function decideView(i) {
  const d = i.decision;
  if (isWorking(i)) return workingView(i);
  if (i.inbox === "pending") return h("p", { class: "note" }, h("span", { class: "spinner" }), "reading this session…");
  if (i.inbox === "error") return h("p", { class: "note bad" }, `couldn't read this session: ${i.error}`);
  if (!d) return h("div", { class: "lead" }, h("h1", { class: "plain" }, i.title), h("p", { class: "note" }, i.inbox === "working" ? "working, nothing to decide yet" : "nothing to decide"));
  const b = briefOf(d);
  const total = b.decisions.length;
  const picks = picksOf(i);
  const decided = answeredCount(i);
  // Decisions on PRs that have since merged or closed go last, folded into one line.
  const live = b.decisions.map((_, n) => n).filter((n) => !staleOf(i, n));
  const stale = b.decisions.map((_, n) => n).filter((n) => staleOf(i, n));
  const hasRecs = live.some((n) => b.decisions[n].recommended > 0 && !answered(i, n));
  return h(
    "div",
    { class: "decide" },
    h(
      "header",
      { class: "lead" },
      h("div", { class: "kind" }, h("span", { class: `k ${b.kind}` }, String(b.kind).replace("_", " ")), h("span", { class: "dim", title: b.source === "session" ? "The session filed this brief itself" : "Summarized from the session's transcript" }, b.source === "session" ? "brief from the session" : b.source === "list" ? "from the session's open asks" : "summarized from the transcript")),
      ...statusLines(i),
      i.refreshing ? h("p", { class: "refreshing" }, h("span", { class: "spinner" }), i.refreshReason === "reread" ? "re-reading…" : i.refreshReason === "rules" ? "updating: re-reading this session with the new rules" : "updating: this brief is from before the session's latest message") : null,
      i.refreshFailed ? h("p", { class: "note bad" }, `couldn't refresh this brief (${i.error}); showing the last one`) : null,
      partialOpen(i) ? h("p", { class: "refreshing" }, busy(i) ? h("span", { class: "spinner" }) : null, `sent ${Object.keys(st.partial[i.sessionId].sent).length}; ${busy(i) ? "the session is working on those. Answer the rest when you're ready: it's queued until the session's turn ends." : "answer the rest when you're ready."}`) : null,
      b.situation ? h("p", { class: "situation" }, linkify(b.situation, i)) : null,
      b.missing ? h("p", { class: "missing" }, h("span", { class: "bang" }, "!"), h("span", {}, linkify(b.missing, i))) : null,
    ),
    deciding(i) && total
      ? [
          live.length > 1 ? h("div", { class: "dec-bar" }, h("span", {}, `${live.length} decisions`, h("span", { class: "dim" }, ` · ${live.filter((n) => answered(i, n)).length} answered`)), hasRecs ? h("button", { class: "btn", type: "button", onclick: () => acceptRecommended(i), title: "Pick the recommended option for every decision you haven't answered (a)" }, "use all recommendations") : null) : null,
          // A header wherever the turn changes: how many of your messages ago it was raised.
          live.map((n, k) => {
            const since = b.decisions[n].since;
            const head = since !== undefined && (k === 0 || b.decisions[live[k - 1]].since !== since) ? h("div", { class: "turn-head" }, since === 0 ? "latest turn" : `${since} message${since === 1 ? "" : "s"} ago`) : null;
            return [head, decisionBlock(i, b.decisions[n], n, live.length, k)];
          }),
          staleFold(i, b, live.length),
          (st.unfold[i.sessionId]?.staleList ? stale : []).map((n, k) => decisionBlock(i, b.decisions[n], n, stale.length, k)),
        ]
      : null,
    referenceBlock(i, b),
  );
}

// Reference, below the decisions: what helps but isn't about one decision.
function referenceBlock(i, b) {
  const parts = [
    b.elsewhere.length
      ? h("section", {}, h("h3", {}, "open, but not on you"), h("ul", {}, b.elsewhere.map((o) => h("li", {}, linkify(o.item, i), o.note ? h("span", { class: "dim" }, ` · ${o.status === "other_session" ? "in " : "waiting on "}${o.note}`) : null))))
      : null,
    b.background.length ? h("section", {}, h("h3", {}, "background"), h("ul", {}, b.background.map((x) => h("li", {}, linkify(x, i))))) : null,
    b.terms.length ? h("section", {}, h("h3", {}, "terms"), h("dl", {}, b.terms.flatMap((t) => [h("dt", {}, linkify(t.term, i)), h("dd", {}, linkify(t.meaning, i))]))) : null,
    i.explainers?.length
      ? h(
          "section",
          {},
          h("h3", {}, "explainers from this session"),
          h(
            "ul",
            { class: "explainer-list" },
            i.explainers.map((x) =>
              h(
                "li",
                {},
                briefOf(i.decision)?.decisions.some((d) => d.askId && d.askId === x.ask)
                  ? h("a", { href: "#", title: "It's under its decision, above", onclick: (e) => (e.preventDefault(), (st.openExplainers[x.path] = true), render(), document.getElementById(`x-${x.ask}`)?.scrollIntoView({ behavior: "smooth", block: "start" })) }, `↑ ${x.title}`)
                  : h("a", { href: "#", onclick: (e) => (e.preventDefault(), toggleExplainer(x)) }, `${st.openExplainers[x.path] ? "▾" : "▸"} ${x.title}`),
                h("span", { class: "dim" }, ` · ${x.updated.slice(0, 10)}${x.draft ? " · draft" : ""}`),
                x.description ? h("div", { class: "dim small" }, x.description) : null,
                st.openExplainers[x.path] && !briefOf(i.decision)?.decisions.some((d) => d.askId && d.askId === x.ask) ? explainerView(x) : null,
              ),
            ),
          ),
        )
      : null,
    i.message ? h("section", {}, h("h3", {}, "the session's message"), h("a", { href: "#", onclick: (e) => (e.preventDefault(), (st.tab = "message"), render()) }, "read it as written →")) : null,
  ].filter(Boolean);
  return parts.length ? h("footer", { class: "reference" }, parts) : null;
}

// The message tab: the session's last message, as written, with the sentences that ask highlighted.
function messageView(i) {
  const box = h("article", { class: "message md" });
  box.innerHTML = DOMPurify.sanitize(marked.parse(i.message ?? "", { gfm: true, breaks: false }));
  linkifyDom(box, i);
  for (const d of briefOf(i.decision)?.decisions ?? []) if (d.quote) highlight(box, d.quote);
  return h("div", { class: "said" }, box);
}

// Turns PR and ticket references in rendered text into links, leaving code and existing links alone.
function linkifyDom(root, i) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement.closest("a, code, pre") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes = [];
  while (walker.nextNode()) nodes.push(walker.currentNode);
  for (const t of nodes) {
    const parts = linkify(t.nodeValue, i);
    if (parts.length > 1) t.replaceWith(...parts);
  }
  for (const a of root.querySelectorAll("a")) {
    a.target = "_blank";
    a.rel = "noopener";
  }
}

// Marks the paragraph or item that contains the quoted sentence (or its opening words).
function highlight(root, quote) {
  const needle = quote.replace(/[*_`]/g, "").trim().slice(0, 60);
  if (needle.length < 8) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  let best = null;
  while (walker.nextNode()) {
    const el = walker.currentNode;
    if (/^(P|LI|H[1-6]|BLOCKQUOTE|TD)$/.test(el.tagName) && el.textContent.includes(needle)) best = el;
  }
  best?.classList.add("asked");
}

// The answer bar, on every tab: progress, the reply built from your picks (editable), send.
function composer(i) {
  const b = briefOf(i.decision);
  const total = b?.decisions.length ?? 0;
  const decided = total ? answeredCount(i) : 0;
  const blocked = i.status === "blocked";
  // While the brief is being rewritten its questions may already be out of date, so replies wait.
  // While it updates you can still reply: the banner says the brief may be a turn behind.
  const hold = blocked;
  const ta = h("textarea", { rows: 1, disabled: hold, placeholder: blocked ? "waiting on a prompt in the session: open it in herdr to answer" : total ? "pick an answer for each decision, or write your own  ⌘↵" : "write a reply  ⌘↵" });
  ta.value = st.drafts[i.sessionId] ?? "";
  const fit = () => {
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 200)}px`;
  };
  ta.addEventListener("input", () => {
    st.drafts[i.sessionId] = ta.value;
    fit();
  });
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) send(i, ta.value.trim());
  });
  requestAnimationFrame(fit);
  return h(
    "footer",
    { class: "composer" },
    total > 1 ? h("span", { class: `progress${decided === total ? " all" : ""}` }, `${decided}/${total}`) : null,
    h("span", { class: "prompt" }, "❯"),
    ta,
    h("button", { class: "btn primary", type: "button", disabled: hold, onclick: () => send(i, ta.value.trim()) }, busy(i) ? "queue" : "send"),
  );
}

function crumbs(i) {
  const bits = [];
  const repoLabel = i.repoName || i.repo;
  bits.push(i.github ? h("a", { href: `https://github.com/${i.github}`, target: "_blank", rel: "noopener", title: i.github }, repoLabel) : h("span", {}, repoLabel));
  if (i.worktree) bits.push(h("span", { class: "wt", title: "worktree" }, `⎇ ${i.worktree}`));
  if (i.branch && i.branch !== i.worktree) bits.push(i.github ? h("a", { class: "br", href: `https://github.com/${i.github}/tree/${i.branch}`, target: "_blank", rel: "noopener", title: "branch" }, i.branch) : h("span", { class: "br", title: "branch" }, i.branch));
  bits.push(h("span", { class: "dim" }, i.status === "working" || justSent(i) ? "working" : `waiting ${ago(i.waitingSince) || "now"}`));
  bits.push(h("span", { class: "dim", title: `session: ${i.title}` }, i.pane));
  const full = [i.github ?? repoLabel, i.worktree && `worktree ${i.worktree}`, i.branch && `branch ${i.branch}`, `pane ${i.pane}`, `session: ${i.title}`].filter(Boolean).join("\n");
  return h("div", { class: "crumbs", title: full }, bits.flatMap((b, n) => (n ? [h("span", { class: "sep" }, "·"), b] : [b])));
}

function tabs(i, tab) {
  const tabBtn = (name, label) => h("button", { class: "tab", role: "tab", "aria-selected": String(tab === name), onclick: () => ((st.tab = name), render()) }, label);
  return h(
    "div",
    { class: "tabs", role: "tablist" },
    tabBtn("decide", "decide"),
    i.message ? tabBtn("message", "message") : null,
  );
}

function renderMain() {
  const main = $("#main");
  const i = selected();
  if (!i) {
    const open = st.data.items.filter(isOpen).length;
    st.slots = null;
    main.replaceChildren(h("div", { class: "empty" }, h("b", {}, open ? `${open} sessions to move` : "inbox zero"), h("p", {}, open ? "pick one on the left, or press j" : "nothing is waiting on you")));
    return;
  }
  const tab = st.tab && (st.tab !== "message" || i.message) ? st.tab : "decide";
  const head = h(
    "header",
    { class: "bar" },
    h("button", { class: "btn ghost nav-open", type: "button", title: "Show the session list (\\)", onclick: () => setNav(false) }, "»"),
    crumbs(i),
    tabs(i, tab),
    h(
      "div",
      { class: "actions" },
      h("button", { class: "btn", type: "button", onclick: () => act("focus", i, "opened in herdr"), title: "Open in herdr: switch herdr to this session" }, h("span", { class: "ico" }, "↗"), h("span", { class: "lbl" }, "open in herdr")),
      h("button", { class: "btn ghost", type: "button", onclick: () => whatsNext(i), title: "Clear these decisions and ask the session what's next (any it raises again come back)" }, h("span", { class: "ico" }, "⟲"), h("span", { class: "lbl" }, "what's next?")),
      h("button", { class: "btn ghost", type: "button", onclick: (e) => reread(i, e.shiftKey), title: "Read the latest turn again, if the decisions look wrong (seconds). Shift-click: rebuild from the whole session (minutes)" }, h("span", { class: "ico" }, "↻"), h("span", { class: "lbl" }, "re-read")),
      h("button", { class: "btn ghost", type: "button", onclick: () => act("snooze", i, "snoozed for an hour"), title: "Snooze for an hour" }, h("span", { class: "ico" }, "⏾"), h("span", { class: "lbl" }, "snooze")),
      h("button", { class: "btn ghost", type: "button", onclick: () => act("dismiss", i, "dismissed until it says something new"), title: "Dismiss until the session says something new" }, h("span", { class: "ico" }, "✕"), h("span", { class: "lbl" }, "dismiss")),
    ),
  );
  // Three fixed slots, so an update can redraw the bar and the composer around an explainer
  // without ever taking its frame out of the page: a frame that's removed and put back reloads.
  const slots = mainSlots(main);
  const scroll = main.scrollTop;
  slots.head.replaceChildren(head);
  parkFrames();
  slots.body.className = "body";
  slots.body.replaceChildren(tab === "message" ? messageView(i) : decideView(i));
  placeFrames();
  slots.foot.replaceChildren(deciding(i) && !isWorking(i) ? composer(i) : "");
  main.scrollTop = scroll;
  renderHerdrNote();
}

// Open explainers are iframes, and an iframe taken out of the page reloads (to the top). So across
// a redraw they're moved, not rebuilt: parked in a holder off screen, then into their new place.
// moveBefore keeps a frame's state through the move (Chrome 133+); elsewhere a move reloads it.
const frames = new Map(); // explainer path → iframe
const frameHolder = h("div", { class: "frame-holder", "aria-hidden": "true" });
document.body.append(frameHolder);
// moveBefore only works on a frame already in the page; a new one is inserted normally.
const moveInto = (parent, node) => {
  if (parent.moveBefore && node.isConnected && parent.isConnected) {
    try {
      return parent.moveBefore(node, null);
    } catch {}
  }
  parent.append(node);
};
function parkFrames() {
  for (const f of frames.values()) if (f.parentNode !== frameHolder) moveInto(frameHolder, f);
}
function placeFrames() {
  for (const ph of document.querySelectorAll("#main [data-frame]")) {
    let f = frames.get(ph.dataset.frame);
    if (!f) {
      f = h("iframe", { src: ph.dataset.frame, title: ph.dataset.title ?? "explainer" });
      f.addEventListener("load", () => f.contentWindow.postMessage({ theme: currentTheme() }, "*"));
      frames.set(ph.dataset.frame, f);
    }
    moveInto(ph, f);
  }
  // Frames no longer shown anywhere are dropped.
  for (const [path, f] of frames) if (f.parentNode === frameHolder && !document.querySelector(`#main [data-frame="${CSS.escape(path)}"]`)) (f.remove(), frames.delete(path));
}
// An explainer, inline: its frame, and a link to open it in its own tab.
function explainerView(x) {
  return h("div", { class: "explainer-inline" }, h("div", { class: "explainer-frame", "data-frame": x.path, "data-title": x.title }), h("a", { class: "dim", href: x.path, target: "_blank", rel: "noopener" }, "open in its own tab ↗"));
}
const toggleExplainer = (x) => ((st.openExplainers[x.path] = !st.openExplainers[x.path]), render());

function mainSlots(main) {
  if (!st.slots || st.slots.head.parentNode !== main) {
    st.slots = { head: h("div", { class: "slot" }), body: h("div", { class: "body" }), foot: h("div", { class: "slot" }) };
    main.replaceChildren(st.slots.head, st.slots.body, st.slots.foot);
  }
  return st.slots;
}

function statusLines(i) {
  const open = (e) => (e.preventDefault(), act("focus", i, "opened in herdr"));
  return [
    i.status === "blocked" && !i.explainPaused ? h("p", { class: "status paused" }, "! waiting on a permission prompt in the session; answer it there · ", h("a", { href: "#", onclick: open }, "open in herdr")) : null,
    i.backgroundWork ? h("p", { class: "status" }, "background agents are still running; its turn has ended, so what you send runs now") : null,
    workingWithDecisions(i) && !partialOpen(i)
      ? h("p", { class: "status" }, h("span", { class: "spinner" }), `the session is working${i.turnStartedAt ? ` (${elapsedText(Date.parse(i.turnStartedAt))})` : ""}; these are still open. What you send is queued until its turn ends.`)
      : null,
    i.explainPaused && isExplaining(i)
      ? h("p", { class: "status paused" }, "! the explainer is paused on a permission prompt in the session · ", h("a", { href: "#", onclick: open }, "open in herdr"))
      : null,
  ].filter(Boolean);
}

// Sends what the answer bar shows. The bar is the confirmation: what you see is what goes.
let sending = false;
async function send(i, text) {
  if (!text) return toast("Nothing to send", true);
  if (sending) return;
  sending = true;
  const queued = busy(i);
  const b = i.decision ? briefOf(i.decision) : null;
  try {
    // The server refuses a send to a working session unless told it's meant; it is here.
    await api("/api/send", { id: i.sessionId, text, queue: i.status === "working" });
    toast(queued ? `Queued for ${i.title}; it runs when its turn ends` : `Sent to ${i.title}`);
    // Answered some, not all: keep the rest open while the session works on these.
    if (b?.decisions.length) {
      const prev = st.partial[i.sessionId];
      const sent = { ...(prev && partialOpen(i) ? prev.sent : {}) };
      b.decisions.forEach((d, n) => {
        const a = answerFor(i, d, n);
        if (a) sent[decisionKey(d)] = a;
      });
      const left = b.decisions.some((d, n) => sent[decisionKey(d)] === undefined && !staleOf(i, n));
      if (left) st.partial[i.sessionId] = { sent, key: i.key, at: Date.now() };
      else delete st.partial[i.sessionId];
    }
    delete st.picks[i.sessionId];
    delete st.drafts[i.sessionId];
    delete st.notes[i.sessionId];
    // Stay here: the page shows the session working on what you sent, and turns into its next
    // decision when it has one. Moving on is yours: herdr's focus, or "next waiting".
    st.sent[i.sessionId] = { text, at: Date.now(), key: i.key };
    st.workingSince[i.sessionId] = Date.now();
    st.herdrOn = null;
    render();
    refresh();
  } catch (e) {
    toast(e.message, true);
  } finally {
    sending = false;
  }
}

// After answering, move to the next decision so a run through the inbox is one motion.
function next(answered) {
  // Done with this one: go where herdr is, if you switched there meanwhile; else the next waiting.
  const waiting = st.herdrOn && st.herdrOn !== answered.sessionId && st.data.items.some((x) => x.sessionId === st.herdrOn) ? st.herdrOn : null;
  const open = ordered().filter((x) => isOpen(x) && x.sessionId !== answered.sessionId);
  st.herdrOn = null;
  select(waiting ?? open[0]?.sessionId ?? null);
  refresh();
}

// Following herdr. You're mid-answer when this session has picks, notes or a draft not yet
// sent, or you're typing; then the inbox offers to go where herdr is instead of jumping there.
// Mid-answer: typing, or answers you touched in the last minute. Older answers don't hold the
// page here: they're kept per session and are still there when you come back.
const TOUCH_HOLD_MS = 60_000;
let touchedAt = 0;
for (const type of ["input", "click"]) document.addEventListener(type, (e) => {
  if (e.target.closest?.("#main")) touchedAt = Date.now();
});
function midAnswer() {
  const id = st.sel;
  if (!id) return false;
  // Typing counts, but a focused empty box doesn't: one usually keeps focus in the app window.
  const el = document.activeElement;
  if (el?.tagName === "TEXTAREA" && el.value.trim()) return true;
  if (Date.now() - touchedAt > TOUCH_HOLD_MS) return false;
  const picks = Object.values(st.picks[id] ?? {}).some((v) => v !== undefined);
  const notes = Object.values(st.notes[id] ?? {}).some((v) => v?.trim());
  return picks || notes || Boolean(st.drafts[id]?.trim());
}
function followHerdr(sessionId) {
  if (!sessionId || sessionId === st.sel || !st.data?.items.some((x) => x.sessionId === sessionId)) {
    if (sessionId === st.sel) st.herdrOn = null;
    return renderHerdrNote();
  }
  if (midAnswer()) {
    st.herdrOn = sessionId;
    return renderHerdrNote();
  }
  st.herdrOn = null;
  if (document.activeElement?.tagName === "TEXTAREA") document.activeElement.blur();
  select(sessionId);
}
// "herdr is on X · go there", in the bar, while you finish the answer you're on.
function renderHerdrNote() {
  document.querySelector(".herdr-on")?.remove();
  const target = st.herdrOn && st.data?.items.find((x) => x.sessionId === st.herdrOn);
  const bar = document.querySelector(".bar");
  if (!target || !bar) return;
  bar.insertBefore(
    h("span", { class: "herdr-on", title: `herdr is on ${target.title}` }, h("span", { class: "lbl" }, "herdr is on "), h("span", { class: "ico" }, "herdr → "), h("b", {}, target.title), h("span", { class: "lbl" }, " · "), h("a", { href: "#", class: "lbl", onclick: (e) => (e.preventDefault(), (st.herdrOn = null), select(target.sessionId)) }, "go there"), h("a", { href: "#", class: "ico go", title: "go there", onclick: (e) => (e.preventDefault(), (st.herdrOn = null), select(target.sessionId)) }, " ⏎"), h("a", { href: "#", class: "x", title: "stay here", onclick: (e) => (e.preventDefault(), (st.herdrOn = null), renderHerdrNote()) }, "✕")),
    bar.querySelector(".tabs"),
  );
}

// Animation: one ticker updates spinners, rotating words and elapsed timers in place.
const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
let tick = 0;
function currentWord() {
  return WORDS[Math.floor(tick / 30) % WORDS.length];
}
function elapsedText(since) {
  const s = Math.max(0, Math.floor((Date.now() - since) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
}
setInterval(() => {
  tick++;
  for (const el of document.querySelectorAll("[data-spin]")) el.textContent = FRAMES[tick % FRAMES.length];
  if (tick % 30 === 0) for (const el of document.querySelectorAll("[data-word]")) el.textContent = currentWord();
  if (tick % 5 === 0) for (const el of document.querySelectorAll("[data-since]")) el.textContent = elapsedText(Number(el.dataset.since));
}, 100);

// Live updates from the server: herdr focus, and "the inbox changed" (refresh now).
function listen() {
  const es = new EventSource(`/api/events?token=${encodeURIComponent(TOKEN)}`);
  es.addEventListener("focus", (e) => {
    const { sessionId } = JSON.parse(e.data);
    if (st.data) followHerdr(sessionId);
    else st.pendingFocus = sessionId;
  });
  es.addEventListener("changed", () => refresh());
  // The server restarted (likely with new code): reload, unless you're mid-answer.
  es.addEventListener("hello", (e) => {
    const { boot } = JSON.parse(e.data);
    if (st.boot && st.boot !== boot && !midAnswer()) location.reload();
    st.boot = boot;
  });
  // decisions open (ctrl+b d in herdr) asking this window to show a session.
  es.addEventListener("goto", (e) => {
    const { sessionId } = JSON.parse(e.data);
    if (sessionId) followHerdr(sessionId);
  });
  // EventSource reconnects by itself; the poll below covers the gap.
}

// The sidebar, collapsible for side-by-side windows. Remembered across reloads.
function setNav(collapsed) {
  document.body.classList.toggle("nav-collapsed", collapsed);
  try {
    localStorage.setItem("decisions-nav", collapsed ? "collapsed" : "open");
  } catch {}
}
const navCollapsed = () => document.body.classList.contains("nav-collapsed");

async function explain(i, d) {
  try {
    st.data = await api("/api/explain", { id: i.sessionId, ask: d.askId, title: d.title, question: d.question });
    toast(busy(i) ? `asked ${i.title} for an explainer of "${d.title}"; it starts when the current turn ends` : `asked ${i.title} for an explainer of "${d.title}"`);
    render();
  } catch (e) {
    toast(e.message, true);
    render();
  }
}

async function whatsNext(i) {
  if (i.status === "blocked") return toast("waiting on a permission prompt in the session; answer it there first", true);
  try {
    const r = await api("/api/whats-next", { id: i.sessionId });
    toast(busy(i) ? `cleared; asked ${i.title} what's next, after its current turn` : `cleared; asked ${i.title} what's next`);
    delete st.picks[i.sessionId];
    delete st.notes[i.sessionId];
    delete st.drafts[i.sessionId];
    delete st.partial[i.sessionId];
    // Shows the session working on it, as after any send.
    st.sent[i.sessionId] = { text: r.text, at: Date.now(), key: i.key };
    render();
    refresh();
  } catch (e) {
    toast(e.message, true);
  }
}

async function reread(i, full) {
  try {
    await api("/api/reread", { id: i.sessionId, full });
    toast(full ? "rebuilding from the whole session; this takes a few minutes" : "re-reading the latest turn");
  } catch (e) {
    toast(e.message, true);
  }
}

async function act(kind, i, done) {
  try {
    await api(`/api/${kind}`, { id: i.sessionId });
    toast(done);
    if (kind !== "focus" && kind !== "reread") next(i);
  } catch (e) {
    toast(e.message, true);
  }
}

// Dark unless you chose light: the inbox sits next to a dark terminal.
function currentTheme() {
  return document.documentElement.dataset.theme || "dark";
}

function setTheme(t) {
  document.documentElement.dataset.theme = t;
  try {
    localStorage.setItem("decisions-theme", t);
  } catch {}
  $("#theme").textContent = t === "dark" ? "light" : "dark";
  document.querySelectorAll("iframe").forEach((f) => f.contentWindow?.postMessage({ theme: t }, "*"));
}

function render() {
  if (!st.data) return;
  renderList();
  renderMain();
}

let lastJson = "";
async function refresh() {
  try {
    const data = await api("/api/inbox");
    const j = JSON.stringify(data.items);
    st.data = data;
    // A session that stopped working starts its next elapsed timer from zero.
    for (const x of data.items) if (x.status !== "working" && !justSent(x)) delete st.workingSince[x.sessionId];
    if (!st.sel || !data.items.some((i) => i.sessionId === st.sel)) {
      const fromHash = location.hash.match(/s=([\w-]+)/)?.[1];
      const pick = data.items.find((i) => i.sessionId === fromHash || i.sessionId?.startsWith(fromHash || "\0")) ?? null;
      st.sel = pick?.sessionId ?? null;
    }
    // Re-render the main pane only when something changed, so typing and iframes aren't reset.
    // While you type, only the list redraws; the change is drawn on the first refresh after you stop.
    if (j !== lastJson) {
      const typing = document.activeElement?.tagName === "TEXTAREA" && document.activeElement.value.trim();
      if (typing) renderList();
      else {
        lastJson = j;
        render();
      }
    } else renderList();
  } catch (e) {
    $("#status").textContent = `server: ${e.message}`;
  }
}

document.addEventListener("keydown", (e) => {
  if (e.target.closest("textarea, input, dialog")) return;
  const xs = ordered();
  const idx = xs.findIndex((x) => x.sessionId === st.sel);
  if (e.key === "j" || e.key === "ArrowDown") select(xs[Math.min(xs.length - 1, idx + 1)]?.sessionId ?? st.sel);
  else if (e.key === "k" || e.key === "ArrowUp") select(xs[Math.max(0, idx - 1)]?.sessionId ?? st.sel);
  else if (e.key === "g") $("#rescan").click();
  else if (e.key === "\\") setNav(!navCollapsed());
  else if (e.key === "e") {
    const i = selected();
    // Explains the decision you're on (the next unanswered one).
    const d = i && deciding(i) ? briefOf(i.decision).decisions[nextUndecided(i)] : null;
    if (d?.askId && !explainerFor(i, d.askId) && !pendingExplain(i, d.askId)) explain(i, d);
  } else if (/^[1-9]$/.test(e.key)) {
    // Answers the next decision without a pick, then the view moves on to the one after.
    const i = selected();
    const n = i && deciding(i) ? nextUndecided(i) : -1;
    const d = n >= 0 ? briefOf(i.decision).decisions[n] : null;
    if (d && d.options[Number(e.key) - 1]) {
      pick(i, n, Number(e.key) - 1);
      const after = nextUndecided(i);
      document.getElementById(`dec-${after >= 0 ? after : n}`)?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  } else if (e.key === "n") {
    const after = ordered().find((x) => isOpen(x) && x.sessionId !== st.sel);
    if (after) select(after.sessionId);
  } else if (e.key === "a") {
    const i = selected();
    if (i && deciding(i)) acceptRecommended(i);
  } else return;
  e.preventDefault();
});

$("#rescan").addEventListener("click", async () => {
  $("#status").textContent = "scanning…";
  try {
    st.data = await api("/api/rescan", {});
    render();
  } catch (e) {
    toast(e.message, true);
  }
});
$("#theme").addEventListener("click", () => setTheme(currentTheme() === "dark" ? "light" : "dark"));
try {
  const saved = localStorage.getItem("decisions-theme");
  if (saved) setTheme(saved);
  else $("#theme").textContent = currentTheme() === "dark" ? "light" : "dark";
} catch {}

try {
  if (localStorage.getItem("decisions-nav") === "collapsed") setNav(true);
} catch {}
$("#collapse").addEventListener("click", () => setNav(true));

refresh().then(() => {
  if (st.pendingFocus) followHerdr(st.pendingFocus);
});
listen();
setInterval(refresh, POLL_MS);
// An update held back while you typed is drawn when you leave the box.
document.addEventListener("focusout", (e) => {
  if (e.target.tagName === "TEXTAREA" && st.data && JSON.stringify(st.data.items) !== lastJson) setTimeout(refresh, 0);
});
