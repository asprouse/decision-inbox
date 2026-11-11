// Calibration: one card at a time, one question: would you want this in your inbox? Your answers
// become the written rule for what counts as a decision, which you read and correct once.
const TOKEN = document.querySelector('meta[name="decisions-token"]').content;
const $ = (s) => document.querySelector(s);
const st = { cards: [], answers: {}, rule: "", at: 0, drafting: false };

// Two decks: what counts at all, and how much the asks the briefs missed matter.
const DECK = new URLSearchParams(location.search).get("deck") === "missed" ? "missed" : "rule";
const ANSWERS =
  DECK === "missed"
    ? [
        ["high", "high priority, show it", "1"],
        ["low", "low, only if nothing bigger", "2"],
        ["drop", "fine to drop", "3"],
      ]
    : [
        ["yes", "yes, show me", "1"],
        ["if_nothing_bigger", "only if nothing bigger is waiting", "2"],
        ["no", "no, not a decision", "3"],
      ];
const ago = (a) => (a.hoursAgo >= 48 ? `${Math.round(a.hoursAgo / 24)} days` : `${a.hoursAgo}h`);

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (k === "value") el.value = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids.flat(Infinity)) if (k != null && k !== false) el.append(k instanceof Node ? k : String(k));
  return el;
}

