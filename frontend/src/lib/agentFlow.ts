/** The settings of an agent made of steps (agentic_pipeline), read and changed the way the step editor shows them. */
import { byTypeSafe, filesOf, hermesWay, isProgram } from './programStep';
import { inFolder, WEB } from './claudeStep';
import { BEST_CLAUDE } from './claudeModels';
import { asksClaudeCode, byClaudeCode, CLAUDE_CODE, needsTools } from './claudeCodeModel';
import { environmentProblem } from './agentEnvironment';
import { placeProblem } from './workPlace';
import type { ModelChoice } from '../components/KnowledgeFields';
import { extractComponentId } from './componentId';
import { modelName } from './knowledgeStores';
import { ANSWER_PROVIDERS } from './ragQuery';

type Settings = Record<string, any>;
export type Step = Settings & { id: string; op: string };

export const isAgentFlow = (componentType?: string | null) => !!componentType && extractComponentId(componentType) === 'agentic_pipeline';

/** What the first step reads: whatever goes into the whole agent. */
export const INPUT = 'source';

/** The id of a task in Claude's cloud, also inside the address its API trigger shows. */
export const CLOUD_TASK = /(?:^|\/)(trig_\w+)(?:\/|$)/;

/** `loop`: it goes round more than once by itself. */
export const STEP_KINDS: Record<string, { label: string; help: string; id: string }> = {
  llm_call: { label: 'Write or answer', help: 'The model reads what comes in and writes something back.', id: 'answer' },
  tool_use_loop: { label: 'Look things up, then answer', help: 'It searches the places you tick, as often as it needs to, then answers.', id: 'research' },
  route: { label: 'Send to the right specialist', help: 'The model picks who should answer, and that specialist does.', id: 'handled' },
  delegate: { label: 'Ask the right agent', help: 'Picks which of your other agents fits, asks it, and gives back its answer.', id: 'asked_agent' },
  classify: { label: 'Sort into a category', help: 'Picks one of the categories you list, and says why.', id: 'category' },
  extract: { label: 'Pull out details', help: 'Finds the details you name and returns them as fields.', id: 'details' },
  map: { label: 'Do the same for each item', help: 'Goes through a list or table one item at a time.', id: 'each_item' },
  critique_loop: { label: 'Draft, then improve', help: 'One model writes, another one criticizes, and the first one fixes it.', id: 'draft' },
  debate: { label: 'Argue both sides, then decide', help: 'Two or more views are argued, and a judge picks the best.', id: 'decision' },
  synthesize: { label: 'Combine earlier steps', help: 'Reads several earlier steps and writes one result.', id: 'summary' },
  claude_code: { label: 'Let your Claude do it', help: 'Your own Claude does it, on your Claude plan, with what is connected to it, such as Gmail or your calendar.', id: 'claude' },
  claude_cloud_task: { label: 'Start a Claude task', help: 'Starts one of your scheduled tasks in Claude’s own cloud, then waits for the file it saves in GitHub.', id: 'claude_task' },
  codex: { label: 'Let your ChatGPT do it', help: 'Codex, OpenAI’s own agent, does it on this computer, on your ChatGPT plan or with an API key.', id: 'chatgpt' },
  vibe: { label: 'Let your Vibe do it', help: 'Mistral’s own agent does it on this computer, on your Vibe plan or with an API key.', id: 'vibe' },
  hermes: { label: 'Let Hermes do it', help: 'Hermes Agent, by Nous Research, does it: the one on this computer, one with an API key, or one on a server.', id: 'hermes' },
  plan: { label: 'Plan the work, then do it', help: 'It splits a goal into tasks, does them one by one, and plans again when one fails.', id: 'plan' },
  reduce: { label: 'Boil a long list down', help: 'Reads a long list a part at a time and keeps one summary up to date.', id: 'overview' },
  decide: { label: 'Decide what happens next', help: 'Picks one of the outcomes you name, and says why. Each outcome has its own way on.', id: 'choice' },
  verify: { label: 'Check the facts', help: 'Compares an answer with what it should be based on. What holds up and what does not go different ways.', id: 'fact_check' },
  best_of_n: { label: 'Try several times, keep the best', help: 'Writes a few versions, scores them and keeps the best one.', id: 'best_version' },
  approve: { label: 'Wait for a person to approve', help: 'Nothing goes on until somebody says yes. At the end of an agent in Slack or Teams, it asks in the conversation.', id: 'approval' },
  filter: { label: 'Keep matching rows', help: 'Keeps the rows that match a rule. No AI involved.', id: 'matching' },
  group: { label: 'Group rows', help: 'Puts rows with the same value together. No AI involved.', id: 'groups' },
  handoff: { label: 'Run your own Python', help: 'Your code gets what comes in and gives something back. It can call any package or agent framework.', id: 'python' },
  invoke_component: { label: 'Use a library component', help: 'Runs a ready-made component on the rows that come in, such as one that sorts, matches or removes duplicates.', id: 'component' },
  mcp_call: { label: 'Use one tool', help: 'Calls one tool of a connected service, always in the same way, such as making a ticket.', id: 'tool_call' },
};
/** The kinds as they are listed, by what they are for. */
export const STEP_GROUPS: { title: string; ops: string[] }[] = [
  { title: 'Think and write', ops: ['llm_call', 'tool_use_loop', 'claude_code', 'claude_cloud_task', 'codex', 'vibe', 'hermes', 'plan', 'extract', 'synthesize'] },
  { title: 'Choose a way', ops: ['route', 'delegate', 'classify', 'decide', 'approve'] },
  { title: 'Check and improve', ops: ['critique_loop', 'verify', 'best_of_n', 'debate'] },
  { title: 'Lists and rows', ops: ['map', 'reduce', 'filter', 'group'] },
  { title: 'Code and tools', ops: ['handoff', 'invoke_component', 'mcp_call'] },
];
/** The kinds most agents are made of: shown first, the others behind "More steps". */
export const COMMON_STEPS = ['llm_call', 'tool_use_loop', 'extract', 'decide', 'critique_loop', 'approve'];
/** How a step goes round by itself; null when it does its work once. */
export function loopOf(s: Settings): string | null {
  switch (s.op) {
    case 'tool_use_loop': return `Up to ${s.max_iterations ?? 10} rounds of looking things up`;
    case 'plan': return `Up to ${s.max_steps ?? 8} tasks`;
    case 'critique_loop': return `${s.until_score_gte ? 'Up to ' : ''}${s.iterations ?? 2} round${(s.iterations ?? 2) === 1 ? '' : 's'} of improvement`;
    case 'best_of_n': return `${s.n ?? 3} tries`;
    case 'map': return 'Once for each item';
    case 'reduce': return 'Part by part';
    case 'route': case 'mcp_call': return s.per_item ? 'Once for each item' : null;
    default: return null;
  }
}
const OTHER_KINDS: Record<string, string> = {
  self_reflect: 'Write, then check its own work', conditional_route: 'Send on by rule', sub_pipeline: 'A group of steps', agent_call: 'Ask another agent',
  eval: 'Score the result', cascade: 'Start cheap, move up if needed',
};
export const stepLabel = (op: string) => STEP_KINDS[op]?.label ?? OTHER_KINDS[op] ?? op.replace(/_/g, ' ');

