import { describe, expect, it } from 'vitest';
import { runName, statusWord } from './runName';

describe('runName', () => {
  it('names a run of steps by its steps', () => {
    expect(runName({ job_name: '__ASSET_JOB', assets: ['sales_2024'], asset_count: 1 })).toBe('Sales 2024');
    expect(runName({ job_name: '__ASSET_JOB', assets: ['a', 'raw/b'], asset_count: 2 })).toBe('A and B');
    expect(runName({ job_name: '__ASSET_JOB', assets: ['a', 'b', 'c'], asset_count: 12 })).toBe('A and 11 more');
  });
  it('keeps a real job name, and never shows the generated one', () => {
    expect(runName({ job_name: 'nightly', assets: ['a'], asset_count: 1 })).toBe('nightly');
    expect(runName({ job_name: '__ASSET_JOB' })).toBe('Selected steps');
    expect(runName({})).toBe('Run');
  });
});

it('statusWord is plain only in Simple mode', () => {
  expect(statusWord('SUCCESS', true)).toBe('Worked');
  expect(statusWord('SUCCESS', false)).toBe('success');
  expect(statusWord('SKIPPED', true)).toBe('skipped');
});
