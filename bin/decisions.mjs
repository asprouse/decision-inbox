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

const HELP = `decisions — what your herdr Claude sessions are waiting on you to decide

  decisions serve               run the web inbox and explainer host (also keeps herdr's sidebar current)
  decisions open [<id>] [--focused] [--tab] [--print]
                                open the inbox in its own window, starting the server if needed; if one
                                is open already, show the session there (--focused: the session herdr
                                has focused; --tab: a normal browser tab; --print: only print the URL)

  decisions list [--json] [--all] [--cached]
                                scan sessions and list their open questions (--cached: no model calls)
  decisions show <id>           one session in full (id = pane id like w6:p1, or session id prefix)
  decisions send <id> <text>    send a reply to a session
  decisions explain <id> [n]    ask that session for an explainer of its nth open question (default 1)
  decisions dismiss <id>        hide until the session finishes another turn
  decisions snooze <id> [min]   hide for a while (default 60 minutes)
  decisions focus <id>          switch herdr to that session
  decisions asks [--session <id>] [--json]
                                this session's open questions and their ids, for an explainer's decisions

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
  const items = await inbox.scan({ advance: false });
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
  console.log(`[${i.id}] ${i.repo} — ${i.title}  (${i.state}, ${i.status}${i.waitingSince ? `, waiting ${ago(i.waitingSince)}` : ""})`);
  if (!d) return console.log(`  ${i.inbox}${i.error ? `: ${i.error}` : ""}`);
  console.log(`  ${d.headline}`);
  if (!full) return;
  if (d.situation) console.log(`\n  ${d.situation}`);
  d.decisions.forEach((x, n) => {
    console.log(`\n  ${d.decisions.length > 1 ? `${n + 1}/${d.decisions.length} ` : ""}${x.title ? `[${x.title}] ` : ""}${x.question}`);
    if (x.context) console.log(`  ${x.context}`);
    for (const f of x.facts ?? []) console.log(`   • ${f}`);
    x.options.forEach((o, k) => console.log(`   ${k + 1}. ${o.label}${x.recommended === k + 1 ? " (recommended)" : ""}${o.consequence ? ` — ${o.consequence}` : ""}\n      → ${o.reply}`));
    if (x.reason) console.log(`   why: ${x.reason}`);
  });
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
      advance: !flags.has("--cached"),
      onProgress: () => !json && process.stderr.write(`\rreading… ${++n}`),
    });
    if (n && !json) process.stderr.write("\r\x1b[K");
    const shown = flags.has("--all") ? items : items.filter((i) => ["open", "next", "error"].includes(i.inbox));
    if (json) return console.log(JSON.stringify(shown, null, 2));
    if (!shown.length) return console.log("Inbox zero. Nothing is waiting on you.");
    for (const i of shown) printItem(i);
  },

  async show() {
    const i = await item(pos[0]);
    flags.has("--json") ? console.log(JSON.stringify(i, null, 2)) : printItem(i, true);
  },


  async send() {
    const i = await item(pos[0]);
    await inbox.answer(i, { text: pos.slice(1).join(" ") });
    console.log(`sent to ${i.id} (${i.title})`);
  },


  async explain() {
    const i = await item(pos[0]);
    const d = i.decision?.decisions?.[Number(pos[1] || 1) - 1];
    if (!d?.askId) die(`${i.title} has no open question ${pos[1] || 1}`);
    await inbox.requestExplain(i, { askId: d.askId, title: d.title, question: d.question });
    console.log(`asked ${i.id} (${i.title}) for an explainer of "${d.title}"`);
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

  // The session's open questions and their ids, for an explainer's decisions to use. The session is
  // the one running in this herdr pane, unless --session names it.
  async asks() {
    let id = flags.get("--session");
    if (!id && process.env.HERDR_PANE_ID) id = (await herdr.listAgents().catch(() => [])).find((a) => a.pane_id === process.env.HERDR_PANE_ID)?.agent_session?.value;
    if (!id) die("no session: run it in the session's herdr pane, or give --session <id>");
    const { openQuestions } = await import("../src/sessions.mjs");
    const qs = await openQuestions(id);
    if (flags.has("--json")) return console.log(JSON.stringify(qs, null, 2));
    console.log(`session ${id}`);
    if (!qs.length) return console.log('no open questions in the inbox: give each decision on the page ask "new"');
    for (const q of qs) console.log(`  ${q.id}  ${q.title ? `[${q.title}] ` : ""}${q.question}${q.hidden ? "  (hidden)" : ""}`);
    console.log('\nEach decision on the page is one of these (its id as "ask"), or "new" for one the inbox doesn\'t have.');
  },

  async focus() {
    await herdr.focus((await item(pos[0])).pane);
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
