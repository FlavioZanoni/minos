// OpenCode adapter: imports the runner in-process, no subprocess.
// Wire it up with a stub file in .opencode/plugins/ re-exporting MinosPlugin.
import * as fs from 'node:fs/promises';
import { loadMergedConfig } from './config.js';
import { evaluate } from './evaluate.js';
import { matchesRule } from './matchers.js';
import { FINAL_MESSAGE_TOOL } from './types.js';
import type { CheckInput, Decision } from './types.js';

const TOOL_MAP: Record<string, string> = { bash: 'Bash', edit: 'Edit', write: 'Write' };

// Content rules run in-process on the host; cap the read so a huge generated
// file can't OOM the OpenCode process. Bytes over this are not content-checked.
const MAX_CONTENT_BYTES = 5 * 1024 * 1024;
// Backstop the callID->args map so a `before` whose `after` never fires can't
// grow it without bound over a long session.
const MAX_PENDING = 512;

function note(d: Decision): string {
  return `[minos:${d.ruleId}] ${d.reason ?? ''}`.trim();
}

function argsFilePath(args: Record<string, unknown> | undefined): string | undefined {
  const p = args?.filePath ?? args?.file_path ?? args?.path;
  return typeof p === 'string' ? p : undefined;
}

// Start of the prompt Minos sends to make the agent rewrite a final message. A
// turn opened by it is Minos's own retry (OpenCode's twin of Claude Code's
// stop_hook_active), so it is never bounced again: one bounce per turn.
const BOUNCE_PREFIX = '[minos: final message check]';

type OcPart = { type?: string; text?: string; synthetic?: boolean; ignored?: boolean };
type OcMessage = { info?: { role?: string; error?: unknown }; parts?: OcPart[] };
type OcPromptArgs = { path: { id: string }; body: { parts: { type: 'text'; text: string }[] } };

/** The subset of OpenCode's SDK client (PluginInput.client) the final-message check uses. */
interface OcClient {
  session?: {
    get?: (o: { path: { id: string } }) => Promise<{ data?: { parentID?: string } } | undefined>;
    messages?: (o: { path: { id: string } }) => Promise<{ data?: OcMessage[] } | undefined>;
    promptAsync?: (o: OcPromptArgs) => Promise<unknown>;
    prompt?: (o: OcPromptArgs) => Promise<unknown>;
  };
  tui?: { showToast?: (o: { body: { title?: string; message: string; variant: string } }) => Promise<unknown> };
}

function textParts(parts: OcPart[] | undefined, includeSynthetic: boolean): string {
  return (parts ?? [])
    .filter((p) => p?.type === 'text' && typeof p.text === 'string' && (includeSynthetic || (!p.synthetic && !p.ignored)))
    .map((p) => p.text)
    .join('\n')
    .trim();
}

