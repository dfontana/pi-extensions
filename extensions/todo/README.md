# todo

A minimal task list for the agent, stored in the Pi session.

## Configuration

None.

## Provides

- **`todo` tool** — one call creates and updates tasks. A write returns only the tasks changed by that call, followed by outstanding counts; deleted tasks are shown with status `deleted`.
  ```ts
  todo({
    create: [{ subject: "Write tests", description: "cover edge cases" }],
    update: [{ id: 1, status: "completed" }, { id: 2, status: "in_progress" }],
  })
  ```
  - Statuses: `pending` → `in_progress` → `completed`; `deleted` removes a task.
  - Creates apply before updates. A completion-only update (`{ id, status: "completed" }`) to a missing task is silently ignored. Other unknown ids and empty subjects fail the whole call without changes.
  - A call with no arguments lists outstanding tasks (`pending` and `in_progress`) only. Use `todo({ includeCompleted: true })` to read the full current list, including completed tasks.
  - Writes that make no change report counts without echoing task details.
- **Pi TUI widget** — above the editor, a header with done / in progress / open counts, then up to 10 tasks: `✔` completed (dim, struck through), a spinner for in progress, `◻` pending. Over 10, the oldest completed tasks are hidden first, then `… and N more`. Descriptions are agent-only.
- **Auto-clear** — if every task is completed when you send your next prompt, the list is cleared.
- **Reminder** — while open tasks exist and `todo` has gone unused for 4 turns, one hidden `<system-reminder>` is appended to the next model request (not saved to the session). It fires again only after the tool is used.
- **`/todo clear`** removes all tasks; **`/todo completed`** removes completed tasks.

## Storage

Task changes append a `todo` custom session entry, including changes made by nested tool calls. On session start and `/tree` navigation, the latest snapshot on the active branch is restored. Older sessions' tool-result snapshots are still read. Clearing the list does not reuse IDs on that branch. Nothing is written outside the session.

## Optional native panel

Todo does not publish a widget in Pi RPC mode. In Demi, open the native `/todo` panel from the command picker to see counts and up to ten public task subjects, IDs and statuses, with overflow indicated. **Shift+D** removes completed tasks; **Shift+C** clears all tasks. Both affect the entire current branch, including hidden rows, without a confirmation prompt. Each successful action appends one normal Todo entry and retains the next ID.

Demi automatically discovers the loaded extension’s `todo` panel in RPC sessions. No owner configuration is needed. See [native panel discovery](../shared/management-panel.md).
