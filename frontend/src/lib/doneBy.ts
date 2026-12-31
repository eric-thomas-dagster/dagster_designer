/** Who does an agent's work: the same instructions, tools and place to work, handed to somebody else. */
import { commandsOf } from './agentEnvironment';
import { STEP_KINDS, type Step } from './agentFlow';
import { BEST_CLAUDE } from './claudeModels';
import { byClaudeCode, CLAUDE_CODE } from './claudeCodeModel';
import { asLooker, fromLooker, inFolder, usesWeb, withFolder, withWeb } from './claudeStep';
import { filesOf, isProgram, runsCommandsIn, searchesWeb, toolsOf, withFiles, withHermes, withSearch, withTools } from './programStep';
import { NOWHERE } from './workPlace';

type Settings = Record<string, any>;

export const DOERS: Record<string, { label: string; note: string }> = {
  claude_code: { label: 'Claude, through Claude Code', note: 'On your Claude plan, or with a key.' },
  codex: { label: 'ChatGPT, through Codex', note: 'On your ChatGPT plan, or with an OpenAI key.' },
  vibe: { label: 'Mistral, through Vibe', note: 'On your Vibe plan, or with a Mistral key.' },
  hermes: { label: 'Hermes, by Nous Research', note: 'On the AI your Hermes is set to, with a key, or on a server of yours.' },
  tool_use_loop: { label: 'Any AI model, with a key', note: 'OpenAI, Claude, Gemini, Mistral, NVIDIA, Grok and others. It uses the tools of this project, and has no files or commands.' },
};
/** `alone`: its only step. One that only writes, among others, is part of a drawn pipeline and stays what it is. */
export const canChangeDoer = (step: Settings, alone = false) => step.op in DOERS || (alone && step.op === 'llm_call');
/** Who does it now. Any AI model answers straight away while it has no tools: the step that looks things up refuses to run without one. */
export const doerOf = (step: Settings): string => (step.op !== 'llm_call' ? step.op : byClaudeCode(step.model) ? 'claude_code' : 'tool_use_loop');
/** The step of any AI model after its tools changed: with none it only answers. */
export function withTicked(step: Step, change: Settings): Step {
  const { mcp_servers, allowed_tools, max_iterations, op: _op, ...rest } = { ...step, ...change } as Settings;
  const kind = STEP_KINDS[step.op]?.help, op = mcp_servers?.length ? 'tool_use_loop' : 'llm_call';
  const described = !rest.description || rest.description === kind ? { description: STEP_KINDS[op].help } : {};
  // Claude Code only answers as a model. With tools it is a step of its own.
  if (op === 'tool_use_loop' && byClaudeCode(rest.model)) {
    const own = toClaudeCode({ ...step, model: '' });
    return { ...own, ...withLooker(own, { mcp_servers, ...(allowed_tools?.length ? { allowed_tools } : {}) }) } as Step;
  }
  return { ...rest, ...described, op, ...(op === 'tool_use_loop' ? { mcp_servers, max_iterations: max_iterations ?? 60, ...(allowed_tools?.length ? { allowed_tools } : {}) } : {}) } as Step;
}

/** What every one of them takes as it is. */
const SHARED = ['id', 'source', 'inputs', 'when', 'policy', 'persona', 'version', 'prompt_template', 'system_prompt'];
const PLACE = [...Object.keys(NOWHERE), 'repository_pull_requests', 'env_vars', 'setup_command', 'timeout_seconds'];
const pick = (s: Settings, keys: string[]) => Object.fromEntries(keys.filter((k) => s[k] !== undefined).map((k) => [k, s[k]]));

/** The tools of this project it has, and the ones of them it may use. */
export const lookerOf = (s: Settings): Settings => (s.op === 'claude_code' ? asLooker(s) : isProgram(s.op) ? toolsOf(s) : { mcp_servers: s.mcp_servers ?? [], ...(s.allowed_tools?.length ? { allowed_tools: s.allowed_tools } : {}) });
export const withLooker = (s: Settings, changed: Settings): Settings => (s.op === 'claude_code' ? fromLooker(s, changed) : isProgram(s.op) ? withTools(s, changed) : changed);