export const readable = (id: string) => { const t = id.replace(/_+/g, ' ').trim(); return t.charAt(0).toUpperCase() + t.slice(1); };
/** A name the library accepts: lowercase letters, digits and underscores, not starting with a digit. */
export const toId = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'n_$1');

export const stepsOf = (a: Settings): Step[] => (Array.isArray(a.steps) ? a.steps.filter((s) => s && typeof s === 'object') : []);

// ── The AI model ──────────────────────────────────────────────────

// Data that isn't a model's settings, whatever its keys are called.
const NOT_CONFIG = new Set(['output_schema', 'attributes', 'initial_state', 'tool_args', 'inputs', 'outcomes']);

/** `change` applied to everything in the steps that runs a model: a step, or its router, specialists, critic … */
function eachModel<T>(node: T, change: (config: Settings) => Settings): T {
  if (Array.isArray(node)) return node.map((n) => eachModel(n, change)) as T;
  // Claude Code, Codex, Vibe and Hermes bring their own model and sign-in, and TypeSafe is chosen for one step.
  if (!node || typeof node !== 'object' || (node as Settings).op === 'claude_code' || isProgram((node as Settings).op) || byTypeSafe(node)) return node;
  const walked = Object.fromEntries(Object.entries(node).map(([k, v]) => [k, NOT_CONFIG.has(k) ? v : eachModel(v, change)]));
  return ('model' in walked ? change(walked) : walked) as T;
}

/** Whether a step, or a part of it, signs in to its model with the agent's connection: all that ask a model do, unless they have a key of their own. */
export function usesAgentModel(s: Step): boolean {
  let found = false;
  eachModel(s, (c) => { found ||= !c.api_key_env_var && !c.api_base_env_var; return c; });
  return found;
}

/** Every model the agent uses, once each. */
export function modelsIn(a: Settings): string[] {
  const found = new Set<string>();
  eachModel(stepsOf(a), (c) => { found.add(String(c.model ?? '')); return c; });
  return [...found];
}

export function modelOf(a: Settings): ModelChoice {
  const model = modelsIn(a)[0] ?? '';
  const prefix = model.includes('/') ? model.split('/')[0] : /^claude/.test(model) ? 'anthropic' : /^gemini/.test(model) ? 'gemini' : 'openai';
  const provider = ANSWER_PROVIDERS[prefix] || prefix === CLAUDE_CODE ? prefix : 'openai';
  let key: string | undefined;
  eachModel(stepsOf(a), (c) => { key ??= c.api_key_env_var; return c; });
  return { connection: a.llm_resource_key ?? '', provider, model, apiKeyEnvVar: key ?? (a.llm_resource_key ? ANSWER_PROVIDERS[provider].apiKeyEnvVar : '') };
}

/** The same model and account for every step. */
export function withModel(a: Settings, m: ModelChoice): Settings {
  const model = modelName(m.provider, m.model.trim());
  return {
    ...a, llm_resource_key: m.connection || undefined,
    steps: eachModel(stepsOf(a), ({ api_key_env_var: _key, ...c }) => ({ ...c, model, ...(m.connection || byClaudeCode(model) ? {} : { api_key_env_var: m.apiKeyEnvVar.trim() }) })),
  };
}

