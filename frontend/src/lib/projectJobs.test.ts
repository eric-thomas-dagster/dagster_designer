import { describe, expect, it } from 'vitest';
import { jobsHere, matching } from './projectJobs';
import type { Project } from './pipelines';

const project: Project = { components: [
  { id: 'night', component_type: 'dagster_community_components.TaskGraphJobComponent', attributes: { job_name: 'night_job', cron_schedule: '0 3 * * *', steps: [{ id: 'a' }, { id: 'b' }] } },
  { id: 'tables', component_type: 'dagster_community_components.AssetJobComponent', attributes: { job_name: 'tables', asset_keys: ['t'] } },
] };

describe('the jobs of a project', () => {
  it('has the ones that save no asset, written in Python or not, the failed ones first', () => {
    const jobs = jobsHere(project, { jobs: [{ name: 'sync_10' }, { name: 'sync_2', description: 'Copies it' }, { name: 'tables' }, { name: '__ASSET_JOB' }, { name: 'picked', selection: ['t'] }],
      schedules: [{ name: 'sync_2_schedule', cron_schedule: '0 9 * * *' }], runs: [{ job_name: 'sync_10', status: 'FAILURE' }, { job_name: 'sync_2', status: 'SUCCESS' }, { job_name: 'sync_2', status: 'FAILURE' }] });
    expect(jobs.map((j) => [j.name, j.when, j.failed, j.tasks])).toEqual([['sync_10', '', true, undefined], ['night_job', 'Every day at 3:00 AM', false, 2], ['sync_2', expect.stringContaining('9:00'), false, undefined]]);
  });
  it('keeps jobs of the same name in two code locations apart', () => {
    expect(jobsHere({ components: [] }, { jobs: [{ name: 'a', code_location: 'x' }, { name: 'a', code_location: 'y' }] }).map((j) => j.location)).toEqual(['x', 'y']);
  });
  it('finds one by any of its words', () => {
    const all = [{ name: 'crm_sync_07', about: 'Copies contacts' }, { name: 'web_sync_07', about: '' }];
    expect(matching(all, 'CRM 07')).toEqual([all[0]]);
    expect(matching(all, 'contacts')).toEqual([all[0]]);
    expect(matching(all, ' ')).toBe(all);
  });
});
