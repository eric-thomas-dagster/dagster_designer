import { describe, expect, it } from 'vitest';
import { buildForTabs } from './fileTabs';
import { assetsOf, buildPipeline, firstAnswers, isPerFile, PIPELINE_TEMPLATES } from './pipelineTemplates';
import { asksForTable, BUCKET_SINCE, canBeInBucket, fromProject, inBucket, isBucket, keepsFiles, tablesOf } from './templateFiles';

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
  it.each(PIPELINE_TEMPLATES.filter((t) => !isPerFile(t, firstAnswers(t, 'mine'))).map((t) => [t.id, t] as const))('%s leaves nothing it makes on this computer', (_, t) => {
    const before = buildPipeline(t, withFiles(t, 's3://shop/in/one.csv', 's3://shop/in'), 'mine', model, []);
    const after = inBucket(before, 'mine', 's3://shop/out/', 'store');
    expect(new Set(after.map((i) => i.instance_name)).size).toBe(after.length);
    if (!keepsFiles(before)) expect(after.length).toBe(before.length);
    for (const i of after) {
      if (['dataframe_to_excel', 'dataframe_to_csv'].includes(i.component_id)) expect(i.attributes.file_path).toMatch(/^s3:\/\/shop\/out\//);
      if (i.attributes.remember_answers_in) expect(i.attributes.remember_answers_in).toMatch(/^s3:\/\/shop\/out\/\.answers\//);
      if (i.attributes.output_dir) expect(after.some((c) => c.component_id === 'object_store_copy_asset' && c.attributes.source_url === i.attributes.output_dir && c.attributes.deps.includes(i.attributes.asset_name))).toBe(true);
      const opens = strings(Object.fromEntries(Object.entries(i.attributes).filter(([k]) => /path|url|remember/.test(k)))).some(isBucket);
      expect([i.instance_name, i.attributes.bucket_resource_key, opens && i.needs_version]).toEqual([i.instance_name, opens ? 'store' : undefined, opens && BUCKET_SINCE]);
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
