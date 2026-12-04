"use strict";

const vscode = require("vscode");
const fs = require("fs");
const os = require("os");
const net = require("net");
const path = require("path");

const activeDiffs = new Map();
const activePlans = new Map();
const planThreads = new Map();
let ipcServer = null;
let commentController = null;
let diffFsEmitter = null;
let socketPath = "";
let ownedSocketIno = null;

const getSocketPath = () => {
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  const pendingRoot = process.env.AGY_VSCODE_DIFF_PENDING_DIR || path.join(os.tmpdir(), "agy-vscode-diff-pending");

  return process.env.AGY_VSCODE_DIFF_EXT_SOCK || path.join(pendingRoot, `ext-${uid}.sock`);
};

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function writeAtomicJson(dest, obj) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, dest);
}

function unlinkSafe(p) {
  try {
    fs.unlinkSync(p);
  } catch {}
}

function matchesDiffInput(input, entry) {
  const modStr = input.modified?.toString();
  const origStr = input.original?.toString();

  return Boolean((entry.rightUriStr && modStr === entry.rightUriStr) || (entry.leftUriStr && origStr === entry.leftUriStr));
}

function getActiveDiff() {
  const input = vscode.window.tabGroups.activeTabGroup?.activeTab?.input;
  if (!(input instanceof vscode.TabInputTextDiff)) return null;

  // Match active diff tab by virtual URI or staged file paths
  for (const entry of activeDiffs.values()) {
    if (matchesDiffInput(input, entry)) return entry;
  }

  return null;
}

function getActivePlan() {
  const input = vscode.window.tabGroups.activeTabGroup?.activeTab?.input;
  if (!(input instanceof vscode.TabInputText)) return null;

  return activePlans.get(input.uri.fsPath) || null;
}

async function updateContextKeys() {
  await vscode.commands.executeCommand("setContext", "geminiIde.isDiffTab", Boolean(getActiveDiff()));
  await vscode.commands.executeCommand("setContext", "geminiIde.isPlanTab", Boolean(getActivePlan()));
}

async function closeDiffTab(callId) {
  const entry = activeDiffs.get(callId);
  if (!entry) return;

  // Clear dirty state on staged rightFile so closing never prompts to save
  const { doc } = getOpenDocumentText(entry.rightFile, entry.rightUri);
  if (doc && doc.isDirty) {
    let cleaned = false;
    if (fs.existsSync(entry.rightFile)) {
      try {
        cleaned = Boolean(await doc.save());
      } catch {}
    }
    if (!cleaned) {
      try {
        await vscode.commands.executeCommand("workbench.action.files.revert");
      } catch {}
    }
  }

  // Close matching diff tab across all groups
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (!(tab.input instanceof vscode.TabInputTextDiff)) continue;
      if (matchesDiffInput(tab.input, entry)) {
        await vscode.window.tabGroups.close(tab, true);
      }
    }
  }

  // Cleanup tracked diff state
  activeDiffs.delete(callId);
  await updateContextKeys();
}

async function closeAllDiffTabs(cid) {
  // Close tracked diff tabs scoped to session when cid is given
  for (const [callId, entry] of [...activeDiffs.entries()]) {
    if (cid && entry.cid !== cid) continue;
    await closeDiffTab(callId);
  }
}

async function closePlanTab(filePath) {
  // Close matching plan tab across all groups
  for (const group of vscode.window.tabGroups.all) {
    for (const tab of group.tabs) {
      if (tab.input instanceof vscode.TabInputText && tab.input.uri.fsPath === filePath) {
        await vscode.window.tabGroups.close(tab, true);
      }
    }
  }

  // Cleanup tracked plan state and inline comment threads
  disposePlanThreads(filePath);
  activePlans.delete(filePath);
  await updateContextKeys();
}

function disposePlanThreads(filePath) {
  const threads = planThreads.get(filePath);
  if (!threads) return;
  for (const t of threads) {
    try {
      t.dispose();
    } catch {}
  }
  planThreads.delete(filePath);
}

function collectPlanComments(filePath) {
  // Read tracked comment threads for plan
  const threads = planThreads.get(filePath);
  if (!threads || threads.size === 0) return [];
  const lines = getOpenDocumentText(filePath).text.split(/\r?\n/);
  const out = [];

  // Extract normalized line and comment text
  for (const thread of threads) {
    const startLine = thread.range.start.line + 1;
    const endLine = thread.range.end.line + 1;
    const lineText = (lines[thread.range.start.line] || "").trim();
    for (const c of thread.comments || []) {
      const text = (typeof c.body === "string" ? c.body : c.body?.value || "").trim();
      if (text) out.push({ startLine, endLine, lineText, text });
    }
  }

  return out.sort((a, b) => a.startLine - b.startLine);
}

