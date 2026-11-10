// Live state of the PRs and issues a brief mentions, from GitHub through `gh` (your login).
// Used to spot decisions that went stale: a PR merged or closed after the session asked.
import { execFile } from "node:child_process";

const OPEN_TTL_MS = 60_000; // open PRs change; check again after a minute
const DONE_TTL_MS = 60 * 60_000; // merged or closed ones rarely do
const cache = new Map(); // "owner/repo#123" → { at, state }

// owner/repo#123, repo#123 (same org as the session), #123 (the session's repo), and PR URLs.
const REF = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/(?:pull|issues)\/(\d+)|\b([\w.-]+)\/([\w.-]+)#(\d+)\b|(?<![\w/.-])([a-z][a-z0-9_.-]{2,})#(\d+)\b|(?<![\w/])#(\d{2,6})\b/g;

export function refsIn(text, github) {
  const [owner, repo] = (github ?? "").split("/");
  const s = String(text ?? "");
  const refs = new Set();
  for (const m of s.matchAll(REF)) {
    if (m[1]) refs.add(`${m[1]}/${m[2]}#${m[3]}`);
    else if (m[4]) refs.add(`${m[4]}/${m[5]}#${m[6]}`);
    else if (m[7] && owner) refs.add(`${owner}/${m[7]}#${m[8]}`);
    else if (m[9] && owner && repo) {
      // "lunapark-infra #237" or "infra #237" names another repo; a bare #237 there isn't ours.
      const before = s.slice(Math.max(0, m.index - 40), m.index).match(/([\w.-]+)\s+$/)?.[1] ?? "";
      if (before.includes("-") || /^(infra|repo)$/i.test(before)) continue;
      refs.add(`${owner}/${repo}#${m[9]}`);
    }
  }
  return [...refs];
}

// The refs a decision names explicitly, when the brief has them (owner/repo#number).
export const explicitRefs = (d) => (Array.isArray(d?.refs) ? d.refs.filter((r) => /^[\w.-]+\/[\w.-]+#\d+$/.test(r)) : null);

const fresh = (c) => c && Date.now() - c.at < (c.state && c.state.state !== "OPEN" ? DONE_TTL_MS : OPEN_TTL_MS);

// Looks up refs in one GraphQL call (aliased per repo and number); results are cached.
export async function states(refs) {
  const todo = [...new Set(refs)].filter((r) => !fresh(cache.get(r)));
  if (todo.length) {
    const byRepo = new Map();
    for (const r of todo) {
      const [full, num] = r.split("#");
      if (!byRepo.has(full)) byRepo.set(full, []);
      byRepo.get(full).push(Number(num));
    }
    const repos = [...byRepo];
    const query = `query { ${repos
      .map(([full, nums], k) => {
        const [owner, name] = full.split("/");
        return `r${k}: repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(name)}) { ${nums
          .map((n) => `n${n}: issueOrPullRequest(number: ${n}) { __typename ... on PullRequest { state mergedAt closedAt title url } ... on Issue { state closedAt title url } }`)
          .join(" ")} }`;
      })
      .join(" ")} }`;
    const data = await graphql(query);
    const now = Date.now();
    repos.forEach(([full, nums], k) => {
      for (const n of nums) {
        const node = data?.[`r${k}`]?.[`n${n}`];
        const state = node
          ? { kind: node.__typename === "PullRequest" ? "pr" : "issue", state: node.state, at: node.mergedAt ?? node.closedAt ?? null, title: node.title, url: node.url }
          : null;
        cache.set(`${full}#${n}`, { at: now, state });
      }
    });
  }
  return Object.fromEntries(refs.map((r) => [r, cache.get(r)?.state ?? null]));
}

// gh exits non-zero when some numbers don't resolve, but still prints the data for the rest.
function graphql(query) {
  return new Promise((resolve) => {
    execFile("gh", ["api", "graphql", "-f", `query=${query}`], { timeout: 20_000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      try {
        resolve(JSON.parse(stdout).data ?? null);
      } catch {
        if (err) console.error(`github: ${err.message.split("\n")[0]}`);
        resolve(null);
      }
    });
  });
}
