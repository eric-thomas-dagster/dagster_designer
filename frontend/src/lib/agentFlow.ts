/** The settings of an agent made of steps (agentic_pipeline), read and changed the way the step editor shows them. */
import type { ModelChoice } from '../components/KnowledgeFields';
import { extractComponentId } from './componentId';
import { modelName } from './knowledgeStores';
import { ANSWER_PROVIDERS } from './ragQuery';

type Settings = Record<string, any>;
export type Step = Settings & { id: string; op: string };

export const isAgentFlow = (componentType?: string | null) => !!componentType && extractComponentId(componentType) === 'agentic_pipeline';

/** What the first step reads: whatever goes into the whole agent. */
export const INPUT = 'source';

export const STEP_KINDS: Record<string, { label: string; help: string; id: string }> = {
  llm_call: { label: 'Write or answer', help: 'The model reads what comes in and writes something back.', id: 'answer' },
  tool_use_loop: { label: 'Look things up, then answer', help: 'It searches the places you tick, as often as it needs to, then answers.', id: 'research' },
  route: { label: 'Send to the right specialist', help: 'The model picks who should answer, and that specialist does.', id: 'handled' },
  classify: { label: 'Sort into a category', help: 'Picks one of the categories you list, and says why.', id: 'category' },
  extract: { label: 'Pull out details', help: 'Finds the details you name and returns them as fields.', id: 'details' },
  map: { label: 'Do the same for each item', help: 'Goes through a list or table one item at a time.', id: 'each_item' },
  critique_loop: { label: 'Draft, then improve', help: 'One model writes, another one criticizes, and the first one fixes it.', id: 'draft' },
  debate: { label: 'Argue both sides, then decide', help: 'Two or more views are argued, and a judge picks the best.', id: 'decision' },
  synthesize: { label: 'Combine earlier steps', help: 'Reads several earlier steps and writes one result.', id: 'summary' },
};
const OTHER_KINDS: Record<string, string> = {
  self_reflect: 'Write, then check its own work', conditional_route: 'Send on by rule', mcp_call: 'Use one tool', reduce: 'Boil a long list down',
  handoff: 'Run your own code', sub_pipeline: 'A group of steps', agent_call: 'Ask another agent', delegate: 'Find the right agent and ask it',
  invoke_component: 'Run another kind of step', filter: 'Keep matching rows', group: 'Group rows', verify: 'Check against evidence', eval: 'Score the result',
  best_of_n: 'Try several times, keep the best', cascade: 'Start cheap, move up if needed', plan: 'Plan the work, then do it', decide: 'Yes or no', approve: 'Wait for a person to approve',
};
export const stepLabel = (op: string) => STEP_KINDS[op]?.label ?? OTHER_KINDS[op] ?? op.replace(/_/g, ' ');

export const readable = (id: string) => { const t = id.replace(/_+/g, ' ').trim(); return t.charAt(0).toUpperCase() + t.slice(1); };
/** A name the library accepts: lowercase letters, digits and underscores, not starting with a digit. */
export const toId = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').replace(/^(\d)/, 'n_$1');

export const stepsOf = (a: Settings): Step[] => (Array.isArray(a.steps) ? a.steps.filter((s) => s && typeof s === 'object') : []);

// ── The AI model ──────────────────────────────────────────────────

// Data that isn't a model's settings, whatever its keys are called.
const NOT_CONFIG = new Set(['output_schema', 'attributes', 'initial_state', 'tool_args', 'inputs']);

/** `change` applied to everything in the steps that runs a model: a step, or its router, specialists, critic … */
function eachModel<T>(node: T, change: (config: Settings) => Settings): T {
  if (Array.isArray(node)) return node.map((n) => eachModel(n, change)) as T;
  if (!node || typeof node !== 'object') return node;
  const walked = Object.fromEntries(Object.entries(node).map(([k, v]) => [k, NOT_CONFIG.has(k) ? v : eachModel(v, change)]));
  return ('model' in walked ? change(walked) : walked) as T;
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
  const provider = ANSWER_PROVIDERS[prefix] ? prefix : 'openai';
  let key: string | undefined;
  eachModel(stepsOf(a), (c) => { key ??= c.api_key_env_var; return c; });
  return { connection: a.llm_resource_key ?? '', provider, model, apiKeyEnvVar: key ?? (a.llm_resource_key ? ANSWER_PROVIDERS[provider].apiKeyEnvVar : '') };
}

