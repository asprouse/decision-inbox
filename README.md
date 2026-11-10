# decision-inbox

A web inbox of the decisions your Claude Code sessions in herdr are waiting on, and a standard way for any session to write a visual explainer.

- **Inbox** at `http://127.0.0.1:7788/`: every session, with what it's waiting on you to decide. Each session's page leads with its decisions, each answerable on its own; the session's message as written is on the message tab. The reply is typed into the session after you confirm.
- **Explainers** at `/x/`: HTML pages built from the explainer kit, written by sessions with `/explain`. A decision's explainer opens next to it in the inbox.
- **Kit** at `/kit/`: every component with its markup, in light and dark.
- **herdr sidebar**: each Claude session's open decision appears under it, across all workspaces.
- **The `decisions` plugin** (`plugin/`, installed for every session): sessions file their own self-contained brief when they need you, and write explainers with `/decisions:explain`.

## Use

| To | Do |
| --- | --- |
| Open the inbox | `ctrl+b d` in herdr (opens on the focused session), or `bin/decisions.mjs open` |
| Get the full picture on a decision | **Explain this** in the inbox: the session writes the explainer |
| Ask any session for an explainer | `/decisions:explain <what>`, or just ask for a visual explanation |
| Answer | Each decision is its own block: pick an option for each (`1`–`9` answers the next unanswered one, `a` takes every recommendation), check the reply the answer bar builds, then send. Keys: `j`/`k` move between sessions, `e` explain, `g` rescan |

`bin/decisions.mjs help` lists the CLI, which the `/decisions` walkthrough skill and `/decisions:explain` also use.

## How it works

1. `herdr agent list` gives every Claude session and whether it's idle, working or blocked. Everything else comes from the session's transcript; nothing reads herdr's screen.
   Transcripts are read incrementally (only lines added since the last scan). A turn starts at your last real prompt; messages Claude Code injects, such as background-task notifications (`promptSource: "system"`), don't count. The message shown is the agent's closing message: its text after the turn's last tool call.
2. **The session writes the brief.** The `decisions` plugin gives every session a `request_decision` tool whose input is the brief (format in `plugin/mcp/brief-schema.mjs`, shared with the summarizer): a two-sentence situation, then one entry per independent decision, each self-contained with its question, context (labels defined in place), the facts and people's views that bear on it, options with what each would do and the reply it sends, and the recommendation. Its MCP instructions tell the session to call it whenever it ends a turn waiting on you, and a Stop hook sends the session back once if it asked without filing. The tool does nothing itself: Claude Code records the call in the transcript, and the inbox reads it from there. A brief in an older format is ignored, and the session is summarized instead.
3. **Otherwise, a summary.** For a session without a brief (started before the plugin, or one that just reported progress), Sonnet reads the whole conversation, without tool output, and writes the same brief from outside. It looks for your next move, not only a question: a session that finished something usually has a next step (merge the PR, start the next task), and a session whose turn ended while background agents run still gets read. A session stopped on a permission prompt is described from the tool call it's waiting on, and answered in the session. It's cached per message, so it costs a model call (about $0.05–0.10) only when the session says something new. `DECISIONS_MODEL` changes the model.
4. **Explain** sends `/decisions:explain decision <id>` to the session. The skill starts a page with `decisions explainer new --decision <id>`, writes it from the kit, and runs `decisions explainer check`, which parses every Mermaid diagram, until it passes. `/decisions:explain` turns are skipped when reading a session, so explaining a decision doesn't replace it.
5. **Stale decisions.** Sessions don't re-check GitHub, so they can ask about a PR that has already merged. On each scan the inbox looks up the PRs and issues each decision acts on (its `refs`, or what its question and options mention) through `gh`, in one batched GraphQL call, cached for a minute (an hour once merged or closed). A decision that acts on one merged or closed in the last 30 days is shown folded as stale, with **N/A**, which answers it with a line telling the session (`N/A: MeetQuinn/lunapark#11056 already merged`). The summarizer also gets the live state of the PRs a session mentions, and the plugin asks sessions to check before filing.
6. Answers go back with `herdr agent prompt`. One sent to a session that's still working (background agents) is queued by Claude Code until its turn ends.

