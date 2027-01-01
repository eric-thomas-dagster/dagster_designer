import { describe, expect, it } from 'vitest';
import { changed, drawTasks, laterThan, readsFrom, stepsIn, tasksOf, usedBy, withoutTask, withTask } from './jobTasks';
import { pieceOf, pipelineOf, startsOf, whatItDoes, type Project } from './pipelines';

const steps = stepsIn([
  { id: 'check_source', command: 'curl -sf https://example.com\necho ok' },
  { id: 'cleanup.purge_tmp', command: 'rm -rf tmp', depends_on: ['check_source'], retries: 2 },
  { id: 'cleanup.vacuum', callable_path: 'shop.tasks:vacuum', depends_on: 'cleanup.purge_tmp', outlets: { 's3://x': 'db/clean' } },
  { id: 'notify', callable_path: 'shop.tasks:notify', trigger_rule: 'all_done', depends_on: ['cleanup.vacuum'], inputs: { rows: 'check_source.rows' } },
]);

describe('the tasks of a job', () => {
  it('says what each does, what it waits for and what is special about it', () => {
    const t = tasksOf(steps);
    expect(t.map((x) => [x.title, x.group, x.does, x.after])).toEqual([
      ['Check source', '', 'curl -sf https://example.com', []], ['Purge tmp', 'cleanup', 'rm -rf tmp', ['check_source']],
      ['Vacuum', 'cleanup', 'vacuum', ['cleanup.purge_tmp']], ['Notify', '', 'notify', ['cleanup.vacuum', 'check_source']]]);
    expect(t[1].notes).toEqual(['If it fails, tries 2 times more']);
    expect(t[3].notes).toEqual(['Always, also when something before it failed']);
    expect(t[2].writes).toEqual(['db/clean']);
    expect([...laterThan(t, 'cleanup.purge_tmp')].sort()).toEqual(['cleanup.vacuum', 'notify']);
  });
  it('knows which answers a task uses, and not by half a name', () => {
    expect(readsFrom({ id: 'z', inputs: { a: 'load_2.rows' } }, ['load', 'load_2'])).toEqual(['load_2']);
    expect(usedBy(steps, 'check_source')).toEqual(['notify']);
  });
  it('changes one task and leaves every other setting alone', () => {
    const next = changed(steps, 'cleanup.purge_tmp', { retries: 3, description: '' });
    expect(next[1]).toEqual({ id: 'cleanup.purge_tmp', command: 'rm -rf tmp', depends_on: ['check_source'], retries: 3 });
    expect(next[0]).toBe(steps[0]);
    expect(changed(steps, 'notify', { trigger_rule: undefined })[3]).not.toHaveProperty('trigger_rule');
  });
  it('adds one with a name of its own, and takes one out without breaking the line', () => {
    expect(withTask(steps, 'Notify', 'echo hi', ['notify']).slice(-1)[0]).toEqual({ id: 'notify_2', command: 'echo hi', depends_on: ['notify'] });
    expect(withoutTask(steps, 'cleanup.purge_tmp').find((s) => s.id === 'cleanup.vacuum')!.depends_on).toEqual(['check_source']);
  });
  it('draws left to right, with a frame around a group', () => {
    const d = drawTasks(tasksOf(steps), [{ title: 'Every day at 3:00 AM', detail: 'UTC' }]);
    const x = (id: string) => d.boxes.find((b) => b.id === id)!.x;
    expect(x('start:0')).toBeLessThan(x('task:check_source'));
    expect(x('task:cleanup.vacuum')).toBeLessThan(x('task:notify'));
    expect(d.lines.filter((l) => l.source === 'start:0').map((l) => l.target)).toEqual(['task:check_source']);
    const [f] = d.frames;
    expect(f.title).toBe('Cleanup');
    for (const b of d.boxes) {
      const inside = b.x >= f.x && b.x + 200 <= f.x + f.width && b.y >= f.y && b.y + 52 <= f.y + f.height;
      expect(inside).toBe(b.id.startsWith('task:cleanup.'));
    }
  });
});

describe('a job of tasks in the list', () => {
  const p: Project = { components: [
    { id: 'nightly', component_type: 'dagster_community_components.TaskGraphJobComponent', attributes: { job_name: 'nightly', cron_schedule: '0 3 * * *', execution_timezone: 'Europe/Paris', steps } },
    { id: 'again', component_type: 'dagster_community_components.CronScheduleComponent', attributes: { schedule_name: 'again', cron_expression: '0 9 * * *', existing_job_name: 'nightly' } },
  ] };
  it('has its own schedule in the row, before Dagster has loaded it', () => {
    expect(startsOf(p, 'nightly')).toEqual([
      { kind: 'schedule', name: 'nightly_schedule', title: 'Every day at 3:00 AM', detail: 'Europe/Paris' },
      { kind: 'schedule', name: 'again', title: 'Every day at 9:00 AM', detail: 'UTC' }]);
    expect(pieceOf(p, 'job', 'nightly')?.id).toBe('nightly');
  });
  it('is changed in its own form, not in the one for steps of the project', () => {
    expect(pipelineOf(p, 'job', 'nightly')).toBeNull();
    expect(whatItDoes(p, 'job', { name: 'nightly' })).toBeNull();
  });
});

describe('connections of a task', () => {
  it('names each one once, without the technical ending', () => {
    const [t] = tasksOf([{ id: 'export', callable_path: 'm:f', resources: { a: 'news_redis_resource', b: 'kafka', c: 'kafka' } }]);
    expect(t.notes).toEqual(['Uses News redis, Kafka']);
  });
});

describe('a task that runs a component', () => {
  it('says what it runs in plain words', () => {
    const [t] = tasksOf([{ id: 'load', component: 'dagster_community_components.K8sJobAssetComponent', attributes: { image: 'a' } }]);
    expect(t.does).toBe('K8s job');
  });
});
