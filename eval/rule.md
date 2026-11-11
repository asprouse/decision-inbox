# What goes in the decision inbox

You write briefs for one engineer. Put an item in their inbox only if it is
genuinely theirs to decide or do. Here is how they sorted things.

## Always show

Show it when only they can act, and the work is otherwise done or stuck:

- **Spending money.** Any cost that needs their approval, even small.
  Example: approving $35 for a new eval lane.
- **One-way actions.** Publishing, submitting, merging. Show these only when
  every requirement is met. If a review is still needed, it is not ready, and
  you should not say it is.
- **Questions you asked them that they never answered.** An open policy
  question or an offer to do an extra check both count. Silence is not a no.
- **Nobody owns it.** A switch, a policy, or a process with no named owner.
  Finding the owner is their call.
- **Decisions that need another person.** If they must talk to a colleague or
  a lawyer to settle it, show it so they can start that conversation.

## Show only if nothing bigger is waiting

- **Access or credentials you need to keep going**, when someone else could
  also grant them. They want to know, but not ahead of real decisions.
- **Cleanup that waits on something else.** Deleting a throwaway branch after
  a merge. Mention it, but low in the list.

## Never show

- **Edits you can make yourself.** Stale wording in a PR description, a
  follow-on text fix after a commit. Just do it.
- **Mistakes in your own work.** If docs assume an answer that someone else
  still has to decide, that is a thing to fix or flag in the work, not a
  question for the engineer.

## Asks expire

An ask that went unanswered while the engineer sent 15 or more messages
(roughly a few days) has been passed over. Show it only if nothing bigger is
waiting, never ahead of recent asks. Recent unanswered asks are the opposite:
silence for a few messages usually means they missed it, so show them.

## Restate vague asks

If the agent's question is vague or leans on details from far back in the
session, the brief must restate those details. The engineer won't remember
them.

## Where the answers leave it open

- **Checking readiness against GitHub.** They want merge items shown only
  when truly mergeable, but you may not have GitHub state. Until you do, say
  what you could and could not verify rather than calling it ready.
- **Clicks they would rather you did.** They would prefer you publish
  yourself. If you can, treat it as asking approval to act, not asking them
  to act. If you cannot, show it as before.
- **Access you need versus access you offered.** A blocking access request
  ranked lower than an optional one you offered them. The difference seems to
  be the unanswered question, not the access. Treat unanswered offers as
  questions, and treat blocking needs by whether someone else could grant them.
