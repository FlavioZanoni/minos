import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import plugin, { setup, patchTargets } from '../dist/opencode-server.js';

const RULES = [
  { id: 'no-coauthor', appliesTo: { tools: ['Bash'], commandMatch: ['git commit'] },
    trigger: { type: 'contains', patterns: ['Co-Authored-By: Claude'] },
    action: 'block', message: 'Strip the trailer.' },
  { id: 'no-force-push', appliesTo: { tools: ['Bash'], commandMatch: ['git push'] },
    trigger: { type: 'contains', patterns: ['--force'] },
    action: 'warn', message: 'Force push.' },
  { id: 'no-chat-context', appliesTo: { tools: ['Edit', 'Write'], pathGlob: ['**/*.md'] },
    trigger: { type: 'contains', patterns: ['as discussed'] },
    action: 'block', message: 'No chat context in docs.' },
  { id: 'todo-warn', appliesTo: { tools: ['Edit', 'Write'], pathGlob: ['**/*.md'] },
    trigger: { type: 'contains', patterns: ['TODO'] },
    action: 'warn', message: 'Leftover TODO.' },
];

function fixture(rules = RULES) {
  const dir = mkdtempSync(join(tmpdir(), 'rg-oc2-'));
  // isolate from the real user config: global lookup must not leak in
  process.env.XDG_CONFIG_HOME = join(dir, 'xdg');
  mkdirSync(join(dir, '.minos'));
  writeFileSync(join(dir, '.minos', 'rules.jsonc'), JSON.stringify({ rules }));
  return dir;
}

/** A fake of the OpenCode 2.x plugin api: records hooks, commands and session calls. */
function fakeApi(dir, { messages = [], parentID, noCommands = false } = {}) {
  const hooks = {};
  const commands = {};
  const calls = { synthetic: [], prompt: [], disposed: 0 };
  const registration = () => Promise.resolve({ dispose: () => { calls.disposed++; } });
  const api = {
    location: { directory: dir, project: { id: 'p', directory: dir, canonical: dir } },
    options: {},
    tool: { hook: (name, cb) => { hooks[`tool.${name}`] = cb; return registration(); } },
    session: {
      hook: (name, cb) => { hooks[`session.${name}`] = cb; return registration(); },
      get: async ({ sessionID }) => ({ id: sessionID, parentID }),
      context: async () => messages,
      synthetic: async (input) => { calls.synthetic.push(input); return {}; },
      prompt: async (input) => { calls.prompt.push(input); return {}; },
    },
    command: noCommands ? undefined : {
      transform: (cb) => { cb({ add: (c) => { commands[c.name] = c; } }); return registration(); },
    },
  };
  return { api, hooks, commands, calls };
}

const before = (tool, input, extra = {}) => ({ tool, input, sessionID: 's1', agent: 'build', messageID: 'm1', id: 'call_1', codemode: false, ...extra });
const done = (b, content = [{ type: 'text', text: 'ok' }]) => ({ ...b, status: 'completed', result: { content } });

test('opencode 2.x: default export is { id, setup }', () => {
  assert.strictEqual(plugin.id, 'minos');
  assert.strictEqual(typeof plugin.setup, 'function');
  assert.strictEqual(plugin.setup, setup);
});

