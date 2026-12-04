"use strict";

const fs = require("fs");
const os = require("os");
const net = require("net");
const path = require("path");

function connectUnixSocket(sockPath, payload, timeoutMs) {
  return new Promise((resolve) => {
    // Validate socket
    try {
      if (!sockPath || !fs.statSync(sockPath).isSocket()) return resolve(false);
    } catch {
      return resolve(false);
    }

    // Track settle state
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };

    // Send payload over extension IPC socket
    const client = net.createConnection({ path: sockPath });
    client.setTimeout(timeoutMs, () => {
      client.destroy();
      done(false);
    });
    client.on("connect", () => {
      client.write(payload);
    });
    client.on("data", () => {
      client.end();
      done(true);
    });
    client.on("end", () => done(true));
    client.on("error", () => {
      client.destroy();
      done(false);
    });
  });
}

function getExtSocketPath() {
  const uid = typeof process.getuid === "function" ? process.getuid() : "user";
  const pendingRoot = process.env.AGY_VSCODE_DIFF_PENDING_DIR || path.join(os.tmpdir(), "agy-vscode-diff-pending");

  return process.env.AGY_VSCODE_DIFF_EXT_SOCK || path.join(pendingRoot, `ext-${uid}.sock`);
}

const sendToExtension = (msg, timeoutMs = 200) =>
  connectUnixSocket(getExtSocketPath(), JSON.stringify(msg) + "\n", timeoutMs);

module.exports = {
  getExtSocketPath,
  sendToExtension,
};
