"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");

// Hook output
const emit = (obj) => fs.writeSync(1, JSON.stringify(obj) + "\n");
const injectSystemMessage = (text) => emit({ injectSteps: [{ systemMessage: { systemMessage: text } }] });
const sanitizeId = (id) => String(id || "").replace(/[^a-zA-Z0-9._-]/g, "_");

function expandHome(p) {
  if (typeof p !== "string" || !p) return "";
  if (p === "~") return os.homedir();

  return p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
}

function isRegularFile(p) {
  try {
    return Boolean(p && fs.statSync(p).isFile());
  } catch {
    return false;
  }
}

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

function getConversationId(data) {
  const cid = data?.conversationId || data?.conversation_id;

  return typeof cid === "string" && cid ? cid : "";
}

function isCliSurface(data) {
  // Check env
  if (process.env.AGY_VSCODE_DIFF_FORCE_CLI === "1") return true;
  const appDir = process.env.ANTIGRAVITY_APP_DATA_DIR || "";
  if (appDir && !appDir.includes("antigravity-cli")) return false;

  // Check IDE paths
  for (const field of [data?.transcriptPath, data?.artifactDirectoryPath]) {
    const p = expandHome(field || "");
    if (p && (p.includes("/.gemini/antigravity/") || p.includes("/.gemini/antigravity-ide/"))) {
      return false;
    }
  }

  return true;
}

function resolveTargetPath(rawPath, data) {
  const expanded = expandHome(rawPath || "");
  if (!expanded) return "";
  const baseDir = expandHome(
    data.cwd || (Array.isArray(data.workspacePaths) && data.workspacePaths[0]) || process.cwd()
  );

  return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(baseDir, expanded);
}

function isInsideArtifactDir(filePath, artifactDirectoryPath) {
  const raw = expandHome(artifactDirectoryPath || "");
  if (!raw) return false;
  const dir = path.resolve(raw);

  return filePath === dir || filePath.startsWith(dir + path.sep);
}

function getAncestorPids() {
  // Walk /proc/<pid>/stat up to PID 1
  const pids = [];
  let pid = process.ppid;
  for (let i = 0; i < 16 && pid > 1; i++) {
    pids.push(pid);
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      if (!ppid || ppid === pid) break;
      pid = ppid;
    } catch {
      break;
    }
  }

  return pids;
}

module.exports = {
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
};