/** The agent with this step in place of the one it was. One that needs a model and has none gets what the others use, or `first`. */
export function withDoer(a: Settings, step: Step, first: ModelChoice): Settings {
  const put = (s: Step, more: Settings = {}): Settings => ({ ...a, ...more, steps: stepsOf(a).map((old) => (old.id === s.id ? s : old)) });
  if (!['llm_call', 'tool_use_loop'].includes(step.op) || step.model) return put(step);
  const used = modelOf(a), one = withModel({ steps: [step] }, used.model && used.provider !== CLAUDE_CODE ? used : first);
  return put(one.steps[0], one.llm_resource_key ? { llm_resource_key: one.llm_resource_key } : {});
}

// ── Steps ─────────────────────────────────────────────────────────

/** The steps whose result this one reads, and INPUT for what goes into the agent. */
export function readsFrom(s: Step): string[] {
  const from = [
    ...(typeof s.source === 'string' ? [s.source] : []),
    ...(Array.isArray(s.sources) ? s.sources : []),
    ...Object.values((s.inputs ?? {}) as Settings).map((p) => p?.from).filter((f) => typeof f === 'string'),
  ];
  return from.length ? [...new Set(from)] : [INPUT];
}

const freeId = (base: string, taken: string[]) => { let id = base; for (let i = 2; taken.includes(id); i++) id = `${base}_${i}`; return id; };

/** A new step, at the end unless `at` says where, reading the step before it, on the model the others use. */
export function addFlowStep(a: Settings, op: string, at = stepsOf(a).length): Settings {
  const steps = stepsOf(a);
  const earlier = steps.slice(0, at);
  const id = freeId(STEP_KINDS[op].id, [...steps.map((s) => s.id), INPUT]);
  const before = earlier[earlier.length - 1]?.id ?? INPUT;
  const use = steps.length ? modelOf(a) : null;
  const llm = { model: use?.model ?? '', ...(use && !use.connection && use.apiKeyEnvVar ? { api_key_env_var: use.apiKeyEnvVar } : {}) };
  const step: Step = {
    id, op, description: STEP_KINDS[op].help,
    ...(op === 'synthesize' ? { sources: earlier.length ? earlier.slice(-2).map((s) => s.id) : [INPUT] } : { source: before }),
    ...({
      llm_call: { ...llm, system_prompt: '' },
      synthesize: { ...llm, system_prompt: '' },
      map: { ...llm, system_prompt: '' },
      tool_use_loop: { ...llm, system_prompt: '', mcp_servers: [] },
      claude_code: { model: BEST_CLAUDE, system_prompt: '', allowed_tools: [...WEB] },
      claude_cloud_task: { task_id: '', token_env_var: '' },
      codex: { system_prompt: '', web_search: true },
      vibe: { system_prompt: '', allowed_tools: ['web_search', 'web_fetch'] },
      hermes: { system_prompt: '', allowed_tools: ['web'] },
      classify: { ...llm, labels: [] },
      extract: { ...llm, output_schema: { type: 'object', properties: {}, required: [] } },
      route: { router: { ...llm }, specialists: [] },
      delegate: { task: '', picker: { ...llm } },
      critique_loop: { drafter: { ...llm, system_prompt: '' }, critic: { ...llm, system_prompt: 'Point out what is unclear, wrong or missing. Be specific.' }, iterations: 1 },
      debate: {
        proposers: [{ ...llm, system_prompt: 'Make the strongest case for it.' }, { ...llm, system_prompt: 'Make the strongest case against it.' }],
        arbitrator: { ...llm, system_prompt: 'Weigh both sides and decide. Say why.' },
      },
      plan: { ...llm, goal_template: '{text}', max_steps: 6 },
      reduce: { ...llm, system_prompt: '' },
      decide: { ...llm, outcomes: { yes: '', no: '' } },
      // Checked against what goes in, unless the step before it read something else.
      verify: { ...llm, evidence_source: earlier.length ? readsFrom(earlier[earlier.length - 1])[0] : INPUT },
      best_of_n: { ...llm, system_prompt: '', n: 3, select: 'verifier', verifier: { ...llm, kind: 'llm', rubric: '' } },
      approve: { approval_dir: `data/approvals/${a.asset_name_prefix || 'agent'}_${id}`, mode: 'park', on_reject: 'stop' },
      filter: { condition: '' },
      group: { key: '' },
      handoff: { entry_module: '', entry_callable: 'run', initial_state: { text: '{text}' }, output_text_key: 'result' },
      invoke_component: { component_type: '', attributes: {} },
      mcp_call: { server: {}, mcp_tool_name: '', tool_args: {} },
    } as Record<string, Settings>)[op],
  };
  // The step that comes next reads this one, if it read the one before.
  const later = steps.slice(at).map((s, i) => (i === 0 && readsFrom(s).includes(before) ? pointed(explicit(s), before, [id], true) : s));
  return { ...a, steps: [...earlier, step, ...later], outputs: { ...a.outputs, assets: [...(a.outputs?.assets ?? []), id] } };
}

