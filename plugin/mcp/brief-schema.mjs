// The decision brief: one format for briefs a session files itself (request_decision) and briefs
// the inbox writes from a transcript. The inbox shows the decisions first, each self-contained.

const OPTION = {
  type: "object",
  properties: {
    label: { type: "string", description: "Short name of the answer, in the session's own words where it gave choices." },
    consequence: { type: "string", description: "What happens if it's chosen, concretely, in one sentence." },
    reply: { type: "string", description: "What the user types to give this answer: short, specific, and readable on its own line next to answers to the other decisions." },
  },
  required: ["label", "consequence", "reply"],
};

const DECISION = {
  type: "object",
  properties: {
    title: { type: "string", description: "A name for this decision, 2-5 words, used in the list and in the reply: 'Block-linked rows', 'MySQL CI job'." },
    question: { type: "string", description: "The choice as a plain question, under 20 words, with no unexplained labels." },
    context: {
      type: "string",
      description:
        "What this decision is about and why it needs making, in 1-3 sentences, for someone who has never seen the session. Define every label in place the first time it appears: 'Q1 (rows linked to the org only through a DynamoDB block)', '#10964 (apply and undo)'.",
    },
    facts: {
      type: "array",
      items: { type: "string" },
      description: "0-4 facts that bear on this choice only: a person's view in their own words, a number, a constraint, a risk. Under 25 words each.",
    },
    options: { type: "array", minItems: 2, maxItems: 4, items: OPTION },
    recommended: { type: "integer", description: "1-based index of the recommended option; 0 for none." },
    reason: { type: "string", description: "Why that option, in one sentence. Empty if none is recommended." },
    quote: { type: "string", description: "The sentence in the session's message that raises this decision, copied exactly; empty if none does." },
    refs: {
      type: "array",
      items: { type: "string", pattern: "^[\\w.-]+/[\\w.-]+#\\d+$" },
      description: "The GitHub PRs and issues this decision acts on (to merge, review, apply, close), as owner/repo#number with the real repo: 'MeetQuinn/lunapark-infra#237', not '#237'. Empty if none.",
    },
  },
  required: ["title", "question", "context", "facts", "options", "recommended", "reason", "quote", "refs"],
};

// How to decide what goes in a brief. Shared by the summarizer and the plugin, so the two can't drift.
export const BRIEF_RULES = `What counts as a decision:
- Everything still waiting on the user is a decision: what the latest message asks, and open items from earlier that are still pending on the user, even if the latest message doesn't repeat them.
- A question only the user can settle is a decision for them, even when it's phrased as unknown ("who owns X?", "which team decides?"). "missing" is only for facts nobody in the session can get.
- A question handed to another session (another workspace or agent now owns it) is not a decision here: that session's own brief carries it. Name it in open_items as other_session.
- Something waiting on someone else, or already done, is not a decision.

Account for every open item in open_items, each with its status. Every item waiting on the user maps to a decision (its 1-based index), and every decision appears there.

How to write each decision:
- One decision per independent choice, in the order raised. A bundle ("go with my answers to Q1-Q3, add the CI job, and start a new agent?") is several decisions; find what earlier questions like Q1-Q3 were and make each its own decision with its real options. Never offer options that combine answers to different decisions.
- Each decision carries its own context (what it is, why it needs deciding, every label defined in place) and the facts that bear on it (people's views in their own words, numbers, risks).
- Options say what would happen. Mark the recommended one and say why.`;

export function briefSchema(kinds) {
  return {
    type: "object",
    properties: {
      kind: {
        type: "string",
        enum: kinds,
        description:
          "decision: choose between options. approval: yes or no to a proposed action. question: information only the user has. review: look at something produced. next_step: nothing was asked, but the work moves when the user does or says something. fyi: finished, nothing left to do. none: no meaningful output.",
      },
      headline: { type: "string", description: "Under 70 characters, plain words, no unexplained labels: what this session needs from the user. Shown in lists." },
      situation: { type: "string", description: "Where the work stands and what is waiting on the user, in at most two sentences. No history." },
      decisions: {
        type: "array",
        description:
          "One entry per independent choice, in the order the session raises them. Split bundles: 'go with my answers to Q1-Q3, add the CI job, and start a new agent?' is five decisions (Q1, Q2, Q3, the CI job, the new agent), each with its own options and recommendation. Never offer options that combine answers to different decisions.",
        items: DECISION,
      },
      open_items: {
        type: "array",
        description: "Every open item in the session, each with where it stands. Every item waiting_on_you maps to a decision.",
        items: {
          type: "object",
          properties: {
            item: { type: "string", description: "The open item, in under 15 words." },
            status: { type: "string", enum: ["waiting_on_you", "other_session", "waiting_on_others", "done"] },
            decision: { type: "integer", description: "For waiting_on_you: the 1-based index of its decision. 0 otherwise." },
            note: { type: "string", description: "For other_session or waiting_on_others: who or which session has it. Empty otherwise." },
          },
          required: ["item", "status", "decision", "note"],
        },
      },
      background: {
        type: "array",
        items: { type: "string" },
        description: "0-5 facts about the session as a whole that help but aren't specific to one decision. Under 25 words each.",
      },
      missing: { type: "string", description: "What the user would need to decide that the session doesn't know (a view nobody recorded, a number nobody measured). Empty if nothing." },
      urgency: { type: "string", enum: ["high", "normal", "low"], description: "high: work is blocked or something is at risk. low: an optional next step." },
    },
    required: ["kind", "headline", "situation", "open_items", "decisions", "background", "missing", "urgency"],
  };
}

// What makes a brief usable, checked before it's accepted.
export function briefProblems(b) {
  const problems = [];
  if (!b?.headline) problems.push("headline is empty");
  if (!Array.isArray(b?.decisions) || !b.decisions.length) problems.push("give at least one decision");
  else
    b.decisions.forEach((d, n) => {
      if (!d.question || !d.context) problems.push(`decision ${n + 1} needs a question and its context`);
      if (!Array.isArray(d.options) || d.options.length < 2) problems.push(`decision ${n + 1} needs at least two options`);
    });
  for (const o of b?.open_items ?? []) {
    if (o.status === "waiting_on_you" && !(o.decision >= 1 && o.decision <= (b.decisions?.length ?? 0))) problems.push(`open item "${o.item}" waits on the user but has no decision`);
  }
  return problems;
}