/** The same model and account for every step. */
export function withModel(a: Settings, m: ModelChoice): Settings {
  const model = modelName(m.provider, m.model.trim());
  return {
    ...a, llm_resource_key: m.connection || undefined,
    steps: eachModel(stepsOf(a), ({ api_key_env_var: _key, ...c }) => ({ ...c, model, ...(m.connection ? {} : { api_key_env_var: m.apiKeyEnvVar.trim() }) })),
  };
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

/** A new step at the end, reading the step before it, on the model the others use. */
export function addFlowStep(a: Settings, op: string): Settings {
  const steps = stepsOf(a);
  const id = freeId(STEP_KINDS[op].id, [...steps.map((s) => s.id), INPUT]);
  const before = steps[steps.length - 1]?.id ?? INPUT;
  const use = steps.length ? modelOf(a) : null;
  const llm = { model: use?.model ?? '', ...(use && !use.connection && use.apiKeyEnvVar ? { api_key_env_var: use.apiKeyEnvVar } : {}) };
  const step: Step = {
    id, op, description: STEP_KINDS[op].help,
    ...(op === 'synthesize' ? { sources: steps.length ? steps.slice(-2).map((s) => s.id) : [INPUT] } : { source: before }),
    ...({
      llm_call: { ...llm, system_prompt: '' },
      synthesize: { ...llm, system_prompt: '' },
      map: { ...llm, system_prompt: '' },
      tool_use_loop: { ...llm, system_prompt: '', mcp_servers: [] },
      classify: { ...llm, labels: [] },
      extract: { ...llm, output_schema: { type: 'object', properties: {}, required: [] } },
      route: { router: { ...llm }, specialists: [] },
      critique_loop: { drafter: { ...llm, system_prompt: '' }, critic: { ...llm, system_prompt: 'Point out what is unclear, wrong or missing. Be specific.' }, iterations: 1 },
      debate: {
        proposers: [{ ...llm, system_prompt: 'Make the strongest case for it.' }, { ...llm, system_prompt: 'Make the strongest case against it.' }],
        arbitrator: { ...llm, system_prompt: 'Weigh both sides and decide. Say why.' },
      },
    } as Record<string, Settings>)[op],
  };
  return { ...a, steps: [...steps, step], outputs: { ...a.outputs, assets: [...(a.outputs?.assets ?? []), id] } };
}

/** Points everything that read `from` at `to`, in the steps and in what the agent saves. */
function repoint(a: Settings, from: string, to: string[]): Settings {
  const one = (id: unknown) => (id === from ? to[0] : id);
  const many = (ids: unknown[]) => [...new Set(ids.flatMap((id) => (id === from ? to : [id])))];
  const steps = stepsOf(a).map((s) => ({
    ...s,
    ...(s.source !== undefined ? { source: one(s.source) } : {}),
    ...(Array.isArray(s.sources) ? { sources: many(s.sources) } : {}),
    ...(s.evidence_source !== undefined ? { evidence_source: Array.isArray(s.evidence_source) ? many(s.evidence_source) : one(s.evidence_source) } : {}),
    ...(s.when?.source ? { when: { ...s.when, source: one(s.when.source) } } : {}),
    ...(s.inputs ? { inputs: Object.fromEntries(Object.entries(s.inputs as Settings).map(([k, p]) => [k, p?.from === from ? { ...p, from: to[0] } : p])) } : {}),
  }));
  return { ...a, steps };
}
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
  const steps: Step[] = next.steps.filter((s: Step) => s.id !== id);
  const shown = (a.outputs?.assets ?? []).filter((x: string) => x !== id);
  return {
    ...next, steps,
    // Something has to come out of it, or it can't load.
    outputs: { ...a.outputs, assets: shown.length ? shown : steps.slice(-1).map((s) => s.id), ...sinks(a, (list) => list.filter((k) => k.from !== id)) },
  };
}

export const changeFlowStep = (a: Settings, id: string, change: Settings): Settings =>
  ({ ...a, steps: stepsOf(a).map((s) => (s.id === id ? { ...s, ...change } : s)) });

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

/** Why it can't run yet, in the order it's filled in; null when it can. */
export function flowProblem(a: Settings): string | null {
  const s = a.source ?? {};
  const kind = s.kind ?? 'literal';
  if (kind === 'literal' && !String(s.text ?? '').trim()) return 'Say what goes in.';
  if (kind === 'upstream_asset' && !s.upstream_asset_key) return 'Pick the step it should read.';
  if (kind === 'file' && !s.path) return 'Pick the file it should read.';
  if (kind === 'url' && !s.url) return 'Fill in the web address it should read.';
  const steps = stepsOf(a);
  if (!steps.length) return 'Add a step.';
  for (const step of steps) {
    const name = readable(step.id);
    if (step.op === 'tool_use_loop' && !looksThingsUp(step)) return `Tick at least one place where "${name}" can look things up.`;
    if (step.op === 'classify' && (step.labels ?? []).length < 2) return `List at least two categories for "${name}".`;
    if (step.op === 'extract' && !Object.keys(step.output_schema?.properties ?? {}).length) return `Name at least one detail for "${name}" to find.`;
    if (step.op === 'route') {
      const names = (step.specialists ?? []).map((x: Settings) => x.name);
      if (names.length < 2) return `Add at least two specialists to "${name}".`;
      if (names.some((n: string) => !n) || new Set(names).size < names.length) return `Give each specialist in "${name}" its own name.`;
    }
    if (step.op === 'synthesize' && !step.inputs && !(step.sources ?? []).length) return `Tick what "${name}" should combine.`;
  }
  const models = modelsIn(a);
  if (models.some((m) => !m)) return 'Pick an AI model.';
  if (models.length && !a.llm_resource_key && !modelOf(a).apiKeyEnvVar) return 'Pick an AI account.';
  return null;
}
