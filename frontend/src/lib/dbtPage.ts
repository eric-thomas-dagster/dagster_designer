/** What the dbt page says about a project: counts, results and saved selectors, in words. */
import { classifyStatus } from './status';

export interface TestLike { last_run_status?: string | null }
export interface ModelLike { unique_id: string; name: string; resource_type?: string | null; description?: string | null; materialization?: string | null; asset_key?: string | null; last_run_status?: string | null; tests?: unknown[] | null; tests_detail?: TestLike[] | null; tags?: string[] | null }

const some = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
export const listed = (parts: string[], and = 'and') => (parts.length < 2 ? parts.join('') : `${parts.slice(0, -1).join(', ')} ${and} ${parts[parts.length - 1]}`);

/** A test that ran and didn't pass isn't one that couldn't run. A warning is neither a pass nor a failure. */
export type TestGroup = 'pass' | 'fail' | 'warn' | 'broken' | 'skipped' | 'never';
export function testGroup(status: string | null | undefined): TestGroup {
  const s = (status || '').toLowerCase();
  if (!s || s === 'planned') return 'never';
  if (s === 'error' || s === 'runtime error' || s === 'execution_failed') return 'broken';
  const c = classifyStatus(s);
  return c === 'success' ? 'pass' : c === 'failure' ? 'fail' : c === 'warning' ? 'warn' : c === 'skipped' ? 'skipped' : 'never';
}
export const TEST_GROUPS: Array<{ id: TestGroup; label: string }> = [
  { id: 'pass', label: 'Passed' }, { id: 'fail', label: "Didn't pass" }, { id: 'warn', label: 'Warning' }, { id: 'broken', label: "Couldn't run" }, { id: 'skipped', label: 'Skipped' }, { id: 'never', label: 'Not run yet' },
];
export const testWord = (status: string | null | undefined): string => TEST_GROUPS.find((g) => g.id === testGroup(status))!.label;

/** What a test checks. One somebody wrote themselves keeps its name. */
export function testAbout(kind: string, column?: string | null, name?: string | null): string {
  const c = column || 'It';
  switch (kind) {
    case 'not_null': return `${c} is never empty`;
    case 'unique': return `${c} never appears twice`;
    case 'accepted_values': return `${c} is one of a fixed list`;
    case 'relationships': return `${c} is found in another table`;
    default: return column ? `${column}: ${kind.replace(/_/g, ' ')}` : (name || kind).replace(/_/g, ' ');
  }
}

/** How a model's last run went. Skipped: something it reads broke first. */
export function runWord(status: string | null | undefined): string {
  const c = classifyStatus(status);
  return c === 'success' ? 'Worked' : c === 'failure' ? 'Failed' : c === 'skipped' ? 'Skipped' : status ? status.charAt(0).toUpperCase() + status.slice(1) : 'Not run yet';
}

const isModel = (m: ModelLike) => m.resource_type === 'model';
const described = (m: ModelLike) => !!m.description && !/^dbt (model|seed|snapshot) for:/.test(m.description);
/** Part of the next model, so there is nothing of its own to run. */
export const runsAlone = (m: ModelLike) => m.materialization !== 'ephemeral';

export function counts(models: ModelLike[]) {
  const only = models.filter(isModel);
  const seeds = models.filter((m) => m.resource_type === 'seed').length, snapshots = models.filter((m) => m.resource_type === 'snapshot').length;
  const ran = models.filter(runsAlone), how = (c: string) => ran.filter((m) => classifyStatus(m.last_run_status) === c).length;
  const worked = how('success'), failed = how('failure'), skipped = how('skipped'), never = ran.filter((m) => !m.last_run_status).length;
  return {
    models: only.length,
    besides: listed([seeds ? some(seeds, 'seed file') : '', snapshots ? some(snapshots, 'snapshot') : ''].filter(Boolean)),
    described: only.filter(described).length,
    tested: only.filter((m) => m.tests?.length).length,
    worked, failed, skipped,
    lastRun: worked + failed + skipped === 0 ? 'nothing has run yet' : listed([worked < ran.length ? `of ${ran.length.toLocaleString()}` : '', failed ? `${failed} failed` : '', skipped ? `${skipped} skipped` : '', never ? `${never} not run yet` : ''].filter(Boolean)) || 'all of them',
  };
}

/** A whole dbt project in one line: how much there is, and how it is doing. */
export function howIsIt(models: ModelLike[]): { text: string; sign: 'good' | 'bad' | 'map' | 'none' } {
  const c = counts(models), size = some(c.models, 'model');
  if (!models.length) return { text: 'No models yet', sign: 'none' };
  if (c.failed) return { text: `${size}, ${c.failed} failed`, sign: 'bad' };
  if (models.every((m) => !m.asset_key)) return { text: `${size}, not on the map yet`, sign: 'map' };
  const never = models.filter((m) => runsAlone(m) && !m.last_run_status).length;
  return c.worked ? { text: never ? `${size}, ${never} not run yet` : c.skipped ? `${size}, ${c.skipped} skipped` : `${size}, all worked`, sign: never || c.skipped ? 'none' : 'good' } : { text: `${size}, not run yet`, sign: 'none' };
}

export type ModelFilter = 'all' | 'failed' | 'no-description' | 'no-tests';
export const MODEL_FILTERS: Array<{ id: ModelFilter; label: string; has: (m: ModelLike) => boolean }> = [
  { id: 'all', label: 'All', has: () => true },
  { id: 'failed', label: 'Failed or skipped', has: (m) => ['failure', 'skipped'].includes(classifyStatus(m.last_run_status)) || (m.tests_detail ?? []).some((t) => ['fail', 'broken'].includes(testGroup(t.last_run_status))) },
  { id: 'no-description', label: 'No description', has: (m) => !described(m) },
  { id: 'no-tests', label: 'No tests', has: (m) => isModel(m) && !m.tests?.length },
];

