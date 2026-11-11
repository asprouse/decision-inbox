// The answer key: frozen snapshots of real sessions, each with the open items you confirmed.
// Briefs are measured against it (recall, precision, run-to-run variance) instead of against
// each other. Snapshots hold transcripts, so eval/fixtures/ stays out of git.
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ROOT } from "./config.mjs";
import * as inbox from "./inbox.mjs";

export const FIXTURES = join(ROOT, "eval", "fixtures");

// What each open item's status means. The same four as the brief's open_items.
export const STATUSES = ["waiting_on_you", "other_session", "waiting_on_others", "done"];

// For items waiting on you, how a brief is graded on them. must: missing it is a failure (counts
// for recall). may: fine to include or leave out. not: not a real item; including it costs precision.
export const TIERS = ["must", "may", "not"];

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40);

// Freezes what the summarizer reads for a session: the conversation and its last message.
export async function snapshot(refs) {
  const sessions = await inbox.collect();
  const made = [];
  for (const ref of refs) {
    const s = sessions.find((x) => x.pane === ref || x.sessionId?.startsWith(ref));
    if (!s) throw new Error(`no session ${ref}`);
    const name = `${new Date().toISOString().slice(0, 10)}-${slug(s.repoName ?? s.repo)}-${slug(s.title)}`;
    const dir = join(FIXTURES, name);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "history.txt"), s.history ?? "");
    await writeFile(join(dir, "said.txt"), s.said ?? "");
    await writeFile(
      join(dir, "meta.json"),
      JSON.stringify({ name, title: s.title, pane: s.pane, sessionId: s.sessionId, repo: s.repoName ?? s.repo, cwd: s.cwd, github: s.github, branch: s.branch, status: s.status, frozenAt: new Date().toISOString(), lastMessageAt: s.lastAt }, null, 2),
    );
    made.push({ name, dir, historyChars: (s.history ?? "").length });
  }
  return made;
}

async function readJson(p, fallback) {
  try {
    return JSON.parse(await readFile(p, "utf8"));
  } catch {
    return fallback;
  }
}

// Every fixture with its draft (written by a careful read of the transcript) and its key (what
// you confirmed). The key starts as a copy of the draft and is what you edit.
export async function list() {
  let names = [];
  try {
    names = (await readdir(FIXTURES, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name).sort();
  } catch {
    return [];
  }
  return Promise.all(
    names.map(async (name) => {
      const dir = join(FIXTURES, name);
      const meta = await readJson(join(dir, "meta.json"), { name });
      const draft = await readJson(join(dir, "draft.json"), null);
      const key = await readJson(join(dir, "key.json"), null);
      const said = await readFile(join(dir, "said.txt"), "utf8").catch(() => "");
      return { name, meta, said, draft, key, reviewed: Boolean(key?.reviewedAt) };
    }),
  );
}

// Saves your reviewed key. Items are checked so the runner can rely on their shape.
export async function saveKey(name, key) {
  if (!/^[\w.-]+$/.test(name)) throw new Error("bad fixture name");
  const items = (key.items ?? []).map((x, n) => {
    if (!x.item?.trim()) throw new Error(`item ${n + 1} has no text`);
    if (!STATUSES.includes(x.status)) throw new Error(`item ${n + 1} has an unknown status`);
    if (x.tier && !TIERS.includes(x.tier)) throw new Error(`item ${n + 1} has an unknown tier`);
    return { id: x.id || `i${n + 1}`, item: x.item.trim(), status: x.status, tier: x.tier ?? null, minor: Boolean(x.minor), evidence: x.evidence ?? "", note: x.note ?? "", flags: x.flags ?? [], agreement: x.agreement ?? null };
  });
  const out = { name, items, granularity: key.granularity ?? "", reviewedAt: new Date().toISOString() };
  await writeFile(join(FIXTURES, name, "key.json"), JSON.stringify(out, null, 2));
  return out;
}
