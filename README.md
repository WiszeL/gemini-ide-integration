# Gemini IDE Integration

Antigravity CLI (`agy`) plugin + zero-dependency companion VS Code extension for reviewing proposed file edits in clean virtual VS Code diffs (`gemini-diff:`) and approving or adjusting plans with inline comments.

## Features

1. **Clean Virtual Diff Review (`gemini-diff:`)**:
   - Intercepts `edit_file` and `write_file` in `default` and `plan` modes and opens a diff tab showing clean workspace-relative breadcrumbs (`scripts > lib > handlers.js (Proposed Edit)`) instead of `/tmp` paths.
   - Left pane is read-only; right pane stays editable (`Ctrl+S` or auto-saved on Accept) and syncs your manual tweaks back cleanly in `PostToolUse`.
   - Top-right Editor Title Bar controls: **Accept** (`Alt+Enter`), **Reject** (`Alt+Backspace`), and **Amend** (`Alt+Shift+Enter`).
   - Full 1:1 dual-input sync with `agy`'s TUI prompt (`1. Yes` / `2. No` + `Tab` to Amend): responding in VS Code sends the keystroke to the matched `agy` terminal and closes the tab; responding in the TUI closes the VS Code tab automatically.

2. **Editor Title Bar Plan Controls & Inline Comments (`implementation_plan.md`)**:
   - Plan artifacts auto-open in VS Code with **Add Plan Comment** (`Alt+C`), **Approve & Review**, **Approve & Auto-Accept**, **Send Adjustment**, and **Reject**.
   - Supports native inline comment threads on plan lines as well as direct file edits; **Send Adjustment** flushes both inline comments and marked line diffs back to `agy`.
   - Clicking **Approve & Review** or **Approve & Auto-Accept** sets execution mode right away without an extra TUI picker.

3. **Zero Dependencies**:
   - Uses only Node.js built-ins and standard VS Code APIs (`.vsix` packages offline via Python 3's `zipfile`).

## Installation

Install **both** components (the `agy` plugin and the companion VS Code extension):

### 1. Install the Antigravity CLI Plugin

```sh
agy plugin install https://github.com/wiszel/gemini-ide-integration
```

### 2. Install the Companion VS Code Extension (`.vsix`)

Option A — download `gemini-ide-integration.vsix` from **GitHub Releases** and install it:

```sh
code --install-extension gemini-ide-integration.vsix --force
```

Option B — build and install directly from the installed plugin directory:

```sh
~/.gemini/config/plugins/gemini-ide-integration/scripts/build-vsix.sh --install
```

Then run **`Developer: Reload Window`** in VS Code (`Ctrl+Shift+P`).

> [!IMPORTANT]
> If the VS Code extension is not installed or reloaded, `agy` will still pause on edits and notify you in the TUI prompt (`extension is not connected`).

## Recommended AGY Setting

Run `/settings` in `agy` and set **Tool Permission** to **`proceed-in-sandbox`**:
- Read-only commands, searches, and sandboxed tests run **without prompts**.
- File edits (`edit_file` / `write_file`) still pause and open VS Code diffs with full 1:1 dual-input (`Accept` / `Reject` / `Amend`).

## Controls & Shortcuts

| Context | Action | Shortcut | Notes |
| :--- | :--- | :--- | :--- |
| Diff tab | **Accept** | `Alt+Enter` | Saves right-pane tweaks, sends `1`, closes tab |
| Diff tab | **Reject** | `Alt+Backspace` | Clears dirty state, sends `2`, closes tab |
| Diff tab | **Amend** | `Alt+Shift+Enter` | Prompts for instructions, sends `2 + Tab + note`, closes tab |
| Plan tab | **Add Plan Comment** | `Alt+C` | Opens native inline comment thread at cursor/selection |
| Plan tab | **Approve & Review** | — | Approves plan and keeps VS Code diff review enabled |
| Plan tab | **Approve & Auto-Accept** | — | Approves plan and auto-allows edits for the turn |
| Plan tab | **Send Adjustment** | — | Sends edits + inline comments (`[Adjust Plan]`) |
| Plan tab | **Reject** | — | Optional reason sent to terminal, closes plan tab |

## Behavior by Mode (`Shift+Tab`)

| Effective Mode | Plan Artifacts | Code Edits (`edit_file` / `write_file`) | Pauses for Review? |
| :--- | :--- | :--- | :--- |
| **`default`** | Auto-opens in VS Code | Opens virtual `gemini-diff:` tab | **Yes** (VS Code or TUI) |
| **`plan`** *(unless `Approve & Auto-Accept`)* | Auto-opens in VS Code | Opens virtual `gemini-diff:` tab | **Yes** (VS Code or TUI) |
| **`auto`** *(or `Approve & Auto-Accept`)* | Auto-opens if planned | Auto-allowed (`{"decision": "allow"}`) | No |
| **`accept-edits`** | Auto-opens if planned | Auto-allowed (`{"decision": "allow"}`) | No |

## Requirements & Platforms

- **Node.js** (18+ recommended)
- **VS Code** (`^1.85.0`)
- **Python 3** (only needed if running `scripts/build-vsix.sh` yourself)
- **Platforms**: Linux, WSL, and macOS (Unix domain sockets + `agy` integrated terminal)

## Toggling On / Off

```text
/plugin disable gemini-ide-integration
/plugin enable gemini-ide-integration
```

## Contributing & License

See [CONTRIBUTING.md](CONTRIBUTING.md) for the codebase map, style rules, and test commands. Licensed under the [MIT License](LICENSE).