/** With what it reads written down, for a step that reads what goes in by saying nothing. */
export const explicit = (s: Step): Step => (typeof s.source === 'string' || Array.isArray(s.sources) || s.inputs ? s : { ...s, source: INPUT });

/** The agent with one step reading an earlier step only, or asking another model. */
export function withChange(a: Settings, c: { step: string; reads?: string; model?: string; edits?: Array<{ field: string; find: string; replace: string }> }): Settings {
  const read = (s: Step): Step => (!c.reads ? s : Array.isArray(s.sources) || s.op === 'synthesize' ? { ...s, sources: [c.reads] } : { ...s, source: c.reads });
  return { ...a, steps: stepsOf(a).map((s) => (s.id === c.step ? { ...read(s), ...(c.model ? { model: c.model } : {}), ...reworded(s, c.edits ?? []) } : s)) };
}

/** The fields of a step that these edits change. One whose text isn't there any more is left out. */
function reworded(s: Step, edits: Array<{ field: string; find: string; replace: string }>): Settings {
  const out: Settings = {};
  for (const { field, find, replace } of edits) {
    const now = String(out[field] ?? s[field] ?? '').replace(/\r\n/g, '\n');
    if (!find) out[field] = `${now.trimEnd()}\n${replace.trim()}${now.endsWith('\n') ? '\n' : ''}`;
    else if (now.split(find).length === 2) out[field] = now.split(find).join(replace);
  }
  return out;
}

/** One step, reading `to` where it read `from`. `data`: only what it works on, not what it is checked against. */
export function pointed(s: Step, from: string, to: string[], data = false): Step {
  const one = (id: unknown) => (id === from ? to[0] : id);
  const many = (ids: unknown[]) => [...new Set(ids.flatMap((id) => (id === from ? to : [id])))];
  return {
    ...s,
    ...(s.source !== undefined ? { source: one(s.source) } : {}),
    ...(Array.isArray(s.sources) ? { sources: many(s.sources) } : {}),
    ...(s.inputs ? { inputs: Object.fromEntries(Object.entries(s.inputs as Settings).map(([k, p]) => [k, p?.from === from ? { ...p, from: to[0] } : p])) } : {}),
    ...(!data && s.evidence_source !== undefined ? { evidence_source: Array.isArray(s.evidence_source) ? many(s.evidence_source) : one(s.evidence_source) } : {}),
    ...(!data && s.when?.source ? { when: { ...s.when, source: one(s.when.source) } } : {}),
  };
}

/** Points everything that read `from` at `to`, in the steps. */
const repoint = (a: Settings, from: string, to: string[]): Settings => ({ ...a, steps: stepsOf(a).map((s) => pointed(s, from, to)) });
const sinks = (a: Settings, change: (list: Settings[]) => Settings[]): Settings =>
  Object.fromEntries(['text_sinks', 'json_sinks'].filter((k) => Array.isArray(a.outputs?.[k])).map((k) => [k, change(a.outputs[k])]));

export function renameFlowStep(a: Settings, id: string, to: string): Settings {
  if (id === to || !to || to === INPUT || stepsOf(a).some((s) => s.id === to)) return a;
  const next = repoint(a, id, [to]);
  return {
    ...next, steps: next.steps.map((s: Step) => (s.id === id ? { ...s, id: to } : s)),
    outputs: {
      ...a.outputs, assets: (a.outputs?.assets ?? []).map((x: string) => (x === id ? to : x)),
      ...sinks(a, (list) => list.map((k) => (k.from === id ? { ...k, from: to } : k))),
    },
  };
}

/** Without a step: whatever read it reads what it read. */
export function removeFlowStep(a: Settings, id: string): Settings {
  const gone = stepsOf(a).find((s) => s.id === id);
  if (!gone) return a;
  const next = repoint(a, id, readsFrom(gone));
  // What waited for it now waits for what it waited for.
  const waited = new Set(stepsOf(a).filter((s) => s.when?.source === id && (branchFor(s, stepsOf(a)) || follows(s))).map((s) => s.id));
  const steps: Step[] = next.steps.filter((s: Step) => s.id !== id).map((s: Step) => {
    if (!waited.has(s.id)) return s;
    const { when: _when, ...rest } = s;
    return gone.when ? { ...rest, when: gone.when } : rest;
  });
  const shown = (a.outputs?.assets ?? []).filter((x: string) => x !== id);
  return {
    ...next, steps,
    // Something has to come out of it, or it can't load.
    outputs: { ...a.outputs, assets: shown.length ? shown : steps.slice(-1).map((s) => s.id), ...sinks(a, (list) => list.filter((k) => k.from !== id)) },
  };
}

/** Every step this one needs before it can run. */
export const refsOf = (s: Step): string[] => [...readsFrom(s), ...(s.when?.source ? [s.when.source] : []), ...[s.evidence_source ?? []].flat()];
const readsOnlyEarlier = (steps: Step[]) => steps.every((s, i) => refsOf(s).every((id) => !steps.slice(i).some((x) => x.id === id)));

/**
 * The step in another place in the order. When everything can still read what it read, only the order changes. Otherwise the step
 * is taken out, which closes the gap, and put in again: it reads the step before it, and the next one reads it instead of that.
 */
