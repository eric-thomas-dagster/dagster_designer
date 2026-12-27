import { describe, expect, it } from 'vitest';
import { withNewStep } from './newStep';

const asset = (id: string) => ({ id, node_kind: 'asset', data: { asset_key: id } });
const project = { graph: { nodes: [asset('orders'), asset('site')], edges: [{ id: 'orders_to_site', source: 'orders', target: 'site' }] } } as any;
const step = (attributes: any, more = {}) => ({ id: 'comp-1', component_type: 'x.Sort', label: 's', attributes, ...more }) as any;
const lines = (g: any) => g.edges.map((e: any) => e.id);

describe('withNewStep', () => {
  it('puts the step on the map with the lines its settings say', () => {
    const g = withNewStep(project, step({ asset_name: 'sorted', upstream_asset_key: 'orders' }), true)!;
    expect(g.nodes[2]).toMatchObject({ id: 'sorted', data: { provisional: true, component_id: 'comp-1', component_type: 'x.Sort' } });
    expect(lines(g)).toEqual(['orders_to_site', 'orders_to_sorted']);
  });
  it('only draws lines to steps that are there', () => {
    expect(lines(withNewStep(project, step({ asset_name: 'sorted', upstream_asset_keys: 'orders, gone' }), true))).toEqual(['orders_to_site', 'orders_to_sorted']);
  });
  it('leaves it to reading the project when the settings do not say what it makes', () => {
    for (const s of [step({}), step({ asset_name: '{{ env.X }}' }), step({ asset_name: 'orders' }), step({ asset_name: 'a' }, { is_asset_factory: true })]) {
      expect(withNewStep(project, s, true)).toBeNull();
    }
    expect(withNewStep(project, step({ asset_name: 'a' }), false)).toBeNull();
  });
});