/** When a source counts as late. dbt says {count: 1, period: 'day'}. */
export function lateAfter(warn?: { count?: number | null; period?: string | null } | null, error?: typeof warn): string {
  const time = (t: typeof warn) => (t?.count && t.period ? some(t.count, t.period) : '');
  const w = time(warn), e = time(error);
  return w && e ? `Warns after ${w}, fails after ${e}` : w ? `Warns after ${w}` : e ? `Fails after ${e}` : 'Not checked';
}

// ---- Saved selectors --------------------------------------------------------

const BUILT: Record<string, string> = { view: 'views', table: 'tables', incremental: 'tables that only add new rows', ephemeral: 'parts of other models', materialized_view: 'materialized views' };
const KINDS: Record<string, string> = { model: 'every model', seed: 'every seed file', snapshot: 'every snapshot', source: 'every source', test: 'every test', exposure: 'every exposure' };
const last = (v: string) => v.split('.').pop() || v;

function picked(method: string, value: string): string {
  const v = String(value);
  const [m, ...rest] = method.split('.');
  if (m === 'config') {
    if (rest.join('.') === 'materialized') return `everything built as ${BUILT[v] ?? v}`;
    if (rest.join('.') === 'tags') return `everything tagged “${v}”`;
    return `everything where ${rest.join('.')} is ${v}`;
  }
  switch (m) {
    case 'fqn': case 'file': case '': return v === '*' || v === '**' ? 'everything' : v.endsWith('.*') ? `everything in ${last(v.slice(0, -2))}` : last(v.replace(/\.sql$/, ''));
    case 'path': return `everything in ${v.replace(/\/?\*+$/, '')}`;
    case 'tag': return `everything tagged “${v}”`;
    case 'package': return v === 'this' ? 'everything in this project' : `everything from the package ${v}`;
    case 'source': return `the source ${v.replace(/\.\*$/, '')}`;
    case 'exposure': return v === '*' ? 'every exposure' : `the exposure ${last(v)}`;
    case 'resource_type': return KINDS[v] ?? `every ${v}`;
    case 'selector': return `what “${v}” picks`;
    case 'state': return v === 'modified' ? 'everything that changed' : v === 'new' ? 'everything new' : `everything that is ${v}`;
    case 'result': return `everything whose last result was ${v}`;
    case 'group': return `everything in the group ${v}`;
    case 'access': return `every ${v} model`;
    case 'test_type': return `every ${v} test`;
    case 'test_name': return `every ${v} test`;
    default: return `everything where ${method} is ${v}`;
  }
}

function around(what: string, before: boolean, after: boolean, needed: boolean): string {
  if (needed) return `${what} with everything after it and all that needs`;
  const by = before && after ? 'before and after' : before ? 'before' : after ? 'after' : '';
  return by ? `${what} with everything ${by} it` : what;
}

/** "tag:nightly+", as it is typed after --select. Spaces mean "or", commas "and also". */
function fromText(text: string): string {
  const any = text.trim().split(/\s+/).filter(Boolean).map((part) => {
    const both = part.split(',').map((p) => {
      const [, needed, before, core, after] = /^(@)?(\d*\+)?(.*?)(\+\d*)?$/.exec(p)!;
      const at = core.indexOf(':');
      const [method, value] = at > 0 ? [core.slice(0, at), core.slice(at + 1)] : [core.includes('/') ? 'path' : 'fqn', core];
      return around(picked(method, value), !!before, !!after, !!needed);
    });
    return both.length > 1 ? `what is both ${listed(both)}` : both[0];
  });
  return listed(any);
}

function words(d: unknown): string {
  if (typeof d === 'string') return fromText(d);
  if (Array.isArray(d)) return together(d, 'and');
  if (!d || typeof d !== 'object') return '';
  const o = d as Record<string, any>;
  if (Array.isArray(o.union)) return together(o.union, 'and');
  if (Array.isArray(o.intersection)) { const t = together(o.intersection, 'and'); return o.intersection.filter((x: any) => !x?.exclude).length > 1 ? `what is both ${t}` : t; }
  if ('method' in o || 'value' in o) {
    const main = around(picked(String(o.method ?? 'fqn'), o.value ?? '*'), !!o.parents, !!o.children, !!o.childrens_parents);
    return o.exclude ? `${main}, except ${words(o.exclude)}` : main;
  }
  const own = Object.entries(o).filter(([k]) => k !== 'exclude').map(([k, v]) => picked(k, String(v)));
  const text = own.length > 1 ? `what is both ${listed(own)}` : own.join('');
  return o.exclude ? `${text}, except ${words(o.exclude)}` : text;
}
function together(items: any[], and: string): string {
  const not = items.filter((x) => x && typeof x === 'object' && !Array.isArray(x) && 'exclude' in x && Object.keys(x).length === 1);
  const yes = listed(items.filter((x) => !not.includes(x)).map(words).filter(Boolean), and);
  return not.length ? `${yes || 'everything'}, except ${listed(not.map((x) => words(x.exclude)).filter(Boolean))}` : yes;
}

/** What a saved selector picks, in a sentence. */
export function selectorWords(definition: unknown): string {
  const t = words(definition);
  return t ? `Picks ${t}.` : 'Picks nothing yet.';
}
