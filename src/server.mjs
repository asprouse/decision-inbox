// The web inbox and the explainer host.
//   /            the decision inbox
//   /x/          explainers, each at /x/<slug>/
//   /kit/        the explainer kit and its reference page
//   /api/...     inbox actions (needs the token the inbox page carries)
// The server also keeps herdr's sidebar current with each session's open decision.
import { randomBytes } from "node:crypto";
import { createReadStream, watch } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, resolve } from "node:path";
import { HOME, HOST, LINEAR_WORKSPACE, PORT, PUBLIC_URL, ROOT, TICKET_PATTERN } from "./config.mjs";
import * as explainers from "./explainers.mjs";
import * as herdr from "./herdr.mjs";
import { herdrEvents } from "./herdr-events.mjs";
import * as inbox from "./inbox.mjs";

const SCAN_MS = Number(process.env.DECISIONS_SCAN_SECONDS || 15) * 1000;

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".map": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".webmanifest": "application/manifest+json",
};

// Static trees: URL prefix → directory. Kit and vendor files are fetched by sandboxed
// explainer pages (an opaque origin), so they're served with open CORS.
const STATIC = [
  ["/kit/", join(ROOT, "kit"), true],
  ["/vendor/mermaid/", join(ROOT, "node_modules", "mermaid", "dist"), true],
  ["/vendor/layout-elk/", join(ROOT, "node_modules", "@mermaid-js", "layout-elk", "dist"), true],
  ["/vendor/marked/", join(ROOT, "node_modules", "marked", "lib"), false],
  ["/vendor/dompurify/", join(ROOT, "node_modules", "dompurify", "dist"), false],
  ["/app/", join(ROOT, "web"), false],
];

async function loadToken() {
  const file = join(HOME, "token");
  try {
    return (await readFile(file, "utf8")).trim();
  } catch {
    await mkdir(HOME, { recursive: true });
    const t = randomBytes(24).toString("hex");
    await writeFile(file, t, { mode: 0o600 });
    return t;
  }
}

function allowedHosts() {
  const hosts = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, new URL(PUBLIC_URL).host]);
  for (const h of (process.env.DECISIONS_ALLOWED_HOSTS || "").split(",")) if (h.trim()) hosts.add(h.trim());
  return hosts;
}

