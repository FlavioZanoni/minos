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
  // The orchestrator omits project for a chat outside any project.
  'chat.promote': ['chat'],
  'recipe.start': ['recipe'],
  'recipe.answer': ['decision', 'text'],
  'plugin.tool': ['plugin', 'tool'],
  'rule.change': ['change', 'scope', 'ruleId'],
};

// Own keys only: an action type such as "constructor" or "__proto__" must read
// as unknown, not as a property inherited from Object.prototype.
function lookup<T>(table: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

/** All fields but type and project, as JSON: what rules see for structured actions. */
function restJson(a: Record<string, unknown>): string {
  const { type: _t, project: _p, ...rest } = a;
  return JSON.stringify(rest);
}

/** One line per value: strings as they are, anything else as JSON. */
function valuesText(v: unknown): string {
  if (v === undefined || v === null) return '';
  const line = (x: unknown) => (typeof x === 'string' ? x : (JSON.stringify(x) ?? ''));
  if (Array.isArray(v)) return v.map(line).join('\n');
  if (typeof v === 'object') return Object.values(v).map(line).join('\n');
  return line(v);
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
    case 'chat.promote':
      return ''; // no free text: rules target it by tool name
    case 'recipe.start': {
      // The inputs end up in the prompts of the chats the recipe spawns, so
      // they are checked like chat.send text: every value, one per line. A
      // caller-supplied `text` (the orchestrator sends its own join of the
      // values) is checked too when it says something the inputs do not.
      const inputs = valuesText(a.inputs);
      const text = str(a.text) ?? '';
      return text && text !== inputs ? (inputs ? `${inputs}\n${text}` : text) : inputs;
    }
    case 'recipe.answer':
      return str(a.text) ?? '';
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
  for (const field of lookup(REQUIRED, type) ?? []) {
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
      // Every action also answers to its own type (see matchers.ts), so such a
      // rule keeps working once the type gets a friendly name.
      tool: lookup(ORCH_ACTION_TOOLS, type) ?? type,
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
