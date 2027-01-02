import { describe, expect, it } from 'vitest';
import { runFor, runName, scheduleName, statusWord } from './runName';

describe('runName', () => {
  it('names a run of steps by its steps', () => {
    expect(runName({ job_name: '__ASSET_JOB', assets: ['sales_2024'], asset_count: 1 })).toBe('Sales 2024');
    expect(runName({ job_name: '__ASSET_JOB', assets: ['a', 'raw/b'], asset_count: 2 })).toBe('A and B');
    expect(runName({ job_name: '__ASSET_JOB', assets: ['a', 'b', 'c'], asset_count: 12 })).toBe('A and 11 more');
  });
  it('says which schedule started it, without the times in its name', () => {
    expect(runName({ job_name: 'watch_shop_schedule_0_x_x_x_x_job' })).toBe('Watch shop schedule');
    expect(runName({ job_name: 'news_schedule_job' })).toBe('News schedule');
    expect(scheduleName('news_schedule_2')).toBe('News schedule 2');
    expect(scheduleName('review_note_pending_approvals_sensor')).toBe('Review note: is anything waiting for you?');
    expect(scheduleName('review_note_approval_resume')).toBe('Review note, after your answer');
  });
  it('says what the runs around an approval are for', () => {
    expect(runName({ job_name: 'inbox_approval_resume_job' })).toBe('Inbox, after your answer');
    expect(runName({ job_name: 'shop_inbox_pending_approvals_job' })).toBe('Shop inbox: is anything waiting for you?');
  });
  it('calls a job what its own page calls it, and never shows the generated one', () => {
    expect(runName({ job_name: 'nightly', assets: ['a'], asset_count: 1 })).toBe('Nightly');
    expect(runName({ job_name: 'daily_sales_refresh_job' })).toBe('Daily sales refresh');
    expect(runName({ job_name: '__ASSET_JOB' })).toBe('Selected steps');
    expect(runName({})).toBe('Run');
  });
});

it('runFor says a day plainly and leaves the rest', () => {
  const y = new Date().getFullYear();
  expect(runFor(`${y}-12-23`)).toBe('Dec 23');
  expect(runFor(`${y}-12-01 to ${y}-12-07`)).toBe('Dec 1 to Dec 7');
  expect(runFor('1999-02-03')).toBe('Feb 3, 1999');
  expect(runFor('eu|2026-12-23-05:00')).toBe('eu|2026-12-23-05:00');
  expect(runFor(null)).toBe('');
});

it('statusWord is plain only in Simple mode', () => {
  expect(statusWord('SUCCESS', true)).toBe('Worked');
  expect(statusWord('SUCCESS', false)).toBe('success');
  expect(statusWord('SKIPPED', true)).toBe('skipped');
});
