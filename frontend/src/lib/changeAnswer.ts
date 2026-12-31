/** Changing what an agent made in an earlier run. */

/** The first version of the component library whose agents can. */
export const CHANGE_SINCE = '0.10.315';

/** Steps that write their answer by instructions of their own. The same list as `_FOLLOWS` in the backend's agent_steps.py. */
const FOLLOWS = ['llm_call', 'synthesize', 'tool_use_loop', 'claude_code', 'opencode', 'codex', 'vibe', 'hermes'];
export const followsInstructions = (op?: string) => !!op && FOLLOWS.includes(op);
