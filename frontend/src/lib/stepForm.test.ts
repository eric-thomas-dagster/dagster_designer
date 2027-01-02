import { describe, expect, it } from 'vitest';
import { choicesFor, plainHelp, splitFieldShown, arrangeFields, fieldWords, inputsFromMap, joinWords, sourceTakesOnlySql, stepTitle } from './stepForm';

const f = (extra: object = {}) => ({ type: 'string', ...extra });
const sort = {
  ascending: f({ type: 'boolean', default: true }), ascending_per_column: f(), asset_name: f(), backfill_policy: f(), by: f({ type: 'array' }),
  group_name: f(), limit: f(), na_position: f({ default: 'last' }), partition_type: f(), reset_index: f(), source: f(), upstream_asset_key: f(),
};

describe('arranging a step form', () => {
  it('asks for the name, the input and what is required first', () => {
    const p = arrangeFields(sort, ['asset_name', 'by']);
    expect(p.main).toEqual(['asset_name', 'source', 'upstream_asset_key', 'by']);
    expect(p.more).toEqual(['ascending', 'ascending_per_column', 'limit', 'na_position', 'reset_index']);
    expect(p.groups).toEqual({ partition: ['backfill_policy', 'partition_type'], metadata: ['group_name'] });
  });
  it('shows what an existing step has set, but not defaults', () => {
    const p = arrangeFields(sort, ['asset_name', 'by'], { limit: 10, na_position: 'last' });
    expect(p.main).toContain('limit');
    expect(p.more).toContain('na_position');
  });
  it('fills a form that requires little, without plumbing', () => {
    const p = arrangeFields({ timeout_seconds: f(), text: f(), max_rows: f(), style: f(), a: f(), b: f(), c: f() }, []);
    expect(p.main).toEqual(['text', 'style', 'a', 'b']);
    expect(p.more).toEqual(['timeout_seconds', 'max_rows', 'c']);
  });
  it('keeps a field next to the choice it depends on', () => {
    const when = (field: string) => ({ 'x-dagster-visible-when': { field, values: ['s3'] } });
    const p = arrangeFields({ asset_name: f(), target: f(), z: f(), bucket: f(when('target')), region: f(when('target')), deep: f(when('region')) }, ['asset_name', 'target']);
    expect(p.main).toEqual(['asset_name', 'target', 'bucket', 'region', 'deep', 'z']);
  });
  it('folds sign-in fields away when a saved connection can take their place', () => {
    const fields = { asset_name: f(), resource_key: f(), query: f(), user_env_var: f(), password_env_var: f(), account: f() };
    const isConnection = (n: string) => n === 'resource_key';
    const p = arrangeFields(fields, ['asset_name'], {}, isConnection, isConnection);
    expect(p.main).toEqual(['asset_name', 'resource_key', 'query']);
    expect(p.signIn).toEqual(['user_env_var', 'password_env_var', 'account']);
    expect(arrangeFields(fields, ['asset_name']).signIn).toEqual([]);
  });
  it('shows what a join is about', () => {
    const p = arrangeFields({ asset_name: f(), left_asset_key: f(), right_asset_key: f(), additional_asset_keys: f(), suffixes: f(), how: f(), on: f() }, ['asset_name', 'left_asset_key', 'right_asset_key']);
    expect(p.main).toEqual(['asset_name', 'left_asset_key', 'right_asset_key', 'how', 'on']);
  });
  it('never loses a field, and a required one is never tucked away', () => {
    const p = arrangeFields({ ...sort, retry_policy_max_retries: f() }, ['asset_name', 'by', 'group_name']);
    expect([...p.main, ...p.more, ...Object.values(p.groups).flat()].sort()).toEqual([...Object.keys(sort), 'retry_policy_max_retries'].sort());
    expect(p.main).toContain('group_name');
  });
});

it('says it in plain words', () => {
  expect(fieldWords('by', { description: 'Columns to sort by' }, false)).toEqual({ label: 'Columns to sort by' });
  expect(fieldWords('how', { description: "Join type: 'left'" }, true).label).toBe('Which rows to keep');
  expect(fieldWords('how', { description: "Fill method: 'mean'" }, true).label).toBe('How');
  expect(fieldWords('asset_name', { description: 'Output Dagster asset name' }, true).label).toBe('Name');
  expect(fieldWords('asset_name', { description: 'Output Dagster asset name' }, false)).toEqual({ label: 'Asset Name', help: 'Output Dagster asset name' });
  expect(joinWords('how', "Join type: 'left'", 'left')).toBe('Everything in the first table (left)');
  expect(joinWords('how', 'Fill method', 'left')).toBeUndefined();
  expect(stepTitle('SortComponent', 'x.SortComponent')).toBe('Sort');
  expect(stepTitle('CSV File', 'x.Y')).toBe('CSV File');
});

it('knows which steps take SQL as a warehouse query', () => {
  expect(sourceTakesOnlySql({ description: '{kind: warehouse_query, resource_key: x, sql: <query>}' })).toBe(true);
  expect(sourceTakesOnlySql({ description: 'Shapes: {kind: sql, query}, {kind: csv, path}' })).toBe(false);
  expect(sourceTakesOnlySql({ description: 'Inline source config (sql/csv/inline).' })).toBe(false);
});

