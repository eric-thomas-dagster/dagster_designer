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

/** A tool made here, and not one with its tables in files or its own login. */
export const readsTables = (a?: Attributes | null): boolean => !!a?.sql_resource_key && !!a.mcp_server_resource_key && Array.isArray(a.tables);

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
    const before = saved.find((s) => String(s?.table).toLowerCase() === full(t).toLowerCase());
    const hidden = new Set<string>(before?.hidden_columns ?? []);
    const known = before?.columns ?? {};
    return {
      schema: t.schema, name: t.name, about: before?.description ?? '',
      columns: t.columns.map((c) => ({ ...c, shown: c.name in known ? !hidden.has(c.name) : !looksPrivate(c.name) })),
    };
  });
}

/** The tool's settings. Whatever else was set on it (a filter on a table, say) stays. */
export function tablesTool(components: ComponentInstance[], connection: string, tables: AgentTable[], numbers?: KeyNumber[]): Attributes & { name: string; mcp_server_resource_key: string } {
  const had = toolOf(components, connection);
  const saved: Attributes[] = had?.attributes?.tables ?? [];
  let key = had?.attributes?.mcp_server_resource_key as string | undefined;
  if (!key) {
    const taken = new Set(components.flatMap((c) => [c.id, c.attributes?.resource_key, c.attributes?.mcp_server_resource_key]));
    const base = connection.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 29);
    key = `${base}_tables`;
    for (let i = 2; taken.has(key); i++) key = `${base}_${i}_tables`;
  }
  return {
    ...had?.attributes, name: had?.id ?? key, resource_key: had?.attributes?.resource_key ?? `${key}_reader`, mcp_server_resource_key: key, sql_resource_key: connection,
    ...(numbers && (numbers.length || had?.attributes?.metrics) ? { metrics: numbers.map((n) => metricOf(n, tables)) } : {}),
    tables: tables.map((t) => {
      const { description: _d, hidden_columns: _h, columns: described, table: _t, ...rest } = saved.find((s) => String(s?.table).toLowerCase() === full(t).toLowerCase()) ?? {};
      const hidden = t.columns.filter((c) => !c.shown).map((c) => c.name);
      return {
        table: full(t), ...(t.about.trim() ? { description: t.about.trim() } : {}), ...rest,
        columns: Object.fromEntries(t.columns.map((c) => [c.name, { ...(typeof described?.[c.name] === 'object' ? described[c.name] : {}), type: c.type }])),
        ...(hidden.length ? { hidden_columns: hidden } : {}),
      };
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
