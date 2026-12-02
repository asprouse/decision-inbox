---
name: explain
description: Write a visual explainer, an HTML page with diagrams and standard components served by the local decision inbox. Use when asked to explain something visually or as a page, for a diagram or explainer of a design, change or decision, or when the decision inbox asks for one.
allowed-tools: Bash(~/code/decision-inbox/bin/decisions.mjs:*), Bash(/Users/als/code/decision-inbox/bin/decisions.mjs:*)
---

# Visual explainer

An explainer is one HTML page built from the explainer kit: the house look, standard components, and Mermaid diagrams drawn in the page's colors. The decision inbox serves it, so it opens in a browser and in the inbox next to the decision it explains.

`decisions` below means `~/code/decision-inbox/bin/decisions.mjs`. Every step runs through it, so the work stays inside this session's own working directory: the kit and the page live elsewhere, and only `decisions` touches them.

## Steps

1. **Pick the branch.**
   - The inbox asks (`[decision-inbox explain <id>] … this one decision: "<title>": <question>`): explain that one decision, what it's about, the options and what you recommend. The request says which options the inbox shows: start from those, and change them or the recommendation if gathering the facts shows a better set (a middle option, one that doesn't hold up). The request gives the exact `explainer new` command to start the page with (`--session` and `--ask`), so the inbox shows it under that decision.
   - Anything else: explain what the user named, or what this conversation is about.
2. **If the page has decisions, get the inbox's questions:** `decisions asks` lists this session's open questions and their ids. Every decision on the page is exactly one of them: the same question, one per decision, never two bundled into one. A question the page needs that the inbox doesn't have is `"new"`, and the inbox adds it. Leave out decisions that aren't the user's to make.
3. **Gather the facts** from the code, the repo and this conversation, until every claim on the page is one you can source. Numbers come with where they came from and when (`gh pr list`, a query, `git log`, 9 Nov 2026).
4. **Start the page:** `decisions explainer new "<title>"`, with the `--session` and `--ask` the inbox's request gives, if it asked. A page you start in a herdr pane is linked to this session either way. It prints the page's `slug` and `url`. The title is a short name, like "One router for PR CI".
5. **Get the kit:** `decisions explainer reference` prints every component with its markup. Build the page from those components.
6. **Write and check the page** in one command, following *Writing the page* below:
   ```sh
   ~/code/decision-inbox/bin/decisions.mjs explainer write <slug> <<'PAGE'
   <!doctype html>…the whole page…
   PAGE
   ```
   It saves the page and checks it: the kit is linked, the page has content, every diagram parses, and every decision is one of the inbox's questions. Fix every ✗ and write the whole page again until it prints `ok`.
7. **Report** the `url` in one line.
   - In the decision branch, say in one more line if your options or recommendation differ from the ones the inbox sent, and end your turn there. The user answers the decision in the inbox, from the options on your page.

## Writing the page

The reader is someone smart who wasn't in this session, deciding or understanding in two minutes. Lead with the point, then show it.

**Shape.** Start with `.x-masthead` (eyebrow, the point as the `h1`, one-sentence lede) and an `.x-summary` of three to five bullets. Then sections, each an `.x-head` and one component that carries its point. End with `.x-sources`. Fill `<meta name="description">` with one sentence.

**A decision page** follows that shape:
- The `h1` is the decision as a short question; the lede says why it's needed now and who's waiting.
- A section on the situation, with the diagram that makes the choice obvious: what exists today, and where each option changes it.
- An `.x-decision` per question, with `data-ask="<its id from decisions asks, or new>"`, and every option as an `.x-option`: what it does, one `.x-proscons` (a `.pro` list and a `.con` list), and `.is-pick` plus `<span class="x-rec">Recommended</span>` on yours. The `.x-dnote` says why you recommend it, in one or two sentences.
- What happens next under each option, when that differs in a way that matters: a `.x-steps` list or a sequence diagram.
- The page's decisions as data, one entry per `.x-decision` with the same `ask`, the same options in the same order, and `reply` the short text the user's answer sends to this session. The inbox puts these on the questions' cards in place of its own, and the user can choose an option right on the page:
  ```html
  <script type="application/json" id="x-answer">
  {"decisions": [
    {"ask": "e08baf69-1", "title": "Unit of undo", "question": "What is the unit of undo for course changes?",
     "options": [{"label": "The hand-off", "consequence": "Undo restores everything one hand-off to course-builder changed.", "reply": "Make the hand-off the unit of undo"},
                 {"label": "Each course-builder turn", "consequence": "Finer, but a person can't tell which turn did what.", "reply": "Make each course-builder turn the unit"}],
     "recommended": 1, "reason": "It's the step a person asked for, so it's the step they'd undo."}
  ]}
  </script>
  ```
  `explainer check` fails a page whose decisions don't match the inbox's questions.

**Diagrams.** Each diagram shows one idea, and its `figcaption` says what to notice. Reach for the type that matches the idea: `flowchart` for how things connect or flow, `sequenceDiagram` for who calls whom in order, `stateDiagram-v2` for lifecycles, `quadrantChart` for options on two axes, `timeline` or `.x-timeline` for history. Mark meaning with the kit's classes (`A:::accent`, `:::good`, `:::bad`, `:::warn`, `:::info`, `:::muted`, `:::solid`), never with colors of your own. Mermaid labels:
- Quote a label that has punctuation: `a["plan job (reads the PR)"]`.
- Break lines with `<br/>`, and set secondary text in `<small>`.
- Name nodes with plain ids (`plan`, `res`); `end` and `graph` are reserved words.

**Components over custom CSS.** Use the kit's components and its color tokens (`var(--accent)`, `var(--bad-soft)`). When nothing fits, a small inline SVG or a few lines of page CSS are fine, colored only with tokens, so light and dark both work.

**Words.** Plain words, short sentences, the specific name of each thing (`ci/result`, PR #10913). Every section earns its place by helping the reader decide or understand.
