import { describe, expect, it } from 'vitest';
import { neighbors, notMadeYet } from './pipelineNeighbors';

const node = (id: string, component_id?: string) => ({ id, type: 'asset', position: { x: 0, y: 0 }, data: { label: id, asset_key: id, component_id } });
const edge = (source: string, target: string) => ({ id: `${source}-${target}`, source, target });
const project: any = {
  components: [
    { id: 'large_orders_flow', component_type: 'dagster_community_components.PandasPipelineComponent', attributes: { asset_name: 'large' } },
    { id: 'totals', component_type: 'dagster_community_components.WarehousePipelineComponent', attributes: { asset_name: 'totals' } },
    { id: 'report', component_type: 'dagster_community_components.PandasPipelineComponent', attributes: { asset_name: 'ranked', steps: [{ id: 'band' }, { id: 'sort' }] } },
    { id: 'mail', component_type: 'x.SendEmailComponent', attributes: {} },
  ],
  graph: {
    nodes: [node('large_orders', 'large_orders_flow'), node('totals_steps/add', 'totals'), node('totals_steps/more', 'totals'), node('totals', 'totals'),
      node('ranked_steps/sort', 'report'), node('mailed', 'mail'), node('regions')],
    edges: [edge('large_orders', 'totals_steps/add'), edge('large_orders', 'totals_steps/more'), edge('regions', 'totals_steps/more'), edge('totals_steps/add', 'totals'),
      edge('totals', 'ranked_steps/sort'), edge('totals', 'mailed')],
  },
};

describe('neighbors', () => {
  it('names each pipeline once, with where it runs and how to open it', () => {
    const { from, to } = neighbors(project, 'totals');
    expect(from.map((n) => [n.key, n.assets, n.runsIn, n.open?.componentId])).toEqual([['large_orders_flow', ['large_orders'], 'python', 'large_orders_flow'], ['regions', ['regions'], undefined, undefined]]);
    expect(to.map((n) => [n.key, n.assets, n.open])).toEqual([['report', ['totals'], { componentId: 'report', step: 1 }], ['mailed', ['totals'], undefined]]);
    expect(neighbors(project, 'report').from[0].runsIn).toBe('database');
    expect(neighbors(undefined, 'report')).toEqual({ from: [], to: [] });
  });
  it('knows a table that another pipeline still has to make', () => {
    const { from } = neighbors(project, 'totals');
    expect(notMadeYet("Couldn't read the data step add starts from: no such table: large_orders", from)).toBe('large_orders');
    expect(notMadeYet('relation "public.large_orders" does not exist', from)).toBe('large_orders');
    expect(notMadeYet('Run manager_totals to see its rows. If there are steps before it, run those first.', [])).toBe('manager_totals');
    expect(notMadeYet('no such table: customers', from)).toBeUndefined();
    expect(notMadeYet('password is wrong for large_orders', from)).toBeUndefined();
  });
});