/** Every server its steps use, by the name they use for it. */
export const serversOf = (steps: Step[]): string[] => [...new Set(steps
  .flatMap((s) => [s, ...(s.executor ? [s.executor] : []), ...(s.specialists ?? [])])
  .flatMap((s: Settings) => [...(lookerOf(s).mcp_servers ?? []), ...(s.server ? [s.server] : [])])
  .map((m: Settings) => m?.server_resource_key).filter(Boolean) as string[])];

const withoutWeb = (s: Settings): Settings => ({ ...s, ...withWeb(s, false) });
/** A step that uses tools, as Claude Code does it. It gets no more than it had: no searching the web. */
export const toClaudeCode = (step: Step): Step => withoutWeb(doneBy(step, 'claude_code').step) as Step;

/** The step as somebody else does it, and what couldn't come along, in words. */
export function doneBy(step: Step, op: string): { step: Step; left: string[] } {
  if (doerOf(step) === op) return { step, left: [] };
  const claude = step.op === 'claude_code', program = isProgram(step.op), goes = op !== 'tool_use_loop';
  const files = claude ? { none: 'none', look: 'read', change: 'change', git: 'change' }[inFolder(step)] as 'none' | 'read' | 'change' : program ? filesOf(step) : 'none';
  const web = claude ? usesWeb(step) : program ? searchesWeb(step) : step.op === 'tool_use_loop';
  const commands = claude ? commandsOf(step) : [];
  const ours = lookerOf(step);
  const left: string[] = [];
  if (step.server_url_env_var !== undefined) left.push('the tools and files it has on its server');
  if (op === 'hermes' && files === 'read') left.push('reading its files: Hermes could also change them, so turn that on yourself');
  if (runsCommandsIn(step) && op !== 'codex') left.push('running commands');
  const own = claude ? [...new Set<string>((step.allowed_tools ?? []).filter((r: string) => r.startsWith('mcp__claude_ai_')).map((r: string) => r.slice('mcp__claude_ai_'.length).split('__')[0].replace(/_/g, ' ')))] : [];
  if (own.length) left.push(`${own.join(', ')}, as connected to your Claude: connect ${own.length > 1 ? 'them' : 'it'} to this project, among its tools`);
  if (commands.length && op !== 'codex') left.push(goes ? 'the commands it could run' : 'running commands');
  if (step.allowed_domains) left.push('the websites it was kept to');
  if (files !== 'none' && !goes) left.push('its folder or repository, and with that saving to GitHub');
  if (web && !goes) left.push('searching the web: add Tavily among its tools');
  if (step.use_project_settings && op !== 'vibe') left.push('following the settings of its folder');
  if (step.model && step.model.replace(`${CLAUDE_CODE}/`, '') !== BEST_CLAUDE) left.push('the model that was chosen');

  const kind = STEP_KINDS[step.op];
  let next: Settings = { ...pick(step, SHARED), op, description: !step.description || step.description === kind?.help ? STEP_KINDS[op].help : step.description };
  if (!goes) next = { ...next, model: '', mcp_servers: [], max_iterations: 60, max_tokens: 16000, prompt_caching: true };
  else {
    next = { ...next, ...(files === 'none' ? pick(step, ['env_vars', 'setup_command', 'timeout_seconds']) : pick(step, PLACE)) };
    if (op === 'claude_code') {
      next.model = BEST_CLAUDE;
      next.allowed_tools = [];
      next = { ...next, ...withWeb(next, web) };
      if (files !== 'none') next = { ...next, ...withFolder(next, files === 'read' ? 'look' : next.repository !== undefined ? 'git' : 'change') };
    } else {
      if (op === 'vibe' || op === 'hermes') next.allowed_tools = [];
      if (op === 'hermes' && (next.env_vars !== undefined || next.repository_pull_requests)) next = { ...next, ...withHermes(next, 'key') };
      next = { ...next, ...withSearch(next, web) };
      if (files !== 'none') next = { ...next, ...withFiles(next, op === 'hermes' && files === 'read' ? 'none' : files) };
    }
    if (op === 'vibe' && step.use_project_settings) next.use_project_settings = true;
  }
  if (ours.mcp_servers?.length) next = { ...next, ...withLooker(next, ours) };
  if (!goes) next = withTicked(next as Step, {});
  return { step: Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined)) as Step, left };
}