async function api(path, body) {
  const res = await fetch(path, { method: body ? "POST" : "GET", headers: { "x-decisions-token": TOKEN, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || res.statusText);
  return data;
}

function toast(msg, bad = false) {
  const t = h("div", { class: `toast${bad ? " bad" : ""}` }, msg);
  document.body.append(t);
  setTimeout(() => t.remove(), 3000);
}

const done = () => st.cards.filter((c) => st.answers[c.ref]).length;

async function answer(value) {
  const c = st.cards[st.at];
  const note = $("#note")?.value ?? "";
  try {
    st.answers = (await api("/api/eval/answer", { ref: c.ref, answer: value, note })).answers;
    st.at = Math.min(st.at + 1, st.cards.length);
    render();
  } catch (e) {
    toast(e.message, true);
  }
}

function cardView(c) {
  const mine = st.answers[c.ref];
  return h(
    "div",
    { class: "ccard" },
    h("div", { class: "kind" }, h("span", { class: "k decision" }, c.kind), h("span", { class: "dim" }, `${c.session} · ${c.repo}`)),
    h("h1", { class: "plain" }, c.item),
    h("p", { class: "situation" }, c.context),
    c.evidence ? h("p", { class: "kevidence" }, "“", c.evidence, "”") : null,
    c.age ? h("p", { class: "cage" }, `asked ${ago(c.age)} before the snapshot · ${c.age.promptsAfter} of your messages since`) : null,
    h("h2", { class: "cq" }, DECK === "missed" ? "The briefs missed this. How much does it matter now?" : "Would you want this in your inbox?"),
    h(
      "div",
      { class: "canswers" },
      ANSWERS.map(([v, label, key]) => h("button", { type: "button", class: `canswer a-${v}${mine?.answer === v ? " on" : ""}`, onclick: () => answer(v) }, h("kbd", {}, key), label)),
    ),
    h("textarea", { id: "note", rows: 2, placeholder: "why (optional): e.g. 'only if it blocks a merge'", value: mine?.note ?? "" }),
  );
}

// The missed deck ends with your answers next to how long each ask had been ignored.
function agesView() {
  const rows = st.cards.filter((c) => st.answers[c.ref]).sort((a, b) => (a.age?.promptsAfter ?? 0) - (b.age?.promptsAfter ?? 0));
  const label = Object.fromEntries(ANSWERS.map(([v, l]) => [v, l]));
  return h(
    "div",
    { class: "ccard" },
    h("div", { class: "kind" }, h("span", { class: "k next_step" }, "by age"), h("span", { class: "dim" }, `${rows.length} answered`)),
    h("p", { class: "situation" }, "Your answers, sorted by how many of your messages went by without answering the ask. Tell Claude when you're done."),
    h("table", { class: "cages" }, h("tr", {}, h("th", {}, "messages since"), h("th", {}, "age"), h("th", {}, "you said"), h("th", {}, "item")), rows.map((c) => h("tr", { class: `a-${st.answers[c.ref].answer}` }, h("td", {}, c.age?.promptsAfter ?? "?"), h("td", {}, c.age ? ago(c.age) : "?"), h("td", {}, label[st.answers[c.ref].answer]), h("td", {}, c.item)))),
  );
}

function ruleView() {
  return h(
    "div",
    { class: "ccard" },
    h("div", { class: "kind" }, h("span", { class: "k next_step" }, "the rule"), h("span", { class: "dim" }, `from your ${done()} answers`)),
    st.rule
      ? [
          h("p", { class: "situation" }, "This is what the summarizer and the answer key will treat as a decision. Correct anything that's wrong, then save."),
          h("textarea", { id: "rule", class: "crule", rows: 24, value: st.rule }),
          h(
            "div",
            { class: "canswers" },
            h("button", { type: "button", class: "btn primary", onclick: saveRule }, "save the rule"),
            h("button", { type: "button", class: "btn", onclick: draftRule, disabled: st.drafting || null }, st.drafting ? "redrafting…" : "redraft from my answers"),
          ),
        ]
      : [
          h("p", { class: "situation" }, "Fable turns your answers into a half-page definition of what counts as a decision. Takes about a minute."),
          h("button", { type: "button", class: "btn primary", onclick: draftRule, disabled: st.drafting || null }, st.drafting ? "writing the rule…" : "write the rule"),
        ],
  );
}

async function draftRule() {
  st.drafting = true;
  render();
  try {
    st.rule = (await api("/api/eval/rule", {})).rule;
  } catch (e) {
    toast(e.message, true);
  }
  st.drafting = false;
  render();
}

async function saveRule() {
  try {
    st.rule = (await api("/api/eval/rule/save", { rule: $("#rule").value })).rule;
    toast("saved eval/rule.md");
  } catch (e) {
    toast(e.message, true);
  }
}

function render() {
  const n = st.cards.length;
  $("#progress").textContent = `${done()}/${n} answered`;
  $("#progress").className = `count ${done() === n && n ? "good" : "warn"}`;
  $("#list").replaceChildren(
    ...st.cards.map((c, i) =>
      h(
        "a",
        { class: `row${i === st.at ? " sel" : ""}`, href: "#", onclick: (e) => (e.preventDefault(), (st.at = i), render()) },
        h("span", { class: `glyph ${st.answers[c.ref] ? "quiet" : "normal"}` }, st.answers[c.ref] ? "✓" : "●"),
        h("span", { class: "head" }, DECK === "missed" ? c.session : c.kind),
        h("span", { class: "sub" }, c.item),
      ),
    ),
    h("a", { class: `row${st.at >= n ? " sel" : ""}`, href: "#", onclick: (e) => (e.preventDefault(), (st.at = n), render()) }, h("span", { class: "glyph normal" }, "§"), h("span", { class: "head" }, DECK === "missed" ? "by age" : "the rule"), h("span", { class: "sub" }, DECK === "missed" ? "your answers vs. turns ignored" : st.rule ? "drafted" : "after the cards")),
  );
  if (!n) return $("#main").replaceChildren(h("div", { class: "empty" }, h("b", {}, "no cards yet"), h("p", {}, "run: decisions eval cards")));
  $("#main").replaceChildren(h("div", { class: "cview" }, st.at < n ? cardView(st.cards[st.at]) : DECK === "missed" ? agesView() : ruleView()));
}

document.addEventListener("keydown", (e) => {
  if (e.target.matches("textarea, input") || st.at >= st.cards.length) return;
  const a = ANSWERS.find(([, , key]) => key === e.key);
  if (a) answer(a[0]);
});

const data = await api(DECK === "missed" ? "/api/eval/missed" : "/api/eval");
if (DECK === "missed") (document.querySelector(".side-status").textContent = "asks the briefs missed: how much do they matter?"), (document.title = "Missed Asks");
Object.assign(st, data);
st.at = st.cards.findIndex((c) => !st.answers[c.ref]);
if (st.at < 0) st.at = st.cards.length;
render();
