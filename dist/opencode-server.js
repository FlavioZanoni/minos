// OpenCode 2.x adapter: the package's `./server` export. OpenCode 2.x loads a
// plugin package's ./server module and needs `export default { id, setup }`;
// hooks are registered on the `api` object setup receives. The 1.x adapter
// (MinosPlugin, ./opencode) stays as is for OpenCode 1.x.
//
// API this file is written against (OpenCode 2.4.4):
//   api.tool.hook("execute.before", cb)  cb({ tool, input, sessionID, id, codemode, ... });
//     throwing makes the call fail with the error's message (the model sees it).
//   api.tool.hook("execute.after", cb)   cb({ ..., status, result: { content, output } });
//     edits to result are kept; a throw here would fail the call, so never throw.
//   api.session.hook("experimental.idle", cb)  cb({ sessionID, background }).
//   api.session.get / context / synthetic / prompt, api.command.transform.
// Each registration resolves to { dispose }.
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadMergedConfig } from './config.js';
import { evaluate } from './evaluate.js';
import { matchesRule } from './matchers.js';
import { FINAL_MESSAGE_TOOL } from './types.js';
/** OpenCode 2.x tool ids -> Minos rule tool names. `bash` is what the model may still call it. */
export const OC2_TOOL_MAP = { shell: 'Bash', bash: 'Bash', edit: 'Edit', write: 'Write' };
// Same caps as the 1.x adapter: content rules run inside the OpenCode process.
const MAX_CONTENT_BYTES = 5 * 1024 * 1024;
const MAX_PENDING = 512;
// Start of the text Minos sends to make the agent rewrite a final message. A
// turn opened by it is Minos's own retry, never bounced again.
const BOUNCE_PREFIX = '[minos: final message check]';
function note(d) {
    return `[minos:${d.ruleId}] ${d.reason ?? ''}`.trim();
}
function logError(err) {
    console.error(`minos: internal error: ${err?.message ?? String(err)}`);
}
// The api's calls answer with either the value or { data: value }.
function unwrap(v) {
    if (v && typeof v === 'object' && 'data' in v)
        return v.data;
    return v;
}
function resolvePath(p, cwd) {
    if (p === '~' || p.startsWith('~/'))
        return path.join(os.homedir(), p.slice(1));
    return path.resolve(cwd, p);
}
/** Files a `patch` call leaves behind, with the rule tool name each answers to. */
export function patchTargets(patchText) {
    const out = [];
    let lastUpdate = -1;
    for (const line of patchText.split(/\r?\n/)) {
        let m = line.match(/^\*\*\* Add File: (.+)$/);
        if (m) {
            out.push({ path: m[1].trim(), tool: 'Write' });
            lastUpdate = -1;
            continue;
        }
        m = line.match(/^\*\*\* Update File: (.+)$/);
        if (m) {
            out.push({ path: m[1].trim(), tool: 'Edit' });
            lastUpdate = out.length - 1;
            continue;
        }
        m = line.match(/^\*\*\* Move to: (.+)$/);
        if (m && lastUpdate >= 0) {
            out[lastUpdate].path = m[1].trim();
            continue;
        }
        if (/^\*\*\* (Delete File|End Patch)/.test(line))
            lastUpdate = -1;
    }
    return out;
}
function textOf(content) {
    return (content ?? [])
        .filter((p) => p?.type === 'text' && typeof p.text === 'string')
        .map((p) => p.text)
        .join('\n')
        .trim();
}
function appendToResult(input, text) {
    const r = input.result;
    if (!r)
        return;
    let parts;
    if (typeof r.content === 'string')
        parts = [{ type: 'text', text: r.content }];
    else if (Array.isArray(r.content) && r.content.length > 0)
        parts = [...r.content];
    else if (r.output !== undefined) {
        let s;
        try {
            s = typeof r.output === 'string' ? r.output : JSON.stringify(r.output) ?? String(r.output);
        }
        catch {
            s = String(r.output);
        }
        parts = [{ type: 'text', text: s }];
    }
    else
        parts = [];
    parts.push({ type: 'text', text });
    r.content = parts;
    // a Code Mode script gets the call's output, not its content
    if (typeof r.output === 'string')
        r.output = `${r.output}\n\n${text}`;
}
function loadCommands() {
    const dir = fileURLToPath(new URL('../opencode/commands/', import.meta.url));
    let names;
    try {
        names = fs.readdirSync(dir).filter((n) => n.endsWith('.md')).sort();
    }
    catch {
        return [];
    }
    return names.map((n) => {
        const raw = fs.readFileSync(path.join(dir, n), 'utf8');
        const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
        const description = m?.[1].match(/^description:\s*(.+)$/m)?.[1].trim();
        return { name: n.slice(0, -3), description, template: (m ? m[2] : raw).trim() };
    });
}
export async function setup(api) {
    const cwd = typeof api?.location?.directory === 'string' ? api.location.directory : process.cwd();
    const registrations = [];
    // shell warns, shown to the model with the call's result (as Claude Code does)
    const pendingWarn = new Map();
    async function register(fn, what) {
        if (!fn) {
            console.error(`minos: this OpenCode has no ${what}; that check is off`);
            return;
        }
        try {
            registrations.push(await fn());
        }
        catch (err) {
            logError(err);
        }
    }
    async function checkFile(tool, filePath, sessionID) {
        const st = await fsp.stat(filePath);
        if (st.size > MAX_CONTENT_BYTES) {
            console.error(`minos: ${filePath} exceeds ${MAX_CONTENT_BYTES} bytes; skipping content check`);
            return undefined;
        }
        const content = await fsp.readFile(filePath, 'utf8');
        const merged = await loadMergedConfig(cwd);
        return evaluate({ event: 'content', tool, path: filePath, content, cwd, sessionId: sessionID }, merged);
    }
    // Bash: checked before it runs; block throws, which OpenCode turns into the
    // call's error. Inner Code Mode calls (codemode: true) come through here too.
    async function before(input) {
        let decision;
        try {
            if (OC2_TOOL_MAP[input?.tool ?? ''] !== 'Bash')
                return;
            const command = input.input?.command;
            if (typeof command !== 'string')
                return;
            const merged = await loadMergedConfig(cwd);
            decision = await evaluate({ event: 'command', tool: 'Bash', command, cwd, sessionId: input.sessionID }, merged);
        }
        catch (err) {
            logError(err); // internal errors fail open, never wedge the session
            return;
        }
        if (decision.decision === 'block')
            throw new Error(note(decision));
        if (decision.decision === 'warn') {
            console.error(note(decision));
            if (input.id) {
                if (pendingWarn.size >= MAX_PENDING)
                    pendingWarn.clear();
                pendingWarn.set(input.id, note(decision));
            }
        }
    }
    // Edit/Write (and patch): file content after the write, like PostToolUse.
    // The write already happened, so block and warn both reach the model as
    // text added to the call's result. Never throws.
    async function after(input) {
        try {
            const warned = input?.id ? pendingWarn.get(input.id) : undefined;
            if (input?.id)
                pendingWarn.delete(input.id);
            if (input?.status !== 'completed')
                return;
            if (warned)
                appendToResult(input, warned);
            const name = input.tool ?? '';
            const args = input.input ?? {};
            let targets = [];
            if (name === 'patch' && typeof args.patchText === 'string')
                targets = patchTargets(args.patchText);
            else if (OC2_TOOL_MAP[name] === 'Edit' || OC2_TOOL_MAP[name] === 'Write') {
                const p = args.path ?? args.filePath ?? args.file_path;
                if (typeof p === 'string')
                    targets = [{ path: p, tool: OC2_TOOL_MAP[name] }];
            }
            for (const t of targets) {
                let decision;
                const filePath = resolvePath(t.path, cwd);
                try {
                    decision = await checkFile(t.tool, filePath, input.sessionID);
                }
                catch (err) {
                    logError(err);
                    continue;
                }
                if (!decision || decision.decision === 'allow')
                    continue;
                if (decision.decision === 'block') {
                    console.error(note(decision));
                    appendToResult(input, `${note(decision)} The file ${t.path} was written anyway; fix it to comply.`);
                }
                else
                    appendToResult(input, note(decision));
            }
        }
        catch (err) {
            logError(err);
        }
    }
    // FinalMessage: when the session goes idle, read the turn's last assistant
    // message; block sends it back once (a synthetic message), warn logs.
    async function idle(input) {
        try {
            const sessionID = input?.sessionID;
            const session = api.session;
            if (typeof sessionID !== 'string' || !session?.context)
                return;
            const merged = await loadMergedConfig(cwd);
            const base = { event: 'message', tool: FINAL_MESSAGE_TOOL, cwd, sessionId: sessionID };
            // fast path: no FinalMessage rule here, so no API calls at all
            if (!merged.rules.some((r) => r.enabled !== false && matchesRule(r, base)))
                return;
            // a subagent's final message goes to its parent agent, not to a human
            const info = session.get ? unwrap(await session.get({ sessionID })) : undefined;
            if (info?.parentID)
                return;
            const msgs = unwrap(await session.context({ sessionID }));
            if (!Array.isArray(msgs))
                return;
            const last = msgs[msgs.length - 1];
            if (last?.type !== 'assistant' || last.error)
                return;
            const text = textOf(last.content);
            if (!text)
                return;
            let prev;
            for (let i = msgs.length - 2; i >= 0 && !prev; i--) {
                if (msgs[i]?.type === 'user' || msgs[i]?.type === 'synthetic')
                    prev = msgs[i];
            }
            const isRetry = prev?.metadata?.source === 'minos' || (typeof prev?.text === 'string' && prev.text.startsWith(BOUNCE_PREFIX));
            const decision = await evaluate({ ...base, content: text }, merged);
            if (decision.decision === 'allow')
                return;
            if (decision.decision === 'block' && !isRetry && session.synthetic) {
                await session.synthetic({
                    sessionID,
                    text: `${BOUNCE_PREFIX} ${note(decision)}\nYour final message did not pass this rule. Rewrite it so it complies, then stop.`,
                    description: `minos: final message check (${decision.ruleId})`,
                    metadata: { source: 'minos', ruleId: decision.ruleId },
                });
                return;
            }
            // 2.x server plugins have no toast: this stderr line is the notice
            console.error((decision.decision === 'block' ? 'final message still fails after one rewrite: ' : '') + note(decision));
        }
        catch (err) {
            logError(err);
        }
    }
    const tool = api?.tool;
    const session = api?.session;
    await register(tool?.hook && (() => tool.hook('execute.before', before)), 'tool execute.before hook');
    await register(tool?.hook && (() => tool.hook('execute.after', after)), 'tool execute.after hook');
    await register(session?.hook && (() => session.hook('experimental.idle', idle)), 'session experimental.idle hook');
    // The /minos-* commands, from the same files as opencode/commands/*.md.
    const commands = loadCommands();
    const command = api?.command;
    if (commands.length > 0 && command?.transform && session?.prompt) {
        const prompt = session.prompt;
        await register(() => command.transform((draft) => {
            for (const c of commands) {
                draft.add({
                    name: c.name,
                    description: c.description,
                    execute: (inv) => prompt({
                        ...(inv.prompt ?? {}),
                        sessionID: inv.sessionID,
                        text: c.template.replaceAll('$ARGUMENTS', () => (inv.prompt?.text ?? '').trim()),
                        ...(inv.delivery === undefined ? {} : { delivery: inv.delivery }),
                    }),
                });
            }
        }), 'command api');
    }
    return async () => {
        for (const r of registrations.splice(0)) {
            try {
                await r?.dispose?.();
            }
            catch (err) {
                logError(err);
            }
        }
    };
}
const plugin = { id: 'minos', setup };
export default plugin;
