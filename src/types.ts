// Shared contract for the minos runner core.
// The runner is host-neutral: no Claude Code / OpenCode schemas in here.

// content = a file the agent wrote; command = a shell command it is about to run;
// message = the agent's final message of a turn; action = an action the
// orchestrator's assistant is about to take (see docs/orch-host.md).
export type EventType = 'content' | 'command' | 'message' | 'action';

/** Tool name of message events. Rules must name it in appliesTo.tools to see them. */
export const FINAL_MESSAGE_TOOL = 'FinalMessage';

/** Tool names of orchestrator actions, by action type. Opt-in like FinalMessage. */
export const ORCH_ACTION_TOOLS: Record<string, string> = {
  'chat.send': 'ChatSend',
  'chat.spawn': 'ChatSpawn',
  'chat.kill': 'ChatKill',
  'chat.promote': 'ChatPromote',
  'recipe.start': 'RecipeStart',
  'recipe.answer': 'RecipeAnswer',
  'plugin.tool': 'PluginTool',
  'rule.change': 'RuleChange',
};

/**
 * An action the orchestrator's assistant is about to take: the stdin of
 * `minos check --host orch`. Documented in docs/orch-host.md.
 */
export type OrchAction =
  | { type: 'chat.send'; project: string; chat?: string; harness?: string; text: string }
  | { type: 'chat.spawn'; project: string; harness: string; kind: 'work' | 'ask'; prompt: string; preset?: string }
  | { type: 'chat.kill'; project: string; chat: string; reason?: string }
  | { type: 'chat.promote'; project?: string; chat: string }
  // inputs: usually an object of named values; text: the caller's own join of them (optional)
  | { type: 'recipe.start'; project?: string; recipe: string; inputs?: unknown; text?: string }
  | { type: 'recipe.answer'; project?: string; decision: string; text: string }
  | { type: 'plugin.tool'; project?: string; plugin: string; tool: string; args?: unknown }
  | {
      type: 'rule.change';
      project?: string;
      change: 'add' | 'update' | 'enable' | 'disable' | 'delete';
      scope: 'global' | 'project';
      ruleId: string;
      rule?: unknown;
      reason?: string;
    };

/** Input to a single evaluation (CLI stdin JSON, or direct module call). */
export interface CheckInput {
  event: EventType;
  tool: string;
  path?: string;      // file path, for content events
  // The text keyword/regex triggers match: file content for content events,
  // the final message for message events, the action's text for action events.
  content?: string;
  command?: string;   // shell command, for command events
  action?: OrchAction | { type: string; [key: string]: unknown }; // action events: shown whole to the judge
  cwd?: string;       // project root; defaults to process.cwd()
  sessionId?: string; // used to key the session-scoped tooling cache
}

/** Output of a single evaluation. Adapters translate this into host schemas. */
export interface Decision {
  decision: 'allow' | 'warn' | 'block';
  reason?: string;
  ruleId?: string;
}

export type Trigger =
  | { type: 'contains'; patterns: string[] } // case-insensitive substring, any match
  | { type: 'regex'; patterns: string[] }    // any regex match
  // prompt = path to a prompt file, relative to the config file that defined the rule;
  // promptText = inline prompt (takes precedence when both are set);
  // model = per-rule judge model override (inherits the config default when absent)
  | { type: 'llm-judge'; context?: 'tooling'; prompt?: string; promptText?: string; model?: string };

export interface Rule {
  id: string;
  summary?: string;  // one-line description shown in the config UI
  enabled?: boolean; // false = rule is kept in config but never evaluated; default true
  appliesTo: {
    // e.g. ["Edit", "Write"] or ["Bash"]. Omitted = every command and edit.
    // FinalMessage and orchestrator actions (ChatSend, ChatSpawn, ChatKill,
    // ChatPromote, RecipeStart, RecipeAnswer, PluginTool or "<plugin>.<tool>",
    // RuleChange, or any action's own type such as "chat.send") only match
    // when named here.
    tools?: string[];
    pathGlob?: string[];     // content events: any glob must match input.path
    commandMatch?: string[]; // command events: any substring must appear in input.command
  };
  trigger: Trigger;
  action: 'block' | 'warn';
  message?: string;
}

export interface DeclaredTool {
  name: string;
  description: string;
}

export interface ToolingConfig {
  discover?: { sources?: string[]; cache?: 'session' };
  describe?: ('declared' | 'tldr' | 'help' | 'man')[];
  declare?: DeclaredTool[];
}

/** How to invoke the judge model. argv array; prompt is piped via stdin. */
export interface JudgeConfig {
  command?: string[]; // default: ["claude", "-p", "--model", <model>]; overrides `model` entirely
  model?: string;     // model for the default command; default "claude-haiku-4-5-20251001"
  timeoutMs?: number; // default 30000
}

export type DisableEntry = string | { id: string; reason?: string };

/** Shape of a rules.jsonc file (global or project). */
export interface ConfigFile {
  rules?: Rule[];
  disable?: DisableEntry[]; // project config only: drop these global rules
  tooling?: ToolingConfig;
  judge?: JudgeConfig;
}

export type RuleSource = 'global' | 'project' | 'project-override';

export interface ResolvedRule extends Rule {
  source: RuleSource;
  /** Absolute dir of the config file that defined this rule (for resolving prompt paths). */
  configDir: string;
}

export interface DisabledRule {
  rule: Rule;
  reason?: string;
}

/** Result of loading + merging global and project config. */
export interface MergedConfig {
  rules: ResolvedRule[];
  disabled: DisabledRule[]; // global rules dropped by project `disable`, for UI display
  tooling: ToolingConfig;
  judge: JudgeConfig;
  globalPath: string;  // path of global rules.jsonc (may not exist)
  projectPath: string; // path of project rules.jsonc (may not exist; '' when loaded global-only)
}