function getOpenDocumentText(filePath, targetUri) {
  // Match strict virtual URI for diff panes or resolved fsPath for plans
  const doc = targetUri
    ? vscode.workspace.textDocuments.find((d) => d.uri?.toString() === targetUri.toString()) || null
    : vscode.workspace.textDocuments.find((d) => path.resolve(d.uri.fsPath) === path.resolve(filePath)) || null;
  if (doc) return { doc, text: doc.getText() };

  // Fallback to disk content
  try {
    return { doc: null, text: fs.readFileSync(filePath, "utf8") };
  } catch {
    return { doc: null, text: "" };
  }
}

async function saveDocumentGuaranteed(filePath, targetUri) {
  // Read live editor buffer if open
  const { doc, text } = getOpenDocumentText(filePath, targetUri);
  if (!doc) return text;
  if (!doc.isDirty) return text;

  // Attempt native VS Code save first
  let saved = false;
  try {
    saved = Boolean(await doc.save());
  } catch {}

  // Verify disk matches buffer and flush directly if needed
  let onDisk = null;
  try {
    onDisk = fs.readFileSync(filePath, "utf8");
  } catch {}
  if (!saved || onDisk !== text) {
    fs.writeFileSync(filePath, text, "utf8");
    try {
      await vscode.commands.executeCommand("workbench.action.files.revert");
    } catch {}
  }

  return text;
}

async function findTargetTerminal(ancestorPids) {
  // Match terminal PID against hook ancestor PIDs
  const pidSet = new Set(Array.isArray(ancestorPids) ? ancestorPids : []);
  for (const term of vscode.window.terminals) {
    const pid = await term.processId;
    if (pid && pidSet.has(pid)) return term;
  }

  // Fallback to active or first terminal
  return vscode.window.activeTerminal || vscode.window.terminals[0] || null;
}

function resolveDiffBackingFile(uri) {
  const params = new URLSearchParams(uri?.query || "");
  const callId = params.get("callId");
  const side = params.get("side");
  const entry = callId ? activeDiffs.get(callId) : null;
  if (!entry || (side !== "left" && side !== "right")) return null;

  return { entry, side, backingFile: side === "left" ? entry.leftFile : entry.rightFile };
}

function registerDiffFileSystemProvider(context) {
  diffFsEmitter = new vscode.EventEmitter();
  const deny = (uri) => {
    throw vscode.FileSystemError.NoPermissions(uri);
  };
  const provider = {
    onDidChangeFile: diffFsEmitter.event,
    watch: () => ({ dispose: () => {} }),
    stat(uri) {
      const info = resolveDiffBackingFile(uri);
      if (!info) throw vscode.FileSystemError.FileNotFound(uri);
      try {
        const st = fs.statSync(info.backingFile);

        return {
          type: vscode.FileType.File,
          ctime: st.ctimeMs,
          mtime: st.mtimeMs,
          size: st.size,
          permissions: info.side === "left" ? vscode.FilePermission.Readonly : undefined,
        };
      } catch {
        throw vscode.FileSystemError.FileNotFound(uri);
      }
    },
    readFile(uri) {
      const info = resolveDiffBackingFile(uri);
      if (!info) throw vscode.FileSystemError.FileNotFound(uri);
      try {
        return fs.readFileSync(info.backingFile);
      } catch {
        throw vscode.FileSystemError.FileNotFound(uri);
      }
    },
    writeFile(uri, content) {
      const info = resolveDiffBackingFile(uri);
      if (!info) throw vscode.FileSystemError.FileNotFound(uri);
      if (info.side === "left") deny(uri);

      try {
        fs.writeFileSync(info.backingFile, content);
      } catch {
        throw vscode.FileSystemError.FileNotFound(uri);
      }
      diffFsEmitter.fire([{ type: vscode.FileChangeType.Changed, uri }]);
    },
    readDirectory: deny,
    createDirectory: deny,
    delete: deny,
    rename: deny,
  };
  context.subscriptions.push(
    diffFsEmitter,
    vscode.workspace.registerFileSystemProvider("gemini-diff", provider, { isCaseSensitive: true })
  );
}

