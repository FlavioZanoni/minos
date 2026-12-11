import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { orchInput } from '../dist/orch.js';
import { matchesRule } from '../dist/matchers.js';

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

/* ---------- action -> engine input ---------- */

test('orchInput maps each action type to its tool name and text', () => {
  const p = '/abs/proj';
  const cases = [
    [{ type: 'chat.send', project: p, chat: 'c1', text: 'hello' }, 'ChatSend', 'hello'],
    [{ type: 'chat.spawn', project: p, harness: 'claude', kind: 'work', prompt: 'fix it' }, 'ChatSpawn', 'fix it'],
    [{ type: 'chat.kill', project: p, chat: 'c1', reason: 'stuck' }, 'ChatKill', 'stuck'],
    [{ type: 'chat.kill', project: p, chat: 'c1' }, 'ChatKill', ''],
    [{ type: 'plugin.tool', plugin: 'agenda', tool: 'todo_add', args: { title: 't' } }, 'PluginTool', '{"title":"t"}'],
    [{ type: 'rule.change', change: 'disable', scope: 'global', ruleId: 'r1', reason: 'noisy' }, 'RuleChange',
      '{"change":"disable","scope":"global","ruleId":"r1","reason":"noisy"}'],
  ];
  for (const [action, tool, text] of cases) {
    const r = orchInput(action);
    assert.ok(!('error' in r), JSON.stringify(r));
    assert.equal(r.input.event, 'action');
    assert.equal(r.input.tool, tool);
    assert.equal(r.input.content, text);
    assert.deepEqual(r.input.action, action);
  }
});

test('orchInput: project sets cwd; no project means global rules only', () => {
  assert.equal(orchInput({ type: 'chat.send', project: '/abs/p', text: 'x' }).cwd, '/abs/p');
  assert.equal(orchInput({ type: 'plugin.tool', plugin: 'a', tool: 'b' }).cwd, null);
});

test('orchInput rejects malformed actions', () => {
  const bad = [
    null, [], 'str', {},
    { type: 'chat.send', text: 'no project' },
    { type: 'chat.send', project: 'relative/dir', text: 'x' },
    { type: 'chat.spawn', project: '/p', harness: 'claude', kind: 'other', prompt: 'x' },
    { type: 'chat.kill', project: '/p' },
    { type: 'plugin.tool', plugin: 'a' },
    { type: 'rule.change', change: 'add', scope: 'global' },
    { type: 'plugin.tool', plugin: 'a', tool: 'b', project: 7 },
  ];
  for (const a of bad) assert.ok('error' in orchInput(a), `should reject ${JSON.stringify(a)}`);
});

test('orchInput keeps unknown action types targetable by their own name', () => {
  const r = orchInput({ type: 'chat.move', project: '/p', chat: 'c', group: 'g' });
  assert.equal(r.input.tool, 'chat.move');
  assert.equal(r.input.content, '{"chat":"c","group":"g"}');
});

/* ---------- rule selection ---------- */

const rule = (appliesTo) => ({ id: 'r', appliesTo, trigger: { type: 'contains', patterns: ['x'] }, action: 'block' });

test('action events are opt-in: untargeted and command/edit rules never match them', () => {
  const { input } = orchInput({ type: 'chat.send', project: '/p', text: 'x' });
  assert.equal(matchesRule(rule({}), input), false);
  assert.equal(matchesRule(rule({ commandMatch: ['x'] }), input), false);
  assert.equal(matchesRule(rule({ tools: ['Bash', 'Edit', 'Write'] }), input), false);
  assert.equal(matchesRule(rule({ tools: ['ChatSend'] }), input), true);
});

test('plugin tools match PluginTool or their qualified <plugin>.<tool> name', () => {
  const { input } = orchInput({ type: 'plugin.tool', plugin: 'agenda', tool: 'todo_add', args: {} });
  assert.equal(matchesRule(rule({ tools: ['PluginTool'] }), input), true);
  assert.equal(matchesRule(rule({ tools: ['agenda.todo_add'] }), input), true);
  assert.equal(matchesRule(rule({ tools: ['agenda.todo_done'] }), input), false);
});

test('existing rules still match commands and edits exactly as before', () => {
  const cmd = { event: 'command', tool: 'Bash', command: 'git push' };
  const edit = { event: 'content', tool: 'Write', path: 'a.md', content: 'x' };
  assert.equal(matchesRule(rule({}), cmd), true);
  assert.equal(matchesRule(rule({}), edit), true);
  assert.equal(matchesRule(rule({ tools: ['Bash'] }), cmd), true);
  assert.equal(matchesRule(rule({ tools: ['ChatSend'] }), cmd), false);
});

/* ---------- CLI: minos check --host orch ---------- */

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'minos-orch-'));
  const proj = join(dir, 'proj');
  mkdirSync(join(dir, 'xdg', 'minos'), { recursive: true });
  mkdirSync(join(proj, '.minos'), { recursive: true });
  writeFileSync(join(dir, 'xdg', 'minos', 'rules.jsonc'), JSON.stringify({
    rules: [
      { id: 'global-agenda', appliesTo: { tools: ['agenda.todo_add'] },
        trigger: { type: 'regex', patterns: ['^'] }, action: 'warn', message: 'adding a todo' },
    ],
  }));
  writeFileSync(join(proj, '.minos', 'rules.jsonc'), JSON.stringify({
    rules: [
      { id: 'no-force-push-asks', appliesTo: { tools: ['ChatSend', 'ChatSpawn'] },
        trigger: { type: 'contains', patterns: ['push --force'] }, action: 'block', message: 'No force pushes.' },
      { id: 'untargeted', appliesTo: {},
        trigger: { type: 'contains', patterns: ['hello'] }, action: 'block', message: 'legacy rule' },
    ],
  }));
  return { dir, proj };
}

