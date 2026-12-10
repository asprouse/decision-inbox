// Where things live and how the server is reached. Everything can be set by environment,
// so the same code runs on a laptop or on a headless dev box next to its herdr server.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
export const HOME = process.env.DECISIONS_HOME || join(homedir(), ".decision-inbox");
export const EXPLAINERS = process.env.DECISIONS_EXPLAINERS || join(HOME, "explainers");
export const HOST = process.env.DECISIONS_HOST || "127.0.0.1";
export const PORT = Number(process.env.DECISIONS_PORT || 7788);
// The address people open. On a dev box behind a tunnel or proxy, set this to the outside URL.
// Your Linear workspace (the part after linear.app/), so ticket ids like ABC-123 become links.
// Settings that aren't code live in ~/.decision-inbox/config.json (environment variables win).
const local = (() => {
  try {
    return JSON.parse(readFileSync(join(HOME, "config.json"), "utf8"));
  } catch {
    return {};
  }
})();
export const LINEAR_WORKSPACE = process.env.DECISIONS_LINEAR_WORKSPACE || local.linearWorkspace || "";
// Ticket ids to link, as a regex source (default: any ABC-123).
export const TICKET_PATTERN = process.env.DECISIONS_TICKET_PATTERN || local.ticketPattern || "[A-Z][A-Z0-9]{1,9}-\\d+";
export const PUBLIC_URL = (process.env.DECISIONS_PUBLIC_URL || `http://${HOST === "0.0.0.0" ? "127.0.0.1" : HOST}:${PORT}`).replace(/\/$/, "");
