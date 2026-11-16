// Explainers: one folder per page under EXPLAINERS, served at /x/<slug>/.
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { EXPLAINERS, PUBLIC_URL, ROOT } from "./config.mjs";

export const urlFor = (slug) => `${PUBLIC_URL}/x/${slug}/`;

function slugify(title) {
  return title.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "explainer";
}

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// session: the Claude session that wrote it; ask: the decision (an ask in the session's list) it
// explains. The inbox shows it under that decision, and in the session's list of explainers.
export async function create({ title, decision = "", eyebrow = "", session = "", ask = "" }) {
  const date = new Date().toISOString().slice(0, 10);
  const base = `${date}-${slugify(title)}`;
  await mkdir(EXPLAINERS, { recursive: true });
  let slug = base;
  for (let n = 2; await exists(join(EXPLAINERS, slug)); n++) slug = `${base}-${n}`;
  const dir = join(EXPLAINERS, slug);
  await mkdir(dir);
  const template = await readFile(join(ROOT, "kit", "template.html"), "utf8");
  const html = template
    .replaceAll("{{title}}", esc(title))
    .replaceAll("{{date}}", date)
    .replaceAll("{{decision}}", esc(decision))
    .replaceAll("{{session}}", esc(session))
    .replaceAll("{{ask}}", esc(ask))
    .replaceAll("{{eyebrow}}", esc(eyebrow || (decision ? "Decision" : "Explainer")));
  const file = join(dir, "index.html");
  await writeFile(file, html);
  return { slug, dir, file, url: urlFor(slug) };
}

async function exists(p) {
  try {
    await stat(p);
    return true;
  } catch {
    return false;
  }
}

// A decision page's final answer to its question, as the inbox shows it on the card:
// <script type="application/json" id="x-answer">{ question, options: [{ label, consequence, reply }],
// recommended (1-based, 0 for none), reason }</script>. Null if absent or malformed.
export function answerIn(html) {
  const m = html.match(/<script[^>]*id="x-answer"[^>]*>([\s\S]*?)<\/script>/i);
  if (!m) return null;
  try {
    const a = JSON.parse(m[1]);
    const options = (Array.isArray(a.options) ? a.options : []).filter((o) => o?.label && o?.reply).map((o) => ({ label: String(o.label), consequence: String(o.consequence ?? ""), reply: String(o.reply) }));
    if (options.length < 2) return null;
    const recommended = Number.isInteger(a.recommended) && a.recommended >= 0 && a.recommended <= options.length ? a.recommended : 0;
    return { question: String(a.question ?? ""), options, recommended, reason: String(a.reason ?? "") };
  } catch {
    return null;
  }
}

const meta = (html, name) => html.match(new RegExp(`<meta\\s+name="${name}"\\s+content="([^"]*)"`, "i"))?.[1] ?? "";

export async function list() {
  let dirs = [];
  try {
    dirs = await readdir(EXPLAINERS, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    const file = join(EXPLAINERS, d.name, "index.html");
    try {
      const [html, st] = await Promise.all([readFile(file, "utf8"), stat(file)]);
      out.push({
        slug: d.name,
        url: urlFor(d.name),
        path: `/x/${d.name}/`,
        title: html.match(/<title>([^<]*)<\/title>/i)?.[1] ?? d.name,
        description: meta(html, "description"),
        decision: meta(html, "x-decision"),
        session: meta(html, "x-session"),
        ask: meta(html, "x-ask"),
        answer: answerIn(html),
        created: meta(html, "x-created"),
        updated: st.mtime.toISOString(),
        draft: !/<main[^>]*>[\s\S]*<section/i.test(html),
      });
    } catch {
      // A folder without a page yet.
    }
  }
  return out.sort((a, b) => b.updated.localeCompare(a.updated));
}

// Resolves a request path under /x/ to a file, refusing anything outside EXPLAINERS.
export function fileFor(rel) {
  const p = resolve(EXPLAINERS, rel.replace(/^\/+/, ""));
  if (p !== EXPLAINERS && !p.startsWith(EXPLAINERS + "/")) return null;
  return p;
}

// Checks a page before anyone sees it: kit linked, a title, and every Mermaid diagram parses.
export async function check(file) {
  const html = await readFile(file, "utf8");
  const problems = [];
  if (!/<title>[^<]+<\/title>/i.test(html)) problems.push("missing <title>");
  if (!html.includes("/kit/explainer.css")) problems.push("doesn't link /kit/explainer.css");
  if (!html.includes("/kit/explainer.js")) problems.push("doesn't load /kit/explainer.js (diagrams won't render)");
  if (!/<section/i.test(html)) problems.push("no <section> yet: the page has no content");
  for (const m of html.matchAll(/<script[^>]+src="(https?:[^"]+)"/gi)) problems.push(`external script ${m[1]}: use the kit, or inline it`);
  // A page about one of the inbox's questions carries its final answer for the card.
  if (meta(html, "x-ask") && !answerIn(html)) problems.push('a decision page needs <script type="application/json" id="x-answer"> with question, options (at least two, each with label, consequence and reply), recommended and reason: the inbox puts these on the card');

  const { JSDOM } = await import("jsdom");
  const { window } = new JSDOM(html);
  const blocks = [...window.document.querySelectorAll("pre.mermaid")];
  if (blocks.length) {
    globalThis.window ??= new JSDOM("").window;
    globalThis.document ??= globalThis.window.document;
    const { default: mermaid } = await import("mermaid/dist/mermaid.core.mjs");
    for (const [i, el] of blocks.entries()) {
      const t = window.document.createElement("textarea");
      t.innerHTML = el.innerHTML;
      const src = t.value.trim();
      try {
        await mermaid.parse(src);
      } catch (e) {
        problems.push(`diagram ${i + 1} (${src.split("\n")[0]}): ${String(e.message).split("\n").slice(0, 4).join(" ")}`);
      }
    }
  }
  return { file, diagrams: blocks.length, problems };
}
