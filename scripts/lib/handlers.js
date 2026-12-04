"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const {
  emit,
  injectSystemMessage,
  expandHome,
  isRegularFile,
  readJsonSafe,
  writeAtomicJson,
  unlinkSafe,
  sanitizeId,
  getConversationId,
  isCliSurface,
  resolveTargetPath,
  isInsideArtifactDir,
  getAncestorPids,
} = require("./utils");
const { sendToExtension } = require("./vscode");
const {
  getModePaths,
  modeFile,
  isPlanArtifact,
  formatMarkedLineDiff,
  syncPlanExecFromTranscript,
  resolveActiveMode,
} = require("./session-state");

const getPendingRoot = () => process.env.AGY_VSCODE_DIFF_PENDING_DIR || path.join(os.tmpdir(), "agy-vscode-diff-pending");

function formatDiffDisplayPath(filePath, data) {
  const baseRaw = data.cwd || (Array.isArray(data.workspacePaths) && data.workspacePaths[0]) || "";
  const baseDir = baseRaw ? path.resolve(expandHome(baseRaw)) : "";
  const isInside = baseDir && (filePath === baseDir || filePath.startsWith(baseDir + path.sep));
  const raw = (isInside ? path.relative(baseDir, filePath) : path.basename(filePath)) || path.basename(filePath);

  return raw.replace(/\\/g, "/").replace(/^\/+/, "");
}

function pruneStalePendingDirs(pendingRoot, maxAgeMs = 30 * 60 * 1000) {
  try {
    const now = Date.now();
    for (const entry of fs.readdirSync(pendingRoot)) {
      const full = path.join(pendingRoot, entry);
      try {
        const st = fs.statSync(full);
        if (st.isDirectory() && now - st.mtimeMs > maxAgeMs) {
          fs.rmSync(full, { recursive: true, force: true });
        }
      } catch {}
    }
  } catch {}
}

function computeProposedContent(toolName, filePath, args) {
  // Handle write_file
  if (toolName === "write_file") {
    const exists = isRegularFile(filePath);
    const origContent = exists ? fs.readFileSync(filePath, "utf8") : "";
    if (args.Append === true) {
      return { origContent, proposedContent: origContent + String(args.Content ?? "") };
    }
    if (exists && args.Overwrite !== true) return null;

    return { origContent, proposedContent: String(args.Content ?? "") };
  }

  // Handle edit_file
  if (toolName === "edit_file") {
    if (!isRegularFile(filePath)) return null;
    const origContent = fs.readFileSync(filePath, "utf8");
    const edits =
      Array.isArray(args.Edits) && args.Edits.length > 0
        ? args.Edits
        : [{ Target: args.Target, Replacement: args.Replacement }];

    // Locate all non-overlapping replacement spans against original content
    const spans = [];
    for (const edit of edits) {
      const target = String(edit?.Target ?? "");
      if (!target) return null;
      let pos = origContent.indexOf(target);
      if (pos === -1) return null;
      const replacement = String(edit?.Replacement ?? "");
      while (pos !== -1) {
        spans.push({ start: pos, end: pos + target.length, replacement });
        pos = origContent.indexOf(target, pos + target.length);
      }
    }
    spans.sort((a, b) => a.start - b.start);
    for (let i = 1; i < spans.length; i++) {
      if (spans[i].start < spans[i - 1].end) return null;
    }

    // Assemble proposed content in a single forward pass
    let cursor = 0;
    let proposed = "";
    for (const span of spans) {
      proposed += origContent.slice(cursor, span.start) + span.replacement;
      cursor = span.end;
    }
    proposed += origContent.slice(cursor);

    return { origContent, proposedContent: proposed };
  }

  return null;
}

