import { describe, expect, it } from 'vitest';
import { NOT_ROWS, orLastRun, recordedRows, tableOf } from './lastRunRows';

const failed: any = { success: false, error: 'needs shop_db' }, rows: any = { success: true, data: [{ a: 1 }] };
const after = (last_run: any, live = failed, saved: any = async () => rows) => orLastRun(live, async () => ({ last_run }) as any, saved, async () => null);

describe('orLastRun', () => {
  it('shows what the last run saved when the step is as it was then', async () => {
    expect(await after({ status: 'success', settings_changed: false })).toEqual({ ...rows, from_last_run: true });
  });
  it('keeps the problem after a change, a failed run, no run, or when nothing can be read', async () => {
    for (const run of [{ status: 'success', settings_changed: true }, { status: 'success', settings_changed: null }, { status: 'failed', settings_changed: false }, null]) expect(await after(run)).toBe(failed);
    expect(await after({ status: 'success', settings_changed: false }, failed, async () => { throw new Error('off'); })).toBe(failed);
  });
  it('leaves a preview that worked alone', async () => {
    const live: any = { success: true, data: [] };
    expect(await after({ status: 'success', settings_changed: false }, live)).toBe(live);
  });
});

describe('the sample a run records', () => {
  const md = '|    |   order_id | customer   |   amount | code   |\n|---:|-----------:|:-----------|---------:|:-------|\n|  0 |       1003 | Ana Petrov |    72.5  | 007    |\n|  1 |       1004 |            |   nan    | 12     |';
  it('is read back as rows, without the row numbers', () => {
    expect(tableOf(md)).toEqual({ columns: ['order_id', 'customer', 'amount', 'code'], numbers: ['order_id', 'amount'],
      rows: [{ order_id: 1003, customer: 'Ana Petrov', amount: 72.5, code: '007' }, { order_id: 1004, customer: null, amount: null, code: '12' }] });
  });
  it('is left out when its cells can’t be told apart', () => {
    for (const text of ['just words', '| a |\n|---|', '| a | b |\n|:--|:--|\n| x | y|z | w |', '| a   |\n|:----|\n| one |\n|     |']) expect(tableOf(text)).toBeNull();
  });
  it('keeps a bar and a line break inside the value they belong to', () => {
    const t = '|    | title   | note   |\n|---:|:--------|:-------|\n|  0 | a | b   | one    |\n|    |         | two    |\n|  1 | plain   |        |';
    expect(tableOf(t)?.rows).toEqual([{ title: 'a | b', note: 'one\ntwo' }, { title: 'plain', note: null }]);
    expect(recordedRows([{ kind: 'materialization', metadata: [{ label: 'preview', type: 'MarkdownMetadataEntry', value: 'words' }] }])).toBe(NOT_ROWS);
  });
  it('says how many rows there are in all', () => {
    const rows = recordedRows([{ kind: 'materialization', metadata: [{ label: 'preview', type: 'MarkdownMetadataEntry', value: md }, { label: 'dagster/row_count', type: 'IntMetadataEntry', value: 812 }] }]);
    expect(rows).toMatchObject({ row_count: 812, sample: true, from_last_run: true });
    expect(rows?.data).toHaveLength(2);
    expect(recordedRows([{ kind: 'materialization', metadata: [] }])).toBeNull();
  });
  it('stands in when what was saved can’t be read here', async () => {
    const sample: any = { success: true, sample: true };
    expect(await orLastRun(failed, async () => ({ last_run: { status: 'success', settings_changed: false } }) as any, async () => ({ success: false }) as any, async () => sample)).toBe(sample);
  });
});
