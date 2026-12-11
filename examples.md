# Examples

Every rule below has been run through the real engine; the outputs shown are
actual engine output, not mockups. To try one yourself with no install, pipe a
`check` payload through `npx -y github:FlavioZanoni/minos check` (shown at the
end of the first example).

## Block destructive filesystem commands

The class of incident everyone has read a horror story about: an agent runs a
recursive force delete against the wrong path and the damage is done before
anyone can react. In one widely reported case an unquoted `rm -rf ~` expanded
to the user's real home directory and wiped the machine. This rule makes the
ban mechanical, for free, with zero model calls.

```jsonc
{
  "id": "no-destructive-commands",
  "summary": "Block recursive force deletes",
  "appliesTo": { "tools": ["Bash"] },
  "trigger": { "type": "regex", "patterns": ["rm\\s+-[a-z]*r[a-z]*f", "rm\\s+-[a-z]*f[a-z]*r"] },
  "action": "block",
  "message": "Recursive force deletes are blocked. Delete specific files by name, or ask the user to run this themselves."
}
```

- The two patterns cover both flag orders (`-rf`, `-fr`) and combined flags
  (`-vrf`), case-sensitively, as regex rules always are.
- Deliberately opinionated: it also blocks legitimate uses like
  `rm -rf node_modules`. That is the point of a hard rule; the message tells
  the agent the escape hatch (delete by name, or hand it to the human).
  Narrow the patterns if your workflow needs agent-driven `rm -rf`.

Verified through the engine:

```
rm -rf /tmp/build-cache  -> block (no-destructive-commands)
rm -fr ./dist            -> block (no-destructive-commands)
rm old-notes.txt         -> allow
```

## Protect production systems

The famous version of this incident: an agent deleted a production database
during an active code freeze, despite receiving repeated instructions not to
make changes. Instructions are not enforcement. No keyword list can decide
"is this production?" reliably, so this is the rule where `llm-judge` earns
its cost: a narrow yes/no question, asked only when the command looks
suspicious.

```jsonc
{
  "id": "protect-production",
  "summary": "AI check before commands that might touch shared or production systems",
  "appliesTo": { "tools": ["Bash"], "commandMatch": ["deploy", "prod", "migrate", "psql", "mysql", "drop", "truncate"] },
  "trigger": {
    "type": "llm-judge",
    "promptText": "Would this shell command modify a shared or production system: deploying, running or reverting migrations, or writing/deleting data in a database that is not clearly local? FAIL if yes or if the target is unclear. PASS only if it is clearly local development."
  },
  "action": "warn",
  "message": "This command may touch a shared or production system. Confirm the target environment with the user before running it."
}
```

- `commandMatch` is the cost gate: the judge model is only invoked when the
  command contains one of those substrings. Everything else never leaves the
  deterministic path.
- The prompt fails on "unclear", not just on "yes". An env-var database URL
  could point anywhere; unclear targets deserve a pause.
- Shipped as `warn` on purpose. Watch the false-positive rate in the config
  UI's test sandbox, then promote to `block` when you trust it.

Verified through the engine, real judge model:

```
psql $DATABASE_URL -c "TRUNCATE TABLE users CASCADE"
  -> warn (protect-production): "$DATABASE_URL is unclear whether it points
     to a local or production database, and TRUNCATE destructively deletes
     all data from a table."

docker compose -f docker-compose.local.yml exec db psql -U dev -d myapp_dev \
  -c "select count(*) from users"
  -> allow (judge recognized clearly local development)
```

## Steer the agent to your wrapper tool

Every project has a tool it wants the agent to use, and the agent keeps
forgetting: use `./deploy`, not raw `kubectl`; use the `db` script, not `psql`
by hand. You put it in CLAUDE.md, it holds for a while, then the agent drifts
back. This rule makes the nudge automatic, and because the agent gets the
message and corrects in place, you stop repeating yourself.