function orch(stdin, dir, args = ['check', '--host', 'orch']) {
  const r = spawnSync('node', [CLI, ...args], {
    input: stdin, cwd: dir, encoding: 'utf8',
    env: { ...process.env, XDG_CONFIG_HOME: join(dir, 'xdg') },
  });
  return r;
}

test('cli check --host orch', async (t) => {
  const { dir, proj } = setup();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const answer = (action, args) => {
    const r = orch(typeof action === 'string' ? action : JSON.stringify(action), dir, args);
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout.trim().split('\n');
    assert.equal(lines.length, 1, 'exactly one JSON answer on stdout');
    return JSON.parse(lines[0]);
  };

  await t.test('blocks a send that matches a project rule', () => {
    const a = answer({ type: 'chat.send', project: proj, chat: 'c1', text: 'now git push --force origin main' });
    assert.equal(a.decision, 'block');
    assert.match(a.message, /^\[minos:no-force-push-asks\] No force pushes\./);
    assert.equal(a.ruleId, 'no-force-push-asks');
  });

  await t.test('checks the spawn prompt', () => {
    const a = answer({ type: 'chat.spawn', project: proj, harness: 'claude', kind: 'work', prompt: 'then push --force' });
    assert.equal(a.decision, 'block');
  });

  await t.test('allows a clean action with an empty message', () => {
    assert.deepEqual(answer({ type: 'chat.send', project: proj, text: 'run the tests' }), { decision: 'allow', message: '' });
  });

  await t.test('an untargeted legacy rule does not fire on orch actions', () => {
    assert.equal(answer({ type: 'chat.send', project: proj, text: 'hello there' }).decision, 'allow');
  });

  await t.test('project rules apply only to their project; global rules apply without one', () => {
    const other = join(dir, 'other');
    mkdirSync(other);
    assert.equal(answer({ type: 'chat.send', project: other, text: 'push --force' }).decision, 'allow');
    const a = answer({ type: 'plugin.tool', plugin: 'agenda', tool: 'todo_add', args: { title: 'x' } });
    assert.equal(a.decision, 'warn');
    assert.equal(a.ruleId, 'global-agenda');
  });

  await t.test('--host=orch spelling works too', () => {
    assert.equal(answer({ type: 'chat.send', project: proj, text: 'push --force' }, ['check', '--host=orch']).decision, 'block');
  });

  await t.test('bad input answers block, never crashes', () => {
    for (const bad of ['not json', '', '{"type":"chat.send","text":"no project"}', '[1,2]']) {
      const a = answer(bad);
      assert.equal(a.decision, 'block');
      assert.match(a.message, /invalid orch action/);
    }
  });

  await t.test('unknown --host is a usage error', () => {
    const r = orch('{}', dir, ['check', '--host', 'nope']);
    assert.equal(r.status, 1);
  });

  await t.test('llm-judge rules see the whole action as JSON', () => {
    const seen = join(dir, 'judge-input.txt');
    writeFileSync(join(proj, '.minos', 'rules.jsonc'), JSON.stringify({
      judge: { command: ['sh', '-c', `cat > '${seen}'; echo "FAIL: spawns in codex need a reason"`] },
      rules: [{ id: 'judge-spawn', appliesTo: { tools: ['ChatSpawn'] },
        trigger: { type: 'llm-judge', promptText: 'Is this spawn justified?' }, action: 'warn' }],
    }));
    const a = answer({ type: 'chat.spawn', project: proj, harness: 'codex', kind: 'ask', prompt: 'why is X slow?' });
    assert.equal(a.decision, 'warn');
    assert.match(a.message, /spawns in codex need a reason/);
    const prompt = readFileSync(seen, 'utf8');
    assert.match(prompt, /## Pending orchestrator action/);
    assert.match(prompt, /"harness": "codex"/);
    assert.match(prompt, /"prompt": "why is X slow\?"/);
  });

  await t.test('a judge that gives no verdict counts as triggered (fail closed)', () => {
    const spawn = { type: 'chat.spawn', project: proj, harness: 'codex', kind: 'ask', prompt: 'x' };
    const rule = (action) => [{ id: 'judge-spawn', appliesTo: { tools: ['ChatSpawn'] },
      trigger: { type: 'llm-judge', promptText: 'Is this spawn justified?' }, action }];
    for (const command of [
      ['sh', '-c', 'cat >/dev/null; echo maybe'],
      ['sh', '-c', 'cat >/dev/null; exit 3'],
      ['/nonexistent/judge-binary'],
    ]) {
      writeFileSync(join(proj, '.minos', 'rules.jsonc'), JSON.stringify({ judge: { command }, rules: rule('block') }));
      const a = answer(spawn);
      assert.equal(a.decision, 'block', JSON.stringify(command));
      assert.match(a.message, /could not be checked/);
    }
    writeFileSync(join(proj, '.minos', 'rules.jsonc'), JSON.stringify({
      judge: { command: ['sh', '-c', 'cat >/dev/null; echo maybe'] }, rules: rule('warn') }));
    assert.equal(answer(spawn).decision, 'warn');
    writeFileSync(join(proj, '.minos', 'rules.jsonc'), JSON.stringify({
      judge: { command: ['sh', '-c', 'cat >/dev/null; echo PASS'] }, rules: rule('block') }));
    assert.equal(answer(spawn).decision, 'allow');
  });
});
