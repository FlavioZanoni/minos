/** OpenCode 2.x tool ids -> Minos rule tool names. `bash` is what the model may still call it. */
export declare const OC2_TOOL_MAP: Record<string, string>;
type Registration = {
    dispose?: () => unknown;
} | undefined;
type ContentPart = {
    type: string;
    text?: string;
    [k: string]: unknown;
};
export interface OcToolBefore {
    tool?: string;
    input?: Record<string, unknown>;
    sessionID?: string;
    id?: string;
    codemode?: boolean;
}
export interface OcToolAfter extends OcToolBefore {
    status?: 'completed' | 'error';
    result?: {
        output?: unknown;
        content?: string | ContentPart[];
        metadata?: unknown;
    };
}
export interface OcCommandInvocation {
    sessionID: string;
    prompt?: {
        text?: string;
        [k: string]: unknown;
    };
    delivery?: unknown;
}
/** The subset of the OpenCode 2.x plugin api this adapter uses. */
export interface OcApi {
    location?: {
        directory?: string;
    };
    tool?: {
        hook?: (name: string, cb: (input: any) => unknown) => Promise<Registration>;
    };
    session?: {
        hook?: (name: string, cb: (input: any) => unknown) => Promise<Registration>;
        get?: (input: {
            sessionID: string;
        }) => Promise<unknown>;
        context?: (input: {
            sessionID: string;
        }) => Promise<unknown>;
        synthetic?: (input: {
            sessionID: string;
            text: string;
            description?: string;
            metadata?: Record<string, unknown>;
        }) => Promise<unknown>;
        prompt?: (input: Record<string, unknown>) => Promise<unknown>;
    };
    command?: {
        transform?: (cb: (draft: {
            add: (cmd: {
                name: string;
                description?: string;
                execute: (inv: OcCommandInvocation) => Promise<unknown>;
            }) => void;
        }) => void) => Promise<Registration>;
    };
}
/** Files a `patch` call leaves behind, with the rule tool name each answers to. */
export declare function patchTargets(patchText: string): {
    path: string;
    tool: string;
}[];
export declare function setup(api: OcApi): Promise<() => Promise<void>>;
declare const plugin: {
    id: string;
    setup: typeof setup;
};
export default plugin;
