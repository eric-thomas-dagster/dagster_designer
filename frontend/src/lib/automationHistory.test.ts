import { expect, it } from 'vitest';
import { pastRows } from './automationHistory';

const tick = (at: number, status: any, runs: string[] = [], more = {}) => ({ at, status, why: null, problem: null, runs: runs.map((s, i) => ({ id: `${at}-${i}`, status: s })), ...more });

it('says what each time did, newest first across all of them', () => {
  const rows = pastRows([
    { name: 'daily', ticks: [tick(30, 'SUCCESS', ['SUCCESS']), tick(10, 'SKIPPED', [], { why: 'Holiday' })] },
    { name: 'files', ticks: [tick(40, 'FAILURE', [], { problem: 'No such folder' }), tick(20, 'SUCCESS', ['SUCCESS', 'FAILURE']), tick(5, 'SUCCESS', ['STARTED'])] },
  ]);
  expect(rows.map((r) => [r.at, r.says, r.tone])).toEqual([
    [40, "Couldn't start anything", 'bad'], [30, 'Started a run', 'good'], [20, 'Started 2 runs', 'bad'], [10, 'Started nothing', 'quiet'], [5, 'Started a run', 'busy']]);
  expect(rows[0].why).toBe('No such folder');
  expect(rows[3].why).toBe('Holiday');
});
