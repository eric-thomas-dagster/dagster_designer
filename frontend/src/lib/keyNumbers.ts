/** Numbers that always mean the same, such as revenue: how each is worked out from a table, as the tables tool keeps it (`metrics`). */
type Attributes = Record<string, any>;

export type How = 'sum' | 'avg' | 'max' | 'min' | 'count' | 'distinct' | 'own';
export const HOWS: Record<How, string> = { sum: 'Add up', avg: 'The average of', max: 'The highest', min: 'The lowest', count: 'Count the rows', distinct: 'Count the different values of', own: 'My own formula' };
export type Is = '=' | '<>' | '>' | '>=' | '<' | '<=';
export const ISES: Record<Is, string> = { '=': 'is', '<>': 'is not', '>': 'is more than', '>=': 'is at least', '<': 'is less than', '<=': 'is at most' };

export interface KeyNumber {
  name: string;
  /** The table's full name. */
  table: string;
  how: How;
  column?: string;
  formula?: string;
  /** Only the rows where this is so. */
  where?: { column: string; is: Is; value: string };
  /** One written by hand, with more to it than fits here. It is kept as it is. */
  byHand?: Attributes;
}

interface Table { schema: string; name: string; columns: { name: string; type: string; shown: boolean }[] }
export const nameOf = (t: { schema: string; name: string }) => (t.schema ? `${t.schema}.${t.name}` : t.name);

// Names go into the SQL as they are, and how a name is quoted differs from one database to the next.
const PLAIN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const TAKEN = new Set('all and any as asc between by case column create cross default delete desc distinct drop else end except exists false for from full grant group having in inner insert into is join key left like limit not null offset on or order outer primary references right row rows select set some table then to true union unique update user using values when where with'.split(' '));
const plain = (name: string) => PLAIN.test(name) && !TAKEN.has(name.toLowerCase());
/** The tables a number can be made from, and the columns of one that an agent may read. */
export const tablesFor = <T extends Table>(tables: T[]): T[] => tables.filter((t) => plain(t.name) && (!t.schema || plain(t.schema)));
export const columnsFor = (t?: Table) => (t?.columns ?? []).filter((c) => c.shown && plain(c.name));
export const isNumber = (type: string): boolean => /int|num|dec|float|double|real|money|serial/i.test(type) && !/interval|point/i.test(type);

const FUNCTIONS: Partial<Record<How, string>> = { sum: 'SUM', avg: 'AVG', max: 'MAX', min: 'MIN' };
const expressionOf = (n: KeyNumber) => (n.how === 'own' ? (n.formula ?? '').trim() : n.how === 'count' ? 'COUNT(*)' : n.how === 'distinct' ? `COUNT(DISTINCT ${n.column})` : `${FUNCTIONS[n.how]}(${n.column})`);
const literal = (value: string, type: string) => {
  const v = value.trim();
  if ((isNumber(type) && /^-?\d+(\.\d+)?$/.test(v)) || (/^bool/i.test(type) && /^(true|false)$/i.test(v))) return v.toLowerCase();
  return `'${v.replace(/'/g, "''")}'`;
};

/** In words, which is also what the agent reads about it. */
export function inWords(n: KeyNumber): string {
  const table = n.table.split('.').pop();
  const what = n.how === 'own' ? `${expressionOf(n)} of ${table}` : n.how === 'count' ? `Counts the rows of ${table}` : `${HOWS[n.how]} ${n.column} in ${table}`;
  return `${what}${n.where?.column ? `, only where ${n.where.column} ${ISES[n.where.is]} ${n.where.value.trim()}` : ''}.`;
}

/** What is still missing, or null. */
export function numberProblem(n: KeyNumber, tables: Table[], all: KeyNumber[] = [n]): string | null {
  const name = n.name.trim();
  if (!name) return 'Give each number a name.';
  if (all.some((o) => o !== n && o.name.trim().toLowerCase() === name.toLowerCase())) return `There are two numbers called ${name}.`;
  if (n.byHand) return null;
  const table = tables.find((t) => nameOf(t) === n.table);
  if (!table) return `Pick a table for ${name}.`;
  const has = (column?: string) => columnsFor(table).some((c) => c.name === column);
  if (n.how === 'own') { if (!n.formula?.trim()) return `Write the formula for ${name}.`; } else if (n.how !== 'count' && !has(n.column)) return `Pick a column for ${name}.`;
  if (n.where && !has(n.where.column)) return `Pick which rows count for ${name}.`;
  if (n.where && !n.where.value.trim()) return `Fill in which rows count for ${name}.`;
  return null;
}

/** As the tool keeps it. */
export function metricOf(n: KeyNumber, tables: Table[]): Attributes {
  if (n.byHand) return { ...n.byHand, name: n.name.trim() };
  const columns = columnsFor(tables.find((t) => nameOf(t) === n.table));
  return {
    name: n.name.trim(), description: inWords(n), kind: 'expression', table: n.table, expression: expressionOf(n),
    ...(n.where ? { filter: `${n.where.column} ${n.where.is} ${literal(n.where.value, columns.find((c) => c.name === n.where!.column)?.type ?? '')}` } : {}),
    // What it can be split by.
    dimensions: columns.filter((c) => c.name !== n.column).map((c) => c.name).slice(0, 40),
  };
}

/** Numbers from a repository: one about a table that isn't picked here, or not under its full name, is kept as it was written. */
export const asWritten = (metrics: Attributes[], tables: Table[]): KeyNumber[] => metrics.map((m) => {
  const n = numberFrom(m);
  return n.byHand || (m.description && tables.some((t) => nameOf(t) === n.table)) ? n : { name: n.name, table: n.table, how: 'own', byHand: m };
});

/** One that was saved, as it is on screen. */
export function numberFrom(m: Attributes): KeyNumber {
  const name = String(m?.name ?? ''), table = String(m?.table ?? '');
  const byHand: KeyNumber = { name, table, how: 'own', byHand: m };
  if (m?.kind !== 'expression' || !table || Object.keys(m).some((k) => !['name', 'description', 'kind', 'table', 'expression', 'filter', 'dimensions'].includes(k))) return byHand;
  let where: KeyNumber['where'];
  if (m.filter) {
    const f = String(m.filter).match(/^([A-Za-z_]\w*) (=|<>|>=|<=|>|<) (?:'((?:[^']|'')*)'|(-?\d+(?:\.\d+)?|true|false))$/);
    if (!f) return byHand;
    where = { column: f[1], is: f[2] as Is, value: f[3] !== undefined ? f[3].replace(/''/g, "'") : f[4] };
  }
  const e = String(m.expression ?? '');
  const one = e.match(/^(SUM|AVG|MAX|MIN)\(([A-Za-z_]\w*)\)$/), different = e.match(/^COUNT\(DISTINCT ([A-Za-z_]\w*)\)$/);
  const n: KeyNumber = { name, table, ...(where ? { where } : {}), ...(e === 'COUNT(*)' ? { how: 'count' } : different ? { how: 'distinct', column: different[1] }
    : one ? { how: one[1].toLowerCase() as How, column: one[2] } : { how: 'own', formula: e }) };
  // What somebody wrote about it would be lost.
  return !m.description || m.description === inWords(n) ? n : byHand;
}
