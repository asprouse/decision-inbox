#!/usr/bin/env node
// decisions — the decisions your Claude Code sessions in herdr are waiting on, in a web inbox,
// and the visual explainers sessions write about them.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, open as openFile, readFile, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { HOME, PUBLIC_URL, ROOT } from "../src/config.mjs";
import * as explainers from "../src/explainers.mjs";
import * as herdr from "../src/herdr.mjs";
import * as inbox from "../src/inbox.mjs";
import { recentContext } from "../src/transcript.mjs";

const HELP = `decisions — what your herdr Claude sessions are waiting on you to decide

  decisions serve               run the web inbox and explainer host (also keeps herdr's sidebar current)
  decisions open [<id>] [--focused] [--tab] [--print]
                                open the inbox in its own window, starting the server if needed; if one
                                is open already, show the session there (--focused: the session herdr
                                has focused; --tab: a normal browser tab; --print: only print the URL)

  decisions list [--json] [--all] [--cached]
                                scan sessions and list open decisions
  decisions show <id>           one decision in full (id = pane id like w6:p1, or session id prefix)
  decisions context <id> [n]    the last n exchanges of that session (default 6)
  decisions send <id> <text>    send a reply to an idle session
  decisions explain <id>        ask that session to write an explainer for its decision
  decisions dismiss <id>        hide until the session says something new
  decisions snooze <id> [min]   hide for a while (default 60 minutes)
  decisions focus <id>          switch herdr to that session
  decisions walk                open the walkthrough agent in herdr's "Decisions" workspace
  decisions log                 what you've decided and sent

  decisions eval snapshot <session…>
                                freeze sessions as answer-key fixtures (eval/fixtures/, not in git)
  decisions eval key [fixture…] build the key with the strongest model: three readings plus the
                                existing draft, merged; disagreements flagged for you to settle
  decisions eval list           fixtures, with their drafts and reviewed keys

  decisions explainer new "<title>" [--decision <id>] [--session <id>] [--ask <id>] [--eyebrow <text>]
                                start an explainer page; prints its file and URL
  decisions explainer guide     how to write an explainer (the explain skill's steps)
  decisions explainer reference print every kit component with its markup
  decisions explainer write <slug> < page.html
                                save a page from stdin, then check it
  decisions explainer check <file>
                                check a page: kit linked, content present, every diagram parses
  decisions explainer list      every explainer, newest first
`;

// Flags: --name value, or --name alone for booleans.
const VALUED = new Set(["--decision", "--eyebrow", "--session", "--ask"]);
const raw = process.argv.slice(2);
const flags = new Map();
const pos = [];
for (let i = 0; i < raw.length; i++) {
  if (raw[i].startsWith("--")) flags.set(raw[i], VALUED.has(raw[i]) ? raw[++i] : true);
  else pos.push(raw[i]);
}
const cmd = pos.shift() || "help";

async function item(ref) {
  if (!ref) die("missing <id>");
  const items = await inbox.scan({ classifyNew: false });
  return inbox.find(items, ref) || die(`no session matches ${ref}`);
}

function die(msg) {
  console.error(`decisions: ${msg}`);
  process.exit(1);
}

function ago(iso) {
  if (!iso) return "";
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  return m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
}

function printItem(i, full = false) {
  const d = i.decision;
  console.log(`[${i.id}] ${i.repo} — ${i.title}  (${i.status}, waiting ${ago(i.waitingSince)}${d ? `, ${d.urgency}` : ""})`);
  if (!d) return console.log(`  ${i.inbox}${i.error ? `: ${i.error}` : ""}`);
  console.log(`  ${d.kind.toUpperCase()}: ${d.headline}`);
  if (!full) return;
  if (d.situation ?? d.context) console.log(`\n  ${d.situation ?? d.context}`);
  const decisions = d.decisions ?? [{ title: "", question: d.question, context: "", facts: [], options: d.options ?? [], recommended: d.recommended_option, reason: d.recommendation }];
  decisions.forEach((x, n) => {
    console.log(`\n  ${decisions.length > 1 ? `${n + 1}/${decisions.length} ` : ""}${x.title ? `[${x.title}] ` : ""}${x.question}`);
    if (x.context) console.log(`  ${x.context}`);
    for (const f of x.facts ?? []) console.log(`   • ${f}`);
    x.options.forEach((o, k) => console.log(`   ${k + 1}. ${o.label}${x.recommended === k + 1 ? " (recommended)" : ""}${o.consequence ? ` — ${o.consequence}` : ""}\n      → ${o.reply}`));
    if (x.reason) console.log(`   why: ${x.reason}`);
  });
  if (d.missing) console.log(`\n  Not in the session: ${d.missing}`);
  console.log(`\n  Decision id: ${i.decisionId}`);
}

