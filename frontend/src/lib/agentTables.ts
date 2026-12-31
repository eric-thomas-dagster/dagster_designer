/** Letting agents read chosen tables of a saved database connection: the settings of the tool that does it (context_sql_tool_server). */
import type { ComponentInstance } from '@/types';
import { stepsOf } from './agentFlow';
import { isAgent, usesTool, withLookup } from './agentLookups';
import { ONE_AGENT, type AgentStarter } from './agentStarters';
import { extractComponentId } from './componentId';
import { metricOf, nameOf as full, type KeyNumber } from './keyNumbers';

type Attributes = Record<string, any>;
export const TABLES_TOOL = 'context_sql_tool_server';
/** The first release of the library whose tool takes a saved connection and a list of tables. */
export const READS_TABLES = '0.10.305';

export interface AgentTable {
  schema: string;
  name: string;
  /** What is in it, in the user's words. */
  about: string;
  columns: { name: string; type: string; shown: boolean }[];
}

/** A tool made here, and not one with its tables in a folder or its own login. */
export const readsTables = (a?: Attributes | null): boolean => !!a?.sql_resource_key && !!a.mcp_server_resource_key && (Array.isArray(a.tables) || !!a.context_repo);

/** A repository that keeps what agents should know, in place of the project. */
export interface NotesPlace { repo: string; branch: string; folder: string; tokenEnv: string }

/** As the tool sees a table's name: without a schema it is in main. */
export const tableKey = (name: unknown) => { const n = String(name ?? '').trim().toLowerCase(); return n.includes('.') ? n : `main.${n}`; };
export const sameTable = (a: unknown, b: unknown): boolean => tableKey(a) === tableKey(b);

/** What a repository says, and what this project said about anything the repository doesn't have yet. */
export const both = (there: Attributes[], here: Attributes[], same: (a: Attributes, b: Attributes) => boolean): Attributes[] => [...there, ...here.filter((h) => !there.some((t) => same(t, h)))];

export const toolOf = (components: ComponentInstance[], connection: string): ComponentInstance | undefined =>
  components.find((c) => extractComponentId(c.component_type) === TABLES_TOOL && readsTables(c.attributes) && c.attributes!.sql_resource_key === connection);

/** Names that usually hold something nobody should read out: these start unticked. */
const PRIVATE = /(^|_)(pass(word|wd|code)?|pwd|secret|token|api_?key|private_?key|salt|hash|ssn|social_security|tax_id|card(_?(number|no|num))?|cc_?(number|num)|cvv|cvc|iban|account_?(number|no)|pin)(_|$)/;
export const looksPrivate = (column: string): boolean => PRIVATE.test(column.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').toLowerCase());

/** A dot separates the schema from the table, so a name with one in it can't be told apart. */
export const canBeRead = (t: { schema: string; name: string }): boolean => !t.schema.includes('.') && !t.name.includes('.');

/** The tables as they are now, with what was chosen before. */
export function withSaved(found: { schema: string; name: string; columns: { name: string; type: string }[] }[], saved: Attributes[] = []): AgentTable[] {
  return found.map((t) => {
    const before = saved.find((s) => sameTable(s?.table, full(t)));
    const hidden = new Set<string>((before?.hidden_columns ?? []).map((c: unknown) => String(c).toLowerCase()));
    const known = before?.columns ?? {};
    return {
      schema: t.schema, name: t.name, about: before?.description ?? '',
      columns: t.columns.map((c) => ({ ...c, shown: c.name in known ? !hidden.has(c.name.toLowerCase()) : !hidden.has(c.name.toLowerCase()) && !looksPrivate(c.name) })),
    };
  });
}

/** The tables as the tool keeps them. Whatever else was said about one (a filter, say) stays. */
export function tableDocs(tables: AgentTable[], saved: Attributes[] = []): Attributes[] {
  return tables.map((t) => {
    const { description: _d, hidden_columns: _h, columns: described, table, ...rest } = saved.find((s) => sameTable(s?.table, full(t))) ?? {};
    const hidden = t.columns.filter((c) => !c.shown).map((c) => c.name);
    const about = (c: string) => (typeof described?.[c] === 'object' ? described[c] : typeof described?.[c] === 'string' ? { description: described[c] } : {});
    return {
      table: table ?? full(t), ...(t.about.trim() ? { description: t.about.trim() } : {}), ...rest,
      columns: Object.fromEntries(t.columns.map((c) => [c.name, { ...about(c.name), type: c.type }])),
      ...(hidden.length ? { hidden_columns: hidden } : {}),
    };
  });
}

/** The tool's settings: what agents should know is in them, or in the repository. */
export function tablesTool(components: ComponentInstance[], connection: string, tables: AgentTable[], numbers?: KeyNumber[], from: { saved?: Attributes[]; place?: NotesPlace } = {}): Attributes & { name: string; mcp_server_resource_key: string } {
  const had = toolOf(components, connection);
  let key = had?.attributes?.mcp_server_resource_key as string | undefined;
  if (!key) {
    const taken = new Set(components.flatMap((c) => [c.id, c.attributes?.resource_key, c.attributes?.mcp_server_resource_key]));
    const base = connection.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 29);
    key = `${base}_tables`;
    for (let i = 2; taken.has(key); i++) key = `${base}_${i}_tables`;
  }
  const { tables: _t, metrics: hadNumbers, context_repo: _r, context_ref: _b, context_path: _p, context_github_token_env_var: _k, ...rest } = had?.attributes ?? {};
  return {
    ...rest, name: had?.id ?? key, resource_key: rest.resource_key ?? `${key}_reader`, mcp_server_resource_key: key, sql_resource_key: connection,
    ...(from.place ? { context_repo: from.place.repo, context_ref: from.place.branch, context_path: from.place.folder, context_github_token_env_var: from.place.tokenEnv } : {
      ...(numbers && (numbers.length || hadNumbers) ? { metrics: numbers.map((n) => metricOf(n, tables)) } : hadNumbers ? { metrics: hadNumbers } : {}),
      tables: tableDocs(tables, from.saved ?? had?.attributes?.tables),
    }),
  };
}

/** One agent, or one step of a pipeline, that works out for itself what to look up. */
export interface Reader { id: string; label: string; on: boolean; step: ComponentInstance; /** Its settings with the tool on or off. */ change: (on: boolean) => Attributes }

export function readersIn(components: ComponentInstance[], tool: string): Reader[] {
  return components.flatMap((c): Reader[] => {
    const a = c.attributes ?? {};
    if (isAgent(c.component_type)) return [{ id: c.id, label: c.id, on: usesTool(a, tool), step: c, change: (on) => ({ ...a, ...withLookup(a, tool, on) }) }];
    if (extractComponentId(c.component_type) !== 'agentic_pipeline') return [];
    const steps = stepsOf(a);
    const looking = steps.filter((s) => s.op === 'tool_use_loop');
    return looking.map((s) => ({
      id: `${c.id}/${s.id}`, label: looking.length > 1 ? `${c.id}: ${s.id}` : c.id, on: usesTool(s, tool), step: c,
      change: (on) => ({ ...a, steps: steps.map((x) => (x.id === s.id ? { ...x, ...withLookup(x, tool, on) } : x)) }),
    }));
  });
}

/** A new agent that has the tool already. */
export function agentWith(tool: string): AgentStarter {
  const [first] = ONE_AGENT.settings.steps;
  return { ...ONE_AGENT, settings: { ...ONE_AGENT.settings, steps: [{ ...first, mcp_servers: [{ server_resource_key: tool }] }] } };
}
