# Contributing to Gemini IDE Integration

Thanks for helping improve **Gemini IDE Integration**!

## Repository Layout

```text
.
├── hooks.json                # Antigravity lifecycle hook registrations
├── plugin.json               # Antigravity plugin manifest
├── scripts/
│   ├── vscode-diff-hook.sh   # Shell wrapper picking Node.js binary
│   ├── vscode-diff-hook.js   # Stdin hook payload dispatcher
│   ├── build-vsix.sh         # Zero-dependency Python .vsix packager (--install)
│   └── lib/
│       ├── handlers.js       # PreInvocation, PostInvocation, Stop, Pre/PostToolUse
│       ├── session-state.js  # Plan/exec mode cache & transcript sync
│       ├── utils.js          # JSON/fs helpers, CLI surface & ancestor PID checks
│       └── vscode.js         # Unix socket client talking to the VS Code extension
├── vscode-ext/
│   ├── package.json          # Extension manifest (commands, menus, keybindings)
│   └── extension.js          # Virtual gemini-diff FS, IPC server, diff & plan controls
└── test/
    ├── hook.test.js          # Hook lifecycle & diff calculation tests
    └── extension.test.js     # VS Code extension IPC & command tests (stubbed host)
```

## Design & Coding Rules

1. **Zero npm dependencies**: Both the hooks and `vscode-ext/` must run on built-in Node.js + VS Code APIs only (`.vsix` packaging uses Python 3 standard library `zipfile`).
2. **Tidy, human-readable JavaScript**: Keep small 1-liners concise, keep multi-step logic clearly structured, and add a blank line before `return` when preceded by other statements in the same block.
3. **Comments**: Use plain `// Message` comments *inside* multi-chunk functions to mark distinct sections.
4. **Tests required**: Keep existing tests green and add regression tests for any bug fix or new behavior.

## Running Tests & Installing Locally

```sh
node -c vscode-ext/extension.js && node --test test/hook.test.js test/extension.test.js
./scripts/build-vsix.sh --install
```

After running `--install`, run **`Developer: Reload Window`** in VS Code to activate your changes.