export function moveFlowStep(a: Settings, from: number, to: number): Settings {
  const steps = stepsOf(a);
  const moved = steps[from];
  if (!moved || !steps[to] || from === to) return a;
  const without = (list: Step[]) => list.filter((s) => s.id !== moved.id);
  const placed = [...without(steps).slice(0, to), moved, ...without(steps).slice(to)];
  if (readsOnlyEarlier(placed)) return { ...a, steps: placed };

  const rest = without(stepsOf(repoint(a, moved.id, readsFrom(moved))));
  const [earlier, later] = [rest.slice(0, to), rest.slice(to)];
  const before = earlier[to - 1];
  const beforeId = before?.id ?? INPUT;
  const gone = refsOf(moved).filter((id) => later.some((s) => s.id === id));
  let step = gone.reduce((s, id) => pointed(s, id, [beforeId]), explicit(moved));
  if (typeof step.source === 'string') step = { ...step, source: beforeId };
  if (Array.isArray(step.sources)) {
    // What the step before it already took in reaches this one through that step.
    const through = before ? readsFrom(before) : [];
    step = { ...step, sources: [...new Set([...step.sources.filter((id: string) => !through.includes(id)), beforeId])] };
  }
  const next = later.map((s, i) => (i === 0 && readsFrom(s).includes(beforeId) ? pointed(explicit(s), beforeId, [moved.id], true) : s));
  return { ...a, steps: [...earlier, step, ...next] };
}

// ── One step, several ways on ─────────────────────────────────────

/** What a step picks between, each with its own way on. None when it works through a list: every item may go another way. */
export function branchesOf(s: Step | undefined): string[] {
  if (s?.op === 'route' && !s.per_item) return (Array.isArray(s.specialists) ? s.specialists : []).map((x: Settings) => String(x?.name ?? '')).filter(Boolean);
  if (s?.op === 'classify') return (Array.isArray(s.labels) ? s.labels : []).map(String);
  if (s?.op === 'decide') return Object.keys(s.outcomes ?? {}).filter(Boolean);
  if (s && YES_NO[s.op]) return ['true', 'false'];
  return [];
}
const YES_NO: Record<string, Record<string, string>> = { verify: { true: 'It holds up', false: "It doesn't" }, approve: { true: 'Approved', false: 'Rejected' } };
/** What a way on is called on screen. */
export const branchName = (s: Step | undefined, branch: string) => (s && YES_NO[s.op]?.[branch]) || readable(branch);
const PICKED: Record<string, string> = { route: 'selected_specialist', classify: 'label', decide: 'outcome', verify: 'passed', approve: 'approved' };

/** The way on this step waits for: it only runs when `from` picked `branch`. A category's whole answer is the category, so AI and people leave out `field: label`; `steps` tells. */
export function branchFor(s: Step, steps: Step[] = []): { from: string; branch: string } | null {
  const w = s.when;
  if (!w || w.not || w.equals == null || !w.source) return null;
  const picked = Object.values(PICKED).includes(w.field) || ((w.field == null || w.field === 'text') && steps.find((x) => x.id === w.source)?.op === 'classify');
  return picked ? { from: w.source, branch: String(w.equals) } : null;
}
/** It reads a step that may have been left out, and is left out with it. */
const follows = (s: Step) => s.when?.field === 'skipped' && s.when.falsy === true;

/** The step reading one other: all of it, or only when that one picked `branch`. After sorting into a category, it gets what was sorted, not just the category. */
export function reading(s: Step, from: string, branch: string | undefined, steps: Step[]): Step {
  const picker = branch === undefined ? undefined : steps.find((x) => x.id === from);
  const { source: _source, sources: _sources, when, ...rest } = s;
  const id = picker && picker.op !== 'route' ? readsFrom(picker)[0] : from;
  const own = when && !branchFor(s, steps) && !follows(s) ? { when } : {};
  return {
    ...rest, ...(s.op === 'synthesize' || Array.isArray(s.sources) ? { sources: [id] } : { source: id }), ...own,
    ...(picker ? { when: { source: from, field: PICKED[picker.op], equals: branch, on_skip: 'empty' } } : {}),
  } as Step;
}

export interface FlowLine { id: string; from: string; to: string; branch?: string }
/** What leads to what, the way it's drawn. */
export function linesOf(steps: Step[]): FlowLine[] {
  return steps.flatMap((s) => {
    const way = branchFor(s, steps);
    const picker = way && steps.find((x) => x.id === way.from);
    const passed = picker ? [picker.id, ...readsFrom(picker)] : [];
    const from = readsFrom(s).filter((id) => !passed.includes(id) && (id === INPUT || steps.some((x) => x.id === id)));
    return [...(picker ? [{ from: picker.id, branch: way.branch }] : []), ...from.map((id) => ({ from: id }))].map((l) => ({ id: `${l.from}>${s.id}`, to: s.id, ...l }));
  });
}