async function handleIpcMessage(msg) {
  // Open virtual diff tab backed by staged temp files
  if (msg.action === "openDiff" && msg.callId && msg.leftFile && msg.rightFile) {
    const rel = String(msg.displayPath || path.basename(msg.rightFile)).replace(/\\/g, "/").replace(/^\/+/, "");
    const encodedId = encodeURIComponent(msg.callId);
    const leftUri = vscode.Uri.from({ scheme: "gemini-diff", path: `/${rel}`, query: `side=left&callId=${encodedId}` });
    const rightUri = vscode.Uri.from({ scheme: "gemini-diff", path: `/${rel}`, query: `side=right&callId=${encodedId}` });
    activeDiffs.set(msg.callId, {
      ...msg,
      leftUri,
      rightUri,
      leftUriStr: leftUri.toString(),
      rightUriStr: rightUri.toString(),
    });
    diffFsEmitter?.fire([
      { type: vscode.FileChangeType.Changed, uri: leftUri },
      { type: vscode.FileChangeType.Changed, uri: rightUri },
    ]);
    await vscode.commands.executeCommand(
      "vscode.diff",
      leftUri,
      rightUri,
      msg.title || rel,
      { preview: false }
    );
    await updateContextKeys();

    return;
  }

  // Close specific or all diff tabs
  if (msg.action === "closeDiff" && msg.callId) return closeDiffTab(msg.callId);
  if (msg.action === "closeAllDiffs") return closeAllDiffTabs(msg.cid);

  // Open plan tab after clearing any stale inline comment threads
  if (msg.action === "openPlan" && msg.filePath) {
    disposePlanThreads(msg.filePath);
    let baselineContent = typeof msg.baselineContent === "string" ? msg.baselineContent : "";
    if (!baselineContent) {
      try {
        baselineContent = fs.readFileSync(msg.filePath, "utf8");
      } catch {}
    }
    activePlans.set(msg.filePath, { ...msg, baselineContent });
    await vscode.window.showTextDocument(vscode.Uri.file(msg.filePath), { preview: false });
    await updateContextKeys();
  }
}

function startIpcServer() {
  // Prepare socket path
  socketPath = getSocketPath();
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });

  // Listen for newline-delimited JSON commands
  ipcServer = net.createServer((conn) => {
    let buf = "";
    const dispatchLine = (line) => {
      if (!line.trim()) return false;
      try {
        handleIpcMessage(JSON.parse(line)).catch(() => {});

        return true;
      } catch {
        return false;
      }
    };

    conn.setEncoding("utf8");
    conn.on("data", (chunk) => {
      buf += chunk;
      const lines = buf.split("\n");
      buf = lines.pop();
      let handled = 0;
      for (const line of lines) {
        if (dispatchLine(line)) handled++;
      }
      if (handled > 0) conn.end("ok\n");
    });
    conn.on("end", () => {
      if (buf.trim()) dispatchLine(buf);
    });
    conn.on("error", () => {});
  });
  // Bind temp socket and atomically replace main path so inode stays unique
  const tmpSock = `${socketPath}.${process.pid}.${Date.now()}.tmp`;
  unlinkSafe(tmpSock);
  ipcServer.on("error", () => {});
  ipcServer.listen(tmpSock, () => {
    try {
      fs.chmodSync(tmpSock, 0o600);
      ownedSocketIno = fs.statSync(tmpSock).ino;
      fs.renameSync(tmpSock, socketPath);
    } catch {}
  });
}

function registerDiffCommands(context) {
  // Accept diff
  context.subscriptions.push(
    vscode.commands.registerCommand("geminiIde.acceptDiff", async () => {
      const diff = getActiveDiff();
      if (!diff) return;
      const term = await findTargetTerminal(diff.ancestorPids);
      if (!term) return vscode.window.showWarningMessage("No agy terminal found; accept in terminal.");
      await saveDocumentGuaranteed(diff.rightFile, diff.rightUri);
      term.sendText("1", false);
      await closeDiffTab(diff.callId);
    })
  );

  // Reject diff
  context.subscriptions.push(
    vscode.commands.registerCommand("geminiIde.rejectDiff", async () => {
      const diff = getActiveDiff();
      if (!diff) return;
      const term = await findTargetTerminal(diff.ancestorPids);
      if (!term) return vscode.window.showWarningMessage("No agy terminal found; reject in terminal.");
      term.sendText("2", false);
      await closeDiffTab(diff.callId);
    })
  );

  // Amend diff
  context.subscriptions.push(
    vscode.commands.registerCommand("geminiIde.amendDiff", async () => {
      const diff = getActiveDiff();
      if (!diff) return;
      const note = await vscode.window.showInputBox({ prompt: "Amend instructions for agy" });
      if (note === undefined) return;
      const term = await findTargetTerminal(diff.ancestorPids);
      if (!term) return vscode.window.showWarningMessage("No agy terminal found; amend in terminal.");
      term.sendText("2", false);
      setTimeout(() => term.sendText(`\t${note}\r`, false), 120);
      await closeDiffTab(diff.callId);
    })
  );
}

