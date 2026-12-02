# prompt-stash

Stash and restore the prompt editor's contents with one keystroke — handy when you need to interrupt a half-written prompt to send something else first.

## Configuration

None.

## Provides

- `Alt+Shift+S` or `Alt+Ctrl+S` saves the current draft and clears the editor
  (a `● stashed` footer indicator appears). Press again with an empty editor
  to restore it. If the editor isn't empty, both drafts are kept and a warning
  is shown. Stashing an empty editor is a no-op with an info notice.

## Limitations and Technical details

- One stash slot per session, stored as a `prompt-stash` custom session entry (`pi.appendEntry`, excluded from LLM context). Unstashing appends a clearing entry (`{ text: null }`).
- Survives `/reload`, `/tree` navigation (restored from `sessionManager.getEntries()`), and session resume once the session has been persisted to disk (at least one message sent). Quitting a 0-message session does not create a session file, so an unsent session's stash cannot be resumed after exit.
