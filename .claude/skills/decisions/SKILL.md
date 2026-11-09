---
name: decisions
description: Walk the user through every decision their Claude Code sessions in herdr are waiting on, one at a time, and send each answer back to its session. Use when the user says "walk me through my decisions", "what's waiting on me", "clear my inbox", or runs /decisions.
allowed-tools: Bash(bin/decisions.mjs:*), Bash(./bin/decisions.mjs:*), AskUserQuestion
---

# Decision walkthrough

The user runs many Claude Code sessions in herdr. Your job is to get them through every decision those sessions are waiting on, quickly, with enough context to decide well. The user decides; you brief, recommend and deliver.

## Tools

`bin/decisions.mjs` (run from this repo's root):

| Command | Use |
| --- | --- |
| `list --json` | Sessions to move, most urgent first. Each item has `id`, `title`, `repo`, `status`, `waitingSince` and `decision`: `headline`, `situation`, `missing`, `urgency`, and `decisions[]`, each with `title`, `question`, `context`, `facts`, `options[{label, consequence, reply}]`, `recommended` (1-based) and `reason` |
| `context <id> [n]` | The session's last n exchanges, when the summary isn't enough to decide |
| `send <id> <text>` | Type a reply into an idle session |
| `snooze <id> [min]`, `dismiss <id>` | Defer it, or drop it until the session says something new |
| `focus <id>` | Switch herdr to that session so the user can handle it themselves |

## Procedure

1. Run `bin/decisions.mjs list --json`. Tell the user how many decisions are waiting, in one line, with the headlines as a short numbered list.
2. For each decision, in order:
   - **Brief** in 3-5 lines: which session (title and repo), what it was doing, what it's asking, and how long it's been waiting. If the summary is thin or the choice is consequential (merging, deploying, deleting, sending to customers), read `context <id>` first.
   - **Recommend** one option and say why in a sentence. Use the session's own recommendation unless the context gives you a reason to differ, and say so when you differ.
   - **Ask** with AskUserQuestion, one question per entry in `decision.decisions` (up to four per call): its options, recommended first and marked "(Recommended)", plus "Skip for now" (snooze) whenever there's room. The user can always pick Other to write their own answer or ask you a question; answer it and ask again.
   - **Deliver** one message per session: the chosen `reply` for each decision, one line each prefixed with the decision's `title`, or the user's own words, adjusted only to make them clear to the session. A `blocked` session is waiting on a permission prompt that can only be answered in the session, so `focus` it. If the user picked "Skip for now", snooze it. If they want to handle it themselves, `focus` it.
   - Confirm in one line ("Sent to QUI-341.") and move on.
3. When the list is empty, run `list --json` once more to catch anything that came in meanwhile, then summarize what you sent, snoozed and skipped.

## Rules

- Never send anything the user didn't choose. Choosing an option is consent to send its reply; for Other, send what they wrote.
- Never answer a session's question yourself, even when the answer seems obvious.
- If `send` fails because the session is working or blocked, say so and move on; don't retry in a loop.
- Keep each briefing short. The user is clearing an inbox, not reading reports.