export const MinosPlugin = async (ctx: { directory?: string; client?: OcClient }) => {
  const cwd = ctx?.directory ?? process.cwd();
  const client = ctx?.client;

  // Final-message rules: on session.idle read the turn's last assistant message;
  // block sends it back once with the rule's message, warn shows a toast.
  async function checkFinalMessage(sessionID: string): Promise<void> {
    const session = client?.session;
    if (!session?.messages) return; // host without an SDK client: unsupported
    const merged = await loadMergedConfig(cwd);
    const base: CheckInput = { event: 'message', tool: FINAL_MESSAGE_TOOL, cwd, sessionId: sessionID };
    // fast path: no FinalMessage rule here, so no API calls at all
    if (!merged.rules.some((r) => r.enabled !== false && matchesRule(r, base))) return;
    // a subagent's final message goes to its parent agent, not to a human
    const info = session.get ? (await session.get({ path: { id: sessionID } }))?.data : undefined;
    if (info?.parentID) return;
    const msgs = (await session.messages({ path: { id: sessionID } }))?.data ?? [];
    const last = msgs[msgs.length - 1];
    // the turn must end in an assistant reply that did not error or get aborted
    if (last?.info?.role !== 'assistant' || last.info.error) return;
    const text = textParts(last.parts, false);
    if (!text) return;
    let lastUser: OcMessage | undefined;
    for (let i = msgs.length - 1; i >= 0 && !lastUser; i--) if (msgs[i]?.info?.role === 'user') lastUser = msgs[i];
    const isRetry = textParts(lastUser?.parts, true).startsWith(BOUNCE_PREFIX);

    const decision = await evaluate({ ...base, content: text }, merged);
    if (decision.decision === 'allow') return;
    if (decision.decision === 'block' && !isRetry) {
      const args: OcPromptArgs = {
        path: { id: sessionID },
        body: { parts: [{ type: 'text', text: `${BOUNCE_PREFIX} ${note(decision)}\nYour final message did not pass this rule. Rewrite it so it complies, then stop.` }] },
      };
      // promptAsync returns at once; plain prompt resolves only after the whole
      // reply, so it is not awaited (it would hold this event handler open)
      if (session.promptAsync) await session.promptAsync(args);
      else if (session.prompt) void session.prompt(args).catch((e) => console.error(`minos: ${(e as Error).message}`));
      return;
    }
    const msg = (decision.decision === 'block' ? 'final message still fails after one rewrite: ' : '') + note(decision);
    console.error(msg);
    try {
      await client?.tui?.showToast?.({ body: { title: 'minos', message: msg, variant: 'warning' } });
    } catch {
      /* no TUI attached (e.g. opencode run): the stderr line above is all we can do */
    }
  }
  // Fallback capture: some hosts pass args to `after` directly (preferred when
  // present); this map covers hosts that only provide them to `before`.
  const pendingArgs = new Map<string, Record<string, unknown>>();

  return {
    event: async ({ event }: { event?: { type?: string; properties?: { sessionID?: unknown } } }) => {
      if (event?.type !== 'session.idle') return;
      const sessionID = event.properties?.sessionID;
      if (typeof sessionID !== 'string') return;
      try {
        await checkFinalMessage(sessionID);
      } catch (err) {
        console.error(`minos: internal error: ${(err as Error).message}`);
      }
    },

    'tool.execute.before': async (
      input: { tool?: string; sessionID?: string; callID?: string },
      output: { args?: Record<string, unknown> },
    ) => {
      const tool = TOOL_MAP[input?.tool ?? ''];
      if (!tool) return;
      if (tool !== 'Bash') {
        if (input.callID) {
          if (pendingArgs.size >= MAX_PENDING) pendingArgs.clear(); // leak backstop
          pendingArgs.set(input.callID, output?.args ?? {});
        }
        return;
      }
      const command = output?.args?.command;
      if (typeof command !== 'string') return;
      let decision: Decision;
      try {
        const merged = await loadMergedConfig(cwd);
        decision = await evaluate(
          { event: 'command', tool, command, cwd, sessionId: input.sessionID },
          merged,
        );
      } catch (err) {
        // internal errors fail open, never wedge the session
        console.error(`minos: internal error: ${(err as Error).message}`);
        return;
      }
      if (decision.decision === 'block') throw new Error(note(decision));
      if (decision.decision === 'warn') console.error(note(decision));
    },

    'tool.execute.after': async (
      input: { tool?: string; sessionID?: string; callID?: string; args?: Record<string, unknown> },
      output: { title?: string; output?: unknown; metadata?: unknown },
    ) => {
      const tool = TOOL_MAP[input?.tool ?? ''];
      const captured = input?.callID ? pendingArgs.get(input.callID) : undefined;
      if (input?.callID) pendingArgs.delete(input.callID);
      if (tool !== 'Edit' && tool !== 'Write') return;
      // prefer args the host passed to `after`; fall back to the captured map
      const filePath = argsFilePath(input?.args) ?? argsFilePath(captured);
      if (typeof filePath !== 'string') return;
      let decision: Decision;
      try {
        const st = await fs.stat(filePath);
        if (st.size > MAX_CONTENT_BYTES) {
          console.error(`minos: ${filePath} exceeds ${MAX_CONTENT_BYTES} bytes; skipping content check`);
          return;
        }
        const content = await fs.readFile(filePath, 'utf8');
        const merged = await loadMergedConfig(cwd);
        decision = await evaluate(
          { event: 'content', tool, path: filePath, content, cwd, sessionId: input.sessionID },
          merged,
        );
      } catch (err) {
        console.error(`minos: internal error: ${(err as Error).message}`);
        return;
      }
      if (decision.decision === 'block') {
        // the write already happened; throwing surfaces the violation so the model fixes the file
        throw new Error(`${note(decision)} The file was written anyway; fix it to comply.`);
      }
      if (decision.decision === 'warn' && typeof output?.output === 'string') {
        output.output += `\n\n${note(decision)}`;
      }
    },
  };
};

export default MinosPlugin;
