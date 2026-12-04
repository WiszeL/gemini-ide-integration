"use strict";

const fs = require("fs");
const os = require("os");
const http = require("http");
const path = require("path");
const crypto = require("crypto");
const {
  expandHome,
  isRegularFile,
  readJsonSafe,
  writeAtomicJson,
  unlinkSafe,
  getConversationId,
  isInsideArtifactDir,
} = require("./utils");

const RE_REVIEW = /Approve\s*(?:&|and)\s*Review/i;
const RE_AUTO = /Approve\s*(?:&|and)\s*Auto[- ]?Accept/i;

const modeFile = (modeDir, prefix, id) => path.join(modeDir, `${prefix}-${id}.json`);
const isApprovedPlanMessage = (text) => typeof text === "string" && /\[Approved\]\s+[^\r\n<]*\.md\b/i.test(text);
const isAdjustPlanMessage = (text) => typeof text === "string" && /\[Adjust Plan\]\s+[^\r\n<]*\.md\b/i.test(text);

function normalizeMode(raw) {
  if (raw == null) return null;
  const s = String(raw).trim().toLowerCase();
  if (s === "" || s === "default" || s === "request-review") return "default";

  return s === "accept-edits" || s === "accept_edits" ? "accept-edits" : s;
}

function getModePaths() {
  const cliDir = process.env.AGY_VSCODE_DIFF_CLI_DIR || path.join(os.homedir(), ".gemini", "antigravity-cli");

  return {
    cliDir,
    modeDir: process.env.AGY_VSCODE_DIFF_CACHE_DIR || path.join(cliDir, "cache", "session-modes"),
  };
}

function parseChosenExecModeFromText(text) {
  if (typeof text !== "string" || !text) return null;

  // Single match
  const hasReview = RE_REVIEW.test(text);
  const hasAuto = RE_AUTO.test(text);
  if (hasReview !== hasAuto) return hasReview ? "default" : "auto";

  // Disambiguate answer line
  if (hasReview && hasAuto) {
    for (const line of text.split(/\r?\n/)) {
      if (/(?:answer|selected|choice|picked)\s*[:>-]/i.test(line)) {
        if (RE_REVIEW.test(line)) return "default";
        if (RE_AUTO.test(line)) return "auto";
      }
    }
  }

  return null;
}

function isPlanArtifact(filePath, args, data) {
  if (!filePath || path.extname(filePath).toLowerCase() !== ".md") return false;
  if (args?.ArtifactMetadata?.RequestFeedback === true) return true;

  return (
    isInsideArtifactDir(filePath, data.artifactDirectoryPath) &&
    path.basename(filePath).toLowerCase().includes("plan")
  );
}

function formatMarkedLineDiff(oldText, newText) {
  // Common prefix and suffix
  const oldLines = String(oldText || "").split(/\r?\n/);
  const newLines = String(newText || "").split(/\r?\n/);
  const minLen = Math.min(oldLines.length, newLines.length);
  let prefix = 0;
  while (prefix < minLen && oldLines[prefix] === newLines[prefix]) prefix++;
  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  // Compute context window
  const oldEnd = oldLines.length - suffix;
  const newEnd = newLines.length - suffix;
  const ctxStart = Math.max(0, prefix - 2);
  const ctxOldEnd = Math.min(oldLines.length, oldEnd + 2);
  const ctxNewEnd = Math.min(newLines.length, newEnd + 2);

  // Build marked diff lines
  const out = [
    `@@ -${ctxStart + 1},${Math.max(0, ctxOldEnd - ctxStart)} +${ctxStart + 1},${Math.max(0, ctxNewEnd - ctxStart)} @@`,
  ];
  for (let i = ctxStart; i < prefix; i++) out.push(`  L${i + 1}: ${oldLines[i]}`);
  for (let i = prefix; i < oldEnd; i++) out.push(`- L${i + 1}: ${oldLines[i]}`);
  for (let i = prefix; i < newEnd; i++) out.push(`+ L${i + 1}: ${newLines[i]}`);
  for (let i = oldEnd; i < ctxOldEnd; i++) out.push(`  L${i + 1}: ${oldLines[i]}`);

  return out.join("\n");
}