/** After a change (`before` is how it was): ways on keep their steps when they get another name, and what follows a step that's left out is left out too. */
/** The lines to follow: without one that goes straight to where the others lead anyway. A choice's own line stays, unless a step on that same way leads there. */
export function mainLines<L extends FlowLine>(lines: L[]): L[] {
  const leads = (from: string, to: string, seen = new Set<string>()): boolean =>
    lines.some((l) => l.from === from && (l.to === to || (!seen.has(l.to) && leads(l.to, to, seen.add(l.to)))));
  return lines.filter((l) => !lines.some((o) => o.from === l.from && o.to !== l.to && (l.branch === undefined || o.branch === l.branch) && leads(o.to, l.to)));
}

export function settleBranches(a: Settings, before: Settings = a): Settings {
  const was = new Map(stepsOf(before).map((s) => [s.id, s]));
  const steps = stepsOf(a);
  const next: Step[] = [];
  for (const s of steps) {
    let step = s;
    const way = branchFor(s, steps.some((x) => x.id === s.when?.source) ? steps : stepsOf(before));
    if (way) {
      const [picker, old] = [steps.find((x) => x.id === way.from), was.get(way.from)];
      if (!picker || !PICKED[picker.op]) { const { when: _when, ...rest } = s; step = rest as Step; }
      else if (old && picker !== old) {
        const [then, now] = [branchesOf(old), branchesOf(picker)];
        const changed = now.filter((n, i) => n !== then[i]);
        if (then.length === now.length && changed.length === 1 && !now.includes(way.branch) && then.includes(way.branch)) step = { ...step, when: { ...step.when, equals: changed[0] } };
        // It gets what the other one sorts, also when that has changed.
        if (picker.op !== 'route' && typeof s.source === 'string' && s.source === readsFrom(old)[0]) step = { ...step, source: readsFrom(picker)[0] };
      }
    } else if (!s.when || follows(s)) {
      const reads = readsFrom(s);
      const from = reads.length === 1 ? steps.find((x) => x.id === reads[0]) : undefined;
      const leftOut = !!from && (next.find((x) => x.id === from.id) ?? from).when?.on_skip === 'empty';
      if (leftOut && s.when?.source !== from.id) step = { ...s, when: { source: from.id, field: 'skipped', falsy: true, on_skip: 'empty' } };
      if (!leftOut && s.when) { const { when: _when, ...rest } = s; step = rest as Step; }
    }
    next.push(step);
  }
  // A rejection stops the agent, unless there's a way on for it.
  const done = next.map((s) => {
    if (s.op !== 'approve') return s;
    const on_reject = next.some((x) => x.when?.source === s.id && x.when.field === 'approved') ? 'continue' : 'stop';
    return s.on_reject === on_reject ? s : { ...s, on_reject };
  }).map((s, _i, all) => {
    // What just comes after an approval must not run after a rejection.
    const gate = !s.when && all.find((x) => x.op === 'approve' && x.on_reject === 'continue' && readsFrom(s).includes(x.id));
    return gate ? { ...s, when: { source: gate.id, field: 'approved', equals: 'true', on_skip: 'empty' } } : s;
  });
  return done.every((s, i) => s === steps[i]) ? a : { ...a, steps: done };
}

/** Something that will run, but probably not do what was meant. */
export function stepAdvice(s: Step, steps: Step[]): string | null {
  const reads = readsFrom(s);
  if (s.op === 'synthesize' && reads.length < 2) return 'It has only one thing to combine. Let another step lead to it too.';
  if (s.op === 'verify' && [s.evidence_source ?? []].flat().every((id) => reads.includes(id))) return 'It compares the answer with itself. Pick something else to check it against.';
  if (s.op === 'map' && reads.some((id) => steps.find((x) => x.id === id)?.op === 'classify')) return 'It works through a list, but gets a single category.';
  return null;
}

/** Where each step goes in a left-to-right picture: a column after everything it reads. */
export function flowPicture(steps: Step[]): { id: string; column: number; row: number; reads: string[] }[] {
  const column: Record<string, number> = { [INPUT]: 0 };
  const used: number[] = [1];
  const lines = linesOf(steps);
  return steps.map((s) => {
    const reads = lines.filter((l) => l.to === s.id && l.from in column).map((l) => l.from);
    const c = 1 + Math.max(0, ...reads.map((id) => column[id]));
    column[s.id] = c;
    const row = used[c] ?? 0;
    used[c] = row + 1;
    return { id: s.id, column: c, row, reads };
  });
}

export const changeFlowStep = (a: Settings, id: string, change: Settings): Settings =>
  ({ ...a, steps: stepsOf(a).map((s) => (s.id === id ? { ...s, ...change } : s)) });

// ── Settings that are written another way than they're shown ──────

const WORK = '\n\nWhat you have to work with:\n{text}';
/** What a "plan" step should achieve, without the part that hands it what comes in. */
export const goalOf = (s: Settings): string => { const t = String(s.goal_template ?? ''); return t === '{text}' ? '' : t.endsWith(WORK) ? t.slice(0, -WORK.length) : t; };
export const withGoal = (text: string) => ({ goal_template: text.trim() ? text + (text.includes('{text}') ? '' : WORK) : '{text}' });

