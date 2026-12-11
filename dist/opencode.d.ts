type OcPart = {
    type?: string;
    text?: string;
    synthetic?: boolean;
    ignored?: boolean;
};
type OcMessage = {
    info?: {
        role?: string;
        error?: unknown;
    };
    parts?: OcPart[];
};
type OcPromptArgs = {
    path: {
        id: string;
    };
    body: {
        parts: {
            type: 'text';
            text: string;
        }[];
    };
};
/** The subset of OpenCode's SDK client (PluginInput.client) the final-message check uses. */
interface OcClient {
    session?: {
        get?: (o: {
            path: {
                id: string;
            };
        }) => Promise<{
            data?: {
                parentID?: string;
            };
        } | undefined>;
        messages?: (o: {
            path: {
                id: string;
            };
        }) => Promise<{
            data?: OcMessage[];
        } | undefined>;
        promptAsync?: (o: OcPromptArgs) => Promise<unknown>;
        prompt?: (o: OcPromptArgs) => Promise<unknown>;
    };
    tui?: {
        showToast?: (o: {
            body: {
                title?: string;
                message: string;
                variant: string;
            };
        }) => Promise<unknown>;
    };
}
export declare const MinosPlugin: (ctx: {
    directory?: string;
    client?: OcClient;
}) => Promise<{
    event: ({ event }: {
        event?: {
            type?: string;
            properties?: {
                sessionID?: unknown;
            };
        };
    }) => Promise<void>;
    'tool.execute.before': (input: {
        tool?: string;
        sessionID?: string;
        callID?: string;
    }, output: {
        args?: Record<string, unknown>;
    }) => Promise<void>;
    'tool.execute.after': (input: {
        tool?: string;
        sessionID?: string;
        callID?: string;
        args?: Record<string, unknown>;
    }, output: {
        title?: string;
        output?: unknown;
        metadata?: unknown;
    }) => Promise<void>;
}>;
export default MinosPlugin;
