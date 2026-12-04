#!/usr/bin/env node
"use strict";

const fs = require("fs");
const { emit } = require("./lib/utils");
const {
  handlePreInvocation,
  handlePostInvocation,
  handleStop,
  handlePreToolUse,
  handlePostToolUse,
} = require("./lib/handlers");

// Event dispatch
const HANDLERS = {
  PreInvocation: handlePreInvocation,
  PostInvocation: handlePostInvocation,
  PostToolUse: handlePostToolUse,
  Stop: handleStop,
};

async function main() {
  let eventName = "PreToolUse";
  try {
    // Read stdin
    const rawStdin = fs.readFileSync(0, "utf8").replace(/^\uFEFF/, "").trim();
    if (!rawStdin) return emit({ decision: "allow" });
    const data = JSON.parse(rawStdin);
    if (!data || typeof data !== "object") return emit({ decision: "allow" });

    // Dispatch event
    eventName = data.hookEventName || "PreToolUse";
    await (HANDLERS[eventName] || handlePreToolUse)(data);
  } catch {
    const emptyReply = eventName === "PreInvocation" || eventName === "PostInvocation" || eventName === "PostToolUse";
    emit(emptyReply ? {} : { decision: "allow" });
  }
}

main();
