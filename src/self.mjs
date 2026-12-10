// The Claude session this command runs in: the nearest ancestor process with a record in
// ~/.claude/sessions/<pid>.json. Works in any terminal, as a session's tools are its children.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function ownSessionId() {
  let pid = process.ppid;
  for (let i = 0; i < 20 && pid > 1; i++) {
    try {
      return JSON.parse(readFileSync(join(homedir(), ".claude", "sessions", `${pid}.json`), "utf8")).sessionId;
    } catch {}
    try {
      pid = Number(execFileSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim());
    } catch {
      return null;
    }
  }
  return null;
}