The server (`decisions serve`) does the scanning and updates herdr's sidebar. It keeps a connection to herdr's event stream (`events.subscribe` on herdr's socket): when a session's status changes it rescans within a second, and the full scan runs every 15 seconds as a backstop. The page gets changes pushed over `/api/events` (server-sent events).

**Following herdr.** The inbox shows the session you focus in herdr. If you're mid-answer on another session (typing, or picks, notes or a draft you haven't sent), it stays put and shows "herdr is on … · go there" instead; once you send, it goes there. Selecting a session in the inbox doesn't move herdr; use "open in herdr" for that.

**Side by side.** `decisions open` (and `ctrl+b d` in herdr) opens the inbox as a Chrome app window: no tabs or URL bar, its own Dock and ⌘-Tab entry, and a dark title bar. If an inbox window is already open, it shows the session there and brings it to the front instead (through Chrome's scripting; macOS asks once to allow it). `--tab` opens a normal browser tab. Below about 1,080px wide the top bar goes compact (icons for the actions, a shorter path with the rest in its tooltip), and `«` in the session list, or `\`, hides the list; `»` brings it back. The choice is remembered. The colors are Ghostty's default dark background and greys with herdr's Catppuccin accents, in the explainers too. `decisions open` starts it in the background if it isn't running; its log is `~/.decision-inbox/server.log`.

## The plugin

`.claude-plugin/marketplace.json` makes this repo a local plugin marketplace, and `plugin/` is the plugin. Claude Code runs an installed copy, so after changing anything in `plugin/`, bump `version` in `plugin/.claude-plugin/plugin.json` and run:

```sh
claude plugin marketplace update decision-inbox && claude plugin update decisions@decision-inbox
```

Sessions pick it up when they start. To try a change first: `claude --plugin-dir ~/code/decision-inbox/plugin`.

## Diagrams

Mermaid, with the ELK layout engine, themed from the kit's color tokens at render time so they follow light and dark. Flowcharts get semantic classes (`:::accent`, `:::good`, `:::bad`, `:::warn`, `:::info`, `:::muted`, `:::solid`). Mermaid and ELK are served from `node_modules`, so pages work offline apart from Google Fonts.

## Security

The server can type into your Claude sessions, so:

- It listens on `127.0.0.1` and answers only requests whose `Host` it knows, which stops DNS rebinding.
- Every `/api/` call needs the token in `~/.decision-inbox/token`. The inbox page carries it; another site's page can't read it.
- Explainers are served with `Content-Security-Policy: sandbox`, so a page's scripts run in an opaque origin and can't reach the API or the token.

## Running it on a dev box later

Everything location-specific is an environment variable (`src/config.mjs`), so the same code runs next to a headless herdr server on an AWS box:

| Variable | Default | On a dev box |
| --- | --- | --- |
| `DECISIONS_HOST` | `127.0.0.1` | keep, and reach it through an SSH tunnel or Tailscale |
| `DECISIONS_PORT` | `7788` | |
| `DECISIONS_PUBLIC_URL` | `http://127.0.0.1:7788` | the URL people open, e.g. `https://devbox.example.ts.net` |
| `DECISIONS_ALLOWED_HOSTS` | | extra `Host` values to accept, comma-separated |
| `DECISIONS_HOME` | `~/.decision-inbox` | state, token, log |
| `DECISIONS_EXPLAINERS` | `$DECISIONS_HOME/explainers` | point at a synced or shared folder to publish |
| `DECISIONS_MODEL` | `sonnet` | model for summarizing sessions that didn't file a brief. Summaries always run on the Claude Code login: `ANTHROPIC_API_KEY` and `ANTHROPIC_AUTH_TOKEN` are removed from their environment |

The server calls the `herdr` on its own machine, so it runs on the box with herdr, and your local herdr attaches there as usual. Before exposing it beyond a tunnel, put sign-in in front of it: the token alone guards the API, not the pages.
