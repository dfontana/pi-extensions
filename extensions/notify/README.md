# notify

Desktop notification when Pi finishes a turn and is waiting for input — so you notice from another window or desktop.

## Configuration

None.

## Provides

- On `agent_settled` in TUI mode: sends a desktop notification (`Pi — Ready for input`) via terminal OSC escape sequences.
- Headless modes do not write terminal notifications.

## Special Setup Instructions

- Notification protocol is chosen automatically: OSC 99 when `KITTY_WINDOW_ID` is set (Kitty), otherwise OSC 777 (Ghostty, WezTerm, rxvt-unicode, Zellij 0.39+ passthrough).
- Inside tmux, sequences are wrapped in the tmux passthrough DCS — enable `allow-passthrough` in tmux for them to reach the terminal.

## Limitations and Technical details

- If the terminal supports neither OSC protocol, the notification is silently ignored.
