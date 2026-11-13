#!/usr/bin/env node
// Tells the decision inbox a turn started or ended, or the session needs you: one line appended
// to ~/.decision-inbox/events/<session>.jsonl. The inbox reads the facts from the transcript; this
// only wakes it up, so it reacts in a moment instead of on its next scan. Never blocks the session.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

try {
  if (process.env.DECISION_INBOX_CLASSIFIER) process.exit(0); // the inbox's own model calls
  const input = JSON.parse(readFileSync(0, "utf8"));
  const id = String(input.session_id ?? "").replace(/[^\w-]/g, "");
  if (id) {
    const dir = join(homedir(), ".decision-inbox", "events");
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, `${id}.jsonl`), `${JSON.stringify({ at: new Date().toISOString(), event: input.hook_event_name, type: input.notification_type ?? null })}\n`);
  }
} catch {}
process.exit(0);
