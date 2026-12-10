// What the inbox needs to know from Rex as it happens: when a session's status changes, or a
// program starts or ends in a terminal. One `rex events --all --json` stream, restarted if it ends.
//
// Emits "status" ({ pane, status }) on a Claude Code status report (OSC 7501) and on process
// changes, so a scan follows at once; and "focus" (block) when a client reports one.
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { REX } from "./rex.mjs";

const WATCH = new Set(["program_status_changed", "program_status_removed", "process_changed", "child_exited"]);

export function rexEvents() {
  const events = new EventEmitter();
  let retry = 1000;
  const start = () => {
    const p = spawn(REX, ["--autostart=false", "events", "--all", "--json"], { stdio: ["ignore", "pipe", "ignore"] });
    createInterface({ input: p.stdout }).on("line", (line) => {
      retry = 1000;
      let e;
      try {
        e = JSON.parse(line);
      } catch {
        return;
      }
      const ev = e.payload?.event;
      if (e.type === "session_created" || e.type === "session_removed") return events.emit("status", { pane: null, status: e.type });
      if (e.type !== "session_event" || ev?.type !== "block_event") return;
      const b = ev.payload;
      if (WATCH.has(b?.name)) events.emit("status", { pane: b.block_id, status: b.payload?.record?.state ?? b.name });
    });
    p.on("exit", () => {
      setTimeout(start, retry);
      retry = Math.min(retry * 2, 30_000);
    });
    p.on("error", () => {});
  };
  start();
  return events;
}
