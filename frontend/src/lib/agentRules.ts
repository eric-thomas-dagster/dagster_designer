/** What an agent is allowed to do: its component's `policy`, in the words of the Agents page. */
import { commandsOf } from './agentEnvironment';
import { inFolder, usesWeb } from './claudeStep';
import { readsFrom, readable, stepsOf, type Step } from './agentFlow';

type Settings = Record<string, any>;

export interface Rules {
  /** The most one run may spend, in dollars. */
  spend?: number;
  /** The most times one run may ask an AI. */
  asks?: number;
  minutes?: number;
  /** Only these websites. Not there: any. */
  sites?: string[];
  /** Only the keys its own steps name. */
  ownKeys?: boolean;
  /** Carry on and note it, in place of stopping the run. */
  carryOn?: boolean;
}

const TRIES = 'retry_policy_max_retries';
/** How many more times Dagster tries it when something breaks. */
export const retriesOf = (attributes: Settings): number => Number(attributes[TRIES]) || 0;
/** The settings for that many. How long it waits stays as it is, or is half a minute at first. Zero is kept: it was chosen. */
export const withRetries = (attributes: Settings, times: number): Settings =>
  ({ [TRIES]: times, ...(times && attributes.retry_policy_delay_seconds == null && { retry_policy_delay_seconds: 30, retry_policy_backoff: 'exponential' }) });

const RUNNERS = ['claude_code', 'claude_cloud_task', 'codex', 'vibe', 'hermes', 'handoff', 'invoke_component', 'agent_call'];

/** The keys the agent's settings name, such as OPENAI_API_KEY. */
export function keysOf(attributes: Settings): string[] {
  const found = new Set<string>();
  const look = (value: unknown, name: string): void => {
    if (typeof value === 'string') {
      if (/env_var$/.test(name) && value) found.add(value);
      for (const m of value.matchAll(/\$\{([A-Z][A-Z0-9_]*)\}/g)) found.add(m[1]);
    } else if (Array.isArray(value)) value.forEach((v) => look(v, name));
    else if (value && typeof value === 'object') Object.entries(value).forEach(([k, v]) => k !== 'policy' && look(v, k));
  };
  look(attributes, '');
  return [...found].sort();
}

/** Its steps can say beforehand which keys they need. A connection, your own Claude or your own code can't. */
export const knowsItsKeys = (attributes: Settings) =>
  keysOf(attributes).length > 0 && !attributes.llm_resource_key && !stepsOf(attributes).some((s) => RUNNERS.includes(s.op));

export function rulesOf(attributes: Settings): Rules {
  const p = attributes.policy ?? {};
  const b = p.budget ?? {};
  return {
    ...(b.max_cost_usd != null && { spend: b.max_cost_usd }),
    ...(b.max_llm_calls != null && { asks: b.max_llm_calls }),
    ...(b.max_seconds != null && { minutes: b.max_seconds / 60 }),
    ...(p.network?.allow_hosts && { sites: p.network.allow_hosts }),
    ...(p.env?.allow && { ownKeys: true }),
    ...(p.on_violation === 'warn' && { carryOn: true }),
  };
}

/** The `policy` with these rules. What this page has no field for, such as rules for one tool, stays. */
export function withRules(attributes: Settings, rules: Rules): Settings {
  const was = attributes.policy ?? {};
  const part = (old: Settings | undefined, next: Settings) => {
    const all = Object.fromEntries(Object.entries({ ...old, ...next }).filter(([, v]) => v !== undefined));
    return Object.keys(all).length ? all : undefined;
  };
  // Written by hand, the list can hold more than the steps name.
  const allow = rules.ownKeys ? [...new Set([...(was.env?.allow ?? []), ...keysOf(attributes)])] : undefined;
  const policy = part(was, {
    on_violation: rules.carryOn ? 'warn' : undefined,
    budget: part(was.budget, { max_cost_usd: rules.spend, max_llm_calls: rules.asks, max_seconds: rules.minutes === undefined ? undefined : Math.round(rules.minutes * 60) }),
    network: part(was.network, { allow_hosts: rules.sites }),
    env: part(was.env, { allow }),
  });
  return policy ?? {};
}

/** The `policy` once its steps have changed: "only the keys its steps use" goes along with them. */
export const withOwnKeys = (attributes: Settings): Settings => withRules(attributes, rulesOf(attributes));

/** "example.com" from whatever was pasted. */
export const siteOf = (typed: string) => typed.trim().toLowerCase().replace(/^[a-z]+:\/\//, '').replace(/[/?#].*$/, '').replace(/:\d+$/, '');

/** The steps where a person says yes or no, and what each of them holds back. */
export const approvalsOf = (attributes: Settings): { id: string; name: string; before: string[] }[] => {
  const steps: Step[] = stepsOf(attributes);
  return steps.filter((s) => s.op === 'approve').map((s) => ({ id: s.id, name: readable(s.id), before: steps.filter((x) => readsFrom(x).includes(s.id)).map((x) => readable(x.id)) }));
};

/** What its Claude steps may do on the computer they run on, besides the tools they are given. */
export function onComputer(attributes: Settings): string[] {
  const can = new Set<string>();
  for (const s of stepsOf(attributes)) {
    if (s.op !== 'claude_code') continue;
    const files = inFolder(s);
    if (files !== 'none') can.add(files === 'look' ? 'Read the files in its folder' : files === 'change' ? 'Read and change the files in its folder' : 'Change the files in its folder, and use git');
    const commands = commandsOf(s);
    if (commands === 'any') can.add('Run any command');
    else if (commands.length) can.add(`Run only ${commands.map((c) => c.replace(/ \*$/, '')).join(', ')}`);
    if (usesWeb(s)) can.add('Search and read the web');
  }
  return [...can];
}

/** The keys or websites its steps are held to by their own settings. Null when one of them isn't. */
export function heldTo(attributes: Settings, what: 'env_vars' | 'allowed_domains'): string[] | null {
  const steps = stepsOf(attributes);
  return steps.length && steps.every((s) => s.op === 'claude_code' && Array.isArray(s[what])) ? [...new Set(steps.flatMap((s) => s[what] as string[]))] : null;
}
