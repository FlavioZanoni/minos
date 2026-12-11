import { spawn } from 'node:child_process';
import type { JudgeConfig } from './types.js';

const DEFAULT_MODEL = 'claude-haiku-4-5-20251001';
const DEFAULT_TIMEOUT_MS = 30000;

/**
 * Resolve the judge argv. Explicit judge.command always wins. Otherwise the
 * model decides the CLI: provider/model ids (OpenCode style, e.g.
 * "anthropic/claude-haiku-4-5") run via `opencode run -m`, bare ids via `claude -p`.
 */
export function judgeCommand(judge: JudgeConfig): string[] {
  if (judge.command) return judge.command;
  const model = judge.model ?? DEFAULT_MODEL;
  return model.includes('/')
    ? ['opencode', 'run', '-m', model]
    : ['claude', '-p', '--model', model];
}

export interface PromptSource {
  file?: string; // path to a prompt file
  text?: string; // inline prompt; takes precedence over file
}

interface JudgePayload {
  toolingContext?: string;
  event?: string;
  command?: string;
  content?: string;
  path?: string;
  action?: unknown;
}

/** A code fence longer than any backtick run inside `text`, so it can't close early. */
function fenced(text: string, lang = ''): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((r) => r.length));
  const f = '`'.repeat(longest + 1);
  return `${f}${lang}\n${text}\n${f}`;
}

function buildPrompt(promptFileContents: string, payload: JudgePayload): string {
  let prompt = promptFileContents;

  if (payload.toolingContext) {
    prompt += `\n\n## Project tooling\n${payload.toolingContext}`;
  }

  if (payload.event === 'message') {
    prompt += `\n\n## The agent's final message of this turn (what the user will read)\n${fenced(payload.content ?? '')}`;
  } else if (payload.event === 'action') {
    prompt += `\n\n## Pending orchestrator action\n${fenced(JSON.stringify(payload.action ?? {}, null, 2), 'json')}`;
  } else if (payload.command !== undefined) {
    prompt += `\n\n## Pending command\n\`\`\`\n${payload.command}\n\`\`\``;
  } else if (payload.content !== undefined) {
    const label = payload.path ? ` (${payload.path})` : '';
    prompt += `\n\n## Pending content${label}\n\`\`\`\n${payload.content}\n\`\`\``;
  }

  prompt += `\n\nReply with exactly one line: "PASS" or "FAIL: <one-sentence reason>".`;

  return prompt;
}

function parseVerdict(output: string): { pass: boolean; reason?: string } | undefined {
  // opencode run decorates output with ANSI escapes; strip before matching
  // eslint-disable-next-line no-control-regex
  const lines = output.replace(/\x1b\[[0-9;]*m/g, '').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (/^PASS\b/i.test(trimmed)) {
      return { pass: true };
    }
    const failMatch = trimmed.match(/^FAIL:?\s*(.*)$/i);
    if (failMatch) {
      return { pass: false, reason: failMatch[1] || undefined };
    }
  }
  return undefined;
}

function failOpen(warning: string): { pass: boolean; reason?: string } {
  process.stderr.write(`minos: judge warning: ${warning}\n`);
  return { pass: true };
}

/**
 * The judge gave no verdict. Tool calls and final messages fail open (a flaky
 * model must not stop the agent). Orchestrator actions fail closed: the rule
 * counts as triggered, so the owner is asked instead of the rule being skipped.
 */
function noVerdict(warning: string, payload: JudgePayload): { pass: boolean; reason?: string } {
  if (payload.event !== 'action') return failOpen(warning);
  process.stderr.write(`minos: judge failed, treating the rule as triggered: ${warning}\n`);
  return { pass: false, reason: `this rule could not be checked (${warning.split(' (stdout:')[0]})` };
}

export async function runJudge(
  promptSource: PromptSource,
  judge: JudgeConfig,
  payload: JudgePayload,
): Promise<{ pass: boolean; reason?: string }> {
  let promptContents: string;
  if (promptSource.text) {
    promptContents = promptSource.text;
  } else if (promptSource.file) {
    const fs = await import('node:fs/promises');
    try {
      promptContents = await fs.readFile(promptSource.file, 'utf8');
    } catch (err) {
      return noVerdict(`could not read prompt file ${promptSource.file}: ${(err as Error).message}`, payload);
    }
  } else {
    return noVerdict('llm-judge rule has neither promptText nor prompt file', payload);
  }

  const prompt = buildPrompt(promptContents, payload);
  const command = judgeCommand(judge);
  const timeoutMs = judge.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const [bin, ...args] = command;

  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';

    const child = spawn(bin, args, { stdio: ['pipe', 'pipe', 'pipe'] });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill(); // SIGTERM
      // escalate if the child ignores SIGTERM, so it can't linger as an orphan
      setTimeout(() => child.kill('SIGKILL'), 2000).unref();
      resolve(noVerdict(`judge command timed out after ${timeoutMs}ms`, payload));
    }, timeoutMs);

    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(noVerdict(`judge command failed to spawn: ${err.message}`, payload));
    });

    child.on('close', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const verdict = parseVerdict(stdout);
      if (!verdict) {
        resolve(
          noVerdict(
            `judge command produced no parseable PASS/FAIL verdict (stdout: ${stdout.slice(0, 200)}, stderr: ${stderr.slice(0, 200)})`,
            payload,
          ),
        );
        return;
      }
      resolve(verdict);
    });

    // A judge binary that closes stdin while still alive makes this write emit
    // EPIPE. Without a listener that is an uncaught exception that bypasses the
    // fail-open try/catch in the adapters and crashes the whole hook process.
    child.stdin.on('error', () => {
      /* broken pipe etc.; the close/error/timeout handlers settle the result */
    });
    child.stdin.write(prompt);
    child.stdin.end();
  });
}
