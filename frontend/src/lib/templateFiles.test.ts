import { describe, expect, it } from 'vitest';
import { buildForTabs } from './fileTabs';
import { assetsOf, buildPipeline, buildWatch, firstAnswers, PIPELINE_TEMPLATES, watchedPlace } from './pipelineTemplates';
import { asksForTable, BUCKET_SINCE, canBeInBucket, fromProject, inBucket, isBucket, keepsFiles, moveOnline, storageOf, tablesOf, WATCH_SINCE } from './templateFiles';

const model = { provider: 'openai', model: 'gpt-5.4-mini', apiKeyEnvVar: 'K', connection: '' } as any;
const fields = (t: (typeof PIPELINE_TEMPLATES)[number]) => t.form.flatMap((p) => p.fields);
const strings = (v: any): string[] => (typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(strings) : []);
const of = (id: string) => PIPELINE_TEMPLATES.find((t) => t.id === id)!;
const withFiles = (t: (typeof PIPELINE_TEMPLATES)[number], file: string, folder: string) =>
  ({ ...firstAnswers(t, 'mine'), ...Object.fromEntries(fields(t).filter((f) => ['file', 'folder'].includes(f.type ?? '') && canBeInBucket(t, f)).map((f) => [f.id, f.type === 'file' ? file : folder])) });

const forTables = PIPELINE_TEMPLATES.filter((t) => fields(t).some((f) => asksForTable(t, f)));
describe('a table that is already in the project', () => {
  it('is offered by many templates', () => expect(forTables.length).toBeGreaterThan(50));
  it.each(forTables.map((t) => [t.id, t] as const))('%s reads it, and no file', (_, t) => {
    const asked = fields(t).filter((f) => asksForTable(t, f));
    const answers = { ...firstAnswers(t, 'mine'), ...Object.fromEntries(asked.map((f) => [f.id, fromProject('shop/orders')])) };
    const plain = buildPipeline(t, answers, 'mine', model, []);
    const gone = plain.filter((i) => String(i.attributes.file_path ?? '').startsWith('asset://')).map((i) => i.attributes.asset_name);
    const items = buildForTabs(t, answers, 'mine', [], [], model, []);
    expect(items.length).toBe(plain.length - gone.length);
    if (!gone.length) return; // another source is the first choice
    const said = items.flatMap((i) => strings(i.attributes));
    expect(said).toContain('shop/orders');
    expect(said.filter((s) => s.startsWith('asset://') || gone.includes(s))).toEqual([]);
  });
  it('also opens the clean-up steps with its columns', () => {
    const t = of('clean_table');
    const items = buildForTabs(t, { ...firstAnswers(t, 'tidy'), file: fromProject('orders') }, 'tidy', [{ name: '', columns: ['a'], text: ['a'] }], [{ name: '', columns: ['a'] }], model, []);
    expect(items[0]).toMatchObject({ component_id: 'pandas_pipeline', attributes: { steps: [{ source: { upstream_asset_key: 'orders' } }] } });
  });
  it('lists what can be a table', () => {
    const node = (id: string, data: any, node_kind = 'asset') => ({ id, data, node_kind });
    expect(tablesOf([node('b', { io_output_type: 'DataFrame' }), node('a', {}), node('c', { io_output_type: 'MaterializeResult' }), node('d', { io_output_type: 'dict' }), node('e', {}, 'sensor')])).toEqual(['a', 'b']);
  });
});

