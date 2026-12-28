import { describe, expect, it } from 'vitest';
import { aboutAColumn, buildForTabs, tableField, unknownColumns } from './fileTabs';
import { firstAnswers, PIPELINE_TEMPLATES } from './pipelineTemplates';

const t = PIPELINE_TEMPLATES.find((x) => x.id === 'clean_table')!;
const model = { provider: 'openai', model: 'x' } as any;
const tabs = [{ name: 'People', columns: ['Name', 'E-mail'] }, { name: 'Open orders', columns: ['Order', 'City'] }];
const answers = { ...firstAnswers(t, 'tidy'), file: 'C:/x/book.xlsx', names: ['Name', 'City'], same: ['E-mail'], excel_file: 'tidy.xlsx' };
const build = (picked: typeof tabs, over = {}) => buildForTabs(t, { ...answers, ...over }, 'tidy', picked, tabs, model, []);

describe('a template that starts from a workbook', () => {
  it('stays as it was for the first tab and for other files', () => {
    expect(build([tabs[0]])[0].component_id).toBe('file_ingestion');
    expect(build([tabs[1]], { file: 'https://a.b/book.xlsx' })[0].component_id).toBe('file_ingestion');
  });
  it('reads another tab', () => {
    const [read, next] = build([tabs[1]]);
    expect(read).toMatchObject({ component_id: 'dataframe_from_excel', instance_name: 'tidy_table', attributes: { sheet_name: 'Open orders', file_path: 'C:/x/book.xlsx' } });
    expect(next.attributes.upstream_asset_key).toBe('tidy_table');
  });
  it('gives every picked tab its own steps, columns and file', () => {
    const items = build(tabs);
    expect(new Set(items.map((i) => i.instance_name)).size).toBe(items.length);
    const of = (n: string) => items.find((i) => i.instance_name === n)!.attributes;
    expect(of('tidy_people_table').sheet_name).toBe('People');
    expect(of('tidy_people_clean').subset).toEqual(['E-mail']);
    expect(of('tidy_open_orders_clean').subset).toBeUndefined();
    expect(JSON.stringify(of('tidy_open_orders_fixed'))).not.toContain("'Name'");
    expect([of('tidy_people_excel').file_path, of('tidy_open_orders_excel').file_path]).toEqual(['tidy_people.xlsx', 'tidy_open_orders.xlsx']);
    expect(new Set(items.map((i) => i.attributes.group_name))).toEqual(new Set(['tidy']));
  });
  it('knows which questions are about columns', () => {
    expect(tableField(t, answers)?.id).toBe('file');
    expect(tableField(PIPELINE_TEMPLATES.find((x) => x.id === 'same_person')!, firstAnswers(t, 'x'))).toBeNull();
    expect([aboutAColumn('Column with the date'), aboutAColumn('Name of the new column'), aboutAColumn('File')]).toEqual([true, false, false]);
    expect(unknownColumns(t, { ...answers, names: ['Nam'] }, tabs)).toEqual(['Nam']);
  });
});
