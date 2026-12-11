import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { matchesRule } from '../dist/matchers.js';
import { MinosPlugin } from '../dist/opencode.js';

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

const RULES = {
  rules: [
    { id: 'decisions-for-humans', appliesTo: { tools: ['FinalMessage'] },
      trigger: { type: 'contains', patterns: ['which do you prefer'] },
      action: 'block', message: 'Write the decision for a human with no context.' },
    { id: 'no-todo-in-summary', appliesTo: { tools: ['FinalMessage'] },
      trigger: { type: 'contains', patterns: ['TODO'] }, action: 'warn', message: 'Summary mentions a TODO.' },
    { id: 'legacy-untargeted', appliesTo: {},
      trigger: { type: 'contains', patterns: ['done'] }, action: 'block', message: 'legacy' },
  ],
};

function project(rules = RULES) {
  const dir = mkdtempSync(join(tmpdir(), 'minos-final-'));
  mkdirSync(join(dir, 'xdg'));
  mkdirSync(join(dir, '.minos'));
  writeFileSync(join(dir, '.minos', 'rules.jsonc'), JSON.stringify(rules));
  return dir;
}

test('FinalMessage is opt-in: untargeted and tool rules do not see final messages', () => {
  const input = { event: 'message', tool: 'FinalMessage', content: 'done' };
  const rule = (appliesTo) => ({ id: 'r', appliesTo, trigger: { type: 'contains', patterns: ['done'] }, action: 'block' });
  assert.equal(matchesRule(rule({}), input), false);
  assert.equal(matchesRule(rule({ tools: ['Edit', 'Write'] }), input), false);
  assert.equal(matchesRule(rule({ tools: ['FinalMessage'] }), input), true);
});

/* ---------- Claude Code: minos hook stop ---------- */

function stop(dir, body) {
  return spawnSync('node', [CLI, 'hook', 'stop'], {
    input: typeof body === 'string' ? body : JSON.stringify({ session_id: 's', cwd: dir, hook_event_name: 'Stop', ...body }),
    cwd: dir, encoding: 'utf8',
    env: { ...process.env, XDG_CONFIG_HOME: join(dir, 'xdg') },
  });
}

test('cli hook stop', async (t) => {
  const dir = project();
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  await t.test('block makes Claude continue with the rule message', () => {
    const r = stop(dir, { stop_hook_active: false, last_assistant_message: 'A or B, which do you prefer?' });
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.decision, 'block');
    assert.match(out.reason, /\[minos:decisions-for-humans\] Write the decision/);
  });

  await t.test('while stop_hook_active, block only tells the user (one bounce per turn)', () => {
    const r = stop(dir, { stop_hook_active: true, last_assistant_message: 'A or B, which do you prefer?' });
    assert.equal(r.status, 0);
    const out = JSON.parse(r.stdout);
    assert.equal(out.decision, undefined);
    assert.match(out.systemMessage, /still fails after one rewrite: \[minos:decisions-for-humans\]/);
  });

  await t.test('warn tells the user and lets Claude stop', () => {
    const out = JSON.parse(stop(dir, { stop_hook_active: false, last_assistant_message: 'Shipped. One TODO left.' }).stdout);
    assert.equal(out.decision, undefined);
    assert.match(out.systemMessage, /^\[minos:no-todo-in-summary\]/);
  });

  await t.test('a clean message (and an untargeted legacy rule) prints nothing', () => {
    const r = stop(dir, { stop_hook_active: false, last_assistant_message: 'All done, tests pass.' });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, '');
  });

  await t.test('no last_assistant_message (older Claude Code) or bad JSON: exit 0, no output', () => {
    for (const body of [{ stop_hook_active: false }, 'not json']) {
      const r = stop(dir, body);
      assert.equal(r.status, 0);
      assert.equal(r.stdout, '');
    }
  });

  await t.test('llm-judge rules get the final message in its own fenced section', () => {
    const seen = join(dir, 'judge-input.txt');
    writeFileSync(join(dir, '.minos', 'rules.jsonc'), JSON.stringify({
      judge: { command: ['sh', '-c', `cat > '${seen}'; echo "FAIL: no recommendation"`] },
      rules: [{ id: 'judge-final', appliesTo: { tools: ['FinalMessage'] },
        trigger: { type: 'llm-judge', promptText: 'Does it recommend an option?' }, action: 'block' }],
    }));
    const msg = 'Pick one:\n```\nA\n```\nor B?';
    const out = JSON.parse(stop(dir, { stop_hook_active: false, last_assistant_message: msg }).stdout);
    assert.equal(out.decision, 'block');
    assert.match(out.reason, /no recommendation/);
    const prompt = readFileSync(seen, 'utf8');
    assert.match(prompt, /## The agent's final message of this turn/);
    // the message's own ``` must not close the fence early
    assert.ok(prompt.includes('````\nPick one:\n```\nA\n```\nor B?\n````'));
  });
});

