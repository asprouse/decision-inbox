# decision-inbox

A web inbox of the decisions your Claude Code sessions in [Rex](https://rex.superlogical.com) are waiting on, and a standard way for any session to write a visual explainer.

- **Inbox** at `http://127.0.0.1:7788/`: every session, with what it's waiting on you to decide. Each session's page leads with its decisions, each answerable on its own; the session's message as written is on the message tab. The reply is typed into the session after you confirm.
- **Explainers** at `/x/`: HTML pages built from the explainer kit, written by sessions with `/explain`. A decision's explainer opens next to it in the inbox.
- **Kit** at `/kit/`: every component with its markup, in light and dark.
- **The `decisions` plugin** (`plugin/`, installed for every session): `/decisions:explain` for explainers, and hooks that tell the inbox when a turn starts or ends. Sessions ask their questions as usual.

## Install

You need macOS or Linux with:

- [Rex](https://rex.superlogical.com) running your Claude Code sessions.
- [Claude Code](https://claude.com/product/claude-code) 2.1.295 or newer (it reports its status to Rex), logged in. The inbox's small model calls run on your login (`claude -p`), never an API key.
- Node.js 20 or newer.
- Optional: the [GitHub CLI](https://cli.github.com), logged in, so questions about merged or closed PRs fold away; Google Chrome, for the inbox's own app window.

1. **Get the code.** The plugin's explain skill expects it at `~/code/decision-inbox`.
   ```sh
   git clone https://github.com/asprouse/decision-inbox ~/code/decision-inbox
   cd ~/code/decision-inbox && npm install
   ```
2. **Install the plugin** for every Claude Code session. It adds `/decisions:explain` and the hooks that tell the inbox when a turn starts or ends.
   ```sh
   claude plugin marketplace add ~/code/decision-inbox
   claude plugin install decisions@decision-inbox
   ```
   Sessions pick it up when they start or resume.
3. **Add a Rex key** to open the inbox on the session in the focused pane. In `~/.config/rex/init.lua`, with full paths (`command -v node` prints node's; the key doesn't run with your shell's `PATH`), then run `rex config reload` in a Rex terminal:
   ```lua
   rex.action{
     name = "decisions_open",
     title = "Open the decision inbox",
     run = function(ctx)
       rex.exec{ "/full/path/to/node", "/Users/you/code/decision-inbox/bin/decisions.mjs", "open", "--block", ctx.block_id or "" }
     end,
   }
   rex.bind("cmd+shift+i", "decisions_open")
   ```
4. **Open it:** `cmd+shift+i` in Rex, or `node ~/code/decision-inbox/bin/decisions.mjs open`. That starts the server in the background if it isn't running; its log is `~/.decision-inbox/server.log`.
5. **Optional settings** are in `~/.decision-inbox/config.json` (see [Settings](#settings)), such as your Linear workspace for ticket links.

To update: `git pull && npm install`, then `claude plugin marketplace update decision-inbox && claude plugin update decisions@decision-inbox`. The page reloads by itself when the server restarts.

## Use

| To | Do |
| --- | --- |
| Open the inbox | `cmd+shift+i` in Rex (opens on the focused session), or `bin/decisions.mjs open` |
| Get the full picture on a decision | **Explain this** in the inbox: the session writes the explainer |
| Ask any session for an explainer | `/decisions:explain <what>`, or just ask for a visual explanation |
| Answer | Each decision is its own block: pick an option for each (`1`–`9` answers the next unanswered one, `a` takes every recommendation), check the reply the answer bar builds, then send. Keys: `j`/`k` move between sessions, `e` explain, `g` rescan |

`bin/decisions.mjs help` lists the CLI, which the `/decisions` walkthrough skill and `/decisions:explain` also use.

## How it works

Each session's questions for you are records with stable ids and an explicit lifecycle (`src/sessions.mjs`, stored in `~/.decision-inbox/sessions/<id>.json`). Facts come from the transcript and from what you do in the inbox; a model is asked two narrow things only.

1. **Turns, from the transcript** (`src/transcript.mjs`): each prompt you typed (or the inbox sent), what the agent wrote back, and whether the turn has ended. Read incrementally; nothing reads the terminal's screen.
2. **When a turn ends, one small call** (`src/extract.mjs`, Sonnet): your prompt, the agent's text for that turn, and the questions already open. It returns the turn's questions (each with options, the reply that picks it, a recommendation, a tier under your rule in `eval/rule.md`) and which open question each repeats, plus any it shows are done. A cent or two, a few seconds. Only the latest turn is read, so a session seen for the first time starts there.
3. **Settling is recorded, not inferred.** What you send from the inbox closes exactly the questions you answered. A reply typed in the terminal goes to a smaller call (Haiku): which open questions does it settle? Hiding keeps a question open but out of sight until a later turn asks it again; ⟲ what's next? hides them all and asks the session. One unanswered for 15 of your prompts drops below the rest.
4. **One view** (`sessions.view`): the session's state (blocked, working, reading, waiting, idle) and the questions to show, newest turn first. The page draws that; a session stopped on a question widget or a permission prompt shows it, answered in the session.
5. **The plugin's hooks** (`plugin/hooks/spool.mjs`) append a line to `~/.decision-inbox/events/` when a turn starts or ends or the session needs you, so the inbox reacts at once. They do no other work. Without them, Rex's events (Claude Code's own status reports) and the 15-second scan pick turns up.
6. **Explain** on a question asks the session for a page about it, started with `decisions explainer new --session <id> --ask <ask id>`. It shows as a card under the question, and every explainer a session wrote is listed at the bottom.
7. **Stale questions.** On each scan the inbox looks up the PRs and issues each question acts on through `gh` (batched, cached); one acting on something merged or closed in the last 30 days is folded, with **N/A** to tell the session.
8. **Sessions, from Rex** (`src/rex.mjs`): a Claude session is a Rex terminal whose foreground program is `claude`. Rex gives its process ID, and Claude Code's `~/.claude/sessions/<pid>.json` gives the session's ID; its status (working, blocked, done) is what Claude Code reports to Rex itself (OSC 7501), and `rex events` wakes the inbox when it changes.
9. Answers go back as a paste and Enter in the session's Rex pane; one sent mid-turn is queued by Claude Code until the turn ends.

**All sessions.** The inbox opens on one page with every session's open decisions, the most recent first (or waiting longest, most decisions, or by repo), each with its own reply bar; **all sessions** at the top of the list, or `esc`, brings it back. Rex doesn't say which session its app is showing, so the inbox can't follow it; `cmd+shift+i` opens the inbox on the focused pane's session instead. **Open in Rex** on a session shows its pane in the Rex app.

**Side by side.** `decisions open` (and `cmd+shift+i` in Rex) opens the inbox as a Chrome app window: no tabs or URL bar, its own Dock and ⌘-Tab entry, and a dark title bar. If an inbox window is already open, it shows the session there and brings it to the front instead (through Chrome's scripting; macOS asks once to allow it). `--tab` opens a normal browser tab. Below about 1,080px wide the top bar goes compact (icons for the actions, a shorter path with the rest in its tooltip), and `«` in the session list, or `\`, hides the list; `»` brings it back. The choice is remembered. The colors are Ghostty's default dark background and greys with Catppuccin accents, in the explainers too. `decisions open` starts it in the background if it isn't running; its log is `~/.decision-inbox/server.log`.

## The plugin

`.claude-plugin/marketplace.json` makes this repo a local plugin marketplace, and `plugin/` is the plugin. Claude Code runs an installed copy, so after changing anything in `plugin/`, bump `version` in `plugin/.claude-plugin/plugin.json` and run:

```sh
claude plugin marketplace update decision-inbox && claude plugin update decisions@decision-inbox
```

Sessions pick it up when they start. To try a change first: `claude --plugin-dir ~/code/decision-inbox/plugin`.

## Diagrams

Mermaid, with the ELK layout engine, themed from the kit's color tokens at render time so they follow light and dark. Flowcharts get semantic classes (`:::accent`, `:::good`, `:::bad`, `:::warn`, `:::info`, `:::muted`, `:::solid`). Mermaid and ELK are served from `node_modules`, so pages work offline apart from Google Fonts.

## Settings

Optional, in `~/.decision-inbox/config.json` (environment variables override them):

```json
{ "linearWorkspace": "your-workspace", "ticketPattern": "[A-Z][A-Z0-9]{1,9}-\\d+" }
```

`linearWorkspace` turns ticket ids like `ABC-123` into links to `linear.app/<workspace>/issue/ABC-123`. Also `DECISIONS_PORT`, `DECISIONS_HOST`, `DECISIONS_PUBLIC_URL`, `DECISIONS_HOME` and `DECISIONS_MODEL` (see `src/config.mjs` and `src/extract.mjs`).

## Security

The server can type into your Claude sessions, so:

- It listens on `127.0.0.1` and answers only requests whose `Host` it knows, which stops DNS rebinding.
- Every `/api/` call needs the token in `~/.decision-inbox/token`. The inbox page carries it; another site's page can't read it.
- Explainers are served with `Content-Security-Policy: sandbox`, so a page's scripts run in an opaque origin and can't reach the API or the token.

## Running it on a dev box later

Everything location-specific is an environment variable (`src/config.mjs`), so the same code runs next to a Rex server on an AWS box:

| Variable | Default | On a dev box |
| --- | --- | --- |
| `DECISIONS_HOST` | `127.0.0.1` | keep, and reach it through an SSH tunnel or Tailscale |
| `DECISIONS_PORT` | `7788` | |
| `DECISIONS_PUBLIC_URL` | `http://127.0.0.1:7788` | the URL people open, e.g. `https://devbox.example.ts.net` |
| `DECISIONS_ALLOWED_HOSTS` | | extra `Host` values to accept, comma-separated |
| `DECISIONS_HOME` | `~/.decision-inbox` | state, token, log |
| `DECISIONS_EXPLAINERS` | `$DECISIONS_HOME/explainers` | point at a synced or shared folder to publish |
| `DECISIONS_MODEL` | `sonnet` | model for reading a finished turn. Model calls always run on the Claude Code login: `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` are removed from their environment |

The server calls the `rex` on its own machine, so it runs on the box with the Rex server, and your Rex app connects there as usual. Before exposing it beyond a tunnel, put sign-in in front of it: the token alone guards the API, not the pages.

## License

MIT. See [LICENSE](LICENSE).