function ensureCommentsPanelSuppressed() {
  try {
    const cfg = vscode.workspace.getConfiguration("comments");
    if (cfg && cfg.get("openView") !== "never") {
      Promise.resolve(cfg.update("openView", "never", vscode.ConfigurationTarget.Global)).catch(() => {});
    }
  } catch {}
}

function registerPlanCommentController(context) {
  ensureCommentsPanelSuppressed();

  // Create controller scoped to active plan artifacts
  commentController = vscode.comments.createCommentController("geminiIde.planComments", "Gemini Plan Adjustment");
  commentController.options = {
    prompt: "Add plan adjustment comment...",
    placeHolder: "Type your plan feedback here...",
  };
  commentController.commentingRangeProvider = {
    provideCommentingRanges(doc) {
      if (!activePlans.has(doc.uri.fsPath)) return [];

      return [new vscode.Range(0, 0, Math.max(0, doc.lineCount - 1), 0)];
    },
  };

  // Helper to track threads per plan file
  const trackThread = (thread) => {
    const filePath = thread.uri.fsPath;
    if (!planThreads.has(filePath)) planThreads.set(filePath, new Set());
    planThreads.get(filePath).add(thread);
  };

  // Add new inline comment thread at cursor or selection
  context.subscriptions.push(
    commentController,
    vscode.commands.registerCommand("geminiIde.addPlanComment", () => {
      const plan = getActivePlan();
      const editor = vscode.window.activeTextEditor;
      if (!plan || !editor || path.resolve(editor.document.uri.fsPath) !== path.resolve(plan.filePath)) return;
      const sel = editor.selection;
      const range = new vscode.Range(sel.start.line, 0, sel.end.line, 0);
      const thread = commentController.createCommentThread(editor.document.uri, range, []);
      thread.canReply = true;
      thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
      trackThread(thread);
    }),
    vscode.commands.registerCommand("geminiIde.replyPlanComment", (reply) => {
      const text = reply?.text?.trim();
      if (!text || !reply.thread) return;
      const comment = {
        id: String(Date.now() + Math.random()),
        body: text,
        author: { name: "You" },
        mode: vscode.CommentMode.Preview,
        contextValue: "geminiPlanComment",
        parent: reply.thread,
      };
      reply.thread.comments = [...(reply.thread.comments || []), comment];
      reply.thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
      trackThread(reply.thread);
    }),
    vscode.commands.registerCommand("geminiIde.deletePlanComment", (comment) => {
      const thread = comment?.parent;
      if (!thread) return;
      thread.comments = (thread.comments || []).filter((c) => c !== comment);
      if (thread.comments.length === 0) {
        planThreads.get(thread.uri.fsPath)?.delete(thread);
        thread.dispose();
      }
    }),
    vscode.commands.registerCommand("geminiIde.deletePlanThread", (thread) => {
      if (!thread) return;
      planThreads.get(thread.uri.fsPath)?.delete(thread);
      thread.dispose();
    })
  );
}

