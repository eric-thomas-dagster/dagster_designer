import { describe, expect, it } from 'vitest';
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