export async function serve() {
  const token = await loadToken();
  const hosts = allowedHosts();
  const live = { items: [], scannedAt: null, scanning: false, error: null, focusedPane: null };

  // Browsers listening on /api/events: told when you focus a session in herdr, and when the
  // inbox changed (so they refresh at once instead of waiting for their next poll).
  const clients = new Set();
  const BOOT = `${process.pid}-${Date.now()}`;
  const broadcast = (event, data) => {
    for (const res of clients) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };
  const focusEvent = () => ({ pane: live.focusedPane, sessionId: live.items.find((i) => i.pane === live.focusedPane)?.sessionId ?? null });

  let again = false;
  async function rescan() {
    if (live.scanning) {
      again = true; // something changed mid-scan: scan once more when this one ends
      return;
    }
    live.scanning = true;
    try {
      // Show sessions right away; each session's update goes out as soon as it's done.
      live.items = await inbox.scan({ advance: false });
      live.items = await inbox.scan({
        onProgress: async () => {
          live.items = await inbox.scan({ advance: false });
          await inbox.publish(live.items);
          broadcast("changed", { scannedAt: new Date().toISOString() });
        },
      });
      live.scannedAt = new Date().toISOString();
      live.error = null;
      await inbox.publish(live.items);
    } catch (e) {
      live.error = e.message;
    } finally {
      live.scanning = false;
      broadcast("changed", { scannedAt: live.scannedAt });
      if (again) {
        again = false;
        rescan();
      }
    }
  }

  // herdr's event stream: follow focus, and rescan soon after any session's status changes.
  let soon = null;
  const events = herdrEvents();
  events.on("focus", (pane) => {
    live.focusedPane = pane;
    broadcast("focus", focusEvent());
  });
  events.on("status", () => {
    clearTimeout(soon);
    soon = setTimeout(rescan, 800);
  });
  // The plugin's hooks append a line per turn start, turn end and permission prompt to
  // ~/.decision-inbox/events/: a scan right away instead of waiting for herdr's status to change.
  const spool = join(HOME, "events");
  await mkdir(spool, { recursive: true });
  try {
    watch(spool, () => {
      clearTimeout(soon);
      soon = setTimeout(rescan, 300);
    });
  } catch (e) {
    console.error(`can't watch ${spool}: ${e.message}`);
  }
  herdr
    .listAgents()
    .then((agents) => (live.focusedPane = agents.find((a) => a.focused)?.pane_id ?? null))
    .catch(() => {});

  // The question ids a page's decisions are tied to, with a "new" one as the id it was adopted as.
  const resolvedAsks = (slug, answers = []) => {
    let k = 0;
    return answers.map((a) => (a.ask === "new" ? `x${slug.slice(-6).replace(/[^\w]/g, "")}-${++k}` : a.ask));
  };

  async function snapshot() {
    const xs = await explainers.list();
    // A session's explainers: the ones it wrote (x-session), or made for one of its decisions before
    // explainers recorded their session (x-decision starts with the session id's first 8 characters).
    const mine = (i) => xs.filter((x) => (x.session ? x.session === i.sessionId : x.decision && i.sessionId && x.decision.startsWith(i.sessionId.slice(0, 8)))).map(({ slug, path, title, description, ask, answers, updated, draft }) => ({ slug, path, title, description, ask: ask || answers?.[0]?.ask || "", asks: resolvedAsks(slug, answers), answers, updated, draft }));
    // A decision's explainer has the last word on its options: the page's answer replaces the card's,
    // noting what it replaced when it differs.
    const revise = (i, xsOf) => {
      if (!i.decision?.decisions?.length) return i;
      // Each page answer by question id (newest page first); a "new" one by the id it was adopted as.
      const byAsk = new Map();
      for (const x of xsOf) {
        let k = 0;
        for (const a of x.answers ?? []) {
          const id = a.ask === "new" ? `x${x.slug.slice(-6).replace(/[^\w]/g, "")}-${++k}` : a.ask;
          if (!byAsk.has(id)) byAsk.set(id, { ...a, page: x.path });
        }
      }
      const decisions = i.decision.decisions.map((d) => {
        const a = d.askId && byAsk.get(d.askId);
        if (!a) return d;
        const was = { options: d.options.map((o) => o.label), recommended: d.recommended ? d.options[d.recommended - 1]?.label : null };
        const same = was.options.join("|") === a.options.map((o) => o.label).join("|") && d.recommended === a.recommended;
        return { ...d, question: a.question || d.question, options: a.options, recommended: a.recommended, reason: a.reason || d.reason, page: a.page, ...(same ? {} : { revised: was }) };
      });
      return { ...i, decision: { ...i.decision, decisions } };
    };
    return {
      items: live.items.map((i) => {
        const xsOf = mine(i);
        return revise({ ...i, explainers: xsOf }, xsOf);
      }),
      explainers: xs,
      scannedAt: live.scannedAt,
      scanning: live.scanning,
      error: live.error,
      focusedPane: live.focusedPane,
    };
  }

  async function act(body) {
    const items = live.items.length ? live.items : await inbox.scan({ advance: false });
    const item = inbox.find(items, body.id);
    if (!item) throw Object.assign(new Error(`no session ${body.id}`), { status: 404 });
    return item;
  }

  const api = {
    "GET /api/inbox": async () => snapshot(),
    "POST /api/rescan": async () => (await rescan(), snapshot()),
    "POST /api/send": async (b) => {
      const item = await act(b);
      await inbox.answer(item, { text: String(b.text ?? ""), askIds: Array.isArray(b.askIds) ? b.askIds.map(String) : [] });
      live.items = await inbox.scan({ advance: false });
      rescan();
      return { ok: true };
    },
    // Rescan right away so the inbox shows the request (and the session working) without waiting.
    "POST /api/explain": async (b) => {
      await inbox.requestExplain(await act(b), { askId: b.ask, title: String(b.title ?? ""), question: String(b.question ?? "") });
      live.items = await inbox.scan({ advance: false });
      return snapshot();
    },
    "POST /api/hide-ask": async (b) => (await inbox.hideAsk(await act(b), String(b.ask)), rescan(), { ok: true }),
    "POST /api/whats-next": async (b) => (await inbox.whatsNext(await act(b)), rescan(), { ok: true, text: inbox.WHATS_NEXT }),
    "POST /api/reread": async (b) => (await inbox.reread(await act(b)), rescan(), { ok: true }),
    "POST /api/dismiss": async (b) => (await inbox.dismiss(await act(b)), rescan(), { ok: true }),
    "POST /api/snooze": async (b) => (await inbox.snooze(await act(b), Number(b.minutes || 60)), rescan(), { ok: true }),
    // Shows a session in the inbox windows that are already open. The CLI uses the count to
    // decide whether to open a new window.
    "POST /api/goto": async (b) => {
      broadcast("goto", { sessionId: b.sessionId ?? null });
      return { windows: clients.size };
    },
    "POST /api/focus": async (b) => (await herdr.focus((await act(b)).pane), { ok: true }),
  };

  const server = createServer(async (req, res) => {
    try {
      if (!hosts.has(req.headers.host)) return send(res, 421, "text/plain", "unknown host");
      const url = new URL(req.url, PUBLIC_URL);
      const path = decodeURIComponent(url.pathname);

      if (path === "/api/health") return json(res, 200, { ok: true });
      // Server-sent events. EventSource can't set headers, so the token comes as a query parameter.
      if (path === "/api/events") {
        if (url.searchParams.get("token") !== token) return json(res, 403, { error: "missing or wrong token" });
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", connection: "keep-alive" });
        // Which server this is: a page that sees a new one reloads, so it never runs an old copy.
        res.write(`event: hello\ndata: ${JSON.stringify({ boot: BOOT })}\n\n`);
        res.write(`event: focus\ndata: ${JSON.stringify(focusEvent())}\n\n`);
        clients.add(res);
        const ping = setInterval(() => res.write(": ping\n\n"), 25_000);
        req.on("close", () => {
          clearInterval(ping);
          clients.delete(res);
        });
        return;
      }
      if (path.startsWith("/api/")) {
        if (req.headers["x-decisions-token"] !== token) return json(res, 403, { error: "missing or wrong token" });
        const handler = api[`${req.method} ${path}`];
        if (!handler) return json(res, 404, { error: "no such endpoint" });
        const body = req.method === "POST" ? JSON.parse((await readBody(req)) || "{}") : {};
        return json(res, 200, await handler(body));
      }

      if (path === "/" || path === "/index.html") {
        const html = (await readFile(join(ROOT, "web", "index.html"), "utf8")).replace("{{token}}", token).replace("{{linear}}", LINEAR_WORKSPACE).replace("{{tickets}}", TICKET_PATTERN.replace(/"/g, "&quot;"));
        return send(res, 200, TYPES[".html"], html, { "cache-control": "no-store" });
      }

      if (path === "/x" || path === "/x/") return send(res, 200, TYPES[".html"], await explainerIndex(), { "cache-control": "no-store" });
      if (path.startsWith("/x/")) {
        let file = explainers.fileFor(path.slice(3));
        if (!file) return send(res, 404, "text/plain", "not found");
        if (path.endsWith("/")) file = join(file, "index.html");
        else if ((await stat(file).catch(() => null))?.isDirectory()) return redirect(res, `${path}/`);
        // Sandboxed: an explainer's scripts run in an opaque origin and can't call the API.
        return sendFile(res, file, { "content-security-policy": "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads", "cache-control": "no-cache" });
      }

      for (const [prefix, dir, cors] of STATIC) {
        if (path === prefix.slice(0, -1)) return redirect(res, prefix);
        if (!path.startsWith(prefix)) continue;
        const rel = path.slice(prefix.length) || "index.html";
        const file = resolve(dir, rel);
        if (!file.startsWith(dir + "/") && file !== dir) break;
        // Kit and app files change with the code, so browsers revalidate them; vendor files are fixed per install.
        const headers = { ...(cors ? { "access-control-allow-origin": "*" } : {}), ...(prefix.startsWith("/vendor/") ? {} : { "cache-control": "no-cache" }) };
        return sendFile(res, (await stat(file).catch(() => null))?.isDirectory() ? join(file, "index.html") : file, headers);
      }
      send(res, 404, "text/plain", "not found");
    } catch (e) {
      json(res, e.status || 500, { error: e.message });
    }
  });

  await new Promise((ok, fail) => server.once("error", fail).listen(PORT, HOST, ok));
  console.log(`decision inbox on ${PUBLIC_URL} (listening on ${HOST}:${PORT})`);
  rescan();
  setInterval(rescan, SCAN_MS);
  return server;
}

function readBody(req) {
  return new Promise((ok, fail) => {
    let s = "";
    req.on("data", (d) => {
      s += d;
      if (s.length > 1e6) req.destroy();
    });
    req.on("end", () => ok(s));
    req.on("error", fail);
  });
}

function send(res, status, type, body, headers = {}) {
  res.writeHead(status, { "content-type": type, "x-content-type-options": "nosniff", ...headers });
  res.end(body);
}
const json = (res, status, obj) => send(res, status, "application/json", JSON.stringify(obj), { "cache-control": "no-store" });
const redirect = (res, to) => (res.writeHead(302, { location: to }), res.end());

async function sendFile(res, file, headers = {}) {
  const st = await stat(file).catch(() => null);
  if (!st?.isFile()) return send(res, 404, "text/plain", "not found");
  res.writeHead(200, { "content-type": TYPES[extname(file).toLowerCase()] || "application/octet-stream", "content-length": st.size, "x-content-type-options": "nosniff", ...headers });
  createReadStream(file).pipe(res);
}

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

async function explainerIndex() {
  const xs = await explainers.list();
  const rows = xs
    .map((x) => `<tr><td><a href="${esc(x.path)}">${esc(x.title)}</a>${x.description ? `<br><span class="x-muted">${esc(x.description)}</span>` : ""}</td><td>${x.decision ? '<span class="x-chip warn">decision</span>' : '<span class="x-chip">explainer</span>'}${x.draft ? ' <span class="x-chip">draft</span>' : ""}</td><td class="num">${esc(x.updated.slice(0, 16).replace("T", " "))}</td></tr>`)
    .join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Explainers</title><link rel="stylesheet" href="/kit/explainer.css"></head><body><main class="x-page"><header class="x-masthead"><span class="x-eyebrow"><a href="/">Decision inbox</a> · <a href="/kit/">Kit</a></span><h1>Explainers</h1><p class="x-lede">${xs.length} pages, newest first.</p></header><section><div class="x-table"><table><thead><tr><th>Title</th><th>Kind</th><th class="num">Updated</th></tr></thead><tbody>${rows || '<tr><td colspan="3">None yet. Ask any session for one with /explain.</td></tr>'}</tbody></table></div></section></main></body></html>`;
}
