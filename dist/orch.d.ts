import { type CheckInput } from './types.js';
export interface OrchAnswer {
    decision: 'allow' | 'warn' | 'block';
    message: string;
    ruleId?: string;
}
/** Translate an orchestrator action into an engine input, or say why it is malformed. */
export declare function orchInput(raw: unknown): {
    input: CheckInput;
    cwd: string | null;
} | {
    error: string;
};
/** Evaluate one orchestrator action. Never throws for bad input: answers block instead. */
export declare function checkOrchAction(raw: unknown): Promise<OrchAnswer>;