test('opencode 2.x adapter: tool hooks', async (t) => {
  const dir = fixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { api, hooks } = fakeApi(dir);
  const dispose = await setup(api);
  assert.strictEqual(typeof dispose, 'function');
  const pre = hooks['tool.execute.before'];
  const post = hooks['tool.execute.after'];
  assert.ok(pre && post && hooks['session.experimental.idle'], 'registers before, after and idle hooks');

  await t.test('shell block throws with the rule message', async () => {
    await assert.rejects(
      () => pre(before('shell', { command: 'git commit -m "x\n\nCo-Authored-By: Claude <n@a>"' })),
      /minos:no-coauthor.*Strip the trailer/,
    );
  });

  await t.test('inner Code Mode calls are checked the same way', async () => {
    await assert.rejects(
      () => pre(before('shell', { command: 'git commit -m "Co-Authored-By: Claude"' }, { codemode: true })),
      /minos:no-coauthor/,
    );
  });

  await t.test('legacy bash name is mapped too', async () => {
    await assert.rejects(() => pre(before('bash', { command: 'git commit -m "Co-Authored-By: Claude"' })), /minos:no-coauthor/);
  });

  await t.test('clean shell passes; other tools and the execute wrapper are ignored', async () => {
    await pre(before('shell', { command: 'git status' }));
    await pre(before('read', { path: 'x' }));
    await pre(before('execute', { code: 'await tools.shell({ command: "git commit" })' }));
    await pre({}); // malformed input never throws
  });

  await t.test('shell warn passes and reaches the model with the result', async () => {
    const b = before('shell', { command: 'git push --force' }, { id: 'call_w' });
    await pre(b);
    const out = done(b);
    await post(out);
    assert.strictEqual(out.result.content.length, 2);
    assert.match(out.result.content[1].text, /minos:no-force-push/);
  });

  await t.test('write block: violation appended to the result, never thrown', async () => {
    writeFileSync(join(dir, 'notes.md'), 'As discussed, this does X.');
    const out = done(before('write', { path: 'notes.md', content: 'x' }));
    await post(out);
    assert.match(out.result.content.at(-1).text, /minos:no-chat-context.*written anyway/);
  });

  await t.test('edit warn appended; absolute path works', async () => {
    const p = join(dir, 'todo.md');
    writeFileSync(p, 'TODO: finish this');
    const out = done(before('edit', { path: p, oldString: 'a', newString: 'b' }), 'ok');
    await post(out);
    assert.deepStrictEqual(out.result.content[0], { type: 'text', text: 'ok' });
    assert.match(out.result.content[1].text, /minos:todo-warn/);
  });

  await t.test('a string output gets the note too (what a Code Mode script receives)', async () => {
    const out = done(before('write', { path: 'notes.md' }, { codemode: true }));
    out.result.output = 'Created file successfully: notes.md';
    await post(out);
    assert.match(out.result.output, /^Created file successfully: notes\.md\n\n\[minos:no-chat-context\]/);
    assert.strictEqual(out.result.content.length, 2);
  });

  await t.test('patch: added and updated (moved) files are checked', async () => {
    writeFileSync(join(dir, 'added.md'), 'as discussed');
    writeFileSync(join(dir, 'moved.md'), 'TODO');
    const patchText = [
      '*** Begin Patch',
      '*** Add File: added.md', '+as discussed',
      '*** Update File: old.md', '*** Move to: moved.md', '@@', '-x', '+TODO',
      '*** Delete File: gone.md',
      '*** End Patch',
    ].join('\n');
    const out = done(before('patch', { patchText }));
    await post(out);
    const texts = out.result.content.map((c) => c.text).join('\n');
    assert.match(texts, /minos:no-chat-context/);
    assert.match(texts, /minos:todo-warn/);
  });

  await t.test('failed calls, missing files and unknown tools change nothing', async () => {
    const errored = { ...before('write', { path: 'notes.md' }), status: 'error', error: { message: 'x' } };
    await post(errored);
    assert.strictEqual(errored.result, undefined);
    const missing = done(before('write', { path: 'nope.md' }));
    await post(missing);
    assert.strictEqual(missing.result.content.length, 1);
    writeFileSync(join(dir, 'notes.txt'), 'As discussed');
    const other = done(before('write', { path: 'notes.txt' }));
    await post(other);
    const read = done(before('read', { path: 'notes.md' }));
    await post(read);
    assert.strictEqual(other.result.content.length + read.result.content.length, 2);
    await post({}); // malformed input never throws
  });

  await t.test('dispose releases every registration', async () => {
    const { api: a2, calls } = fakeApi(dir);
    const d2 = await setup(a2);
    await d2();
    assert.strictEqual(calls.disposed, 4); // before, after, idle, commands
  });
});

test('opencode 2.x adapter: internal errors fail open', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rg-oc2-bad-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  process.env.XDG_CONFIG_HOME = join(dir, 'xdg');
  mkdirSync(join(dir, '.minos'));
  writeFileSync(join(dir, '.minos', 'rules.jsonc'), '{ this is not json');
  const { api, hooks } = fakeApi(dir);
  await setup(api);
  await hooks['tool.execute.before'](before('shell', { command: 'git commit -m "Co-Authored-By: Claude"' }));
  writeFileSync(join(dir, 'a.md'), 'as discussed');
  const out = done(before('write', { path: 'a.md' }));
  await hooks['tool.execute.after'](out);
  assert.strictEqual(out.result.content.length, 1);
  await hooks['session.experimental.idle']({ sessionID: 's1', background: [] });
});

test('opencode 2.x adapter: setup survives an api without hooks or commands', async () => {
  const dispose = await setup({});
  await dispose();
  const throwing = { tool: { hook: () => Promise.reject(new Error('nope')) } };
  await (await setup(throwing))();
});

/* ---------- final message on experimental.idle ---------- */

