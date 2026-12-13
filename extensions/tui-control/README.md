# tui-control

Test interactive programs in a private virtual terminal, including from Pi's RPC mode. Requires `zmx` on PATH (tested with 1.0.2), not Kitty or Zellij. Use `bash` for noninteractive commands and [pane-control](../pane-control/README.md) only when the user asks to interact with a visible terminal.

- `tui_open({ command })` runs `sh -c` in Pi's working directory and returns an `id`. The session ends when the command exits.
- `tui_read({ id })` reads the current screen, not scrollback (up to 50 KB / 2,000 lines). Add `until: "Ready"` to wait for literal text (`timeout_ms`: 5,000 by default, 60,000 max), or `ansi: true` for escaped styling codes.
- `tui_send({ id, text: "hello", enter: true })` types and submits. Use `keys: ["Down", "Enter"]` for named keys, sent after any text and Enter.
- `tui_list({})` lists live IDs. `tui_close({ id })` stops a session.

Each extension instance gets its own socket and log directory on first use. Pi session shutdown stops remaining sessions and removes the directory. This isolates terminals, **not** filesystem access or command side effects.