function registerPlanCommands(context) {
  // Send edited plan adjustment or inline comments back to agy
  const runSendPlanAdjustment = async (plan) => {
    const term = await findTargetTerminal(plan.ancestorPids);
    if (!term) return vscode.window.showWarningMessage("No agy terminal found; send adjustment in terminal.");
    const currentText = await saveDocumentGuaranteed(plan.filePath);
    const comments = collectPlanComments(plan.filePath);

    // Compare against stored baseline and inline comments
    const baseline =
      typeof plan.baselineContent === "string"
        ? plan.baselineContent
        : readJsonSafe(path.join(plan.modeDir || "", `plan-baseline-${plan.cid}.json`))?.content || "";
    if (currentText === baseline && comments.length === 0) {
      vscode.window.showInformationMessage("No edits or comments detected in plan — add a comment or edit the file first.");

      return;
    }

    // Persist adjustment snapshot and notify agy
    if (plan.cid && plan.modeDir) {
      writeAtomicJson(path.join(plan.modeDir, `plan-adjustment-${plan.cid}.json`), {
        filePath: plan.filePath,
        oldContent: baseline,
        newContent: currentText,
        comments,
        updatedAt: Date.now(),
      });
      unlinkSafe(path.join(plan.modeDir, `plan-exec-${plan.cid}.json`));
    }
    plan.baselineContent = currentText;
    term.sendText(`[Adjust Plan] ${path.basename(plan.filePath)}\r`, false);
    await closePlanTab(plan.filePath);
  };

  // Approve plan directly with mode
  const approvePlan = async (mode) => {
    const plan = getActivePlan();
    if (!plan) return;
    const term = await findTargetTerminal(plan.ancestorPids);
    if (!term) return vscode.window.showWarningMessage("No agy terminal found; approve in terminal.");

    // Guard against accidentally discarding unsaved edits or inline comments
    const { doc, text } = getOpenDocumentText(plan.filePath);
    const hasEdits =
      (doc && doc.isDirty) ||
      (typeof plan.baselineContent === "string" && text !== plan.baselineContent) ||
      collectPlanComments(plan.filePath).length > 0;
    if (hasEdits) {
      const choice = await vscode.window.showWarningMessage(
        "Plan has edits or comments. Send Adjustment instead?",
        "Send Adjustment",
        "Discard & Approve"
      );
      if (!choice) return;
      if (choice === "Send Adjustment") return runSendPlanAdjustment(plan);
      if (typeof plan.baselineContent === "string") {
        fs.writeFileSync(plan.filePath, plan.baselineContent, "utf8");
        try {
          await vscode.commands.executeCommand("workbench.action.files.revert");
        } catch {}
      }
    }

    // Persist approved execution mode and close tab
    if (plan.cid && plan.modeDir) {
      writeAtomicJson(path.join(plan.modeDir, `plan-exec-${plan.cid}.json`), {
        planExecMode: mode,
        approvedFromVscode: true,
        updatedAt: Date.now(),
      });
    }
    term.sendText(`[Approved] ${path.basename(plan.filePath)}\r`, false);
    await closePlanTab(plan.filePath);
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("geminiIde.approvePlanReview", () => approvePlan("default")),
    vscode.commands.registerCommand("geminiIde.approvePlanAuto", () => approvePlan("auto")),
    vscode.commands.registerCommand("geminiIde.sendPlanAdjustment", async () => {
      const plan = getActivePlan();
      if (plan) await runSendPlanAdjustment(plan);
    })
  );

  // Reject plan with optional reason
  context.subscriptions.push(
    vscode.commands.registerCommand("geminiIde.rejectPlan", async () => {
      const plan = getActivePlan();
      if (!plan) return;
      const reason = await vscode.window.showInputBox({
        prompt: "Optional rejection reason (press Enter to just close)",
      });
      if (reason === undefined) return;
      if (reason.trim()) {
        const term = await findTargetTerminal(plan.ancestorPids);
        if (term) term.sendText(`${reason.trim()}\r`, false);
      }
      await closePlanTab(plan.filePath);
    })
  );
}

function activate(context) {
  // Start socket server, virtual diff FS, and register commands
  startIpcServer();
  registerDiffFileSystemProvider(context);
  registerDiffCommands(context);
  registerPlanCommentController(context);
  registerPlanCommands(context);

  // Track active tab changes for title-bar visibility
  context.subscriptions.push(
    vscode.window.onDidChangeActiveTextEditor(() => updateContextKeys()),
    vscode.window.tabGroups.onDidChangeTabs(() => updateContextKeys()),
    { dispose: deactivate }
  );
  updateContextKeys();
}

function deactivate() {
  // Close server, comment controller, FS emitter, and unlink only owned socket inode
  if (commentController) {
    commentController.dispose();
    commentController = null;
  }
  if (diffFsEmitter) {
    diffFsEmitter.dispose();
    diffFsEmitter = null;
  }
  if (ipcServer) {
    ipcServer.close();
    ipcServer = null;
  }
  if (socketPath && ownedSocketIno != null) {
    try {
      if (fs.statSync(socketPath).ino === ownedSocketIno) unlinkSafe(socketPath);
    } catch {}
  }
  ownedSocketIno = null;
}

module.exports = { activate, deactivate };