/* ---------- OpenCode: session.idle ---------- */

function fakeClient(messages, { parentID } = {}) {
  const calls = { prompts: [], toasts: [], messageReads: 0 };
  return {
    calls,
    session: {
      get: async () => ({ data: { id: 's1', parentID } }),
      messages: async () => { calls.messageReads++; return { data: messages }; },
      promptAsync: async (args) => { calls.prompts.push(args); return { data: undefined }; },
    },
    tui: { showToast: async (args) => { calls.toasts.push(args); return { data: true }; } },
  };
}
const user = (text) => ({ info: { role: 'user' }, parts: [{ type: 'text', text }] });
const assistant = (text, extra = {}) => ({ info: { role: 'assistant', ...extra }, parts: [{ type: 'step-start' }, { type: 'text', text }] });
const idle = { event: { type: 'session.idle', properties: { sessionID: 's1' } } };

test('opencode adapter: final message on session.idle', async (t) => {
  const dir = project();
  process.env.XDG_CONFIG_HOME = join(dir, 'xdg');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = async (messages, opts) => {
    const client = fakeClient(messages, opts);
    const hooks = await MinosPlugin({ directory: dir, client });
    await hooks.event(idle);
    return client.calls;
  };

  await t.test('block sends one rewrite prompt', async () => {
    const calls = await run([user('build it'), assistant('A or B, which do you prefer?')]);
    assert.equal(calls.prompts.length, 1);
    assert.equal(calls.prompts[0].path.id, 's1');
    assert.match(calls.prompts[0].body.parts[0].text, /^\[minos: final message check\] \[minos:decisions-for-humans\]/);
  });

  await t.test('a turn opened by that prompt is not bounced again, only toasted', async () => {
    const calls = await run([
      user('build it'), assistant('which do you prefer?'),
      user('[minos: final message check] [minos:decisions-for-humans] ...'), assistant('Still: which do you prefer?'),
    ]);
    assert.equal(calls.prompts.length, 0);
    assert.equal(calls.toasts.length, 1);
    assert.match(calls.toasts[0].body.message, /still fails after one rewrite/);
  });

  await t.test('warn shows a toast and sends nothing', async () => {
    const calls = await run([user('x'), assistant('Shipped, one TODO left.')]);
    assert.equal(calls.prompts.length, 0);
    assert.match(calls.toasts[0].body.message, /no-todo-in-summary/);
  });

  await t.test('skips subagent sessions, errored turns and turns not ending in a reply', async () => {
    assert.equal((await run([user('x'), assistant('which do you prefer?')], { parentID: 'p' })).prompts.length, 0);
    assert.equal((await run([user('x'), assistant('which do you prefer?', { error: { name: 'MessageAbortedError' } })])).prompts.length, 0);
    assert.equal((await run([assistant('which do you prefer?'), user('stop')])).prompts.length, 0);
  });

  await t.test('other events are ignored', async () => {
    const client = fakeClient([user('x'), assistant('which do you prefer?')]);
    const hooks = await MinosPlugin({ directory: dir, client });
    await hooks.event({ event: { type: 'session.status', properties: { sessionID: 's1' } } });
    assert.equal(client.calls.messageReads, 0);
  });

  await t.test('no FinalMessage rules: no API calls at all (fast path)', async () => {
    writeFileSync(join(dir, '.minos', 'rules.jsonc'), JSON.stringify({ rules: [RULES.rules[2]] }));
    const calls = await run([user('x'), assistant('which do you prefer? done')]);
    assert.equal(calls.messageReads, 0);
    assert.equal(calls.prompts.length, 0);
  });

  await t.test('no SDK client: unsupported, silently skipped', async () => {
    const hooks = await MinosPlugin({ directory: dir });
    await hooks.event(idle);
  });
});
