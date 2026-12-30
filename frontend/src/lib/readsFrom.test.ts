import { describe, expect, it } from 'vitest';
import { withDoer } from './agentFlow';
import { daysOfSource, madeFirst } from './readsFrom';

const node = (id: string, component_attributes = {}, more = {}) => ({ id: `n-${id}`, type: 'asset', position: { x: 0, y: 0 }, data: { label: id, asset_key: id, component_attributes, ...more } });
const edge = (a: string, b: string) => ({ id: `${a}-${b}`, source: `n-${a}`, target: `n-${b}` });
const daily = { partition_type: 'daily', partition_start: '2026-12-23', partition_timezone: 'America/New_York', partition_end_offset: 1 };
const project = (components: any[] = []): any => ({ components, graph: { nodes: [node('files', {}, { is_external: true }), node('raw'), node('reviews', daily), node('other')], edges: [edge('files', 'raw'), edge('raw', 'reviews'), edge('reviews', 'other')] } });
const reads = { source: { kind: 'upstream_asset', upstream_asset_key: 'reviews' }, partition_type: 'daily', partition_start: '2026-12-29' };

describe('an agent that reads a table of the project', () => {
  it('has the table made new first, and what that is made from', () => {
    expect(madeFirst(project(), reads)).toEqual(['reviews', 'raw']);
    expect(madeFirst(project([{ component_type: 'x.CronScheduleComponent', attributes: { asset_keys: ['reviews'] } }]), reads)).toEqual([]);
    expect(madeFirst(project(), { source: { kind: 'literal', text: 'Go' } })).toEqual([]);
    expect(madeFirst(project(), { source: { kind: 'upstream_asset', upstream_asset_key: 'gone' } })).toEqual([]);
  });
  it('takes the days of that table', () => {
    expect(daysOfSource(project(), reads)).toEqual({ partition_start: '2026-12-23', partition_timezone: 'America/New_York', partition_end_offset: 1 });
    expect(daysOfSource(project(), { ...reads, source: { kind: 'upstream_asset', upstream_asset_key: 'raw' } })).toEqual({});
    expect(daysOfSource(project(), { ...reads, partition_type: undefined })).toEqual({});
  });
});

describe('a step handed to any AI model', () => {
  const first = { connection: '', provider: 'openai', model: 'gpt-5.4-mini', apiKeyEnvVar: 'OPENAI_API_KEY' };
  it('starts with a model filled in, the one the others use when there is one', () => {
    const step = { id: 'answer', op: 'llm_call', model: '' } as any;
    expect(withDoer({ steps: [{ id: 'answer', op: 'claude_code' }] }, step, first).steps[0]).toMatchObject({ model: 'gpt-5.4-mini', api_key_env_var: 'OPENAI_API_KEY' });
    expect(withDoer({ steps: [{ id: 'a', op: 'llm_call', model: 'mistral/mistral-large-latest', api_key_env_var: 'M' }, { id: 'answer', op: 'claude_code' }] }, step, first).steps[1]).toMatchObject({ model: 'mistral/mistral-large-latest', api_key_env_var: 'M' });
    expect(withDoer({ steps: [{ id: 'answer', op: 'llm_call' }] }, { id: 'answer', op: 'codex' } as any, first).steps[0]).toEqual({ id: 'answer', op: 'codex' });
  });
});
