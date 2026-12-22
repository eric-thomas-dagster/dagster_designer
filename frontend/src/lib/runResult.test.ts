import { describe, expect, it } from 'vitest';
import {
  cellText, closeRunResult, currentRunResult, fileKindLabel, fileNameOf, folderOf, formatBytes, formatCount,
  openRunResult, resultName, seeResultAction, subscribeRunResult,
} from './runResult';

describe('runResult', () => {
  it('opens with de-duplicated keys and notifies listeners', () => {
    const seen: unknown[] = [];
    const off = subscribeRunResult((r) => seen.push(r));
    openRunResult(['sales', 'revenue_by_region', 'sales', '']);
    expect(currentRunResult()?.assetKeys).toEqual(['sales', 'revenue_by_region']);
    closeRunResult();
    expect(currentRunResult()).toBeNull();
    off();
    openRunResult(['x']);
    expect(seen).toHaveLength(2);
    closeRunResult();
  });

  it('ignores an empty list', () => {
    openRunResult([]);
    expect(currentRunResult()).toBeNull();
  });

  it('builds the toast action', () => {
    const a = seeResultAction(['sales']);
    expect(a.label).toBe('See the result');
    a.onClick();
    expect(currentRunResult()?.assetKeys).toEqual(['sales']);
    closeRunResult();
  });

  it('names things in plain words', () => {
    expect(resultName('analytics/revenue_by_region')).toBe('Revenue by region');
    expect(formatCount(1)).toBe('1 row');
    expect(formatCount(12345)).toBe(`${(12345).toLocaleString()} rows`);
    expect(formatCount(null)).toBe('');
    expect(fileKindLabel('csv')).toBe('CSV file');
    expect(fileKindLabel('weird')).toBe('File');
  });

  it('formats sizes and cells', () => {
    expect(formatBytes(512)).toBe('512 bytes');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(50 * 1024 * 1024)).toBe('50 MB');
    expect(cellText(null)).toBe('');
    expect(cellText({ a: 1 })).toBe('{"a":1}');
    expect(cellText('x'.repeat(200), 10)).toHaveLength(10);
  });

  it('splits Windows and POSIX paths', () => {
    expect(folderOf('C:\\data\\out\\rev.csv')).toBe('C:\\data\\out');
    expect(fileNameOf('C:\\data\\out\\rev.csv')).toBe('rev.csv');
    expect(folderOf('/tmp/out/rev.csv')).toBe('/tmp/out');
    expect(fileNameOf('rev.csv')).toBe('rev.csv');
  });
});

describe('producedAssetKeys', () => {
  it('puts end results first and skips non-assets and non-runnable ones', async () => {
    const { producedAssetKeys } = await import('./runResult');
    const project = {
      graph: {
        nodes: [
          { id: 'sales', node_kind: 'asset', data: { asset_key: 'sales' } },
          { id: 'rev', node_kind: 'asset', data: { asset_key: 'revenue_by_region' } },
          { id: 'ext', node_kind: 'asset', data: { asset_key: 'external', is_executable: false } },
          { id: 'c1', node_kind: 'component', data: {} },
        ],
        edges: [{ source: 'sales', target: 'rev' }],
      },
    };
    expect(producedAssetKeys(project)).toEqual(['revenue_by_region', 'sales']);
    expect(producedAssetKeys(null)).toEqual([]);
  });
});