async function apiPost(path, body) {
  const token = (await readFile(join(HOME, "token"), "utf8")).trim();
  const res = await fetch(`${PUBLIC_URL}${path}`, { method: "POST", headers: { "x-decisions-token": token, "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(3000) });
  return res.json();
}

const CHROME = "/Applications/Google Chrome.app";

// Opens the inbox as a Chrome app window (no tabs, no URL bar). False if Chrome isn't installed.
function openAppWindow(url) {
  if (process.platform !== "darwin" || !existsSync(CHROME)) return false;
  spawn("open", ["-na", CHROME, "--args", `--app=${url}`], { stdio: "ignore", detached: true }).unref();
  return true;
}

// Brings the inbox window to the front, through Chrome's own scripting (macOS may ask once to
// allow it). Best effort: if it isn't allowed, the window still shows the session.
// Brings the inbox window to the front; resolves true if there was one. Matches anywhere in the
// name, since tools that drive a tab prefix its title (a browser harness adds "🐴 ").
function raiseInboxWindow() {
  if (process.platform !== "darwin" || !existsSync(CHROME)) return Promise.resolve(true);
  const script = `tell application "Google Chrome"
  repeat with w in windows
    if name of w contains "Decision Inbox" then
      set index of w to 1
      activate
      return "raised"
    end if
  end repeat
  return "none"
end tell`;
  return new Promise((ok) => {
    let out = "";
    const p = spawn("osascript", ["-e", script], { stdio: ["ignore", "pipe", "ignore"] });
    p.stdout.on("data", (d) => (out += d));
    p.on("exit", () => ok(out.trim() !== "none"));
    p.on("error", () => ok(true));
    setTimeout(() => ok(true), 3000);
  });
}

async function serverUp() {
  try {
    return (await fetch(`${PUBLIC_URL}/api/health`, { signal: AbortSignal.timeout(800) })).ok;
  } catch {
    return false;
  }
}

// Starts the server in the background, logging to ~/.decision-inbox/server.log.
async function ensureServer() {
  if (await serverUp()) return;
  await mkdir(HOME, { recursive: true });
  const log = await openFile(join(HOME, "server.log"), "a");
  spawn(process.execPath, [join(ROOT, "bin", "decisions.mjs"), "serve"], { detached: true, stdio: ["ignore", log.fd, log.fd], cwd: ROOT }).unref();
  for (let i = 0; i < 40; i++) {
    if (await serverUp()) return;
    await new Promise((r) => setTimeout(r, 150));
  }
  die(`the server didn't start; see ${join(HOME, "server.log")}`);
}

const commands = {
  async serve() {
    // The inbox leaves out the pane a CLI command runs in (the walkthrough agent's own pane).
    // The server serves every session, whichever pane happened to start it.
    delete process.env.HERDR_PANE_ID;
    const { serve } = await import("../src/server.mjs");
    await serve();
  },

  async open() {
    await ensureServer();
    let sessionId = null;
    if (flags.has("--focused")) {
      sessionId = (await herdr.listAgents().catch(() => [])).find((a) => a.focused && a.agent_session?.value)?.agent_session.value ?? null;
    } else if (pos[0]) {
      sessionId = (await item(pos[0])).sessionId;
    }
    const url = `${PUBLIC_URL}/${sessionId ? `#s=${sessionId}` : ""}`;
    if (flags.has("--print")) return console.log(url);
    if (!flags.has("--tab")) {
      // An inbox window is already open: show the session there and bring it to the front.
      const { windows } = await apiPost("/api/goto", { sessionId }).catch(() => ({ windows: 0 }));
      // Only if one came to the front: a page open somewhere you can't see doesn't count.
      if (windows > 0 && (await raiseInboxWindow())) return console.log(`shown in the open inbox window${sessionId ? `: ${sessionId}` : ""}`);
      // Otherwise a window of its own: Chrome's app mode, without tabs or a URL bar.
      if (openAppWindow(url)) return console.log(url);
    }
    spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], { stdio: "ignore", detached: true }).unref();
    console.log(url);
  },


  async list() {
    let n = 0;
    const json = flags.has("--json");
    const items = await inbox.scan({
      classifyNew: !flags.has("--cached"),
      onProgress: () => !json && process.stderr.write(`\rclassifying… ${++n}`),
    });
    if (n && !json) process.stderr.write("\r\x1b[K");
    const shown = flags.has("--all") ? items : items.filter((i) => ["open", "error"].includes(i.inbox));
    if (json) return console.log(JSON.stringify(shown, null, 2));
    if (!shown.length) return console.log("Inbox zero. Nothing is waiting on you.");
    for (const i of shown) printItem(i);
  },

  async show() {
    const i = await item(pos[0]);
    flags.has("--json") ? console.log(JSON.stringify(i, null, 2)) : printItem(i, true);
  },

  async context() {
    const i = await item(pos[0]);
    console.log(await recentContext(i.sessionId, i.cwd, Number(pos[1] || 6)));
  },

  async send() {
    const i = await item(pos[0]);
    await inbox.answer(i, { text: pos.slice(1).join(" ") });
    console.log(`sent to ${i.id} (${i.title})`);
  },


  async explain() {
    const i = await item(pos[0]);
    await inbox.requestExplain(i);
    console.log(`asked ${i.id} (${i.title}) for an explainer of decision ${i.decisionId}`);
  },

  async dismiss() {
    const i = await item(pos[0]);
    await inbox.dismiss(i);
    console.log(`dismissed ${i.id}`);
  },

  async snooze() {
    const i = await item(pos[0]);
    await inbox.snooze(i, Number(pos[1] || 60));
    console.log(`snoozed ${i.id} for ${pos[1] || 60}m`);
  },

  async focus() {
    await herdr.focus((await item(pos[0])).pane);
  },

  async walk() {
    const { workspace, started } = await inbox.openWalkthrough();
    console.log(`${started ? "started" : "switched to"} the walkthrough agent in workspace ${workspace}`);
  },

  async log() {
    const { log = [] } = await inbox.loadState();
    for (const e of log.slice(-30)) console.log(`${e.at.slice(0, 16).replace("T", " ")}  ${e.title}\n  Q: ${e.question}\n  → ${e.sent}\n`);
  },

  async eval() {
    const sub = pos.shift();
    const ev = await import("../src/evalset.mjs");
    if (sub === "snapshot") {
      if (!pos.length) die("give the sessions to freeze, e.g. decisions eval snapshot w4:p1 w5:p1");
      for (const x of await ev.snapshot(pos)) console.log(`${x.name}  (${x.historyChars} chars)\n  ${x.dir}`);
    } else if (sub === "list") {
      for (const f of await ev.list()) console.log(`${f.name}  draft: ${f.draft ? f.draft.items.length + " items" : "none"}  key: ${f.reviewed ? f.key.items.length + " items, reviewed" : "not reviewed"}`);
    } else if (sub === "key") {
      // The strongest model's key: three readings plus the existing draft, merged and flagged.
      const { buildKey, KEY_MODEL } = await import("../src/evalkey.mjs");
      const names = pos.length ? pos : (await ev.list()).map((f) => f.name);
      for (const name of names) {
        console.log(`${name} (${KEY_MODEL})`);
        const k = await buildKey(name);
        const flagged = k.items.filter((x) => x.flags.length).length;
        console.log(`  → ${k.items.length} items, ${k.items.length - flagged} agreed by all, ${flagged} flagged for you, $${k.cost.toFixed(2)}`);
      }
    } else if (sub === "run") {
      const { run } = await import("../src/evalrun.mjs");
      const { stamp, results } = await run({ only: pos });
      console.log(`results in eval/results/${stamp}`);
      const ok = results.filter((r) => !r.error);
      for (const err of results.filter((r) => r.error)) console.log(`  error: ${err.error.slice(0, 160)}`);
      for (const variant of [...new Set(ok.map((r) => r.variant))]) {
        const rs = ok.filter((r) => r.variant === variant);
        const sum = (f) => rs.reduce((a, r) => a + f(r), 0);
        console.log(`${variant}: must ${sum((r) => r.mustHit)}/${sum((r) => r.must)} · recent must ${sum((r) => r.recentHit)}/${sum((r) => r.recent)} · not shown ${sum((r) => r.notShown.length)} · off-key ${sum((r) => r.offKey.length)} · ${(sum((r) => r.decisions) / rs.length).toFixed(1)} decisions/brief · ${(sum((r) => r.secs) / rs.length).toFixed(0)}s/brief · $${(sum((r) => r.cost) / rs.length).toFixed(2)}/brief`);
      }
    } else if (sub === "apply") {
      const { applyRule } = await import("../src/evalkey.mjs");
      const { list } = await import("../src/evalset.mjs");
      const rule = await (await import("node:fs/promises")).readFile(new URL("../eval/rule.md", import.meta.url), "utf8");
      const names = pos.length ? pos : (await list()).map((f) => f.name);
      await Promise.all(names.map((n) => applyRule(n, rule)));
    } else if (sub === "missed") {
      const { makeMissedCards } = await import("../src/calibrate.mjs");
      for (const c of await makeMissedCards(pos[0])) console.log(`- ${c.item}  (${c.session}; ${c.missed}; ${c.age ? `last raised ${c.age.hoursAgo}h before, ${c.age.promptsAfter} of your prompts since, raised ${c.age.raisedTimes}×` : "age unknown"})`);
    } else if (sub === "cards") {
      const { makeCards } = await import("../src/calibrate.mjs");
      for (const c of await makeCards()) console.log(`- [${c.kind}] ${c.item}  (${c.session})`);
    } else die("eval snapshot <session…> | key [fixture…] | cards | list");
  },

  async explainer() {
    const sub = pos.shift();
    if (sub === "new") {
      const title = pos.join(" ");
      if (!title) die('give a title: decisions explainer new "Title"');
      // The session writing it: given, or the one running in this herdr pane.
      let session = flags.get("--session") || "";
      if (!session && process.env.HERDR_PANE_ID) session = (await herdr.listAgents().catch(() => [])).find((a) => a.pane_id === process.env.HERDR_PANE_ID)?.agent_session?.value ?? "";
      const x = await explainers.create({ title, decision: flags.get("--decision") || "", eyebrow: flags.get("--eyebrow") || "", session, ask: flags.get("--ask") || "" });
      console.log(`slug: ${x.slug}\nfile: ${x.file}\nurl:  ${x.url}`);
      if (!(await serverUp())) console.log(`(the server isn't running; start it with: decisions open)`);
    } else if (sub === "guide") {
      // How to write an explainer (the plugin's explain skill), for sessions without the plugin.
      const skill = await readFile(join(ROOT, "plugin", "skills", "explain", "SKILL.md"), "utf8");
      console.log(skill.replace(/^---[\s\S]*?---\s*/, ""));
    } else if (sub === "reference") {
      // The kit's components and their markup, printed so a session never has to read files
      // outside its own working directory.
      const html = await readFile(join(ROOT, "kit", "index.html"), "utf8");
      console.log(html.replace(/<script>[\s\S]*?<\/script>\s*<\/body>/, "</body>"));
    } else if (sub === "write") {
      // Saves a page from stdin and checks it, so a session can write an explainer without
      // touching files outside its own working directory.
      const ref = pos[0] || die("give the explainer's slug (from explainer new)");
      const file = ref.endsWith(".html") ? ref : explainers.fileFor(ref.replace(/\/$/, "") + "/index.html");
      if (!file || !(await stat(dirname(file)).catch(() => null))) die(`no explainer ${ref}; start one with explainer new`);
      const chunks = [];
      for await (const c of process.stdin) chunks.push(c);
      let html = Buffer.concat(chunks).toString("utf8");
      if (!html.trim()) die("nothing on stdin");
      // Keep the tags explainer new set (which decision it explains, when it was made), so a
      // rewritten page stays attached to its decision.
      const previous = await readFile(file, "utf8").catch(() => "");
      const keep = ["x-decision", "x-created", "x-session", "x-ask"]
        .filter((name) => !new RegExp(`<meta\\s+name="${name}"`, "i").test(html))
        .map((name) => previous.match(new RegExp(`<meta\\s+name="${name}"\\s+content="[^"]*">`, "i"))?.[0])
        .filter(Boolean);
      if (keep.length) html = /<head[^>]*>/i.test(html) ? html.replace(/<head[^>]*>/i, (m) => `${m}\n${keep.join("\n")}`) : `${keep.join("\n")}\n${html}`;
      await writeFile(file, html);
      const r = await explainers.check(file);
      console.log(`saved ${file}`);
      if (!r.problems.length) return console.log(`ok: ${r.diagrams} diagram${r.diagrams === 1 ? "" : "s"} parse, kit linked\nurl: ${explainers.urlFor(basename(dirname(file)))}`);
      for (const p of r.problems) console.log(`✗ ${p}`);
      process.exit(1);
    } else if (sub === "check") {
      const ref = pos[0] || die("give the page's file");
      const file = ref.endsWith(".html") ? ref : explainers.fileFor(ref.replace(/\/$/, "") + "/index.html");
      const r = await explainers.check(file);
      if (!r.problems.length) return console.log(`ok: ${r.diagrams} diagram${r.diagrams === 1 ? "" : "s"} parse, kit linked`);
      for (const p of r.problems) console.log(`✗ ${p}`);
      process.exit(1);
    } else if (sub === "list") {
      for (const x of await explainers.list()) console.log(`${x.updated.slice(0, 16).replace("T", " ")}  ${x.title}${x.decision ? `  [decision ${x.decision}]` : ""}\n  ${x.url}`);
    } else die(`explainer new | check | list\n\n${HELP}`);
  },

  help: async () => console.log(HELP),
};

(commands[cmd] || (() => die(`unknown command ${cmd}\n\n${HELP}`)))().catch((e) => die(e.message));
