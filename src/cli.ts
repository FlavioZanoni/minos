#!/usr/bin/env node
import * as fs from "node:fs/promises";
import { loadMergedConfig } from "./config.js";
import { evaluate } from "./evaluate.js";
import { FINAL_MESSAGE_TOOL } from "./types.js";
import type { CheckInput, Decision } from "./types.js";

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

interface ClaudeHookInput {
  session_id?: string;
  cwd?: string;
  tool_name: string;
  tool_input: { command?: string; file_path?: string };
}

function hookOutputPreBash(decision: Decision): string {
  const permissionDecision = decision.decision === "block" ? "deny" : "allow";
  const out: any = {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision,
    },
  };
  if (decision.decision !== "allow") {
    out.hookSpecificOutput.permissionDecisionReason = `[minos:${decision.ruleId}] ${decision.reason ?? ""}`;
  }
  return JSON.stringify(out);
}

// The orchestrator treats a crash, timeout or unparsable answer as block, so
// this always prints exactly one answer and exits 0, even on bad input.
async function cmdCheckOrch(): Promise<void> {
  let answer: unknown;
  try {
    const raw = await readStdin();
    let action: unknown;
    try {
      action = JSON.parse(raw);
    } catch {
      action = undefined;
    }
    const { checkOrchAction } = await import("./orch.js");
    answer = action === undefined
      ? { decision: "block", message: "minos: invalid orch action: stdin is not JSON" }
      : await checkOrchAction(action);
  } catch (err) {
    answer = { decision: "block", message: `minos: internal error: ${(err as Error).message}` };
  }
  process.stdout.write(JSON.stringify(answer) + "\n");
  process.exit(0);
}

interface ClaudeStopInput {
  session_id?: string;
  cwd?: string;
  stop_hook_active?: boolean;
  last_assistant_message?: string;
}

// Stop hook: rules on the agent's final message. block makes Claude continue
// once with the rule's message as feedback; when Claude is already continuing
// because of a stop hook (stop_hook_active), it only tells the user, so one
// turn bounces at most once. warn always only tells the user.
async function cmdHookStop(): Promise<void> {
  const raw = await readStdin();
  const hookInput: ClaudeStopInput = JSON.parse(raw);
  const message = hookInput.last_assistant_message;
  // Claude Code versions without last_assistant_message are not supported:
  // the transcript may not hold the final message yet when Stop fires.
  if (typeof message !== "string" || !message.trim()) process.exit(0);
  const input: CheckInput = {
    event: "message",
    tool: FINAL_MESSAGE_TOOL,
    content: message,
    cwd: hookInput.cwd,
    sessionId: hookInput.session_id,
  };
  const merged = await loadMergedConfig(input.cwd ?? process.cwd());
  const decision = await evaluate(input, merged);
  if (decision.decision === "allow") process.exit(0);

  const note = `[minos:${decision.ruleId}] ${decision.reason ?? ""}`.trim();
  if (decision.decision === "block" && !hookInput.stop_hook_active) {
    const reason = `${note}\nYour final message did not pass this rule. Rewrite it so it complies, then stop.`;
    process.stdout.write(JSON.stringify({ decision: "block", reason }) + "\n");
    process.exit(0);
  }
  const prefix = decision.decision === "block" ? "final message still fails after one rewrite: " : "";
  process.stdout.write(JSON.stringify({ systemMessage: prefix + note }) + "\n");
  process.exit(0);
}

async function cmdCheck(): Promise<void> {
  const raw = await readStdin();
  let input: CheckInput;
  try {
    input = JSON.parse(raw);
  } catch {
    process.stderr.write("minos: check expects a JSON CheckInput on stdin\n");
    process.stdout.write(JSON.stringify({ error: "invalid JSON input" }) + "\n");
    process.exit(1);
    return;
  }
  const merged = await loadMergedConfig(input.cwd ?? process.cwd());
  const decision = await evaluate(input, merged);
  process.stdout.write(JSON.stringify(decision) + "\n");
  process.exit(0);
}