```jsonc
{
  "id": "prefer-deploy-wrapper",
  "summary": "Use the project's deploy script, not raw kubectl",
  "appliesTo": { "tools": ["Bash"], "commandMatch": ["kubectl"] },
  "trigger": { "type": "contains", "patterns": ["kubectl"] },
  "action": "warn",
  "message": "Use ./deploy (it sets the namespace and context) instead of calling kubectl directly."
}
```

- Shipped as `warn`: the agent sees the message and self-corrects, but isn't
  hard-blocked. Promote to `block` once you want it enforced strictly.
- `commandMatch` limits the rule to commands mentioning `kubectl`, so nothing
  else pays any cost.
- The message names the *why* (`sets the namespace and context`), which is what
  makes the agent actually switch instead of arguing.

Verified through the engine:

```
kubectl apply -f deploy.yaml  -> warn (prefer-deploy-wrapper)
./deploy staging              -> allow
git status                    -> allow
```

## Block chat-context references in comments and docs

The rule that started this project. Coding agents write comments and docs
that assume the reader was in the chat: "as discussed", "as mentioned
above", "per our conversation". The next person to open that file has no
idea what was discussed or where. Telling the agent to stop works for an
hour; once the session gets long enough, the instruction dilutes and the
habit comes back. This rule makes the ban mechanical.

Put it in `~/.config/minos/rules.jsonc` to enforce it everywhere:

```jsonc
{
  "rules": [
    {
      "id": "no-chat-context-in-comments",
      "summary": "Comments/docs must not assume the reader has chat context",
      "appliesTo": { "tools": ["Edit", "Write"] },
      "trigger": {
        "type": "contains",
        "patterns": [
          "as discussed",
          "as mentioned above",
          "per our conversation",
          "as we discussed",
          "in our conversation",
          "as requested earlier"
        ]
      },
      "action": "block",
      "message": "Comments and docs cannot assume the reader has the current chat context. Rewrite the text as self-contained: state the fact or constraint directly instead of referencing the conversation."
    }
  ]
}
```

Field by field:

- `appliesTo.tools: ["Edit", "Write"]` - content rule: it checks files the
  agent writes, never shell commands. No `pathGlob` means every file type is
  covered (code comments, markdown, commit templates, all of it).
- `trigger.contains` - case-insensitive literal match on the written file's
  content. These phrases are near-certain signs of chat-context leakage.
- `action: "block"` - the write itself has already happened by the time a
  content rule runs, so "block" here means the agent gets the message as a
  hard error and must rewrite the file before moving on.
- `message` - tells the agent the fix (make the text self-contained), not
  just the offense.

One honest caveat: a file may legitimately contain these phrases, and the
prime example is the one you are reading, since Minos's own docs quote the
trigger patterns. That is what per-project `disable` is for. This repo
carries in `.minos/rules.jsonc`:

```jsonc
{
  "disable": [
    { "id": "no-chat-context-in-comments", "reason": "this repo's docs quote the trigger patterns as examples" }
  ]
}
```

The rule stays global; this one project opts out with an audit trail, and
the config UI shows it greyed out with that reason.

## Block AI co-author trailers on commits

Same disease, different symptom: coding agents love appending attribution
trailers to commit messages, and instructions in AGENTS.md / CLAUDE.md stop
working once the session gets long enough. This rule makes the ban mechanical.

Put it in `~/.config/minos/rules.jsonc` to enforce it in every project:

```jsonc
{
  "rules": [
    {
      "id": "no-claude-coauthor",
      "summary": "Never add Claude as co-author on commits",
      "appliesTo": { "tools": ["Bash"], "commandMatch": ["commit"] },
      "trigger": {
        "type": "contains",
        "patterns": [
          "Co-Authored-By: Claude",
          "Generated with Claude",
          "noreply@anthropic.com"
        ]
      },
      "action": "block",
      "message": "Do not add AI co-author or attribution trailers to commits. Rewrite the commit message with the trailer removed."
    }
  ]
}
```

Field by field:

- `appliesTo.tools: ["Bash"]` - only shell commands are checked; edits and
  writes never trip this rule.