const FM_RULES = [
  { id: 'decision-format', appliesTo: { tools: ['FinalMessage'] },
    trigger: { type: 'contains', patterns: ['what do you think?'] },
    action: 'block', message: 'Give options and a recommendation.' },
  { id: 'no-sorry', appliesTo: { tools: ['FinalMessage'] },
    trigger: { type: 'contains', patterns: ['sorry'] },
    action: 'warn', message: 'No apologies.' },
];
const user = (text) => ({ id: 'u', type: 'user', text, time: { created: 1 } });
const assistant = (text, extra = {}) => ({
  id: 'a', type: 'assistant', agent: 'build', model: { id: 'm', providerID: 'p' },
  content: [{ type: 'reasoning', text: 'hmm' }, { type: 'text', text }], time: { created: 2 }, ...extra,
});

test('opencode 2.x adapter: final message on experimental.idle', async (t) => {
  const dir = fixture(FM_RULES);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  async function run(messages, opts = {}) {
    const f = fakeApi(dir, { messages, ...opts });
    await setup(f.api);
    await f.hooks['session.experimental.idle']({ sessionID: 's1', background: [] });
    return f.calls;
  }

  await t.test('block sends one synthetic rewrite request', async () => {
    const calls = await run([user('pick a db'), assistant('Postgres or Mongo, what do you think?')]);
    assert.strictEqual(calls.synthetic.length, 1);
    assert.strictEqual(calls.synthetic[0].sessionID, 's1');
    assert.match(calls.synthetic[0].text, /^\[minos: final message check\] \[minos:decision-format\]/);
    assert.strictEqual(calls.synthetic[0].metadata.source, 'minos');
  });

  await t.test('a turn opened by that request is not bounced again', async () => {
    const bounce = { id: 'y', type: 'synthetic', text: '[minos: final message check] x', metadata: { source: 'minos' } };
    const calls = await run([user('pick'), assistant('x'), bounce, assistant('still: what do you think?')]);
    assert.strictEqual(calls.synthetic.length, 0);
  });

  await t.test('warn sends nothing', async () => {
    const calls = await run([user('hi'), assistant('sorry, done')]);
    assert.strictEqual(calls.synthetic.length, 0);
  });

  await t.test('skips subagent sessions, errored turns and turns not ending in a reply', async () => {
    const bad = assistant('what do you think?');
    assert.strictEqual((await run([user('x'), bad], { parentID: 'parent' })).synthetic.length, 0);
    assert.strictEqual((await run([user('x'), assistant('what do you think?', { error: { message: 'x' } })])).synthetic.length, 0);
    assert.strictEqual((await run([bad, user('next')])).synthetic.length, 0);
    assert.strictEqual((await run([])).synthetic.length, 0);
  });

  await t.test('accepts { data } wrapped api answers', async () => {
    const f = fakeApi(dir);
    f.api.session.context = async () => ({ data: [user('x'), assistant('what do you think?')] });
    f.api.session.get = async () => ({ data: { id: 's1' } });
    await setup(f.api);
    await f.hooks['session.experimental.idle']({ sessionID: 's1', background: [] });
    assert.strictEqual(f.calls.synthetic.length, 1);
  });

  await t.test('no FinalMessage rules: no session calls at all (fast path)', async () => {
    const plain = fixture(RULES);
    t.after(() => rmSync(plain, { recursive: true, force: true }));
    const f = fakeApi(plain);
    let touched = 0;
    f.api.session.context = async () => { touched++; return []; };
    f.api.session.get = async () => { touched++; return {}; };
    await setup(f.api);
    await f.hooks['session.experimental.idle']({ sessionID: 's1', background: [] });
    assert.strictEqual(touched, 0);
  });
});

test('opencode 2.x adapter: /minos-* commands', async (t) => {
  const dir = fixture();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { api, commands, calls } = fakeApi(dir);
  await setup(api);
  assert.deepStrictEqual(Object.keys(commands).sort(), ['minos-configure', 'minos-explain', 'minos-global-config', 'minos-project-config']);
  assert.match(commands['minos-explain'].description, /Explain what Minos does/);
  await commands['minos-configure'].execute({ sessionID: 's1', prompt: { text: ' block force pushes ', files: [] }, delivery: 'steer' });
  assert.strictEqual(calls.prompt.length, 1);
  const p = calls.prompt[0];
  assert.strictEqual(p.sessionID, 's1');
  assert.strictEqual(p.delivery, 'steer');
  assert.deepStrictEqual(p.files, []);
  assert.match(p.text, /configured as follows: \*\*block force pushes\*\*/);
  assert.doesNotMatch(p.text, /^---/);
});

test('patchTargets', () => {
  assert.deepStrictEqual(
    patchTargets('*** Begin Patch\n*** Add File: a.md\n+x\n*** Update File: b.ts\n*** Move to: c.ts\n@@\n*** Delete File: d\n*** End Patch'),
    [{ path: 'a.md', tool: 'Write' }, { path: 'c.ts', tool: 'Edit' }],
  );
});