async function handlePreInvocation(data) {
  // Guard CLI and cid
  if (!isCliSurface(data)) return emit({});
  const cid = getConversationId(data);
  await sendToExtension({ action: "closeAllDiffs", cid });
  if (!cid) return emit({});

  // Check approval or adjust state
  const { modeDir } = getModePaths();
  const planExecPath = modeFile(modeDir, "plan-exec", cid);
  const planBaselinePath = modeFile(modeDir, "plan-baseline", cid);
  const state = syncPlanExecFromTranscript(data);

  // Handle explicit VS Code Send Adjustment turn before approval flow
  if (state?.isAdjustTurn) {
    const planAdjPath = modeFile(modeDir, "plan-adjustment", cid);
    const adj = readJsonSafe(planAdjPath);
    unlinkSafe(planAdjPath);
    const baseline = readJsonSafe(planBaselinePath);
    const adjFilePath = adj?.filePath || baseline?.filePath;
    const oldContent = typeof adj?.oldContent === "string" ? adj.oldContent : (baseline?.content || "");
    const newContent =
      typeof adj?.newContent === "string"
        ? adj.newContent
        : (adjFilePath && isRegularFile(adjFilePath) ? fs.readFileSync(adjFilePath, "utf8") : null);
    const comments = Array.isArray(adj?.comments) ? adj.comments : [];
    const hasTextDiff = Boolean(adjFilePath && typeof newContent === "string" && newContent !== oldContent);
    const hasComments = comments.length > 0;

    if (adjFilePath && (hasTextDiff || hasComments)) {
      const sections = [];
      if (hasComments) {
        const lines = comments.map((c) => {
          const span = c.endLine > c.startLine ? `L${c.startLine}-L${c.endLine}` : `L${c.startLine}`;
          const quote = c.lineText ? ` ("${c.lineText}")` : "";

          return `- ${span}${quote}: ${c.text}`;
        });
        sections.push(`Inline comments:\n${lines.join("\n")}`);
      }
      if (hasTextDiff) {
        writeAtomicJson(planBaselinePath, { filePath: adjFilePath, content: newContent, updatedAt: Date.now() });
        sections.push(`Marked file changes:\n\`\`\`diff\n${formatMarkedLineDiff(oldContent, newContent)}\n\`\`\``);
      }

      return injectSystemMessage(
        `[USER PLAN ADJUSTMENT — DO NOT START CODING YET]\nThe user sent adjustments for ${adjFilePath} from VS Code ("Send Adjustment to Agent").\n\n${sections.join("\n\n")}\n\nDo NOT modify code files yet. Acknowledge the user's adjustments, refine/update the plan if needed (with RequestFeedback: true if revising the artifact), and confirm before starting implementation.`
      );
    }

    return emit({});
  }

  if (!state || !state.isApprovedTurn || state.chosenExecMode || state.askQuestionCalled) return emit({});
  const existing = readJsonSafe(planExecPath) || {};
  if (existing.promptedStepKey === state.approvedStepKey) return emit({});
  const savePlanExec = (mode) =>
    writeAtomicJson(planExecPath, {
      approvedStepKey: state.approvedStepKey,
      promptedStepKey: state.approvedStepKey,
      planExecMode: mode,
      updatedAt: Date.now(),
    });

  // Check user plan edits
  const baseline = readJsonSafe(planBaselinePath);
  if (baseline?.filePath && isRegularFile(baseline.filePath)) {
    const currentPlan = fs.readFileSync(baseline.filePath, "utf8");
    if (currentPlan !== baseline.content) {
      const markedDiff = formatMarkedLineDiff(baseline.content, currentPlan);
      writeAtomicJson(planBaselinePath, { ...baseline, content: currentPlan, updatedAt: Date.now() });
      savePlanExec(null);

      return injectSystemMessage(
        `[USER PLAN ADJUSTMENT — DO NOT START CODING YET]\nThe user edited ${baseline.filePath} in VS Code before approving ("Send Adjustment to Agent"). Marked changes:\n\`\`\`diff\n${markedDiff}\n\`\`\`\nDo NOT modify code files yet. Acknowledge the user's adjustments, refine/update the plan if needed (with RequestFeedback: true if revising the artifact), and confirm before starting implementation.`
      );
    }
  }

  // Skip picker if user already chose mode from VS Code button
  if (
    existing.approvedFromVscode === true &&
    typeof existing.planExecMode === "string" &&
    Date.now() - (existing.updatedAt || 0) < 120000
  ) {
    unlinkSafe(planBaselinePath);
    savePlanExec(existing.planExecMode);

    return emit({});
  }

  // Persist prompted state and prompt execution mode
  savePlanExec(null);
  injectSystemMessage(
    'The user just approved the implementation plan. Before making any code edits or running modifying commands, you MUST first call `ask_question` ONCE with question `"How should this approved plan be executed?"` and options `["(Recommended) Approve & Review — preview each edit in VS Code diff", "Approve & Auto-Accept — apply all edits automatically"]`. Wait for the user\'s answer, then immediately execute the approved plan.'
  );
}

function handlePostInvocation(data) {
  if (isCliSurface(data)) syncPlanExecFromTranscript(data);
  emit({});
}

async function handleStop(data) {
  if (isCliSurface(data)) {
    const cid = getConversationId(data);
    await sendToExtension({ action: "closeAllDiffs", cid });
    if (cid && data.fullyIdle !== false && !data.continuationActive) {
      unlinkSafe(modeFile(getModePaths().modeDir, "plan-exec", cid));
    }
  }
  emit({ decision: "allow" });
}

