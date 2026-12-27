import { describe, expect, it, vi } from 'vitest';
vi.mock('./stepEdits', () => ({ beingAdded: new Set(), saveEdit: vi.fn() }));
import { leftOutBy, whenItRuns } from './scheduleFor';

const schedule = (asset_keys: string[] | undefined, more = {}) => ({ id: 's', label: 's', component_type: 'dagster_community_components.CronScheduleComponent', attributes: { schedule_name: 'morning', cron_expression: '0 7 * * *', asset_keys, ...more } });
const project = (components: any[]) => ({
  components,
  graph: { nodes: ['orders', 'clean', 'site', 'alone'].map((id) => ({ id, data: { asset_key: id } })), edges: [{ source: 'orders', target: 'clean' }, { source: 'clean', target: 'site' }] },
}) as any;

describe('leftOutBy', () => {
  it('finds the schedule that runs the step before it', () => {
    expect(leftOutBy(project([schedule(['orders'])]), 'clean')).toMatchObject({ next: 'orders', schedule: { id: 's' } });
  });
  it('or the one after it', () => {
    expect(leftOutBy(project([schedule(['site'])]), 'clean')?.next).toBe('site');
  });
  it('says nothing when it runs already, stands alone, or no schedule lists its steps', () => {
    expect(leftOutBy(project([schedule(['orders', 'clean'])]), 'clean')).toBeNull();
    expect(leftOutBy(project([schedule(['orders'])]), 'alone')).toBeNull();
    expect(leftOutBy(project([schedule(undefined)]), 'clean')).toBeNull();
  });
});

it('says when in plain words', () => {
  expect(whenItRuns(schedule([]) as any)).toBe('every day at 7:00');
  expect(whenItRuns(schedule([], { cron_expression: undefined }) as any)).toBe('with morning');
});
