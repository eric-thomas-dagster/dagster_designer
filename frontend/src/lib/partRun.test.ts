import { beforeEach, describe, expect, it, vi } from 'vitest';

const getPartitionSummary = vi.fn(); const getPartitionStatus = vi.fn();
vi.mock('@/services/api', () => ({ partitionsApi: { getPartitionSummary: (...a: unknown[]) => getPartitionSummary(...a), getPartitionStatus: (...a: unknown[]) => getPartitionStatus(...a) } }));
import { stepsForPart } from './partRun';

const DAY = '2026-12-28';
const daily = { is_partitioned: true, partitions_def: { type: 'DailyPartitionsDefinition', start_date: '2026-12-01' } };
const weekly = { is_partitioned: true, partitions_def: { type: 'WeeklyPartitionsDefinition', start_date: '2026-11-01' } };
const box = (id: string, data: object = {}) => ({ id, node_kind: 'asset', data: { asset_key: id, ...data } });
const line = (source: string, target: string) => ({ source, target });
// prices -> totals, orders -> sales -> totals
const graph = (prices: object = {}) => ({
  nodes: [box('totals'), box('sales'), box('orders'), box('prices', prices)],
  edges: [line('sales', 'totals'), line('prices', 'totals'), line('orders', 'sales')],
});
const run = (g: ReturnType<typeof graph>, which: 'all' | 'missing') => stepsForPart('p', g, 'totals', DAY, which);

beforeEach(() => {
  vi.clearAllMocks();
  getPartitionSummary.mockResolvedValue({ totals: daily, sales: daily });
  getPartitionStatus.mockResolvedValue({ keys: [{ key: DAY, status: 'materialized' }] });
});

describe('stepsForPart', () => {
  it('takes every step before it, earlier ones first', async () => {
    expect(await run(graph({ last_run_status: 'success' }), 'all')).toEqual({ keys: ['orders', 'sales', 'prices', 'totals'], leftOut: [] });
  });
  it('reuses what is there already, for that same day', async () => {
    expect((await run(graph({ last_run_status: 'success' }), 'missing')).keys).toEqual(['totals']);
    expect((await run(graph(), 'missing')).keys).toEqual(['prices', 'totals']);
    getPartitionStatus.mockResolvedValue({ keys: [{ key: '2026-12-27', status: 'materialized' }, { key: DAY, status: 'missing' }] });
    expect((await run(graph({ last_run_status: 'success' }), 'missing')).keys).toEqual(['orders', 'sales', 'totals']);
  });
  it('leaves out a step split another way, and says which', async () => {
    getPartitionSummary.mockResolvedValue({ totals: daily, sales: weekly });
    expect(await run(graph(), 'all')).toEqual({ keys: ['prices', 'totals'], leftOut: ['sales'] });
  });
  it('leaves out what is made somewhere else', async () => {
    expect((await run(graph({ is_executable: false }), 'all')).keys).toEqual(['orders', 'sales', 'totals']);
  });
  it('runs the step alone when the splits cannot be looked up, or nothing comes before it', async () => {
    getPartitionSummary.mockRejectedValue(new Error('no'));
    expect((await run(graph(), 'all')).keys).toEqual(['totals']);
    getPartitionSummary.mockClear();
    expect((await stepsForPart('p', { nodes: [box('a')], edges: [] }, 'a', DAY, 'all')).keys).toEqual(['a']);
    expect(getPartitionSummary).not.toHaveBeenCalled();
  });
});
