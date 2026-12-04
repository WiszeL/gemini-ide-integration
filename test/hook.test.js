"use strict";

const { describe, it, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const net = require("node:net");
const { spawn, spawnSync } = require("node:child_process");

const ROOT = path.resolve(__dirname, "..");
const HOOK_SH = path.join(ROOT, "scripts", "vscode-diff-hook.sh");
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agy-ide-test-"));

const cliDir = path.join(tmpRoot, "cli");
const cacheDir = path.join(tmpRoot, "session-modes");
const pendingDir = path.join(tmpRoot, "pending");
const workDir = path.join(tmpRoot, "workspace");
const artifactDir = path.join(tmpRoot, "artifacts");
fs.mkdirSync(cliDir, { recursive: true });
fs.mkdirSync(cacheDir, { recursive: true });
fs.mkdirSync(pendingDir, { recursive: true });
fs.mkdirSync(workDir, { recursive: true });
fs.mkdirSync(artifactDir, { recursive: true });

after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

function runHook(payload, extraEnv = {}) {
  const res = spawnSync("sh", [HOOK_SH], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: {
      ...process.env,
      AGY_VSCODE_DIFF_FORCE_CLI: "1",
      AGY_VSCODE_DIFF_CLI_DIR: cliDir,
      AGY_VSCODE_DIFF_CACHE_DIR: cacheDir,
      AGY_VSCODE_DIFF_PENDING_DIR: pendingDir,
      AGY_VSCODE_DIFF_EXT_SOCK: path.join(tmpRoot, "no-ext.sock"),
      AGY_VSCODE_DIFF_TEST_MODE: "default",
      ...extraEnv,
    },
  });
  assert.equal(res.status, 0, `Hook exited with ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout.trim());
}

function runHookAsync(payload, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn("sh", [HOOK_SH], {
      env: {
        ...process.env,
        AGY_VSCODE_DIFF_FORCE_CLI: "1",
        AGY_VSCODE_DIFF_CLI_DIR: cliDir,
        AGY_VSCODE_DIFF_CACHE_DIR: cacheDir,
        AGY_VSCODE_DIFF_PENDING_DIR: pendingDir,
        AGY_VSCODE_DIFF_EXT_SOCK: path.join(tmpRoot, "no-ext.sock"),
        AGY_VSCODE_DIFF_TEST_MODE: "default",
        ...extraEnv,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", reject);
    child.on("close", (code) => {
      assert.equal(code, 0, `Hook exited with ${code}: ${stderr}`);
      resolve(JSON.parse(stdout.trim()));
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

describe("gemini-ide-integration hook suite", () => {
  it("handles edit_file single target, multi-hunk Edits, and missing target bailout", () => {
    const file = path.join(workDir, "sample.txt");
    fs.writeFileSync(file, "alpha\nbeta\ngamma\n", "utf8");

    // -- Single target --
    const singleOut = runHook({
      hookEventName: "PreToolUse",
      cwd: workDir,
      toolCall: { id: "call-single", name: "edit_file", args: { Path: file, Target: "beta", Replacement: "BETA" } },
    });
    assert.equal(singleOut.decision, "force_ask");
    assert.match(singleOut.reason, /extension is not connected/i);
    const singleMeta = JSON.parse(fs.readFileSync(path.join(pendingDir, "call-single", "meta.json"), "utf8"));
    assert.equal(singleMeta.proposedContent, "alpha\nBETA\ngamma\n");

    // -- Multi-hunk Edits array --
    const multiOut = runHook({
      hookEventName: "PreToolUse",
      cwd: workDir,
      toolCall: {
        id: "call-multi",
        name: "edit_file",
        args: {
          Path: file,
          Edits: [
            { Target: "alpha", Replacement: "ALPHA" },
            { Target: "gamma", Replacement: "GAMMA" },
          ],
        },
      },
    });
    assert.equal(multiOut.decision, "force_ask");
    const multiMeta = JSON.parse(fs.readFileSync(path.join(pendingDir, "call-multi", "meta.json"), "utf8"));
    assert.equal(multiMeta.proposedContent, "ALPHA\nbeta\nGAMMA\n");

    // -- Missing target bails out safely --
    const missOut = runHook({
      hookEventName: "PreToolUse",
      cwd: workDir,
      toolCall: {
        id: "call-miss",
        name: "edit_file",
        args: { Path: file, Edits: [{ Target: "alpha", Replacement: "A" }, { Target: "nope", Replacement: "N" }] },
      },
    });
    assert.deepEqual(missOut, { decision: "allow" });

    // Chained replacements match against original content instead of earlier replacements
    const chainFile = path.join(workDir, "chain.txt");
    fs.writeFileSync(chainFile, "foo\nbar\n", "utf8");
    const chainOut = runHook({
      hookEventName: "PreToolUse",
      cwd: workDir,
      toolCall: {
        id: "call-chain",
        name: "edit_file",
        args: {
          Path: chainFile,
          Edits: [
            { Target: "foo", Replacement: "bar" },
            { Target: "bar", Replacement: "baz" },
          ],
        },
      },
    });
    assert.equal(chainOut.decision, "force_ask");
    const chainMeta = JSON.parse(fs.readFileSync(path.join(pendingDir, "call-chain", "meta.json"), "utf8"));
    assert.equal(chainMeta.proposedContent, "bar\nbaz\n");

    // Overlapping hunks bail out safely
    const overlapFile = path.join(workDir, "overlap.txt");
    fs.writeFileSync(overlapFile, "abc\n", "utf8");
    const overlapOut = runHook({
      hookEventName: "PreToolUse",
      cwd: workDir,
      toolCall: {
        id: "call-overlap",
        name: "edit_file",
        args: {
          Path: overlapFile,
          Edits: [
            { Target: "ab", Replacement: "X" },
            { Target: "bc", Replacement: "Y" },
          ],
        },
      },
    });
    assert.deepEqual(overlapOut, { decision: "allow" });
  });

  it("handles write_file new, Overwrite, Append, and existing-without-overwrite", () => {
    const newFile = path.join(workDir, "new-file.txt");
    const outNew = runHook({
      hookEventName: "PreToolUse",
      cwd: workDir,
      toolCall: { id: "w-new", name: "write_file", args: { Path: newFile, Content: "hello\n" } },
    });
    assert.equal(outNew.decision, "force_ask");
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(pendingDir, "w-new", "meta.json"), "utf8")).proposedContent,
      "hello\n"
    );

    const existing = path.join(workDir, "existing.txt");
    fs.writeFileSync(existing, "line1\n", "utf8");

    assert.deepEqual(
      runHook({
        hookEventName: "PreToolUse",
        cwd: workDir,
        toolCall: { id: "w-no-ow", name: "write_file", args: { Path: existing, Content: "x" } },
      }),
      { decision: "allow" }
    );

    assert.equal(
      runHook({
        hookEventName: "PreToolUse",
        cwd: workDir,
        toolCall: { id: "w-ow", name: "write_file", args: { Path: existing, Content: "replaced\n", Overwrite: true } },
      }).decision,
      "force_ask"
    );
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(pendingDir, "w-ow", "meta.json"), "utf8")).proposedContent,
      "replaced\n"
    );

    assert.equal(
      runHook({
        hookEventName: "PreToolUse",
        cwd: workDir,
        toolCall: { id: "w-app", name: "write_file", args: { Path: existing, Content: "line2\n", Append: true } },
      }).decision,
      "force_ask"
    );
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(pendingDir, "w-app", "meta.json"), "utf8")).proposedContent,
      "line1\nline2\n"
    );
  });

  it("reuses toolCall.id without EACCES on read-only leftFile", () => {
    const file = path.join(workDir, "retry.txt");
    fs.writeFileSync(file, "v1\n", "utf8");

    const payload = {
      hookEventName: "PreToolUse",
      cwd: workDir,
      toolCall: { id: "reused-id", name: "edit_file", args: { Path: file, Target: "v1", Replacement: "v2" } },
    };
    assert.equal(runHook(payload).decision, "force_ask");

    fs.writeFileSync(file, "v1-updated\n", "utf8");
    const second = runHook({
      ...payload,
      toolCall: { id: "reused-id", name: "edit_file", args: { Path: file, Target: "v1-updated", Replacement: "v3" } },
    });
    assert.equal(second.decision, "force_ask");
    assert.equal(fs.readFileSync(path.join(pendingDir, "reused-id", "current", "retry.txt"), "utf8"), "v1-updated\n");
  });

  it("syncs user modifications from proposedFile back to disk on PostToolUse", () => {
    const file = path.join(workDir, "twoway.txt");
    fs.writeFileSync(file, "before\n", "utf8");

    runHook({
      hookEventName: "PreToolUse",
      cwd: workDir,
      toolCall: { id: "call-2way", name: "edit_file", args: { Path: file, Target: "before", Replacement: "agent" } },
    });

    // -- Simulate agent write then user tweak in VS Code right pane --
    fs.writeFileSync(file, "agent\n", "utf8");
    const proposedPath = path.join(pendingDir, "call-2way", "proposed", "twoway.txt");
    fs.writeFileSync(proposedPath, "user-tweaked\n", "utf8");

    const postOut = runHook({
      hookEventName: "PostToolUse",
      cwd: workDir,
      toolCall: { id: "call-2way", name: "edit_file", args: { Path: file } },
    });
    assert.match(postOut.overwriteResult, /including user modifications/);
    assert.equal(fs.readFileSync(file, "utf8"), "user-tweaked\n");
  });

  it("handles full plan lifecycle: baseline, adjustment diff, picker, tail-scan sync, and Stop cleanup", () => {
    const cid = "cid-plan-life";
    const planFile = path.join(artifactDir, "implementation_plan.md");
    const transcriptFile = path.join(tmpRoot, "transcript.jsonl");
    fs.writeFileSync(planFile, "# Plan\n- step 1\n", "utf8");

    // -- 1. PostToolUse auto-opens plan and writes baseline --
    const postPlan = runHook({
      hookEventName: "PostToolUse",
      conversationId: cid,
      artifactDirectoryPath: artifactDir,
      toolCall: {
        id: "plan-write",
        name: "write_file",
        args: { Path: planFile, ArtifactMetadata: { RequestFeedback: true } },
      },
    });
    assert.deepEqual(postPlan, {});
    assert.ok(fs.existsSync(path.join(cacheDir, `plan-baseline-${cid}.json`)));

    // -- 2. User edits plan in VS Code before approving -> PreInvocation injects adjustment --
    fs.writeFileSync(planFile, "# Plan\n- step 1 edited by user\n", "utf8");
    const oldLines = Array.from({ length: 50 }, (_, idx) => JSON.stringify({ type: "GENERIC", content: `old-${idx}` }));
    fs.writeFileSync(
      transcriptFile,
      [...oldLines, JSON.stringify({ type: "USER_INPUT", step_index: 51, content: "[Approved] implementation_plan.md" })].join("\n") + "\n",
      "utf8"
    );

    const adjOut = runHook({ hookEventName: "PreInvocation", conversationId: cid, transcriptPath: transcriptFile });
    assert.match(adjOut.injectSteps[0].systemMessage.systemMessage, /USER PLAN ADJUSTMENT/);
    assert.match(adjOut.injectSteps[0].systemMessage.systemMessage, /\+ L2: - step 1 edited by user/);

    // -- 3. Second approval without edits -> PreInvocation injects ask_question picker --
    fs.appendFileSync(
      transcriptFile,
      JSON.stringify({ type: "USER_INPUT", step_index: 52, content: "[Approved] implementation_plan.md" }) + "\n"
    );
    const pickOut = runHook({ hookEventName: "PreInvocation", conversationId: cid, transcriptPath: transcriptFile });
    assert.match(pickOut.injectSteps[0].systemMessage.systemMessage, /How should this approved plan be executed\?/);

    // -- 4. PostInvocation detects ask_question answer from tail-scanned transcript --
    fs.appendFileSync(
      transcriptFile,
      [
        JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "ask_question" }] }),
        JSON.stringify({ type: "GENERIC", content: "A1: Approve & Auto-Accept — apply all edits automatically" }),
      ].join("\n") + "\n"
    );
    runHook({ hookEventName: "PostInvocation", conversationId: cid, transcriptPath: transcriptFile });
    const planExec = JSON.parse(fs.readFileSync(path.join(cacheDir, `plan-exec-${cid}.json`), "utf8"));
    assert.equal(planExec.planExecMode, "auto");

    // -- 5. Stop clears plan-exec override --
    assert.deepEqual(
      runHook({ hookEventName: "Stop", conversationId: cid, fullyIdle: true }),
      { decision: "allow" }
    );
    assert.equal(fs.existsSync(path.join(cacheDir, `plan-exec-${cid}.json`)), false);
  });

  it("respects mode precedence: plan-exec > payload > conv > cwd > settings > auto", () => {
    const targetFile = path.join(workDir, "mode-check.txt");
    fs.writeFileSync(targetFile, "hello\n", "utf8");
    const cid = "cid-mode";
    const cwdHash = crypto.createHash("sha256").update(path.resolve(workDir)).digest("hex").slice(0, 16);

    const runWithoutTestMode = (extraPayload = {}) => {
      const env = {
        ...process.env,
        AGY_VSCODE_DIFF_FORCE_CLI: "1",
        AGY_VSCODE_DIFF_CLI_DIR: cliDir,
        AGY_VSCODE_DIFF_CACHE_DIR: cacheDir,
        AGY_VSCODE_DIFF_PENDING_DIR: pendingDir,
        AGY_VSCODE_DIFF_EXT_SOCK: path.join(tmpRoot, "no-ext.sock"),
      };
      delete env.AGY_VSCODE_DIFF_TEST_MODE;
      const res = spawnSync("sh", [HOOK_SH], {
        input: JSON.stringify({
          hookEventName: "PreToolUse",
          conversationId: cid,
          cwd: workDir,
          toolCall: { id: "mode-call", name: "edit_file", args: { Path: targetFile, Target: "hello", Replacement: "hi" } },
          ...extraPayload,
        }),
        encoding: "utf8",
        env,
      });
      assert.equal(res.status, 0, `Hook exited with ${res.status}: ${res.stderr}`);
      return JSON.parse(res.stdout.trim());
    };

    // Default fallback ("auto") -> allow
    assert.equal(runWithoutTestMode().decision, "allow");

    // settings.json = default -> force_ask
    fs.writeFileSync(path.join(cliDir, "settings.json"), JSON.stringify({ agentMode: "default" }));
    assert.equal(runWithoutTestMode().decision, "force_ask");

    // cwd-<hash> = auto overrides settings.json -> allow
    fs.writeFileSync(path.join(cacheDir, `cwd-${cwdHash}.json`), JSON.stringify({ mode: "auto" }));
    assert.equal(runWithoutTestMode().decision, "allow");

    // conv-<cid> = plan overrides cwd -> force_ask
    fs.writeFileSync(path.join(cacheDir, `conv-${cid}.json`), JSON.stringify({ mode: "plan" }));
    assert.equal(runWithoutTestMode().decision, "force_ask");

    // payload cycleMode = auto overrides conv -> allow
    assert.equal(runWithoutTestMode({ cycleMode: "auto" }).decision, "allow");

    // plan-exec-<cid> = default overrides payload cycleMode -> force_ask
    const tp = path.join(tmpRoot, "mode-transcript.jsonl");
    fs.writeFileSync(
      tp,
      [
        JSON.stringify({ type: "USER_INPUT", step_index: 1, content: "[Approved] implementation_plan.md" }),
        JSON.stringify({ type: "PLANNER_RESPONSE", tool_calls: [{ name: "ask_question" }] }),
        JSON.stringify({ type: "GENERIC", content: "Approve & Review" }),
      ].join("\n") + "\n"
    );
    assert.equal(runWithoutTestMode({ cycleMode: "auto", transcriptPath: tp }).decision, "force_ask");
  });

  it("bypasses non-CLI IDE surfaces", () => {
    const file = path.join(workDir, "ide.txt");
    fs.writeFileSync(file, "x\n", "utf8");

    const pre = runHook(
      {
        hookEventName: "PreToolUse",
        transcriptPath: "/home/user/.gemini/antigravity/transcript.jsonl",
        toolCall: { id: "ide-call", name: "edit_file", args: { Path: file, Target: "x", Replacement: "y" } },
      },
      { AGY_VSCODE_DIFF_FORCE_CLI: "0", ANTIGRAVITY_APP_DATA_DIR: "/home/user/.gemini/antigravity-ide" }
    );
    assert.deepEqual(pre, { decision: "allow" });

    const preInv = runHook(
      { hookEventName: "PreInvocation", conversationId: "cid-ide" },
      { AGY_VSCODE_DIFF_FORCE_CLI: "0", ANTIGRAVITY_APP_DATA_DIR: "/home/user/.gemini/antigravity-ide" }
    );
    assert.deepEqual(preInv, {});
  });

  it("integrates with extension socket for pretty titles, closeDiff, closeAllDiffs, and fast-path approval", async () => {
    const sockPath = path.join(tmpRoot, "mock-ext.sock");
    const received = [];
    const server = net.createServer((conn) => {
      let buf = "";
      conn.setEncoding("utf8");
      conn.on("data", (chunk) => {
        buf += chunk;
        const lines = buf.split("\n");
        buf = lines.pop();
        for (const line of lines) {
          if (line.trim()) received.push(JSON.parse(line));
        }
        conn.end("ok\n");
      });
    });
    await new Promise((resolve) => server.listen(sockPath, resolve));

    try {
      const subDir = path.join(workDir, "subdir");
      fs.mkdirSync(subDir, { recursive: true });
      const targetFile = path.join(subDir, "feature.js");
      fs.writeFileSync(targetFile, "const a = 1;\n", "utf8");

      const cid = "cid-ext-fast";
      // 1. PreToolUse sends openDiff with pretty relative title, cid, and ancestorPids
      const preOut = await runHookAsync(
        {
          hookEventName: "PreToolUse",
          conversationId: cid,
          cwd: workDir,
          toolCall: { id: "ext-call-1", name: "edit_file", args: { Path: targetFile, Target: "1", Replacement: "2" } },
        },
        { AGY_VSCODE_DIFF_EXT_SOCK: sockPath }
      );
      assert.equal(preOut.decision, "force_ask");
      assert.match(preOut.reason, /Diff opened in VS Code/i);
      const openMsg = received.find((m) => m.action === "openDiff");
      assert.ok(openMsg);
      assert.equal(openMsg.cid, cid);
      assert.equal(openMsg.displayPath, "subdir/feature.js");
      assert.equal(openMsg.title, "subdir/feature.js (Proposed Edit)");
      assert.ok(Array.isArray(openMsg.ancestorPids) && openMsg.ancestorPids.length > 0);

      // 2. PostToolUse syncs user tweak, deletes callDir, and sends closeDiff
      fs.writeFileSync(targetFile, "const a = 2;\n", "utf8");
      fs.writeFileSync(path.join(pendingDir, "ext-call-1", "proposed", "feature.js"), "const a = 3;\n", "utf8");
      const postOut = await runHookAsync(
        { hookEventName: "PostToolUse", cwd: workDir, toolCall: { id: "ext-call-1", name: "edit_file", args: { Path: targetFile } } },
        { AGY_VSCODE_DIFF_EXT_SOCK: sockPath }
      );
      assert.match(postOut.overwriteResult, /including user modifications/);
      assert.equal(fs.existsSync(path.join(pendingDir, "ext-call-1")), false);
      assert.ok(received.some((m) => m.action === "closeDiff" && m.callId === "ext-call-1"));

      // 3. PreInvocation honors approvedFromVscode fast-path, removes plan-baseline, and sends closeAllDiffs
      const tp = path.join(tmpRoot, "ext-transcript.jsonl");
      const baselineFile = path.join(artifactDir, "fast_plan.md");
      fs.writeFileSync(baselineFile, "# Fast Plan\n", "utf8");
      const baselinePath = path.join(cacheDir, `plan-baseline-${cid}.json`);
      fs.writeFileSync(baselinePath, JSON.stringify({ filePath: baselineFile, content: "# Fast Plan\n" }));
      fs.writeFileSync(tp, JSON.stringify({ type: "USER_INPUT", step_index: 1, content: "[Approved] implementation_plan.md" }) + "\n");
      fs.writeFileSync(
        path.join(cacheDir, `plan-exec-${cid}.json`),
        JSON.stringify({ planExecMode: "default", approvedFromVscode: true, updatedAt: Date.now() })
      );
      const fastOut = await runHookAsync(
        { hookEventName: "PreInvocation", conversationId: cid, transcriptPath: tp },
        { AGY_VSCODE_DIFF_EXT_SOCK: sockPath }
      );
      assert.deepEqual(fastOut, {});
      assert.equal(fs.existsSync(baselinePath), false);
      assert.ok(received.some((m) => m.action === "closeAllDiffs" && m.cid === cid));

      // 4. PreInvocation handles [Adjust Plan] with plan-adjustment-<cid>.json and never injects ask_question
      const adjPlanPath = path.join(artifactDir, "adjust_plan.md");
      fs.writeFileSync(adjPlanPath, "# Plan\n- step 1 revised\n", "utf8");
      fs.writeFileSync(
        tp,
        JSON.stringify({ type: "USER_INPUT", step_index: 2, content: "/plan [Adjust Plan] adjust_plan.md" }) + "\n"
      );
      const adjPath = path.join(cacheDir, `plan-adjustment-${cid}.json`);
      fs.writeFileSync(
        adjPath,
        JSON.stringify({
          filePath: adjPlanPath,
          oldContent: "# Plan\n- step 1\n",
          newContent: "# Plan\n- step 1 revised\n",
          updatedAt: Date.now(),
        })
      );
      const adjOut = await runHookAsync(
        { hookEventName: "PreInvocation", conversationId: cid, transcriptPath: tp },
        { AGY_VSCODE_DIFF_EXT_SOCK: sockPath }
      );
      assert.match(adjOut.injectSteps[0].systemMessage.systemMessage, /USER PLAN ADJUSTMENT/);
      assert.match(adjOut.injectSteps[0].systemMessage.systemMessage, /\+ L2: - step 1 revised/);
      assert.doesNotMatch(adjOut.injectSteps[0].systemMessage.systemMessage, /How should this approved plan be executed\?/);
      assert.equal(fs.existsSync(adjPath), false);

      // 5. PreInvocation handles [Adjust Plan] with inline comments only (no file text diff)
      fs.writeFileSync(
        adjPath,
        JSON.stringify({
          filePath: adjPlanPath,
          oldContent: "# Plan\n- step 1 revised\n",
          newContent: "# Plan\n- step 1 revised\n",
          comments: [{ startLine: 2, endLine: 2, lineText: "- step 1 revised", text: "Can u see me bro?" }],
          updatedAt: Date.now(),
        })
      );
      const cmtOut = await runHookAsync(
        { hookEventName: "PreInvocation", conversationId: cid, transcriptPath: tp },
        { AGY_VSCODE_DIFF_EXT_SOCK: sockPath }
      );
      assert.match(cmtOut.injectSteps[0].systemMessage.systemMessage, /Inline comments:/);
      assert.match(cmtOut.injectSteps[0].systemMessage.systemMessage, /- L2 \("- step 1 revised"\): Can u see me bro\?/);
      assert.doesNotMatch(cmtOut.injectSteps[0].systemMessage.systemMessage, /How should this approved plan be executed\?/);

      // 6. Stop sends closeAllDiffs scoped to cid
      received.length = 0;
      const stopOut = await runHookAsync(
        { hookEventName: "Stop", conversationId: cid, fullyIdle: true },
        { AGY_VSCODE_DIFF_EXT_SOCK: sockPath }
      );
      assert.deepEqual(stopOut, { decision: "allow" });
      assert.ok(received.some((m) => m.action === "closeAllDiffs" && m.cid === cid));
    } finally {
      server.close();
    }
  });
});