function inspectTranscriptPlanApproval(data) {
  // Read transcript lines
  const tp = expandHome(data.transcriptPath || "");
  let lines = [];
  if (isRegularFile(tp)) {
    try {
      lines = fs.readFileSync(tp, "utf8").split(/\r?\n/);
    } catch {}
  }

  // Scan backwards so old turns are not parsed
  let lastUserIdx = -1;
  let lastUser = null;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i] || !lines[i].includes('"USER_INPUT"')) continue;
    try {
      const entry = JSON.parse(lines[i]);
      if (entry?.type === "USER_INPUT") {
        lastUserIdx = i;
        lastUser = entry;
        break;
      }
    } catch {}
  }

  // Fallback without transcript
  if (lastUserIdx === -1) {
    const fallback = String(data.lastUserInput || "");
    if (isAdjustPlanMessage(fallback)) return { isApprovedTurn: false, isAdjustTurn: true };
    if (!isApprovedPlanMessage(fallback)) return { isApprovedTurn: false, isAdjustTurn: false };

    return {
      isApprovedTurn: true,
      isAdjustTurn: false,
      approvedStepKey: `input:${fallback.trim()}`,
      askQuestionCalled: false,
      chosenExecMode: null,
    };
  }

  // Check approved or adjust turn
  const userContent = String(lastUser.content || "");
  if (isAdjustPlanMessage(userContent)) return { isApprovedTurn: false, isAdjustTurn: true };
  if (!isApprovedPlanMessage(userContent)) return { isApprovedTurn: false, isAdjustTurn: false };

  // Parse current turn for ask_question answer
  let askQuestionCalled = false;
  let waitingForAnswer = false;
  let chosenExecMode = null;
  for (let i = lastUserIdx + 1; i < lines.length; i++) {
    const raw = lines[i]?.trim();
    if (!raw) continue;
    let e;
    try {
      e = JSON.parse(raw);
    } catch {
      continue;
    }
    if (e?.type === "PLANNER_RESPONSE" && Array.isArray(e.tool_calls)) {
      if (e.tool_calls.some((tc) => tc?.name === "ask_question")) {
        askQuestionCalled = true;
        waitingForAnswer = true;
      }
    } else if (waitingForAnswer && e?.type === "GENERIC") {
      const parsed = parseChosenExecModeFromText(String(e.content || ""));
      if (parsed) {
        chosenExecMode = parsed;
        waitingForAnswer = false;
      }
    }
  }

  return {
    isApprovedTurn: true,
    isAdjustTurn: false,
    approvedStepKey: `step:${lastUser.step_index ?? lastUserIdx}`,
    askQuestionCalled,
    chosenExecMode,
  };
}

function syncPlanExecFromTranscript(data) {
  // Resolve cache paths
  const cid = getConversationId(data);
  if (!cid) return null;
  const { modeDir } = getModePaths();
  const planExecPath = modeFile(modeDir, "plan-exec", cid);
  const planBaselinePath = modeFile(modeDir, "plan-baseline", cid);
  const state = inspectTranscriptPlanApproval(data);

  // Preserve baseline and signal adjust turn
  if (state.isAdjustTurn) {
    unlinkSafe(planExecPath);

    return state;
  }

  // Clear stale exec override without deleting baseline
  if (!state.isApprovedTurn) {
    unlinkSafe(planExecPath);

    return null;
  }

  // Persist chosen mode
  if (state.chosenExecMode) {
    unlinkSafe(planBaselinePath);
    const existing = readJsonSafe(planExecPath) || {};
    if (existing.approvedStepKey !== state.approvedStepKey || existing.planExecMode !== state.chosenExecMode) {
      writeAtomicJson(planExecPath, {
        approvedStepKey: state.approvedStepKey,
        promptedStepKey: state.approvedStepKey,
        planExecMode: state.chosenExecMode,
        updatedAt: Date.now(),
      });
    }
  }

  return state;
}

