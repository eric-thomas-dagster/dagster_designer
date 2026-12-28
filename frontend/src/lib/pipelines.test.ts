import { describe, expect, it } from 'vitest';
import { drawPipeline, pieceOf, pipelineItems, pipelineName, runnableSteps, sayStart, startersOf, startItems, startsOf, startOf, whatIsWrong, whatItDoes, type Project, type Start } from './pipelines';

const T = 'dagster_community_components.';
const node = (key: string, group = 'shop', more = {}) => ({ id: key.replace(/\//g, '_'), data: { asset_key: key, group_name: group, ...more } });
const daily: Start = { kind: 'time', when: { cadence: 'daily', time: '08:00', weekday: 1, cron: '' }, timezone: 'America/New_York' };
const files: Start = { kind: 'files', folder: 'C:\\Drop\\', files: '.*' };
const after: Start = { kind: 'after', steps: ['raw/orders'] };
const project = (components: Project['components'] = []): Project => ({
  components,
  graph: { nodes: [node('raw/orders'), node('clean'), node('report'), node('watched', 'db', { is_executable: false })],
    edges: [{ source: 'raw_orders', target: 'clean' }, { source: 'clean', target: 'report' }, { source: 'watched', target: 'clean' }] },
});
const added = (items: ReturnType<typeof pipelineItems>, types: Record<string, string>) => items.map((i) => ({ id: i.instance_name, component_type: T + types[i.component_id], attributes: i.attributes }));
const TYPES = { asset_job: 'AssetJobComponent', cron_schedule: 'CronScheduleComponent', filesystem_monitor: 'FilesystemMonitorSensorComponent', asset_to_job_trigger_sensor: 'AssetToJobTriggerSensorComponent' };

describe('a pipeline', () => {
  it('keeps every way it starts, each pointing at its job', () => {
    const items = pipelineItems('shop', 'For the shop', ['clean', 'report'], [daily, { ...daily }, files, after], new Set());
    expect(items.map((i) => i.instance_name)).toEqual(['shop', 'shop_schedule', 'shop_schedule_2', 'shop_new_files', 'shop_after']);
    expect(items[1].attributes).toMatchObject({ existing_job_name: 'shop', cron_expression: '0 8 * * *', execution_timezone: 'America/New_York' });
    expect(items[1].attributes).not.toHaveProperty('asset_keys');
    expect(items[3].attributes).toMatchObject({ job_name: 'shop', directory_path: 'C:/Drop' });
    expect(items[4].attributes).toMatchObject({ job_name: 'shop', monitored_selection: ['raw/orders'] });
    expect(startItems('shop', [daily], new Set(['shop_schedule']))[0].instance_name).toBe('shop_schedule_2');
  });
  it('reads them back from the project', () => {
    const p = project(added(pipelineItems('shop', '', ['clean'], [daily, files, after], new Set()), TYPES));
    expect(startersOf(p, 'shop').map((c) => startOf(c)?.kind)).toEqual(['time', 'files', 'after']);
    expect(whatItDoes(p, 'job', { name: 'shop' })).toMatchObject({ keys: ['clean'], after: ['raw/orders'], starts: [{ title: 'Every day at 8:00 AM' }, { title: 'When a file arrives', detail: 'in Drop' }, { title: 'After another step' }] });
    expect(startsOf(p, 'shop').map((s) => [s.kind, s.name])).toEqual([['schedule', 'shop_schedule'], ['sensor', 'shop_new_files'], ['sensor', 'shop_after']]);
    expect(whatItDoes(p, 'sensor', { name: 'shop_new_files' })).toMatchObject({ keys: ['clean'], starts: [{ title: 'When a file arrives' }] });
  });
  it('knows a schedule with steps, or checks, of its own', () => {
    const p = project([{ id: 'news', component_type: T + 'CronScheduleComponent', attributes: { schedule_name: 'news', cron_expression: '0 7 * * *', asset_check_keys: ['watched:rows', 'watched:late'] } }]);
    expect(whatItDoes(p, 'schedule', { name: 'news' })).toMatchObject({ keys: ['watched'], checksOnly: true });
    expect(whatItDoes(p, 'job', { name: 'news_job' })?.keys).toEqual(['watched']);
    expect(pieceOf(p, 'job', 'news_job')?.id).toBe('news');
    expect(startsOf(p, 'news_job')).toMatchObject([{ kind: 'schedule', name: 'news' }]);
    expect(pipelineName('news_schedule_0_7_x_x_x_job')).toBe('News schedule');
    expect(whatItDoes(p, 'job', { name: 'made_in_python' })).toBeNull();
  });
  it("won't wait for one of its own steps, which would start it forever", () => {
    expect(whatIsWrong(after, ['raw/orders'])).toContain("It can't wait for");
    expect(whatIsWrong(after, ['clean'])).toBeNull();
    expect(whatIsWrong({ ...files, folder: '' } as Start, [])).toContain('folder');
  });
  it('offers only what can run', () => expect(runnableSteps(project()).map((a) => a.key)).toEqual(['clean', 'raw/orders', 'report']));
});

describe('its picture', () => {
  it('starts at the first steps, and shows what is right next to them', () => {
    const { boxes, lines } = drawPipeline(project(), { keys: ['clean', 'report'], starts: [sayStart(daily)] }, true);
    expect(boxes.filter((b) => b.kind === 'near').map((b) => b.key)).toEqual(['raw/orders']);
    expect(lines.filter((l) => l.source === 'start:0').map((l) => l.target)).toEqual(['step:clean']);
    const x = (id: string) => boxes.find((b) => b.id === id)!.x;
    expect(x('start:0')).toBeLessThan(x('step:clean'));
    expect(x('step:clean')).toBeLessThan(x('step:report'));
  });
  it('is only its own steps when there is nothing to pick', () => expect(drawPipeline(project(), { keys: ['clean'], starts: [] }).boxes).toHaveLength(1));
});
