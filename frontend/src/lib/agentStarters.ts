/** Ready-made agents: each runs as it is, with sample text to try it on, and every part can be changed. */
import { addFlowStep, STEP_KINDS, withModel, type Step } from './agentFlow';
import bundled from './agentTemplates.json';
import type { ModelChoice } from '../components/KnowledgeFields';
import { CLAUDE_CODE } from './claudeCodeModel';
import { toClaudeCode } from './doneBy';

type Settings = Record<string, any>;

export interface AgentStarter {
  id: string;
  title: string;
  description: string;
  /** What its assets start with, unless the project has one like it. */
  name: string;
  category?: string;
  /** Other words people look for it by. */
  words?: string;
  /** What the person has to have. */
  needs?: string;
  featured?: boolean;
  /** It can look at what ran in this project from the start. */
  runs?: boolean;
  /** It can read the pull request that starts it, and the files of that repository. It changes nothing there. */
  pulls?: boolean;
  /** People ask it things: it opens with what it knows and where they ask it. */
  chat?: boolean;
  /** Added with it: what the schedule needs besides its name and what it runs. */
  schedule?: Settings;
  settings: Settings;
}

const text = (t: string) => ({ kind: 'literal', text: t });
const flow = (source: Settings, steps: Settings[]): Settings => ({
  source, outputs: { assets: steps.map((s) => s.id) },
  // What the canvas says under each step.
  steps: steps.map(({ id, op, ...rest }) => ({ id, op, description: STEP_KINDS[op].help, ...rest })),
});
const M = { model: '' };

/** What the component library's designer_templates/agents.json holds (and agentTemplates.json here, a copy for when it can't be read). */
export interface AgentTemplateFile { templates: (Omit<AgentStarter, 'settings'> & { settings: Settings })[] }

/** The ones this version of Designer can open: a newer library may use steps it doesn't know yet. */
export function readAgentTemplates(file: AgentTemplateFile | null | undefined): AgentStarter[] {
  const seen = new Set<string>();
  return (Array.isArray(file?.templates) ? file.templates : []).flatMap((t) => {
    const steps = t?.settings?.steps;
    if (!t?.id || !t.title || !t.name || !t.settings?.source?.kind || !Array.isArray(steps) || !steps.length || seen.has(t.id)) return [];
    if (!steps.every((s) => s?.id && s.op in STEP_KINDS)) return [];
    seen.add(t.id);
    const { source, steps: _, ...rest } = t.settings;
    return [{ ...t, description: t.description ?? '', settings: { ...flow(source, steps), ...rest } }];
  });
}

export const AGENT_TEMPLATES: AgentStarter[] = readAgentTemplates(bundled as AgentTemplateFile);
/** The library's, and the ones only Designer has yet. A chat bot opens in a form of Designer's own, so its version of those counts, and they come first. */
export function allTemplates(library?: AgentStarter[]): AgentStarter[] {
  if (!library?.length) return AGENT_TEMPLATES;
  const chat = AGENT_TEMPLATES.filter((t) => t.chat), others = library.filter((d) => !chat.some((c) => c.id === d.id));
  return [...chat, ...others, ...AGENT_TEMPLATES.filter((t) => !t.chat && !others.some((d) => d.id === t.id))];
}
/** The ones the Agents page shows too. */
export const AGENT_STARTERS = AGENT_TEMPLATES.filter((t) => t.featured);

/** One agent that works it out by itself: a goal, and what it can look things up in. */
export const ONE_AGENT: AgentStarter = {
  id: 'one', title: 'One agent', name: 'my_agent',
  description: 'Give it a goal and the things it can use. It decides what to do and in what order.',
  settings: flow(text(''), [{ id: 'answer', op: 'tool_use_loop', ...M, source: 'source', mcp_servers: [], system_prompt: '' }]),
};

/** Whether it's one agent deciding for itself, and not steps in a set order. */
export const isOneAgent = (s: AgentStarter): boolean => s.settings.steps.length === 1 && s.settings.steps[0].op === 'tool_use_loop';

/** Starting from nothing: one step that answers. */
export const EMPTY_AGENT: AgentStarter = {
  id: 'empty', title: 'A pipeline of steps', name: 'my_pipeline',
  description: 'You choose the steps and their order, so it works the same way every time.',
  settings: addFlowStep({ source: text(''), outputs: { assets: [] } }, 'llm_call'),
};

/** With the AI model in place. Claude Code does a step that uses tools, or that is the whole agent, as a step of its own. */
export function startFrom(starter: AgentStarter, model: ModelChoice): Settings {
  const { steps } = starter.settings, alone = steps.length === 1 && starter.id !== EMPTY_AGENT.id;
  const settings = model.provider !== CLAUDE_CODE ? starter.settings
    : { ...starter.settings, steps: steps.map((s: Step) => (s.op === 'tool_use_loop' || (alone && s.op === 'llm_call') ? toClaudeCode(s) : s)) };
  return withModel(settings, model);
}

/** The tool a pull request agent reads with, of the connection and repository it listens to. It is told apart from others by its repository. */
export function pullsTool(components: { attributes?: Settings }[], source?: Settings): { name: string; settings: (Settings & { name: string }) | null } {
  const taken = new Set(components.flatMap((c) => [c.attributes?.resource_key, c.attributes?.mcp_server_resource_key]));
  let name = 'pull_requests';
  for (let i = 2; taken.has(name); i++) name = `pull_requests_${i}`;
  const { repo, resource_key } = (source?.event === 'github' && source.settings) || {};
  return { name, settings: repo && resource_key ? {
    name, repo, connection_resource_key: resource_key, resource_key: `${name}_tools`, mcp_server_resource_key: name,
    allow: ['get_pull_request', 'assess_pull_request', 'list_files', 'read_file'],
  } : null };
}
