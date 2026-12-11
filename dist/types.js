// Shared contract for the minos runner core.
// The runner is host-neutral: no Claude Code / OpenCode schemas in here.
/** Tool name of message events. Rules must name it in appliesTo.tools to see them. */
export const FINAL_MESSAGE_TOOL = 'FinalMessage';
/** Tool names of orchestrator actions, by action type. Opt-in like FinalMessage. */
export const ORCH_ACTION_TOOLS = {
    'chat.send': 'ChatSend',
    'chat.spawn': 'ChatSpawn',
    'chat.kill': 'ChatKill',
    'chat.promote': 'ChatPromote',
    'recipe.start': 'RecipeStart',
    'recipe.answer': 'RecipeAnswer',
    'plugin.tool': 'PluginTool',
    'rule.change': 'RuleChange',
};
