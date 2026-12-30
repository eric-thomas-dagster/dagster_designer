import { beforeEach, describe, expect, it, vi } from 'vitest';

const getPartitionSummary = vi.fn(); const getPartitionStatus = vi.fn();
vi.mock('@/services/api', () => ({ partitionsApi: { getPartitionSummary: (...a: unknown[]) => getPartitionSummary(...a), getPartitionStatus: (...a: unknown[]) => getPartitionStatus(...a) } }));
import { rangesOf, stepsForPart, stepsForParts } from './partRun';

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
  getPartitionStatus.mockResolvedValue({ is_partitioned: true, supported: true, keys: [{ key: DAY, status: 'materialized' }] });
});

describe('stepsForPart', () => {
  it('takes every step before it, earlier ones first', async () => {
    expect(await run(graph({ last_run_status: 'success' }), 'all')).toMatchObject({ keys: ['orders', 'sales', 'prices', 'totals'], leftOut: [] });
  });
  it('reuses what is there already, for that same day', async () => {
    expect((await run(graph({ last_run_status: 'success' }), 'missing')).keys).toEqual(['totals']);
    expect((await run(graph(), 'missing')).keys).toEqual(['prices', 'totals']);
    getPartitionStatus.mockResolvedValue({ is_partitioned: true, supported: true, keys: [{ key: '2026-12-27', status: 'materialized' }, { key: DAY, status: 'missing' }] });
    expect((await run(graph({ last_run_status: 'success' }), 'missing')).keys).toEqual(['orders', 'sales', 'totals']);
  });
  it('leaves out a step split another way, and says which', async () => {
    getPartitionSummary.mockResolvedValue({ totals: daily, sales: weekly });
    expect(await run(graph(), 'all')).toMatchObject({ keys: ['prices', 'totals'], leftOut: ['sales'] });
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

describe('stepsForParts', () => {
  const day = (d: number, status: string) => ({ key: `2026-12-${d}`, status });
  const span = (start: number, end: number) => ({ start: `2026-12-${start}`, end: `2026-12-${end}` });
  beforeEach(() => getPartitionStatus.mockResolvedValue({
    is_partitioned: true, supported: true,
    keys: [day(20, 'materialized'), day(21, 'missing'), day(22, 'failed'), day(23, 'materialized'), day(24, 'missing')],
  }));
  const some = (asked: { start: string; end: string }[]) => stepsForParts('p', graph({ last_run_status: 'success' }), 'totals', asked, 'missing');

  it('runs an earlier step only for the days it has nothing for', async () => {
    expect(await some([span(20, 24)])).toEqual({ keys: ['orders', 'sales', 'totals'], leftOut: [], only: { sales: [span(21, 22), span(24, 24)] } });
  });
  it('reuses it when it has every day asked for', async () => {
    expect(await some([span(20, 20), span(23, 23)])).toEqual({ keys: ['totals'], leftOut: [], only: {} });
  });
  it('keeps a range whole when its days are not listed', async () => {
    expect((await some([{ start: '2020-01-01', end: '2020-02-01' }])).only).toEqual({ sales: [{ start: '2020-01-01', end: '2020-02-01' }] });
  });
  it('reads the days from a request', () => {
    expect(rangesOf({ asset_keys: ['a'], partition_ranges: [span(20, 22)], partition_selection: ['2026-12-24'] })).toEqual([span(20, 22), span(24, 24)]);
  });
});
