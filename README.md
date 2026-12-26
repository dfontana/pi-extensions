# pi-extensions

Personal monorepo of [pi](https://github.com/earendil-works/pi-mono) extensions, themes, and skills.

## Structure

```
extensions/         # Auto-discovered .ts extension files (subdirs with index.ts)
themes/             # Auto-discovered .json theme files
skills/             # Auto-discovered SKILL.md folders
```

## Install

```bash
pi install git:github.com/dfontana/pi-extensions
```

## Extensions

Each extension has its own README covering configuration, provided tools/commands, and limitations.

| Extension | Purpose |
|---|---|
| [builtin-rows](extensions/builtin-rows/README.md) | Compact one-line rows for pi's built-in read, write, bash, grep, find, and ls tools |
| [claude-marketplace](extensions/claude-marketplace/README.md) | Pull skills from Claude Code plugin marketplaces into Pi, auto-synced on a schedule |
| [copy-response](extensions/copy-response/README.md) | `/cp` to copy the last response or a code block, whitespace-normalized so formatting survives pasting |
| [gateway](extensions/gateway/README.md) | Register existing model providers against a locally configured internal gateway without defining model catalogs |
| [helix-mode](extensions/helix-mode/README.md) | Helix-style modal editing for the input box (on by default; `/helix` to toggle) |
| [improved-footer](extensions/improved-footer/README.md) | Footer with jj bookmark support and accurate OpenRouter cost tracking |
| [mcp](extensions/mcp/README.md) | Lean MCP client: `.mcp.json` servers behind a single `mcp` proxy tool, `/mcp` panel |
| [no-git-for-jj](extensions/no-git-for-jj/README.md) | Blocks `git` commands in jj repos, suggesting the `jj` equivalent |
| [notify](extensions/notify/README.md) | Bell, desktop notification, and Zellij tab dot when Pi is ready for input |
| [pane-control](extensions/pane-control/README.md) | Control visible Kitty or Zellij panes when the user asks for a real terminal interaction |
| [prompt-stash](extensions/prompt-stash/README.md) | Stash/restore the prompt editor with `Alt+Shift+S` |
| [model-query](extensions/model-query/README.md) | `model_query` tool: resolve one usable model by deterministic policy |
| [review-model-selector](extensions/review-model-selector/README.md) | `select_review_model` tool: deterministic adversarial-reviewer selection |
| [scoped-tools](extensions/scoped-tools/README.md) | YAML-specified bash commands as validated agent tools with hidden, call-time computed parameters |
| [shake](extensions/shake/README.md) | Opt-in Demi tool result archival, paged `recall`, and offline policy replay |
| [subagent](extensions/subagent/README.md) | Lean synchronous one-call delegation to global agents, with sibling-call parallelism |
| [todo](extensions/todo/README.md) | Minimal session-backed task list: one `todo` tool, a widget, and `/todo clear` / `/todo completed` |
| [tui-control](extensions/tui-control/README.md) | Test interactive apps in private ZMX terminals, including over RPC, without opening visible panes |
| [web-access](extensions/web-access/README.md) | `web_search` and `web_fetch` tools backed by configurable model providers |

### Tool rows

Every tool in this package (`recall`, `subagent`, `todo`, `model_query`, `select_review_model`, `web_search`, `web_fetch`, `mcp`, the `pane_*` and `tui_*` tools, YAML-defined scoped tools, and, through [builtin-rows](extensions/builtin-rows/README.md), pi's built-in tools other than `edit`) shares one compact row renderer (`extensions/shared/tool-row.ts`). Collapsed, each call is one title line: `name <state> <params…> → <result summary>`, truncated with `...` instead of wrapping. The state icon is a spinner while running, `·` while queued, and `✓`/`✗` once settled. Parameters stay in the title on failure. Expanding (Ctrl+O) wraps the full title and shows the result, or the error details. In fullscreen mode (`tuiMode: "fullscreen"`) with [helix-mode](extensions/helix-mode/README.md) in Normal mode, `,`/`.` select the previous/next of these rows (marked `▶`) and scroll it to the top of the transcript, `Enter` expands or collapses just that row, and `Escape` clears the selection. A row toggled this way keeps its state; Ctrl+O changes expansion for rows without an individual override. The keys are inactive in regular mode, which cannot scroll the terminal; switching back to fullscreen restores the selection.

## Skills

- **quick-review** — lightweight review/fix workflow for small, routine, low-risk, or clearly scoped changes: one reviewer covers completeness, correctness, duplication, and simplicity in each bounded round. This is the default for ordinary review requests.
- **run-review** — full adversarial review/fix workflow for explicitly deep, comprehensive, multi-agent, broad, or high-risk reviews: four sibling subagent investigations emitted in one response, an independent synthesis reviewer, and a bounded fix/re-review loop.
- **run-plan** — consolidates review feedback, delegates implementation to a persistent large-context agent, then invokes the full `run-review` workflow with that implementer as the fixer.

Repo-local skills (in `.pi/skills/`, not shipped with the package): **web-access-smoke-test** provides an end-to-end check of the web-access tools after code changes, and **bump-pi-version** bumps the pi dependencies and smoke-tests builtin-rows against the new version.

`quick-review`, `run-review`, and `run-plan` require this package's `subagent` and review-model selection tools; they preflight those tools and return enablement guidance rather than silently degrading.

```text
/skill:quick-review
/skill:quick-review file=extensions/example.ts
/skill:run-review scope=branch base=main thinking=xhigh
/skill:run-plan <review feedback and optional instructions>
```

## Themes

- **rose-pine-dawn** — Rosé Pine Dawn, a warm light theme with soft pastels.

## Installed Packages

- npm:@juicesharp/rpiv-ask-user-question
- npm:@plannotator/pi-extension
- git:github.com/dfontana/pi-extensions