describe('files in cloud storage', () => {
  it('knows an address of a bucket', () => {
    expect(['s3://shop/in.csv', 'gs://shop', 'abfss://box@acc.dfs.core.windows.net/x'].every(isBucket)).toBe(true);
    expect(['C:/x.csv', 'https://a.b/c.csv', 's3://', 'asset://orders', '', null].some(isBucket)).toBe(false);
  });
  it.each(PIPELINE_TEMPLATES.map((t) => [t.id, t] as const))('%s leaves nothing it makes on this computer', (_, t) => {
    const answers = withFiles(t, 's3://shop/in/one.csv', 's3://shop/in');
    const before = buildPipeline(t, answers, 'mine', model, []);
    const after = inBucket(before, 'mine', 's3://shop/out/', 'store');
    if (watchedPlace(t, answers)) expect(inBucket(buildWatch(t, answers, 'mine', after), 'mine', '', 'store')[1]).toMatchObject({ needs_version: WATCH_SINCE, attributes: { directory_path: 's3://shop/in', bucket_resource_key: 'store' } });
    expect(new Set(after.map((i) => i.instance_name)).size).toBe(after.length);
    if (!keepsFiles(before)) expect(after.length).toBe(before.length);
    for (const i of after) {
      if (['dataframe_to_excel', 'dataframe_to_csv'].includes(i.component_id)) expect(i.attributes.file_path).toMatch(/^s3:\/\/shop\/out\//);
      if (i.attributes.remember_answers_in) expect(i.attributes.remember_answers_in).toMatch(/^s3:\/\/shop\/out\/\.answers\//);
      if (i.attributes.output_dir) expect(after.some((c) => c.component_id === 'object_store_copy_asset' && `${i.attributes.output_dir}/`.startsWith(`${c.attributes.source_url}/`) && c.attributes.partition_type === i.attributes.partition_type && c.attributes.deps.includes(i.attributes.asset_name))).toBe(true);
      const opens = strings(Object.fromEntries(Object.entries(i.attributes).filter(([k]) => /path|url|remember/.test(k)))).some(isBucket);
      expect([i.instance_name, i.attributes.bucket_resource_key, opens && i.needs_version]).toEqual([i.instance_name, opens ? 'store' : undefined, opens && (i.component_id === 'dataframe_from_csv' ? WATCH_SINCE : BUCKET_SINCE)]);
    }
    const made = after.flatMap(assetsOf);
    expect(after.flatMap((i) => i.attributes.deps ?? []).filter((d: string) => d.startsWith('mine_') && !made.includes(d))).toEqual([]);
  });
  it('brings pictures back first, so they are paid for once', () => {
    const items = inBucket(buildPipeline(of('redraw_photos'), withFiles(of('redraw_photos'), '', 's3://shop/in'), 'mine', model, []), 'mine', 's3://shop/out', '');
    const [earlier, saved] = ['mine_earlier', 'mine_saved'].map((n) => items.find((i) => i.instance_name === n)!.attributes);
    expect(earlier.dest_url).toBe(saved.source_url);
    expect(earlier.source_url).toBe(saved.dest_url);
    expect(saved).toMatchObject({ mode: 'sync', delete_extra: false });
    expect(items.find((i) => i.component_id === 'gemini_image_generation')!.attributes.deps).toContain('mine_earlier');
  });
  it('brings a blog back first, so it keeps its older posts', () => {
    const t = of('site_blog'), items = inBucket(buildPipeline(t, firstAnswers(t, 'mine'), 'mine', model, []), 'mine', 's3://shop/out', 'store');
    expect(items.find((i) => i.component_id === 'static_site')!.attributes.deps).toContain('mine_earlier');
  });
  it('suggests where the project keeps files already', () => {
    const t = of('reviews');
    for (const like of ['reviews', 'redraw_photos', 'stack_files']) {
      const items = inBucket(buildPipeline(of(like), firstAnswers(of(like), 'mine'), 'mine', model, []), 'mine', 's3://shop/out', 'store');
      if (keepsFiles(buildPipeline(of(like), firstAnswers(of(like), 'mine'), 'mine', model, []))) expect([like, storageOf(items)]).toEqual([like, { address: 's3://shop/out', connection: 'store' }]);
    }
    expect(storageOf(buildPipeline(t, firstAnswers(t, 'mine'), 'mine', model, []))).toBeNull();
  });
  it('needs a newer library to watch a bucket', () => {
    const t = of('dub_videos'), folder = fields(t).find((f) => f.id === 'folder')!;
    expect([canBeInBucket(t, folder), canBeInBucket(t, folder, false)]).toEqual([true, false]);
  });
  it('changes nothing without an address', () => {
    const items = buildPipeline(of('reviews'), firstAnswers(of('reviews'), 'mine'), 'mine', model, []);
    expect(inBucket(items, 'mine', '', '')).toEqual(items);
  });
  it('is not offered where a step needs the file here', () => {
    const t = of('photo_slideshow');
    expect(fields(t).filter((f) => ['file', 'folder'].includes(f.type ?? '')).map((f) => [f.id, canBeInBucket(t, f)])).toContainEqual(['folder', true]);
    expect(canBeInBucket(t, fields(t).find((f) => f.setting === 'video.music_file' || /music/.test(f.id))!)).toBe(false);
  });
});

describe('what a project makes already, moved to cloud storage', () => {
  const made = (id: string, type: string, attributes: Record<string, any>) => ({ id, component_type: `dagster_community_components.${type}Component`, attributes: { asset_name: id, group_name: 'shop', ...attributes } });
  const move = (c: ReturnType<typeof made>[]) => moveOnline(c, c.map((x) => x.id), 's3://b/out/', 'store');
  it('changes the addresses, and adds a copy where programs write to a folder', () => {
    const { changes, items } = move([made('report', 'DataframeToExcel', { file_path: '{{ project_root }}/out/report.xlsx' }), made('pages', 'StaticSite', { output_dir: 'site' }), made('rows', 'FileIngestion', { file_path: 'data/in.csv' })]);
    expect(changes).toEqual({ report: { file_path: 's3://b/out/out/report.xlsx', bucket_resource_key: 'store' } });
    expect(items).toMatchObject([{ component_id: 'object_store_copy_asset', attributes: { source_url: 'site', dest_url: 's3://b/out/site', deps: ['pages'] } }]);
  });
  it('lets what starts the steps start the copies too', () => {
    const { changes } = move([made('pages', 'StaticSite', { output_dir: 'site' }), made('daily', 'CronSchedule', { asset_keys: ['pages'] }), made('other', 'CronSchedule', { asset_keys: ['elsewhere'] })]);
    expect(changes).toEqual({ daily: { asset_keys: ['pages', 'shop_saved'] } });
  });
  it('keeps two files of the same name apart, and its own steps too', () => {
    const { changes } = move([made('a', 'DataframeToCsv', { file_path: 'C:/one/x.csv', group_name: 'one' }), made('b', 'DataframeToCsv', { file_path: 'C:/two/x.csv', group_name: 'two' })]);
    expect([changes.a.file_path, changes.b.file_path]).toEqual(['s3://b/out/x.csv', 's3://b/out/two/x.csv']);
    const { items } = move([made('pages', 'StaticSite', { output_dir: 'site' }), made('shop_saved', 'FileIngestion', {})]);
    expect(items[0].instance_name).toBe('shop_online_saved');
  });
  it('gives an approval the same place where it is asked and answered', () => {
    const { changes } = move([made('ask', 'SlackApprovalGate', { approval_dir: 'approvals' }), made('helper', 'AgenticPipeline', { steps: [{ id: 'ok', op: 'approve', approval_dir: 'approvals' }, { id: 'x', op: 'extract' }] })]);
    expect(changes.ask).toEqual({ approval_dir: 's3://b/out/approvals', bucket_resource_key: 'store' });
    expect(changes.helper.steps).toEqual([{ id: 'ok', op: 'approve', approval_dir: 's3://b/out/approvals' }, { id: 'x', op: 'extract' }]);
  });
  it('leaves somebody’s own code alone', () => {
    expect(moveOnline([{ id: 'mine', component_type: 'shop.components.Mine', attributes: { output_dir: 'x' } }], ['mine'], 's3://b', 'store')).toEqual({ changes: {}, items: [] });
  });
});
