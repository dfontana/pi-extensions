# todo

A minimal task list for the agent, stored in the pi session and shown in a widget above the editor.

## Configuration

None.

## Provides

- **`todo` tool** — one call creates and updates tasks; the result is always the full current list.
  ```ts
  todo({
    create: [{ subject: "Write tests", description: "cover edge cases" }],
    update: [{ id: 1, status: "completed" }, { id: 2, status: "in_progress" }],
  })
  ```
  - Statuses: `pending` → `in_progress` → `completed`; `deleted` removes a task.
  - Creates apply before updates. A completion-only update (`{ id, status: "completed" }`) to a missing task is silently ignored. Other unknown ids and empty subjects fail the whole call without changes.
  - A call with no arguments returns the current list.
- **Widget** — header with done / in progress / open counts, then up to 10 tasks: `✔` completed (dim, struck through), a spinner for in progress, `◻` pending. Over 10, the oldest completed tasks are hidden first, then `… and N more`. Descriptions are agent-only.
- **Auto-clear** — if every task is completed when you send your next prompt, the list is cleared.
- **Reminder** — while open tasks exist and `todo` has gone unused for 4 turns, one hidden `<system-reminder>` is appended to the next model request (not saved to the session). It fires again only after the tool is used.
- **`/todo clear`** removes all tasks; **`/todo completed`** removes completed tasks.

## Storage

Task changes append a `todo` custom session entry, including changes made by nested tool calls. On session start and `/tree` navigation, the latest snapshot on the active branch is restored. Older sessions' tool-result snapshots are still read. Clearing the list does not reuse IDs on that branch. Nothing is written outside the session.