function fetchParentConversationIds(cid, timeoutMs = 150) {
  return new Promise((resolve) => {
    // Validate LS config
    const addr = process.env.ANTIGRAVITY_LS_ADDRESS || "";
    const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN || "";
    const [host, portStr] = addr.split(":");
    const port = Number(portStr);
    if (!addr || !csrf || !cid || !host || !port) return resolve([]);

    // Build request
    const body = JSON.stringify({ conversationId: cid });
    let settled = false;
    const finish = (ids) => {
      if (settled) return;
      settled = true;
      resolve(ids);
    };

    // Query Language Server
    const req = http.request(
      {
        hostname: host,
        port,
        path: "/product.v1.ConversationService/GetConversation",
        method: "POST",
        timeout: timeoutMs,
        headers: {
          "Content-Type": "application/json",
          "Connect-Protocol-Version": "1",
          "x-antigravity-csrf-token": csrf,
          "Content-Length": Buffer.byteLength(body),
        },
      },
      (res) => {
        let chunks = "";
        res.setEncoding("utf8");
        res.on("data", (d) => (chunks += d));
        res.on("end", () => {
          try {
            const parsed = JSON.parse(chunks);
            const meta = parsed?.metadata || parsed?.conversation?.metadata || {};
            finish([...new Set([meta.parentConversationId, meta.rootConversationId].filter(Boolean))]);
          } catch {
            finish([]);
          }
        });
      }
    );
    req.on("timeout", () => {
      req.destroy();
      finish([]);
    });
    req.on("error", () => finish([]));
    req.end(body);
  });
}

async function readModeForIds(modeDir, prefix, field, cid, getAncestors) {
  if (!cid) return null;

  // Helper lookup
  const check = (id) => {
    const info = readJsonSafe(modeFile(modeDir, prefix, id));

    return info && typeof info[field] === "string" && info[field] ? normalizeMode(info[field]) : null;
  };

  // Check own then ancestors
  const own = check(cid);
  if (own) return own;
  for (const aid of await getAncestors()) {
    const anc = check(aid);
    if (anc) return anc;
  }

  return null;
}

async function resolveActiveMode(data) {
  // Test override
  if (process.env.AGY_VSCODE_DIFF_TEST_MODE != null) {
    return normalizeMode(process.env.AGY_VSCODE_DIFF_TEST_MODE) || "default";
  }

  // Sync transcript
  syncPlanExecFromTranscript(data);
  const { cliDir, modeDir } = getModePaths();
  const cid = getConversationId(data);
  let cachedAncestors = null;
  const getAncestors = async () => (cachedAncestors ??= await fetchParentConversationIds(cid));

  // Plan-exec override
  const planMode = await readModeForIds(modeDir, "plan-exec", "planExecMode", cid, getAncestors);
  if (planMode) return planMode;

  // Payload mode
  for (const key of ["cycleMode", "cycle_mode", "agentMode", "agent_mode", "permissionMode"]) {
    if (data[key] != null) {
      const m = normalizeMode(data[key]);
      if (m) return m;
    }
  }

  // Conversation cache
  const convMode = await readModeForIds(modeDir, "conv", "mode", cid, getAncestors);
  if (convMode) return convMode;

  // Workspace cwd cache
  const dirs = [data.cwd, ...(Array.isArray(data.workspacePaths) ? data.workspacePaths : [])].filter(
    (d) => typeof d === "string" && d
  );
  for (const dir of dirs) {
    const hash = crypto.createHash("sha256").update(path.resolve(expandHome(dir))).digest("hex").slice(0, 16);
    const cwdInfo = readJsonSafe(modeFile(modeDir, "cwd", hash));
    if (cwdInfo && typeof cwdInfo.mode === "string") {
      const m = normalizeMode(cwdInfo.mode);
      if (m) return m;
    }
  }

  // Global settings
  const settings = readJsonSafe(path.join(cliDir, "settings.json"));

  return settings && typeof settings === "object" && "agentMode" in settings
    ? normalizeMode(settings.agentMode) || "default"
    : "auto";
}

module.exports = {
  normalizeMode,
  getModePaths,
  modeFile,
  isPlanArtifact,
  isAdjustPlanMessage,
  formatMarkedLineDiff,
  parseChosenExecModeFromText,
  inspectTranscriptPlanApproval,
  syncPlanExecFromTranscript,
  resolveActiveMode,
};
