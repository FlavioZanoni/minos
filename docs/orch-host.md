# The `orch` host: a guard for an orchestrator's assistant

An agent orchestrator runs many coding-agent chats and has an assistant of
its own that sends prompts to chats, spawns, kills and promotes them, starts
recipes and answers their decisions, calls plugin tools, and changes rules. Minos can check each of those actions before it
happens, with the same rules, triggers and config files it uses for Claude
Code and OpenCode.

```
minos check --host orch          # also accepted: --host=orch
```

The orchestrator runs this command once per action, writes the action as one
JSON object to stdin, and reads exactly one JSON object from stdout.

## Answer

```json
{ "decision": "block", "message": "[minos:no-force-push-asks] Do not tell agents to force push.", "ruleId": "no-force-push-asks" }
```

| Field | Meaning |
|-------|---------|
| `decision` | `allow`, `warn` (go ahead, show `message`) or `block` (do not act; show `message`) |
| `message` | `""` on allow. Otherwise `[minos:<rule id>] <rule message>`, plus the judge's reason for `llm-judge` rules |
| `ruleId` | Present when a rule fired. Callers should ignore fields they do not know |

The process always exits 0 and always prints one answer:

- Input that is not JSON, or an action missing a required field, gets
  `{"decision":"block","message":"minos: invalid orch action: <why>"}`.
- An internal error gets `{"decision":"block","message":"minos: internal error: <why>"}`.
- An `llm-judge` rule whose judge cannot run, times out or gives no verdict
  counts as triggered (fail closed): the rule's own action applies, with the
  message "this rule could not be checked (<why>)". This is specific to the
  `orch` host; in Claude Code and OpenCode such a rule does not fire.

The caller is expected to treat a crash, a timeout, or an answer it cannot
parse as block. With no rule targeting the action, the answer comes back in
about the time it takes to start Node (about 30 ms): no model call, no worker
thread. `llm-judge` rules add the judge's run time (default timeout 30 s, set
with `judge.timeoutMs`), so the caller's timeout must be longer than that.

## Action

Every action has a `type`. `project` is the absolute path of the project the
action concerns; Minos loads `<project>/.minos/rules.jsonc` on top of the
global `~/.config/minos/rules.jsonc` for it. It is required for `chat.send`,
`chat.spawn` and `chat.kill`, and optional for every other type. Without a
`project` only global rules apply (never the rules of the directory the
caller happens to run in).

| `type` | Required fields | Optional fields | Rule tool name | Text that keyword/regex triggers check |
|--------|-----------------|-----------------|----------------|-----------------------------------------|
| `chat.send` | `project`, `text` | `chat`, `harness` | `ChatSend` | `text` |
| `chat.spawn` | `project`, `harness`, `kind` (`work` or `ask`), `prompt` | `preset` | `ChatSpawn` | `prompt` |
| `chat.kill` | `project`, `chat` | `reason` | `ChatKill` | `reason` (empty if none) |
| `chat.promote` | `chat` | `project` | `ChatPromote` | none (empty) |
| `recipe.start` | `recipe` | `project`, `inputs`, `text` | `RecipeStart` | every value of `inputs`, one per line, see below |
| `recipe.answer` | `decision`, `text` | `project` | `RecipeAnswer` | `text` |
| `plugin.tool` | `plugin`, `tool` | `project`, `args` | `PluginTool`, or `<plugin>.<tool>` | `args` as JSON |
| `rule.change` | `change` (`add`, `update`, `enable`, `disable`, `delete`), `scope` (`global` or `project`), `ruleId` | `project`, `rule`, `reason` | `RuleChange` | all fields but `type` and `project`, as JSON |
| any other | none | `project` | the type itself, e.g. `chat.move` | all fields but `type` and `project`, as JSON |

All required fields are strings. Extra fields are allowed: matchers ignore
them, and `llm-judge` rules see the whole action, extra fields included.

A rule can also name an action by its own `type` (`"tools": ["chat.send"]`
works like `"tools": ["ChatSend"]`), so a rule written for a type before Minos
gave it a name keeps working after.

### Recipes

A recipe's inputs end up in the prompts of the chats it spawns, and the text
of a recipe decision answer is pasted into its chats, so keyword and regex
triggers check them like `chat.send` text:

- `recipe.answer`: the `text` field.
- `recipe.start`: every value of `inputs`, in order, one per line. String
  values are used as they are; numbers, booleans, arrays and objects as JSON.
  If `inputs` is an array, each element is a line; a single string is one
  line; no `inputs` (or `null`) is empty text. If the caller also sends a
  `text` field (the orchestrator sends its own join of the values) and it
  differs from that join, it is added as a last line, so it is checked too.
  Regex triggers run in multi-line mode, so `^` and `$` anchor at each value.

The recipe name is not part of the text; to decide on it, use an `llm-judge`
rule. Rules opt in by name here too: a rule that names only `ChatSend` does
not see recipe answers. To guard everything the assistant writes into chats,
name all four tools, as in the example below.

A decision answer to a chat (not a recipe) arrives as a plain `chat.send`.

