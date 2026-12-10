#!/usr/bin/env node
// Loads the inbox page against the running server in jsdom and reports script errors and what it
// drew. A smoke test after a change: node scripts/page-check.mjs [session id]
import { JSDOM, VirtualConsole } from "jsdom";

const base = process.env.DECISIONS_PUBLIC_URL || "http://127.0.0.1:7788";
const html = await (await fetch(`${base}/`)).text();
const app = await (await fetch(`${base}/app/app.js`)).text();
const errors = [];
const vc = new VirtualConsole();
vc.on("jsdomError", (e) => errors.push(e.message));
const dom = new JSDOM(html.replace(/<script[^>]*src="\/app\/app.js"[^>]*><\/script>/, ""), { url: `${base}/#s=${process.argv[2] ?? ""}`, runScripts: "outside-only", pretendToBeVisual: true, virtualConsole: vc });
const w = dom.window;
w.fetch = (u, o) => fetch(new URL(u, base), o);
w.EventSource = class { addEventListener() {} close() {} };
w.CSS = { escape: (s) => s };
w.matchMedia = () => ({ matches: false, addEventListener() {} });
w.addEventListener("error", (e) => errors.push(e.message));
try {
  w.eval(`(async () => { ${app.replace(/^import .*$/gm, "")} })().catch((e) => window.__err = e.message)`);
} catch (e) {
  errors.push(`eval: ${e.message}`);
}
await new Promise((r) => setTimeout(r, 3000));
if (w.__err) errors.push(`async: ${w.__err}`);
const d = w.document;
console.log(`sessions ${d.querySelectorAll("#list .row").length} · all-sessions groups ${d.querySelectorAll(".all-session").length} · decisions ${d.querySelectorAll(".dec").length} · reply bars ${d.querySelectorAll(".composer").length} · explainer cards ${d.querySelectorAll(".explainer-card").length}`);
console.log(`errors: ${errors.length ? errors.join("\n  ") : "none"}`);
process.exit(errors.length ? 1 : 0);