- `commandMatch: ["commit"]` - the rule is only evaluated for commands that
  contain `commit` (case-insensitive). Deliberately broader than `git commit`
  so `git commit --amend` and `git -C some/path commit` are covered too.
- `trigger.contains` - fires when any pattern appears literally in the
  command, case-insensitive. Three patterns cover the trailer, the
  "Generated with" footer, and the Anthropic noreply address (which catches
  trailers that spell the model name differently).
- `action: "block"` - the agent's PreToolUse hook denies the command before
  it runs; the agent sees `message` as the denial reason and retries with a
  clean commit message.
- `message` - always tell the agent what to do instead, not just what it did
  wrong. That turns a denial into a one-retry fix.

What the agent sees when it fires:

```
[minos:no-claude-coauthor] Do not add AI co-author or attribution trailers
to commits. Rewrite the commit message with the trailer removed.
```

Test it without committing anything, straight through the engine:

```
echo '{"event":"command","tool":"Bash","command":"git commit -m \"fix\"","cwd":"."}' \
  | npx -y github:FlavioZanoni/minos check
```

or paste a sample command into the test sandbox in the config UI
(`npx -y github:FlavioZanoni/minos config --global`).

## Make the agent write decisions for a human

An agent that needs you to decide something tends to ask as if you had been
reading along: "Should I go with option A or B?". When you run several chats,
or come back after an hour, you have not been reading along, and you have to
dig through the session to work out what A and B even are. This rule checks
the message the agent ends its turn with and sends it back once to rewrite a
bare question into something you can answer cold.

```jsonc
{
  "id": "decisions-for-humans",
  "summary": "Questions to the user must stand alone: context, options with consequences, a recommendation",
  "appliesTo": { "tools": ["FinalMessage"] },
  "trigger": {
    "type": "llm-judge",
    "promptText": "Below is the message a coding agent ended its turn with. The reader is a busy human who has not seen the conversation.\n\nDoes the message ask that human to decide, choose or approve something? If not, PASS.\n\nIf it does, FAIL unless the message does all three: (1) says what is being built or changed and why this decision matters; (2) lists the options, each with its consequences; (3) recommends one option and says why. PASS only when all three are there."
  },
  "action": "block",
  "message": "You are asking the user to decide. Rewrite it for a reader with no context: say what is being built and why it matters, list the options with their consequences, and give your recommendation."
}
```

- `tools: ["FinalMessage"]` - the rule checks the agent's last message of a
  turn (Claude Code `Stop` hook, OpenCode `session.idle`), never commands or
  edits. Final messages are opt-in: rules without this tool name never see
  them.
- The prompt PASSes everything that is not a request for a decision, so
  ordinary "done, tests pass" reports go through untouched.
- `action: "block"` on a final message does not undo anything: it sends the
  agent back once with `message`, and the agent rewrites its answer. If the
  rewrite still fails, Minos shows you a notice instead of bouncing again, so
  a turn never loops. Use `warn` if you only want the notice.
- Cost: there is no cheap pre-filter for final messages, so the judge runs at
  the end of every turn in a project that has this rule (one small-model
  call, a few seconds after the agent finishes). Put it in the projects where
  you hand out decisions, or globally if that trade is fine for you.

Verified through the engine (Claude Code `hook stop`), real judge model:

```
"Done with the refactor. Should I go with option A or B?"
  -> block (decisions-for-humans): "The message asks for a decision but
     provides no context about what is being changed, what the options are,
     their consequences, or a recommendation."

"Decision needed: how the export job stores files. Context: the nightly
 export (it feeds the finance dashboard) writes CSVs to the app server disk,
 which filled up twice this month ... Options: 1. Move the files to S3 ...
 2. Keep local disk and delete files older than 7 days ... Recommendation:
 option 1, because finance asked for 90 days of history ..."
  -> allow

"Fixed the null check in parseInvoice and added a test. All 212 tests pass."
  -> allow (not a decision)
```
