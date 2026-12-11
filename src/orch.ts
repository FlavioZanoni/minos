// Orchestrator host: `minos check --host orch`. The orchestrator's core calls it
// before its assistant acts, with the action as JSON on stdin, and reads one
// JSON answer from stdout. Contract and examples: docs/orch-host.md.
import * as path from 'node:path';
import { loadMergedConfig } from './config.js';
import { evaluate } from './evaluate.js';
import { ORCH_ACTION_TOOLS, type CheckInput, type OrchAction } from './types.js';

export interface OrchAnswer {
  decision: 'allow' | 'warn' | 'block';
  message: string;  // '' on allow; "[minos:<rule id>] <reason>" otherwise
  ruleId?: string;  // set when a rule fired
}

// String fields each known action type must carry. Unknown types need none.
const REQUIRED: Record<string, string[]> = {
  'chat.send': ['project', 'text'],
  'chat.spawn': ['project', 'harness', 'kind', 'prompt'],
  'chat.kill': ['project', 'chat'],
  'plugin.tool': ['plugin', 'tool'],
  'rule.change': ['change', 'scope', 'ruleId'],
};

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

/** All fields but type and project, as JSON: what rules see for structured actions. */
function restJson(a: Record<string, unknown>): string {
  const { type: _t, project: _p, ...rest } = a;
  return JSON.stringify(rest);
}

/** The text keyword/regex triggers match for each action type. */
function actionText(a: Record<string, unknown>): string {
  switch (a.type) {
    case 'chat.send':
      return str(a.text) ?? '';
    case 'chat.spawn':
      return str(a.prompt) ?? '';
    case 'chat.kill':
      return str(a.reason) ?? '';
    case 'plugin.tool':
      return JSON.stringify(a.args ?? {});
    default: // rule.change and types this version does not know
      return restJson(a);
  }
}

/** Translate an orchestrator action into an engine input, or say why it is malformed. */
export function orchInput(raw: unknown): { input: CheckInput; cwd: string | null } | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'expected a JSON object' };
  const a = raw as Record<string, unknown>;
  const type = str(a.type);
  if (!type) return { error: 'missing string field "type"' };
  for (const field of REQUIRED[type] ?? []) {
    if (typeof a[field] !== 'string') return { error: `${type} needs string field "${field}"` };
  }
  if (type === 'chat.spawn' && a.kind !== 'work' && a.kind !== 'ask') {
    return { error: 'chat.spawn "kind" must be "work" or "ask"' };
  }
  if (a.project !== undefined && typeof a.project !== 'string') return { error: '"project" must be a string' };
  const project = str(a.project);
  if (project !== undefined && !path.isAbsolute(project)) return { error: '"project" must be an absolute path' };

  return {
    // No project: global rules only, never the rules of whatever dir the caller runs in.
    cwd: project ?? null,
    input: {
      event: 'action',
      // Unknown types keep their own name, so a rule can target a newer action
      // type (tools: ["chat.move"]) before Minos gets a friendly name for it.
      tool: ORCH_ACTION_TOOLS[type] ?? type,
      content: actionText(a),
      action: a as OrchAction,
      cwd: project,
    },
  };
}

/** Evaluate one orchestrator action. Never throws for bad input: answers block instead. */
export async function checkOrchAction(raw: unknown): Promise<OrchAnswer> {
  const parsed = orchInput(raw);
  if ('error' in parsed) return { decision: 'block', message: `minos: invalid orch action: ${parsed.error}` };
  const merged = await loadMergedConfig(parsed.cwd);
  const d = await evaluate(parsed.input, merged);
  if (d.decision === 'allow') return { decision: 'allow', message: '' };
  return { decision: d.decision, message: `[minos:${d.ruleId}] ${d.reason ?? ''}`.trim(), ruleId: d.ruleId };
}