it('takes inputs from the map only for a step that has a setting for them', () => {
  const graph = { nodes: [{ id: 'a', data: { asset_key: 'orders' } }, { id: 's', data: { label: 'orders_sorted' } }], edges: [{ source: 'a', target: 's' }] };
  const step = (attributes: object) => ({ id: 'comp-1', label: 'orders_sorted', attributes });
  expect(inputsFromMap(step({}), graph, { upstream_asset_keys: f() })).toEqual(['orders']);
  // Sort only knows `upstream_asset_key`: writing the plural one made Dagster refuse the whole project.
  expect(inputsFromMap(step({}), graph, sort)).toEqual([]);
  expect(inputsFromMap(step({ upstream_asset_keys: ['x'] }), graph, { upstream_asset_keys: f() })).toEqual([]);
  expect(inputsFromMap(step({ source: { kind: 'csv' } }), graph, { upstream_asset_keys: f(), source: f() })).toEqual([]);
});

it('explains the settings every step has without Dagster words', () => {
  const words = (n: string) => fieldWords(n, { description: 'Lineage-only upstream asset keys' }, true);
  expect(words('deps')).toEqual({ label: 'Runs after', help: 'Steps that have to finish before this one starts. No data is passed along.' });
  for (const n of ['description', 'owners', 'kinds', 'pool', 'partition_type', 'freshness_cron', 'backfill_policy', 'hash_columns']) expect(`${words(n).label} ${words(n).help}`).not.toMatch(/asset|upstream|materializ|DataFrame/i);
});

describe('splitting by date or value', () => {
  const p = { partition_type: {}, partition_start: {}, partition_values: {}, partition_cron_schedule: {}, partition_dimensions: {} };
  const shown = (v: Record<string, any>) => Object.keys(p).filter((n) => splitFieldShown(n, v, p));
  it('shows only what the choice uses, and anything already filled in', () => {
    expect(shown({})).toEqual(['partition_type', 'partition_dimensions']);
    expect(splitFieldShown('partition_cron_fmt', { partition_cron_fmt: '%Y' }, { ...p, partition_cron_fmt: { default: '%Y' } })).toBe(false);
    expect(shown({ partition_type: 'daily' })).toEqual(['partition_type', 'partition_start', 'partition_dimensions']);
    expect(shown({ partition_type: 'cron' })).toContain('partition_cron_schedule');
    expect(shown({ partition_type: 'static', partition_start: '2024-01-01' })).toEqual(['partition_type', 'partition_start', 'partition_values', 'partition_dimensions']);
  });
  it('offers your own schedule when the component can do it', () => {
    expect(choicesFor('partition_type', ['daily', 'static'], p)).toEqual(['daily', 'static', 'cron']);
    expect(choicesFor('partition_type', ['daily', 'cron'], p)).toEqual(['daily', 'cron']);
    expect(choicesFor('partition_type', ['daily'], {})).toEqual(['daily']);
    expect(choicesFor('how', ['left'], p)).toEqual(['left']);
  });
});

it("takes pandas and Dagster words out of a component's own help", () => {
  expect(plainHelp('Upstream column -> HubSpot property name.')).toBe('Incoming column -> HubSpot property name.');
  expect(plainHelp('Column of the upstream DataFrame to read.')).toBe('Column of the incoming table to read.');
  expect(plainHelp('Upstream asset key.')).toBe('Upstream asset key.');
  expect(fieldWords('col', { description: 'A DataFrame column' }, false).help).toBe('A DataFrame column');
});

describe('words for settings that mean different things', () => {
  it('goes by what the setting says about itself', () => {
    expect(fieldWords('source', { description: 'Pull rows directly via SQL instead of from an upstream asset: {kind: ...}' }, true).label).toBe('Read from a database');
    expect(fieldWords('source', { description: 'Traffic source' }, true).label).toBe('Source');
    expect(fieldWords('source', { description: 'Pull rows directly via SQL' }, false).label).toBe('Source');
  });
  it('says saved secret for environment variables', () => {
    expect(fieldWords('github_token_env_var', { description: 'Env var with a token that can write contents.' }, true)).toEqual({ label: 'Github Token (saved secret)', help: 'Saved secret with a token that can write contents.' });
  });
});

it('explains the settings of an approval, and keeps what another step says about its own', () => {
  const who = (description: string) => fieldWords('approver_allowlist', { description }, true);
  expect(who('Slack user IDs (`U123...`) allowed to vote. Reactions from anyone else are ignored.').help).toContain('Pick them by name');
  expect(who('Email addresses. Replies from anyone else are ignored.').help).toContain('Their email addresses');
  expect(who('Slack user IDs (`U123...`) allowed to vote on the posted thread. Leave unset to allow anyone.')).toEqual({ label: 'Who may say yes or no', help: 'Slack user IDs (`U123...`) allowed to vote on the posted thread. Leave unset to allow anyone.' });
  expect(fieldWords('on_timeout', { description: '`escalate` (default) \\| `reject` \\| `approve`' }, true).label).toBe('When nobody answers in time');
  expect(fieldWords('on_timeout', { description: "'fail' (default): raise and fail the run." }, true).label).toBe('On Timeout');
  expect(fieldWords('slack_channel', { description: '`C123ABC456` id OR `#channel-name`.' }, true).label).toBe('Channel');
});

it('asks which file before how to sign in to where it is', () => {
  const properties = { asset_name: {}, format: {}, bucket_resource_key: {}, file_path: {}, azure_account_name_env_var: {} };
  const parts = arrangeFields(properties, ['asset_name'], {}, (n) => n === 'bucket_resource_key', (n) => n === 'bucket_resource_key');
  expect(parts.main.slice(0, 2)).toEqual(['asset_name', 'file_path']);
  expect(parts.signIn).toEqual(['azure_account_name_env_var']);
});
