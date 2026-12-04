"use strict";

const { describe, it, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("os");
const net = require("node:net");
const path = require("node:path");
const Module = require("node:module");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ext-test-"));
const sockPath = path.join(tmpRoot, "ext.sock");
process.env.AGY_VSCODE_DIFF_EXT_SOCK = sockPath;

// Minimal vscode host stub
class TabInputTextDiff {
  constructor(original, modified) {
    this.original = original;
    this.modified = modified;
  }
}
class TabInputText {
  constructor(uri) {
    this.uri = uri;
  }
}

class Range {
  constructor(startLine, startChar, endLine, endChar) {
    this.start = { line: startLine, character: startChar };
    this.end = { line: endLine, character: endChar };
  }
}

class EventEmitter {
  constructor() {
    this.listeners = [];
    this.event = (fn) => {
      this.listeners.push(fn);
      return { dispose: () => {} };
    };
  }
  fire(data) {
    for (const fn of this.listeners) fn(data);
  }
  dispose() {
    this.listeners.length = 0;
  }
}

const makeUri = (scheme, p, query = "") => ({
  scheme,
  path: p,
  query,
  fsPath: p,
  toString: () => `${scheme}:${p}${query ? `?${query}` : ""}`,
});

const state = {
  commands: new Map(),
  contexts: new Map(),
  fsProviders: new Map(),
  tabs: [],
  activeTab: null,
  textDocuments: [],
  terminals: [],
  activeTerminal: null,
  infoMessages: [],
  warningMessages: [],
  nextWarningChoice: undefined,
  commentsConfig: { openView: "firstFile" },
  controllers: [],
  threads: [],
};

const vscodeStub = {
  TabInputTextDiff,
  TabInputText,
  Range,
  EventEmitter,
  FileType: { File: 1 },
  FilePermission: { Readonly: 1 },
  FileChangeType: { Changed: 1 },
  FileSystemError: {
    FileNotFound: (uri) => Object.assign(new Error("FileNotFound"), { code: "FileNotFound", uri }),
    NoPermissions: (uri) => Object.assign(new Error("NoPermissions"), { code: "NoPermissions", uri }),
  },
  CommentMode: { Preview: 1, Editing: 0 },
  CommentThreadCollapsibleState: { Collapsed: 0, Expanded: 1 },
  ConfigurationTarget: { Global: 1 },
  Uri: {
    file: (fsPath) => makeUri("file", fsPath),
    from: ({ scheme, path: p, query }) => makeUri(scheme, p, query || ""),
  },
  comments: {
    createCommentController: (id, label) => {
      const ctrl = {
        id,
        label,
        createCommentThread: (uri, range, comments) => {
          let disposed = false;
          const t = {
            uri,
            range,
            comments,
            get disposed() {
              return disposed;
            },
            dispose: () => {
              disposed = true;
            },
          };
          state.threads.push(t);
          return t;
        },
        dispose: () => {},
      };
      state.controllers.push(ctrl);
      return ctrl;
    },
  },
  commands: {
    registerCommand: (id, fn) => {
      state.commands.set(id, fn);
      return { dispose: () => state.commands.delete(id) };
    },
    executeCommand: async (id, ...args) => {
      if (id === "setContext") {
        state.contexts.set(args[0], args[1]);
        return;
      }
      if (id === "vscode.diff") {
        const [orig, mod, title] = args;
        const tab = { label: title, input: new TabInputTextDiff(orig, mod) };
        state.tabs.push(tab);
        state.activeTab = tab;
        return;
      }
      if (id === "workbench.action.files.revert") {
        for (const doc of state.textDocuments) doc.isDirty = false;
      }
    },
  },
  workspace: {
    get textDocuments() {
      return state.textDocuments;
    },
    registerFileSystemProvider: (scheme, provider) => {
      state.fsProviders.set(scheme, provider);
      return { dispose: () => state.fsProviders.delete(scheme) };
    },
    getConfiguration: () => ({
      get: (k) => state.commentsConfig[k],
      update: async (k, v) => {
        state.commentsConfig[k] = v;
      },
    }),
  },
  window: {
    get terminals() {
      return state.terminals;
    },
    get activeTerminal() {
      return state.activeTerminal;
    },
    showTextDocument: async (uri) => {
      const tab = { input: new TabInputText(uri) };
      state.tabs.push(tab);
      state.activeTab = tab;
    },
    showInformationMessage: (msg) => state.infoMessages.push(msg),
    showWarningMessage: (msg) => {
      state.warningMessages.push(msg);
      const choice = state.nextWarningChoice;
      state.nextWarningChoice = undefined;

      return choice;
    },
    showInputBox: async () => undefined,
    onDidChangeActiveTextEditor: () => ({ dispose: () => {} }),
    tabGroups: {
      get activeTabGroup() {
        return { activeTab: state.activeTab };
      },
      get all() {
        return [{ tabs: state.tabs }];
      },
      close: async (tab) => {
        state.tabs = state.tabs.filter((t) => t !== tab);
        if (state.activeTab === tab) state.activeTab = state.tabs[state.tabs.length - 1] || null;
      },
      onDidChangeTabs: () => ({ dispose: () => {} }),
    },
  },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "vscode") return vscodeStub;
  return origLoad.call(this, request, parent, isMain);
};
const ext = require("../vscode-ext/extension.js");
Module._load = origLoad;