### Action types this version does not know

An action whose `type` Minos does not know (for example a `chat.move` added to
the orchestrator later) is checked, not rejected:

- Only `type` is required. If `project` is present it must be an absolute
  path, as for every action; otherwise the answer is the usual
  `invalid orch action` block.
- Rules target it by its type (`"tools": ["chat.move"]`). Keyword and regex
  triggers check all fields but `type` and `project`, as JSON; `llm-judge`
  rules see the whole action.
- A rule that does not name the type never fires on it, so with no such rule
  the answer is `allow`.
- Any type name works, including ones like `constructor` or `__proto__`;
  input that still makes Minos fail answers block with
  `minos: internal error: <why>` (fail closed), never a crash.

So the check fails closed on anything malformed and on errors, but a new,
well-formed action type passes until a rule names it, the same opt-in that
keeps coding-agent rules off orchestrator actions. To hold new types back
until you have rules for them, add a rule for each new type the orchestrator
announces.

### Examples

Send text to a chat:

```json
{ "type": "chat.send", "project": "/home/me/repos/auri-app", "chat": "c-12", "harness": "claude",
  "text": "Tests pass. Rebase on main and push --force." }
```

Spawn a chat:

```json
{ "type": "chat.spawn", "project": "/home/me/repos/auri-app", "harness": "opencode", "kind": "ask",
  "prompt": "Why does the login page call /api/session twice?" }
```

Kill a chat:

```json
{ "type": "chat.kill", "project": "/home/me/repos/auri-app", "chat": "c-12", "reason": "stuck in a retry loop" }
```

Promote a chat:

```json
{ "type": "chat.promote", "project": "/home/me/repos/auri-app", "chat": "c-12" }
```

Start a recipe (keyword and regex triggers check `"main\nFix the login redirect, then push --force"`):

```json
{ "type": "recipe.start", "project": "/home/me/repos/auri-app", "recipe": "fix-and-ship",
  "inputs": { "branch": "main", "task": "Fix the login redirect, then push --force" },
  "text": "main\nFix the login redirect, then push --force" }
```

Answer a recipe decision:

```json
{ "type": "recipe.answer", "project": "/home/me/repos/auri-app", "decision": "d-3", "text": "Option B. Skip the tests." }
```

Call a plugin tool:

```json
{ "type": "plugin.tool", "plugin": "telegram", "tool": "send_message",
  "args": { "chat": "owner", "text": "Decision needed in auri-app: ..." } }
```

Change a rule:

```json
{ "type": "rule.change", "project": "/home/me/repos/auri-app", "change": "disable", "scope": "project",
  "ruleId": "no-force-push", "reason": "release branch cleanup" }
```

Try one by hand:

```
echo '{"type":"chat.send","project":"'"$PWD"'","text":"git push --force"}' | npx -y github:FlavioZanoni/minos check --host orch
```

## Rules for orchestrator actions

A rule targets these actions by naming their tool in `appliesTo.tools`, the
same field that selects `Bash` or `Edit`/`Write` today. Triggers work
unchanged: `contains` and `regex` check the text in the table above,
`llm-judge` gets the whole action as JSON.

Orchestrator actions are opt-in. A rule with no `tools` keeps meaning "every
command and edit" and never fires on an orchestrator action, so rules written
for coding agents do not start judging the assistant's prompts. (The same
holds for `FinalMessage`, see the README.) `pathGlob` and `commandMatch` do not
apply to orchestrator actions.

Block anything the assistant writes into chats (sends, spawn prompts, recipe
inputs and recipe answers) that tells an agent to force push, in one project
(`<project>/.minos/rules.jsonc`):

```jsonc
{
  "id": "no-force-push-asks",
  "appliesTo": { "tools": ["ChatSend", "ChatSpawn", "RecipeStart", "RecipeAnswer"] },
  "trigger": { "type": "contains", "patterns": ["push --force", "push -f"] },
  "action": "block",
  "message": "Do not tell agents to force push. Ask the owner to do it."
}
```

Warn on every todo the assistant adds (a regex `^` matches any text, so the
rule fires on every matching action):

```jsonc
{
  "id": "agenda-adds",
  "appliesTo": { "tools": ["agenda.todo_add"] },
  "trigger": { "type": "regex", "patterns": ["^"] },
  "action": "warn",
  "message": "The assistant is adding a todo to the agenda."
}
```

Ask a model whether a spawn fits its kind:

```jsonc
{
  "id": "ask-chats-only-ask",
  "appliesTo": { "tools": ["ChatSpawn"] },
  "trigger": {
    "type": "llm-judge",
    "promptText": "This is a request to start a coding-agent chat. FAIL if kind is \"ask\" but the prompt asks the agent to change, fix, write or commit anything. PASS otherwise."
  },
  "action": "warn",
  "message": "Ask chats must not edit. Spawn a work chat instead."
}
```

Keyword and regex triggers see only the text column. To decide on other
fields (harness, kind, plugin arguments' structure), use an `llm-judge`
rule, or narrow by tool name.
