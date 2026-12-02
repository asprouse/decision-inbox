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

// A page's decisions as data, each one of the inbox's questions (its ask id, or "new"):
// <script type="application/json" id="x-answer">{"decisions": [{ ask, title, question, options:
// [{ label, consequence, reply }], recommended (1-based, 0 for none), reason }]}</script>.
// An older page has one decision as the object itself, tied to its x-ask meta tag.
function parseAnswer(a, ask) {
  const options = (Array.isArray(a?.options) ? a.options : []).filter((o) => o?.label && o?.reply).map((o) => ({ label: String(o.label), consequence: String(o.consequence ?? ""), reply: String(o.reply) }));
  if (options.length < 2) return null;
  const recommended = Number.isInteger(a.recommended) && a.recommended >= 0 && a.recommended <= options.length ? a.recommended : 0;
  return { ask: String(a.ask ?? ask ?? ""), title: String(a.title ?? ""), question: String(a.question ?? ""), options, recommended, reason: String(a.reason ?? "") };
}
export function answersIn(html) {
  const m = html.match(/<script[^>]*id="x-answer"[^>]*>([\s\S]*?)<\/script>/i);
  if (!m) return [];
  try {
    const v = JSON.parse(m[1]);
    const list = Array.isArray(v?.decisions) ? v.decisions : [v];
    return list.map((a) => parseAnswer(a, meta(html, "x-ask"))).filter(Boolean);
  } catch {
    return [];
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
        answers: answersIn(html),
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
// A page's decisions must be the inbox's questions: every .x-decision is tied (data-ask) to an entry
// in x-answer, each entry is one of the session's open questions (decisions asks) or "new", none
// twice, and each block lists the same options in the same order.
async function decisionProblems(html) {
  const { JSDOM } = await import("jsdom");
  const doc = new JSDOM(html).window.document;
  const blocks = [...doc.querySelectorAll(".x-decision")];
  if (!blocks.length && !meta(html, "x-ask")) return [];
  const answers = answersIn(html);
  const problems = [];
  if (!answers.length)
    return ['a page with decisions needs <script type="application/json" id="x-answer">{"decisions": [{"ask", "title", "question", "options": [{"label", "consequence", "reply"}], "recommended", "reason"}]}</script>, one entry per decision; run `decisions asks` for the ask ids'];
  const session = meta(html, "x-session");
  const { openQuestions } = await import("./sessions.mjs");
  const open = new Set(session ? (await openQuestions(session)).map((q) => q.id) : []);
  const seen = new Set();
  for (const a of answers) {
    if (!a.ask) problems.push(`decision "${a.question}" has no ask: use an id from \`decisions asks\`, or "new" for a question the inbox doesn't have`);
    else if (a.ask !== "new" && session && !open.has(a.ask)) problems.push(`decision "${a.question}": ${a.ask} isn't one of this session's open questions (\`decisions asks\` lists them)`);
    if (a.ask && a.ask !== "new" && seen.has(a.ask)) problems.push(`${a.ask} is on the page twice: one decision per question`);
    seen.add(a.ask);
  }
  for (const b of blocks) {
    const ask = b.getAttribute("data-ask");
    const a = answers.find((x) => x.ask === ask);
    if (!ask) problems.push(`a .x-decision ("${b.querySelector("h3")?.textContent?.trim() ?? "untitled"}") has no data-ask: give it its question's ask id`);
    else if (!a) problems.push(`.x-decision data-ask="${ask}" has no entry in x-answer`);
    else if (b.querySelectorAll(".x-option").length !== a.options.length) problems.push(`.x-decision data-ask="${ask}" shows ${b.querySelectorAll(".x-option").length} options but x-answer has ${a.options.length}: same options, same order`);
  }
  return problems;
}

export async function check(file) {
  const html = await readFile(file, "utf8");
  const problems = [];
  if (!/<title>[^<]+<\/title>/i.test(html)) problems.push("missing <title>");
  if (!html.includes("/kit/explainer.css")) problems.push("doesn't link /kit/explainer.css");
  if (!html.includes("/kit/explainer.js")) problems.push("doesn't load /kit/explainer.js (diagrams won't render)");
  if (!/<section/i.test(html)) problems.push("no <section> yet: the page has no content");
  for (const m of html.matchAll(/<script[^>]+src="(https?:[^"]+)"/gi)) problems.push(`external script ${m[1]}: use the kit, or inline it`);
  problems.push(...(await decisionProblems(html)));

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
