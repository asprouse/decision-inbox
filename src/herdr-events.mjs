// What the inbox needs to know from herdr as it happens: which pane you focus, and when a
// session's status changes.
//
// Focus comes from herdr's event stream (events.subscribe, pane.focused). Status changes come
// from checking herdr's agent list every couple of seconds. Measured on herdr's server: the
// focus subscription costs almost nothing, a status subscription costs ongoing work per pane
// (8 panes tripled herdr's idle CPU, which made scrolling janky), and listing agents every
// second costs little. pane.updated is worse still: herdr sends it for every scroll step.
import { EventEmitter } from "node:events";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { listAgents } from "./herdr.mjs";

const SOCKET = process.env.HERDR_SOCKET_PATH || join(homedir(), ".config", "herdr", "herdr.sock");
const STATUS_EVERY_MS = 2000;

// Emits "focus" (pane id) and "status" ({ pane, status }) when an agent's status changes, or
// an agent pane appears or closes.
export function herdrEvents() {
  const events = new EventEmitter();

  // Focus: one cheap subscription, reconnected if herdr restarts.
  let retry = 1000;
  const connect = () => {
    const sock = net.connect(SOCKET);
    let buf = "";
    sock.on("connect", () => {
      retry = 1000;
      sock.write(`${JSON.stringify({ id: "decision-inbox", method: "events.subscribe", params: { subscriptions: [{ type: "pane.focused" }] } })}\n`);
    });
    sock.on("data", (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        try {
          const msg = JSON.parse(line);
          // herdr names some events with dots and others with underscores; read both.
          if (String(msg.event ?? "").replace(/\./g, "_") === "pane_focused") events.emit("focus", msg.data?.pane_id);
        } catch {
          // a partial or unrelated line
        }
      }
    });
    let done = false;
    const again = () => {
      if (done) return; // error and close both fire; reconnect once
      done = true;
      sock.destroy();
      setTimeout(connect, retry);
      retry = Math.min(retry * 2, 30_000);
    };
    sock.on("error", again);
    sock.on("close", again);
  };
  connect();

  // Status: compare the agent list with the last one.
  let last = null;
  const check = async () => {
    try {
      const now = new Map((await listAgents()).filter((a) => a.agent).map((a) => [a.pane_id, a.agent_status]));
      if (last) {
        for (const [pane, status] of now) if (last.get(pane) !== status) events.emit("status", { pane, status });
        for (const pane of last.keys()) if (!now.has(pane)) events.emit("status", { pane, status: "closed" });
      }
      last = now;
    } catch {
      // herdr not reachable right now; try again next time
    }
    setTimeout(check, STATUS_EVERY_MS);
  };
  check();

  return events;
}
