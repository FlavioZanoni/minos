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
    [{ type: 'chat.promote', project: p, chat: 'c1' }, 'ChatPromote', ''],
    [{ type: 'chat.promote', chat: 'c1' }, 'ChatPromote', ''],
    [{ type: 'recipe.start', project: p, recipe: 'ship', inputs: { branch: 'main', goal: 'fix login' } },
      'RecipeStart', 'main\nfix login'],
    [{ type: 'recipe.answer', project: p, decision: 'd1', text: 'go with option B' }, 'RecipeAnswer', 'go with option B'],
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
    { type: 'chat.promote', project: '/p' },
    { type: 'recipe.start', project: '/p', inputs: { a: 'b' } },
    { type: 'recipe.start', project: 'rel', recipe: 'r' },
    { type: 'recipe.answer', project: '/p', decision: 'd1' },
    { type: 'recipe.answer', project: '/p', text: 'yes' },
    { type: 'recipe.answer', project: '/p', decision: 'd1', text: 7 },
    { type: 'chat.move', project: 'relative' },
  ];
  for (const a of bad) assert.ok('error' in orchInput(a), `should reject ${JSON.stringify(a)}`);
});

test('orchInput keeps unknown action types targetable by their own name', () => {
  const r = orchInput({ type: 'chat.move', project: '/p', chat: 'c', group: 'g' });
  assert.equal(r.input.tool, 'chat.move');
  assert.equal(r.input.content, '{"chat":"c","group":"g"}');
});

test('recipe.start: keyword/regex triggers see every input value, one per line', () => {
  const text = (extra) => orchInput({ type: 'recipe.start', project: '/p', recipe: 'r', ...extra }).input.content;
  // strings as they are, anything else as JSON, in input order
  assert.equal(text({ inputs: { a: 'x', n: 3, ok: true, list: ['y'], obj: { k: 'v' } } }),
    'x\n3\ntrue\n["y"]\n{"k":"v"}');
  assert.equal(text({ inputs: ['one', 'two'] }), 'one\ntwo');
  assert.equal(text({ inputs: 'just a string' }), 'just a string');
  assert.equal(text({}), '');
  assert.equal(text({ inputs: null }), '');
  // the orchestrator's own join of the values is not repeated...
  assert.equal(text({ inputs: { a: 'x', b: 'y' }, text: 'x\ny' }), 'x\ny');
  // ...but a text that says something else is checked as well
  assert.equal(text({ inputs: { a: 'x' }, text: 'push --force' }), 'x\npush --force');
  assert.equal(text({ text: 'only text' }), 'only text');
});

test('unknown types named like Object.prototype keys are plain unknown types', () => {
  for (const type of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf']) {
    const r = orchInput(JSON.parse(`{"type":"${type}","project":"/p","x":1}`));
    assert.ok(!('error' in r), `${type}: ${JSON.stringify(r)}`);
    assert.equal(r.input.tool, type);
    assert.equal(r.input.content, '{"x":1}');
  }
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

test('every action also answers to its own type, so rules written for a raw type keep working', () => {
  const send = orchInput({ type: 'chat.send', project: '/p', text: 'x' }).input;
  assert.equal(matchesRule(rule({ tools: ['chat.send'] }), send), true);
  const promote = orchInput({ type: 'chat.promote', project: '/p', chat: 'c' }).input;
  assert.equal(matchesRule(rule({ tools: ['ChatPromote'] }), promote), true);
  assert.equal(matchesRule(rule({ tools: ['chat.promote'] }), promote), true);
  const answer = orchInput({ type: 'recipe.answer', project: '/p', decision: 'd', text: 'x' }).input;
  assert.equal(matchesRule(rule({ tools: ['RecipeAnswer'] }), answer), true);
  assert.equal(matchesRule(rule({ tools: ['ChatSend'] }), answer), false, 'opt-in by name, no implicit ChatSend');
  assert.equal(matchesRule(rule({}), answer), false);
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
      { id: 'no-force-push-asks', appliesTo: { tools: ['ChatSend', 'ChatSpawn', 'RecipeStart', 'RecipeAnswer'] },
        trigger: { type: 'contains', patterns: ['push --force'] }, action: 'block', message: 'No force pushes.' },
      { id: 'no-rm-rf-lines', appliesTo: { tools: ['RecipeStart'] },
        trigger: { type: 'regex', patterns: ['^rm -rf'] }, action: 'warn', message: 'An input starts with rm -rf.' },
      { id: 'send-only', appliesTo: { tools: ['ChatSend'] },
        trigger: { type: 'contains', patterns: ['send-only-marker'] }, action: 'block', message: 'send only' },
      { id: 'move-guard', appliesTo: { tools: ['chat.move'] },
        trigger: { type: 'contains', patterns: ['archive'] }, action: 'block', message: 'No moving to archive.' },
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

  await t.test('checks recipe answers and recipe inputs like chat.send text', () => {
    const ans = answer({ type: 'recipe.answer', project: proj, decision: 'd1', text: 'ok, git push --force it' });
    assert.equal(ans.decision, 'block');
    assert.equal(ans.ruleId, 'no-force-push-asks');
    const start = answer({ type: 'recipe.start', project: proj, recipe: 'ship',
      inputs: { goal: 'release', note: 'then push --force to main' }, text: 'release\nthen push --force to main' });
    assert.equal(start.decision, 'block');
    assert.equal(start.ruleId, 'no-force-push-asks');
    // regex triggers run per line (m flag), so ^ anchors at each input value
    const rm = answer({ type: 'recipe.start', project: proj, recipe: 'clean', inputs: { first: 'tidy up', cmd: 'rm -rf build' } });
    assert.equal(rm.decision, 'warn');
    assert.equal(rm.ruleId, 'no-rm-rf-lines');
    assert.deepEqual(answer({ type: 'recipe.start', project: proj, recipe: 'ship', inputs: { goal: 'release' } }),
      { decision: 'allow', message: '' });
    // a rule naming only ChatSend does not reach recipe answers
    assert.equal(answer({ type: 'recipe.answer', project: proj, decision: 'd1', text: 'send-only-marker' }).decision, 'allow');
    assert.equal(answer({ type: 'chat.send', project: proj, text: 'send-only-marker' }).decision, 'block');
  });

  await t.test('chat.promote is checked without a project too', () => {
    assert.deepEqual(answer({ type: 'chat.promote', chat: 'c1' }), { decision: 'allow', message: '' });
    assert.deepEqual(answer({ type: 'chat.promote', project: proj, chat: 'c1' }), { decision: 'allow', message: '' });
  });

  await t.test('unknown action types: one answer, matched by their own name, malformed ones blocked', () => {
    assert.deepEqual(answer({ type: 'chat.move', project: proj, chat: 'c1', group: 'active' }), { decision: 'allow', message: '' });
    assert.equal(answer({ type: 'chat.move', project: proj, chat: 'c1', group: 'archive' }).decision, 'block');
    for (const type of ['constructor', '__proto__', 'toString']) {
      assert.deepEqual(answer(`{"type":"${type}","project":${JSON.stringify(proj)}}`), { decision: 'allow', message: '' });
    }
    for (const bad of [{ type: 'chat.move', project: 'relative' }, { type: 'chat.move', project: 7 }, { type: '' }, { type: 3 }]) {
      const a = answer(bad);
      assert.equal(a.decision, 'block', JSON.stringify(bad));
      assert.match(a.message, /invalid orch action/);
    }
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