/** One rule for rows: a column, how to compare, and with what. */
export interface Rule { column: string; test: string; value: string; /** Written as text, though it looks like a number or a yes. */ text?: true }
export const TESTS: Record<string, string> = { '==': 'is', '!=': "isn't", '>': 'is more than', '>=': 'is at least', '<': 'is less than', '<=': 'is at most', contains: 'contains' };
const NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?$/; // 01234 is a code, such as a postcode
/** As the library writes it. Numbers and yes/no stay what they are; anything else is text. */
export function conditionOf(rules: Rule[], any = false): string {
  return rules.filter((r) => r.column.trim()).map(({ column, test, value, text: asText }) => {
    const name = /^[A-Za-z_]\w*$/.test(column.trim()) ? column.trim() : `\`${column.trim()}\``;
    const plain = value.trim();
    const text = JSON.stringify(plain);
    if (test === 'contains') return `${name}.astype("str").str.contains(${text}, case=False, regex=False)`;
    if (asText) return `${name} ${test} ${text}`;
    return `${name} ${test} ${NUMBER.test(plain) ? plain : /^(true|false)$/i.test(plain) ? plain[0].toUpperCase() + plain.slice(1).toLowerCase() : text}`;
  }).join(any ? ' or ' : ' and ');
}
/** The rules in a condition; null when it says more than rules can. */
export function rulesOf(condition: string | undefined): { rules: Rule[]; any: boolean } | null {
  const text = (condition ?? '').trim();
  if (!text) return { rules: [], any: false };
  const NAME = '(?:([A-Za-z_]\\w*)|`([^`]+)`)';
  const VALUE = '("(?:[^"\\\\]|\\\\.)*"|-?\\d+(?:\\.\\d+)?|True|False)';
  const one = new RegExp(`^(?:${NAME}\\.astype\\("str"\\)\\.str\\.contains\\(("(?:[^"\\\\]|\\\\.)*"), case=False, regex=False\\)|${NAME} (==|!=|>=|<=|>|<) ${VALUE})(?: (and|or) |$)`);
  const rules: Rule[] = [];
  const joins = new Set<string>();
  let rest = text;
  while (rest) {
    const m = rest.match(one);
    if (!m) return null;
    const raw = m[3] ?? m[7];
    const value = raw.startsWith('"') ? JSON.parse(raw) : raw.toLowerCase();
    const asText = m[7]?.startsWith('"') && (NUMBER.test(value) || /^(true|false)$/i.test(value));
    rules.push({ column: m[1] ?? m[2] ?? m[4] ?? m[5], test: m[3] ? 'contains' : m[6], value, ...(asText ? { text: true as const } : {}) });
    if (m[8]) joins.add(m[8]);
    rest = rest.slice(m[0].length);
    if (!rest && m[8]) return null;
  }
  return joins.size > 1 ? null : { rules, any: joins.has('or') };
}

// ── The details an "extract" step looks for ───────────────────────

export const DETAIL_TYPES: Record<string, { label: string; schema: Settings }> = {
  string: { label: 'Text', schema: { type: 'string' } },
  number: { label: 'Number', schema: { type: 'number' } },
  boolean: { label: 'Yes or no', schema: { type: 'boolean' } },
  array: { label: 'List', schema: { type: 'array', items: { type: 'string' } } },
};
export interface Detail { name: string; type: string; description: string; schema: Settings }

export const detailsOf = (schema: Settings | undefined): Detail[] =>
  Object.entries((schema?.properties ?? {}) as Record<string, Settings>).map(([name, s]) => ({ name, type: String(s?.type ?? 'string'), description: s?.description ?? '', schema: s ?? {} }));

export function withDetails(schema: Settings | undefined, details: Detail[]): Settings {
  const had = new Set<string>(schema?.required ?? []);
  const known = new Set(Object.keys(schema?.properties ?? {}));
  const properties = Object.fromEntries(details.map((d) => {
    const base = d.schema?.type === d.type ? d.schema : DETAIL_TYPES[d.type]?.schema ?? { type: d.type };
    const { description: _old, ...rest } = base;
    return [d.name, d.description ? { ...rest, description: d.description } : rest];
  }));
  // A new one has to be found; one that was optional stays optional.
  return { ...schema, type: 'object', properties, required: Object.keys(properties).filter((n) => had.has(n) || !known.has(n)) };
}

// ── What's still missing ──────────────────────────────────────────

const looksThingsUp = (c: Settings) => (Array.isArray(c.mcp_servers) ? c.mcp_servers : []).length > 0;

export function inputProblem(a: Settings): string | null {
  const s = a.source ?? {};
  const kind = s.kind ?? 'literal';
  if (kind === 'literal' && !String(s.text ?? '').trim()) return 'Say what goes in.';
  if (kind === 'upstream_asset' && !s.upstream_asset_key) return 'Pick the step it should read.';
  if (kind === 'file' && !s.path) return 'Pick the file it should read.';
  if (kind === 'url' && !s.url) return 'Fill in the web address it should read.';
  return null;
}

