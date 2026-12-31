import { describe, expect, it } from 'vitest';
import { orLastRun } from './lastRunRows';

const failed: any = { success: false, error: 'needs shop_db' }, rows: any = { success: true, data: [{ a: 1 }] };
const after = (last_run: any, live = failed, saved: any = async () => rows) => orLastRun(live, async () => ({ last_run }) as any, saved);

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
