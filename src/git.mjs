// Live git facts for a session's directory: its GitHub repo, branch and worktree.
// Cached briefly, since every scan asks for every session.
import { execFile } from "node:child_process";
import { basename, dirname, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const TTL_MS = 30_000;
const cache = new Map();

async function git(cwd, ...args) {
  const { stdout } = await run("git", ["-C", cwd, ...args], { timeout: 3000 });
  return stdout.trim();
}

// "git@github.com:MeetQuinn/lunapark.git" or "https://github.com/MeetQuinn/lunapark" → "MeetQuinn/lunapark"
function githubRepo(remote) {
  return remote.match(/github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/)?.[1] ?? null;
}

export async function gitInfo(cwd) {
  if (!cwd) return null;
  const hit = cache.get(cwd);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.info;
  let info = null;
  try {
    const [top, common, branch, remote] = await Promise.all([
      git(cwd, "rev-parse", "--show-toplevel"),
      git(cwd, "rev-parse", "--git-common-dir"),
      git(cwd, "rev-parse", "--abbrev-ref", "HEAD"),
      git(cwd, "remote", "get-url", "origin").catch(() => ""),
    ]);
    // In a linked worktree the common .git lives in the main checkout, not under the top level.
    const mainGit = resolve(top, common);
    const isWorktree = mainGit !== resolve(top, ".git");
    const mainCheckout = isWorktree ? dirname(mainGit) : top;
    info = {
      github: githubRepo(remote),
      repo: githubRepo(remote)?.split("/")[1] ?? basename(mainCheckout),
      branch: branch === "HEAD" ? null : branch,
      worktree: isWorktree ? basename(top) : null,
    };
  } catch {
    // Not a git directory.
  }
  cache.set(cwd, { at: Date.now(), info });
  return info;
}
