/** The tabs and columns of the table a template starts from, so nobody has to type them. */
import type { BatchInstallItem } from './installViaCli';
import { toId } from './agentFlow';
import { stringOpExpr } from './recipeOps';
import { buildPipeline, isShown, type PipelineTemplate } from './pipelineTemplates';
import { readFromProject } from './templateFiles';

type Answers = Record<string, any>;
export interface FileTab { name: string; columns: string[]; /** The ones with text in them. */ text?: string[] }

/** The one question about a table file that is asked now. None when there are more: then it isn't clear whose columns are meant. */
export function tableField(t: PipelineTemplate, answers: Answers) {
  if (t.own) return null;
  const reads = new Set(t.steps.filter((s) => s.component === 'file_ingestion').map((s) => `${s.id}.file_path`));
  const asked = t.form.flatMap((p) => p.fields).filter((f) => f.setting && reads.has(f.setting) && isShown(f.when, answers));
  return asked.length === 1 ? asked[0] : null;
}
export const isWorkbook = (path: unknown) => /\.xls[xm]$/i.test(String(path ?? '').trim()) && !String(path).includes('://');
export const aboutAColumn = (label: string) => /\bcolumns?\b/i.test(label) && !/\bnew\b/i.test(label);

/** Reads one tab of a workbook, in place of the step that only reads the first. */
function fromTab(items: BatchInstallItem[], step: string, tab: string): BatchInstallItem[] {
  return items.map((i) => {
    if (i.instance_name !== step) return i;
    const { asset_name, file_path, description, group_name } = i.attributes;
    return { component_id: 'dataframe_from_excel', instance_name: i.instance_name, attributes: { asset_name, file_path, sheet_name: tab, ...(description && { description }), group_name } };
  });
}
const withTab = (file: unknown, tab: string) => String(file ?? '').replace(/(\.\w+)?$/, (end) => `_${tab}${end}`);

/** The steps for the picked tabs. More than one: each gets steps and a file of its own, and only the columns it has. */
export const buildForTabs = (...given: Parameters<typeof stepsForTabs>): BatchInstallItem[] => readFromProject(stepsForTabs(...given));
function stepsForTabs(t: PipelineTemplate, answers: Answers, name: string, picked: FileTab[], tabs: FileTab[], ...rest: [Parameters<typeof buildPipeline>[3], Parameters<typeof buildPipeline>[4]]): BatchInstallItem[] {
  const field = tableField(t, answers);
  const step = field?.setting?.split('.')[0];
  if (!field || !isWorkbook(answers[field.id]) || !picked.length || (picked.length === 1 && picked[0].name === tabs[0]?.name)) return asRecipe(t, answers, buildPipeline(t, answers, name, ...rest), name, picked[0]);
  if (picked.length === 1) return asRecipe(t, answers, fromTab(buildPipeline(t, answers, name, ...rest), `${name}_${step}`, picked[0].name), name, picked[0]);
  const used = new Set<string>();
  return picked.flatMap((tab, n) => {
    let own = toId(tab.name) || `tab_${n + 1}`;
    while (used.has(own)) own += '_2';
    used.add(own);
    const its = Object.fromEntries(t.form.flatMap((p) => p.fields).map((f) => {
      const v = answers[f.id];
      if (Array.isArray(v) && aboutAColumn(f.label)) return [f.id, v.filter((c) => tab.columns.includes(String(c).trim()))];
      return [f.id, ['excel.file_path', 'csv.file_path'].includes(f.setting ?? '') ? withTab(v, own) : v];
    }));
    return asRecipe(t, { ...answers, ...its }, fromTab(buildPipeline(t, { ...answers, ...its }, `${name}_${own}`, ...rest), `${name}_${own}_${step}`, tab.name), `${name}_${own}`, tab)
      .map((i) => ({ ...i, attributes: { ...i.attributes, group_name: name } }));
  });
}

/** Columns that were asked for but are in none of the picked tabs. */
export function unknownColumns(t: PipelineTemplate, answers: Answers, picked: FileTab[]): string[] {
  const has = new Set(picked.flatMap((p) => p.columns));
  return !has.size ? [] : t.form.flatMap((p) => p.fields).filter((f) => aboutAColumn(f.label) && isShown(f.when, answers) && Array.isArray(answers[f.id]))
    .flatMap((f) => answers[f.id].map((c: unknown) => String(c).trim()).filter((c: string) => c && !has.has(c)));
}

const quoted = (c: string) => `"${c.replace(/"/g, '""')}"`;
/** Your table and one step with every clean-up in it, which opens in the Transform screen. Only when its columns are known. */
export function asRecipe(t: PipelineTemplate, answers: Answers, items: BatchInstallItem[], name: string, tab: FileTab | undefined): BatchInstallItem[] {
  if (!opensRecipe(t) || !tab?.columns.length) return items;
  const has = (list: unknown) => (Array.isArray(list) ? list.map((c) => String(c).trim()).filter((c) => tab.columns.includes(c)) : []);
  const change = (column: string, how: string) => ({ op: 'with_columns', python_expressions: { [column]: stringOpExpr('pandas', column, how) } });
  const same = has(answers.same);
  const clean: BatchInstallItem = {
    component_id: 'pandas_pipeline', instance_name: `${name}_clean`,
    attributes: {
      asset_name: `${name}_clean`, group_name: items[0].attributes.group_name, description: 'The clean table.',
      steps: [{
        id: 'clean', source: { kind: 'upstream', upstream_asset_key: `${name}_table` },
        operations: [
          ...(tab.text ?? []).map((c) => change(c, 'trim')),
          { op: 'filter', predicate: tab.columns.map((c) => `${quoted(c)} IS NOT NULL`).join(' OR ') },
          ...has(answers.names).map((c) => change(c, 'title')),
          ...has(answers.lower).map((c) => change(c, 'lower')),
          { op: 'unique', ...(same.length && { subset: same }), keep: 'first' },
        ],
      }],
    },
  };
  return items.flatMap((i) => (i.instance_name === `${name}_clean` ? [clean] : [`${name}_trimmed`, `${name}_fixed`].includes(i.instance_name) ? [] : [i]));
}
/** Whether its clean-ups are worked on in the Transform screen after adding. */
export const opensRecipe = (t: PipelineTemplate) => t.id === 'clean_table';