function sendRawChunked(targetSock, parts, delayMs = 20) {
  return new Promise((resolve, reject) => {
    const client = net.createConnection({ path: targetSock });
    let resp = "";
    client.setEncoding("utf8");
    client.on("data", (d) => (resp += d));
    client.on("end", () => resolve(resp));
    client.on("error", reject);
    client.on("connect", () => {
      let i = 0;
      const sendNext = () => {
        if (i >= parts.length) return;
        client.write(parts[i++]);
        if (i < parts.length) setTimeout(sendNext, delayMs);
      };
      sendNext();
    });
  });
}

const waitTick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

after(() => {
  ext.deactivate();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("vscode-ext socket & command suite", () => {
  it("handles split-chunk IPC messages, per-session closeAllDiffs, PID-matched acceptDiff, and safe deactivate", async () => {
    const subscriptions = [];
    ext.activate({ subscriptions });
    await waitTick(30);

    // 1. Split-chunk openDiff opens virtual gemini-diff URIs without exposing /tmp paths
    const leftA = path.join(tmpRoot, "a.left.js");
    const rightA = path.join(tmpRoot, "a.right.js");
    fs.writeFileSync(leftA, "origA\n");
    fs.writeFileSync(rightA, "newA\n");
    const msgA = JSON.stringify({
      action: "openDiff",
      callId: "c-a",
      cid: "sess-A",
      leftFile: leftA,
      rightFile: rightA,
      displayPath: "src/a.js",
      title: "src/a.js (Proposed Edit)",
      ancestorPids: [2222],
    }) + "\n";
    const mid = Math.floor(msgA.length / 2);
    const resp = await sendRawChunked(sockPath, [msgA.slice(0, mid), msgA.slice(mid)]);
    assert.equal(resp, "ok\n");
    await waitTick(20);
    assert.equal(state.tabs.length, 1);
    assert.equal(state.tabs[0].label, "src/a.js (Proposed Edit)");
    assert.equal(state.tabs[0].input.original.scheme, "gemini-diff");
    assert.equal(state.tabs[0].input.original.path, "/src/a.js");
    assert.equal(state.tabs[0].input.modified.scheme, "gemini-diff");
    assert.equal(state.tabs[0].input.modified.path, "/src/a.js");
    assert.equal(state.contexts.get("geminiIde.isDiffTab"), true);

    // Virtual FileSystemProvider keeps left Readonly, fires change events on openDiff, and handles missing backing files
    const fsProvider = state.fsProviders.get("gemini-diff");
    assert.ok(fsProvider);
    const fsEvents = [];
    fsProvider.onDidChangeFile((ev) => fsEvents.push(...ev));
    assert.equal(fsProvider.stat(state.tabs[0].input.original).permissions, vscodeStub.FilePermission.Readonly);
    assert.equal(fsProvider.stat(state.tabs[0].input.modified).permissions, undefined);
    assert.equal(fsProvider.readFile(state.tabs[0].input.original).toString("utf8"), "origA\n");
    assert.throws(() => fsProvider.writeFile(state.tabs[0].input.original, Buffer.from("hack")), { code: "NoPermissions" });
    fsProvider.writeFile(state.tabs[0].input.modified, Buffer.from("editedA\n"));
    assert.equal(fs.readFileSync(rightA, "utf8"), "editedA\n");
    assert.ok(fsEvents.some((e) => e.uri.toString() === state.tabs[0].input.modified.toString()));

    fsEvents.length = 0;
    await sendRawChunked(sockPath, [
      JSON.stringify({
        action: "openDiff",
        callId: "c-missing",
        cid: "sess-A",
        leftFile: leftA,
        rightFile: path.join(tmpRoot, "missing-dir", "right.js"),
        displayPath: "src/a.js",
        title: "src/a.js (Proposed Edit)",
        ancestorPids: [2222],
      }) + "\n",
    ]);
    await waitTick(20);
    assert.equal(fsEvents.length, 2);
    assert.throws(() => fsProvider.writeFile(state.activeTab.input.modified, Buffer.from("x")), { code: "FileNotFound" });
    await sendRawChunked(sockPath, [JSON.stringify({ action: "closeDiff", callId: "c-missing" }) + "\n"]);
    await waitTick(20);

    // 2. Open second diff for sess-B, then closeAllDiffs scoped to sess-A only
    const leftB = path.join(tmpRoot, "b.left.js");
    const rightB = path.join(tmpRoot, "b.right.js");
    await sendRawChunked(sockPath, [
      JSON.stringify({
        action: "openDiff",
        callId: "c-b",
        cid: "sess-B",
        leftFile: leftB,
        rightFile: rightB,
        displayPath: "src/b.js",
        title: "src/b.js (Proposed Edit)",
        ancestorPids: [3333],
      }) + "\n",
    ]);
    await waitTick(20);
    assert.equal(state.tabs.length, 2);

    await sendRawChunked(sockPath, [JSON.stringify({ action: "closeAllDiffs", cid: "sess-A" }) + "\n"]);
    await waitTick(20);
    assert.equal(state.tabs.length, 1);
    assert.equal(state.tabs[0].input.modified.path, "/src/b.js");

    // 3. acceptDiff auto-saves dirty gemini-diff right document, sends "1" to PID-matched terminal, and closes tab
    let saved = false;
    fs.writeFileSync(rightB, "before\n");
    state.textDocuments.push({
      uri: state.tabs[0].input.modified,
      isDirty: true,
      getText: () => "after\n",
      save: async () => {
        saved = true;
        fs.writeFileSync(rightB, "after\n");
        return true;
      },
    });
    const sentTerm1 = [];
    const sentTerm2 = [];
    state.terminals.push(
      { processId: Promise.resolve(1111), sendText: (t) => sentTerm1.push(t) },
      { processId: Promise.resolve(3333), sendText: (t) => sentTerm2.push(t) }
    );
    state.activeTerminal = state.terminals[0];

    await state.commands.get("geminiIde.acceptDiff")();
    assert.equal(saved, true);
    assert.deepEqual(sentTerm1, []);
    assert.deepEqual(sentTerm2, ["1"]);
    assert.equal(state.tabs.length, 0);

    // 4. sendPlanAdjustment guards no-edits, flushes unsaved edits when doc.save() fails, and sends [Adjust Plan]
    const planFile = path.join(tmpRoot, "test_plan.md");
    const modeDir = path.join(tmpRoot, "modes");
    fs.mkdirSync(modeDir, { recursive: true });
    fs.writeFileSync(planFile, "# Plan\n- step 1\n", "utf8");
    await sendRawChunked(sockPath, [
      JSON.stringify({
        action: "openPlan",
        cid: "cid-plan",
        filePath: planFile,
        modeDir,
        baselineContent: "# Plan\n- step 1\n",
        ancestorPids: [3333],
      }) + "\n",
    ]);
    await waitTick(20);
    assert.equal(state.contexts.get("geminiIde.isPlanTab"), true);

    // No edits -> shows info message and keeps tab open without sending anything
    sentTerm2.length = 0;
    await state.commands.get("geminiIde.sendPlanAdjustment")();
    assert.equal(state.infoMessages.length, 1);
    assert.deepEqual(sentTerm2, []);
    assert.equal(state.tabs.length, 1);

    // Dirty buffer where doc.save() returns false -> fallback writes disk, records plan-adjustment, sends [Adjust Plan]
    const planDoc = {
      uri: { fsPath: planFile },
      isDirty: true,
      getText: () => "# Plan\n- step 1 edited\n",
      save: async () => false,
    };
    state.textDocuments.push(planDoc);
    await state.commands.get("geminiIde.sendPlanAdjustment")();
    assert.equal(fs.readFileSync(planFile, "utf8"), "# Plan\n- step 1 edited\n");
    assert.equal(planDoc.isDirty, false);
    const adj = JSON.parse(fs.readFileSync(path.join(modeDir, "plan-adjustment-cid-plan.json"), "utf8"));
    assert.equal(adj.oldContent, "# Plan\n- step 1\n");
    assert.equal(adj.newContent, "# Plan\n- step 1 edited\n");
    assert.deepEqual(sentTerm2, ["[Adjust Plan] test_plan.md\r"]);
    assert.equal(state.tabs.length, 0);

    // 5. Inline plan comments alone trigger Send Adjustment and suppress Comments panel popup
    assert.equal(state.commentsConfig.openView, "never");
    const commentPlan = path.join(tmpRoot, "comment_plan.md");
    fs.writeFileSync(commentPlan, "# Title\n- Step 1: check\n", "utf8");
    await sendRawChunked(sockPath, [
      JSON.stringify({
        action: "openPlan",
        cid: "cid-cmt",
        filePath: commentPlan,
        modeDir,
        baselineContent: "# Title\n- Step 1: check\n",
        ancestorPids: [3333],
      }) + "\n",
    ]);
    await waitTick(20);
    const ctrl = state.controllers[0];
    const thread = ctrl.createCommentThread({ fsPath: commentPlan }, new Range(1, 0, 1, 0), []);
    state.commands.get("geminiIde.replyPlanComment")({ thread, text: "Can u see me bro?" });

    sentTerm2.length = 0;
    await state.commands.get("geminiIde.sendPlanAdjustment")();
    const cmtAdj = JSON.parse(fs.readFileSync(path.join(modeDir, "plan-adjustment-cid-cmt.json"), "utf8"));
    assert.equal(cmtAdj.comments.length, 1);
    assert.deepEqual(cmtAdj.comments[0], {
      startLine: 2,
      endLine: 2,
      lineText: "- Step 1: check",
      text: "Can u see me bro?",
    });
    assert.deepEqual(sentTerm2, ["[Adjust Plan] comment_plan.md\r"]);
    assert.equal(thread.disposed, true);

    // 6. rejectDiff on a dirty rightFile clears dirty state before closing
    const dirtyLeft = path.join(tmpRoot, "dirty.left.js");
    const dirtyRight = path.join(tmpRoot, "dirty.right.js");
    fs.writeFileSync(dirtyRight, "disk\n");
    await sendRawChunked(sockPath, [
      JSON.stringify({
        action: "openDiff",
        callId: "c-dirty",
        cid: "sess-dirty",
        leftFile: dirtyLeft,
        rightFile: dirtyRight,
        displayPath: "src/dirty.js",
        title: "src/dirty.js (Proposed Edit)",
        ancestorPids: [3333],
      }) + "\n",
    ]);
    await waitTick(20);
    const dirtyDiffDoc = {
      uri: state.tabs[0].input.modified,
      isDirty: true,
      getText: () => "unsaved tweak\n",
      save: async () => {
        dirtyDiffDoc.isDirty = false;
        fs.writeFileSync(dirtyRight, "unsaved tweak\n");
        return true;
      },
    };
    state.textDocuments.push(dirtyDiffDoc);
    sentTerm2.length = 0;
    await state.commands.get("geminiIde.rejectDiff")();
    assert.equal(dirtyDiffDoc.isDirty, false);
    assert.deepEqual(sentTerm2, ["2"]);
    assert.equal(state.tabs.length, 0);

    // 7. Re-sending openPlan disposes stale comment threads from earlier plan version
    const revisedPlan = path.join(tmpRoot, "revised_plan.md");
    fs.writeFileSync(revisedPlan, "# Plan v1\n- step 1\n", "utf8");
    await sendRawChunked(sockPath, [
      JSON.stringify({
        action: "openPlan",
        cid: "cid-rev",
        filePath: revisedPlan,
        modeDir,
        baselineContent: "# Plan v1\n- step 1\n",
        ancestorPids: [3333],
      }) + "\n",
    ]);
    await waitTick(20);
    const oldThread = ctrl.createCommentThread({ fsPath: revisedPlan }, new Range(0, 0, 0, 0), []);
    state.commands.get("geminiIde.replyPlanComment")({ thread: oldThread, text: "Old v1 comment" });
    fs.writeFileSync(revisedPlan, "# Plan v2\n- step 1 updated\n", "utf8");
    await sendRawChunked(sockPath, [
      JSON.stringify({
        action: "openPlan",
        cid: "cid-rev",
        filePath: revisedPlan,
        modeDir,
        baselineContent: "# Plan v2\n- step 1 updated\n",
        ancestorPids: [3333],
      }) + "\n",
    ]);
    await waitTick(20);
    assert.equal(oldThread.disposed, true);

    // 8. approvePlanAuto on clean plan writes fast-path mode and sends [Approved]
    sentTerm2.length = 0;
    await state.commands.get("geminiIde.approvePlanAuto")();
    const approvedExec = JSON.parse(fs.readFileSync(path.join(modeDir, "plan-exec-cid-rev.json"), "utf8"));
    assert.equal(approvedExec.planExecMode, "auto");
    assert.equal(approvedExec.approvedFromVscode, true);
    assert.deepEqual(sentTerm2, ["[Approved] revised_plan.md\r"]);
    assert.equal(state.tabs.length, 0);

    // 9. approvePlanReview on commented plan routes "Send Adjustment" cleanly
    const adjApprovePlan = path.join(tmpRoot, "adj_approve.md");
    fs.writeFileSync(adjApprovePlan, "# Plan A\n- step 1\n", "utf8");
    await sendRawChunked(sockPath, [
      JSON.stringify({
        action: "openPlan",
        cid: "cid-adj-app",
        filePath: adjApprovePlan,
        modeDir,
        baselineContent: "# Plan A\n- step 1\n",
        ancestorPids: [3333],
      }) + "\n",
    ]);
    await waitTick(20);
    const adjThread = ctrl.createCommentThread({ fsPath: adjApprovePlan }, new Range(1, 0, 1, 0), []);
    state.commands.get("geminiIde.replyPlanComment")({ thread: adjThread, text: "Adjust first" });
    state.nextWarningChoice = "Send Adjustment";
    sentTerm2.length = 0;
    await state.commands.get("geminiIde.approvePlanReview")();
    const routedAdj = JSON.parse(fs.readFileSync(path.join(modeDir, "plan-adjustment-cid-adj-app.json"), "utf8"));
    assert.equal(routedAdj.comments[0].text, "Adjust first");
    assert.deepEqual(sentTerm2, ["[Adjust Plan] adj_approve.md\r"]);

    // 10. approvePlanReview with "Discard & Approve" restores baseline on disk and approves
    const discardPlan = path.join(tmpRoot, "discard_plan.md");
    fs.writeFileSync(discardPlan, "# Baseline\n- keep me\n", "utf8");
    await sendRawChunked(sockPath, [
      JSON.stringify({
        action: "openPlan",
        cid: "cid-discard",
        filePath: discardPlan,
        modeDir,
        baselineContent: "# Baseline\n- keep me\n",
        ancestorPids: [3333],
      }) + "\n",
    ]);
    await waitTick(20);
    const dirtyPlanDoc = {
      uri: { fsPath: discardPlan },
      isDirty: true,
      getText: () => "# Modified\n- throw away\n",
    };
    state.textDocuments.push(dirtyPlanDoc);
    fs.writeFileSync(discardPlan, "# Modified\n- throw away\n", "utf8");
    state.nextWarningChoice = "Discard & Approve";
    sentTerm2.length = 0;
    await state.commands.get("geminiIde.approvePlanReview")();
    assert.equal(fs.readFileSync(discardPlan, "utf8"), "# Baseline\n- keep me\n");
    assert.equal(dirtyPlanDoc.isDirty, false);
    const discardExec = JSON.parse(fs.readFileSync(path.join(modeDir, "plan-exec-cid-discard.json"), "utf8"));
    assert.equal(discardExec.planExecMode, "default");
    assert.equal(discardExec.approvedFromVscode, true);
    assert.deepEqual(sentTerm2, ["[Approved] discard_plan.md\r"]);

    // 11. Multi-window socket ownership: deactivate does not unlink a socket replaced by another window
    const otherSock = path.join(tmpRoot, "other.sock");
    fs.writeFileSync(otherSock, "other-window-socket");
    fs.renameSync(otherSock, sockPath);
    ext.deactivate();
    assert.equal(fs.existsSync(sockPath), true);
  });
});