async function cmdHookPreBash(): Promise<void> {
  const raw = await readStdin();
  const hookInput: ClaudeHookInput = JSON.parse(raw);
  const input: CheckInput = {
    event: "command",
    tool: hookInput.tool_name,
    command: hookInput.tool_input?.command,
    cwd: hookInput.cwd,
    sessionId: hookInput.session_id,
  };
  const merged = await loadMergedConfig(input.cwd ?? process.cwd());
  const decision = await evaluate(input, merged);

  if (decision.decision === "block") {
    process.stdout.write(hookOutputPreBash(decision) + "\n");
    process.exit(0);
  }
  if (decision.decision === "warn") {
    process.stderr.write(
      `[minos:${decision.ruleId}] ${decision.reason ?? ""}\n`,
    );
    process.stdout.write(hookOutputPreBash(decision) + "\n");
    process.exit(0);
  }
  process.stdout.write(hookOutputPreBash(decision) + "\n");
  process.exit(0);
}

async function cmdHookPostWrite(): Promise<void> {
  const raw = await readStdin();
  const hookInput: ClaudeHookInput = JSON.parse(raw);
  const filePath = hookInput.tool_input?.file_path;
  if (!filePath) {
    process.exit(0);
  }
  let content: string;
  try {
    // cap the read so a huge written file can't blow up the hook process
    const st = await fs.stat(filePath);
    if (st.size > 5 * 1024 * 1024) {
      process.exit(0);
    }
    content = await fs.readFile(filePath, "utf8");
  } catch {
    process.exit(0);
  }
  const input: CheckInput = {
    event: "content",
    tool: hookInput.tool_name,
    path: filePath,
    content,
    cwd: hookInput.cwd,
    sessionId: hookInput.session_id,
  };
  const merged = await loadMergedConfig(input.cwd ?? process.cwd());
  const decision = await evaluate(input, merged);

  if (decision.decision === "block") {
    process.stderr.write(
      `[minos:${decision.ruleId}] ${decision.reason ?? ""}\n`,
    );
    process.exit(2);
  }
  if (decision.decision === "warn") {
    const out = {
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: `[minos:${decision.ruleId}] ${decision.reason ?? ""}`,
      },
    };
    process.stdout.write(JSON.stringify(out) + "\n");
    process.exit(0);
  }
  process.exit(0);
}

async function cmdConfig(args: string[]): Promise<void> {
  const scope = args.includes("--global")
    ? "global"
    : args.includes("--project")
      ? "project"
      : undefined;
  if (!scope) {
    process.stderr.write("Usage: minos config --global|--project\n");
    process.exit(1);
  }
  const { serveConfigUI } = await import("./server.js");
  await serveConfigUI(scope, process.cwd());
}

async function main(): Promise<void> {
  const [, , cmd, sub, ...rest] = process.argv;

  if (cmd === "check") {
    const args = [sub, ...rest].filter(Boolean) as string[];
    const i = args.indexOf("--host");
    const host = i >= 0 ? args[i + 1] : args.find((a) => a.startsWith("--host="))?.slice(7);
    if (host === undefined) {
      await cmdCheck();
      return;
    }
    if (host === "orch") {
      await cmdCheckOrch();
      return;
    }
    process.stderr.write(`minos: unknown --host "${host}" (known: orch)\n`);
    process.exit(1);
  }
  if (cmd === "hook" && (sub === "pre-bash" || sub === "post-write" || sub === "stop")) {
    // Hook adapters must never crash the hook: fail-open on any internal error.
    try {
      if (sub === "pre-bash") await cmdHookPreBash();
      else if (sub === "stop") await cmdHookStop();
      else await cmdHookPostWrite();
    } catch (err) {
      process.stderr.write(
        `minos: internal error: ${(err as Error).message}\n`,
      );
      process.exit(0);
    }
    return;
  }
  if (cmd === "config") {
    await cmdConfig([sub, ...rest].filter(Boolean) as string[]);
    return;
  }
  process.stderr.write(
    "Usage: minos check [--host orch] | minos hook pre-bash|post-write|stop | minos config --global|--project\n",
  );
  process.exit(1);
}

main();