/** What one step still needs. */
export function stepProblem(step: Step, steps: Step[]): string | null {
  const name = readable(step.id);
  if (step.op === 'tool_use_loop' && !looksThingsUp(step)) return `Tick at least one place where "${name}" can look things up.`;
  const files = step.op === 'claude_code' ? inFolder(step) : isProgram(step.op) ? filesOf(step) : 'none';
  const place = files === 'none' ? null : placeProblem(step, name);
  if (place) return place;
  const environment = environmentProblem(step, name);
  if (environment) return environment;
  if ((isProgram(step.op) || byTypeSafe(step)) && step.api_key_env_var === '') return `Save the API key for "${name}".`;
  if (step.op === 'hermes') {
    const way = hermesWay(step);
    if (way === 'key' && !String(step.model ?? '').trim()) return `Say which model "${name}" uses.`;
    if (way === 'plan' && step.repository_pull_requests) return `To open pull requests, "${name}" needs a Hermes with an API key.`;
    if (way === 'server' && !step.server_url_env_var) return `Save the address of the Hermes server for "${name}".`;
    if (way === 'server' && !step.server_key_env_var) return `Save the key of the Hermes server for "${name}".`;
  }
  if (step.op === 'claude_cloud_task') {
    if (!CLOUD_TASK.test(step.task_id ?? '')) return `Say which Claude task "${name}" starts: its id begins with trig_.`;
    if (!step.token_env_var) return `Save the token that starts the Claude task of "${name}".`;
    if (step.result_repo && !/^[\w.-]+\/[\w.-]+$/.test(step.result_repo)) return `Write the repository of "${name}" as owner/name.`;
    if (!!step.result_repo !== !!step.result_path) return step.result_repo ? `Say which file "${name}" waits for.` : `Say in which GitHub repository "${name}" finds its file.`;
  }
  if (needsTools(step) && asksClaudeCode(step)) return `"${name}" uses tools, so let Claude Code do that step itself, or choose another AI model.`;
  if (step.op === 'classify' && (step.labels ?? []).length < 2) return `List at least two categories for "${name}".`;
  if (step.op === 'extract' && !Object.keys(step.output_schema?.properties ?? {}).length) return `Name at least one detail for "${name}" to find.`;
  if (step.op === 'route') {
    const names = (step.specialists ?? []).map((x: Settings) => x.name);
    if (names.length < 2) return `Add at least two specialists to "${name}".`;
    if (names.some((n: string) => !n) || new Set(names).size < names.length) return `Give each specialist in "${name}" its own name.`;
    const idle = step.specialists.find((x: Settings) => !String(x.description ?? '').trim() && !String(x.system_prompt ?? '').trim());
    if (idle) return `Say what "${readable(idle.name)}" handles.`;
  }
  if (step.op === 'decide') {
    const outcomes = Object.entries(step.outcomes ?? {});
    if (outcomes.length < 2) return `Name at least two outcomes for "${name}".`;
    const vague = outcomes.find(([, when]) => !String(when ?? '').trim());
    if (vague) return `Say when "${name}" should pick "${readable(vague[0])}".`;
  }
  if (step.op === 'delegate' && !String(step.task ?? '').trim()) return `Say what "${name}" should ask for.`;
  if (step.op === 'plan' && !goalOf(step).trim()) return `Say what "${name}" should achieve.`;
  if (step.op === 'verify' && ![step.evidence_source ?? []].flat().length && !step.inputs) return `Pick what "${name}" should check against.`;
  if (step.op === 'filter' && !String(step.condition ?? '').trim()) return `Say which rows "${name}" keeps.`;
  if (step.op === 'group' && !step.key) return `Say what "${name}" groups by.`;
  if (step.op === 'handoff' && !step.entry_module) return `Write the code for "${name}".`;
  if (step.op === 'invoke_component' && !step.component_type) return `Pick the component "${name}" should use.`;
  if (step.op === 'mcp_call' && !(step.server?.server_resource_key || step.server?.url || step.server?.command)) return `Pick the service "${name}" should use.`;
  if (step.op === 'mcp_call' && !step.mcp_tool_name) return `Pick the tool "${name}" should call.`;
  const way = branchFor(step, steps);
  const picker = way && steps.find((x) => x.id === way.from);
  if (picker && PICKED[picker.op] && !branchesOf(picker).includes(way.branch)) return `"${name}" waits for "${readable(way.branch)}", which "${readable(picker.id)}" doesn't have. Join it to another output.`;
  const told = step.op === 'critique_loop' ? step.drafter?.system_prompt : ['llm_call', 'synthesize', 'map', 'tool_use_loop', 'claude_code', 'codex', 'vibe', 'hermes', 'reduce', 'best_of_n'].includes(step.op) ? step.system_prompt || step.prompt_template : 'nothing to say';
  if (!String(told ?? '').trim()) return `Say what "${name}" should do, in its instructions.`;
  if (step.op === 'synthesize' && !step.inputs && !(step.sources ?? []).length) return `Tick what "${name}" should combine.`;
  return null;
}

export function modelProblem(a: Settings): string | null {
  const models = modelsIn(a);
  if (models.some((m) => !m)) return 'Pick an AI model.';
  if (models.length && !a.llm_resource_key && !byClaudeCode(models[0]) && !modelOf(a).apiKeyEnvVar) return 'Pick an AI account.';
  return null;
}

/** Why it can't run yet, in the order it's filled in; null when it can. */
export function flowProblem(a: Settings): string | null {
  const steps = stepsOf(a);
  return inputProblem(a) ?? (steps.length ? steps.map((s) => stepProblem(s, steps)).find(Boolean) ?? modelProblem(a) : 'Add a step.');
}