async function handlePreToolUse(data) {
  // Guard tool and path
  if (!isCliSurface(data)) return emit({ decision: "allow" });
  const toolCall = data.toolCall || {};
  const toolName = toolCall.name || "";
  const args = toolCall.args || {};
  if ((toolName !== "edit_file" && toolName !== "write_file") || args.ArtifactMetadata != null) {
    return emit({ decision: "allow" });
  }
  const filePath = resolveTargetPath(args.Path, data);
  if (!filePath || isInsideArtifactDir(filePath, data.artifactDirectoryPath)) return emit({ decision: "allow" });

  // Check active mode
  const mode = await resolveActiveMode(data);
  if (mode !== "default" && mode !== "plan") return emit({ decision: "allow" });

  // Compute proposed content
  const content = computeProposedContent(toolName, filePath, args);
  if (!content) return emit({ decision: "allow" });

  // Stage diff files
  const pendingRoot = getPendingRoot();
  fs.mkdirSync(pendingRoot, { recursive: true, mode: 0o700 });
  pruneStalePendingDirs(pendingRoot);
  const callId = sanitizeId(toolCall.id || `${Date.now()}-${process.pid}`);
  const callDir = path.join(pendingRoot, callId);
  const currentDir = path.join(callDir, "current");
  const proposedDir = path.join(callDir, "proposed");
  fs.mkdirSync(currentDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(proposedDir, { recursive: true, mode: 0o700 });

  // Write staged files
  const baseName = path.basename(filePath) || "file.txt";
  const leftFile = path.join(currentDir, baseName);
  const rightFile = path.join(proposedDir, baseName);
  unlinkSafe(leftFile);
  fs.writeFileSync(leftFile, content.origContent, "utf8");
  fs.chmodSync(leftFile, 0o444);
  fs.writeFileSync(rightFile, content.proposedContent, { encoding: "utf8", mode: 0o600 });
  writeAtomicJson(path.join(callDir, "meta.json"), {
    toolCallId: toolCall.id || "",
    toolName,
    filePath,
    proposedFile: rightFile,
    proposedContent: content.proposedContent,
    createdAt: Date.now(),
  });

  // Open VS Code diff via extension
  const displayPath = formatDiffDisplayPath(filePath, data);
  const title = `${displayPath} (Proposed Edit)`;
  const sent = await sendToExtension({
    action: "openDiff",
    callId,
    cid: getConversationId(data),
    leftFile,
    rightFile,
    displayPath,
    title,
    ancestorPids: getAncestorPids(),
  });

  emit({
    decision: "force_ask",
    reason: sent
      ? "Diff opened in VS Code. Edit right pane & Ctrl+S if needed, then Accept (1), Reject (2), or Amend (2 + Tab)."
      : "Gemini IDE Integration VS Code extension is not connected. Install/reload the extension (build-vsix.sh --install) or review in terminal.",
  });
}

async function handlePostToolUse(data) {
  // Guard CLI surface
  if (!isCliSurface(data)) return emit({});
  const toolCall = data.toolCall || {};
  const toolName = toolCall.name || "";
  const args = toolCall.args || {};

  // Auto-open plan artifact
  if (!data.error && (toolName === "write_file" || toolName === "edit_file")) {
    const filePath = resolveTargetPath(args.Path, data);
    if (filePath && isPlanArtifact(filePath, args, data) && isRegularFile(filePath)) {
      const cid = getConversationId(data);
      const { modeDir } = getModePaths();
      const planContent = fs.readFileSync(filePath, "utf8");
      if (cid) {
        writeAtomicJson(modeFile(modeDir, "plan-baseline", cid), {
          filePath,
          content: planContent,
          updatedAt: Date.now(),
        });
      }
      await sendToExtension({
        action: "openPlan",
        cid,
        filePath,
        modeDir,
        baselineContent: planContent,
        ancestorPids: getAncestorPids(),
      });

      return emit({});
    }
  }

  // Load pending metadata
  const toolCallId = toolCall.id;
  if (!toolCallId) return emit({});
  const callId = sanitizeId(toolCallId);
  const callDir = path.join(getPendingRoot(), callId);
  const meta = readJsonSafe(path.join(callDir, "meta.json"));
  if (!meta) return emit({});

  // Read edited content before removing staged diff dir
  let overwriteResult = null;
  if (!data.error && isRegularFile(meta.proposedFile) && meta.filePath) {
    const editedContent = fs.readFileSync(meta.proposedFile, "utf8");
    if (editedContent !== meta.proposedContent) {
      fs.writeFileSync(meta.filePath, editedContent, "utf8");
      overwriteResult = `Applied edit to ${meta.filePath} including user modifications saved in VS Code diff.`;
    }
  }

  // Cleanup staged files and close diff tab
  try {
    fs.rmSync(callDir, { recursive: true, force: true });
  } catch {}
  await sendToExtension({ action: "closeDiff", callId });

  emit(overwriteResult ? { overwriteResult } : {});
}

module.exports = {
  computeProposedContent,
  handlePreInvocation,
  handlePostInvocation,
  handleStop,
  handlePreToolUse,
  handlePostToolUse,
};
