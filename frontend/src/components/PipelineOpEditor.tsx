import { useId, useState, type ReactNode } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X, Plus, Trash2, ArrowUpNarrowWide, ArrowDownWideNarrow } from 'lucide-react';
import { describeOp, type PipelineOp } from '@/lib/recipeOps';
import { MultiColumnSelect } from './MultiColumnSelect';

/**
 * Edit one saved pipeline step (an op from a pandas_pipeline / polars_pipeline `operations:` list).
 *
 * The common steps get a form in plain words: pick columns from the data, Ascending / Descending, keep the first or
 * last duplicate, column → new name. Nobody needs to know the YAML field names. Any other op gets a form built from
 * its own fields. Fields a form doesn't show are saved back unchanged.
 */

const AGGS = ['sum', 'count', 'mean', 'min', 'max', 'median', 'first', 'last', 'nunique'];
const CAST_TYPES = ['str', 'int', 'float', 'bool', 'datetime'];

const asList = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : typeof v === 'string' && v ? [v] : []);
const labelCls = 'block text-xs font-medium text-gray-700 mb-1';
const inputCls = 'w-full text-sm border border-gray-300 rounded-md px-2.5 py-1.5 focus:outline-none focus:ring-2 focus:ring-primary/30';
const helpCls = 'text-[11px] text-gray-500 mt-1';

function Segmented<T extends string>({ value, options, onChange }: {
  value: T; options: Array<{ value: T; label: string; icon?: ReactNode }>; onChange: (v: T) => void;
}) {
  return (
    <div className="inline-flex rounded-md border border-gray-300 overflow-hidden">
      {options.map((o) => (
        <button key={o.value} type="button" onClick={() => onChange(o.value)}
          className={`px-3 py-1.5 text-sm flex items-center gap-1.5 ${value === o.value ? 'bg-primary text-white' : 'bg-white text-gray-700 hover:bg-gray-50'}`}>
          {o.icon}{o.label}
        </button>
      ))}
    </div>
  );
}

function ColumnPick({ columns, value, onChange, placeholder }: {
  columns: string[]; value: string[]; onChange: (v: string[]) => void; placeholder?: string;
}) {
  // Keep columns the step already names even when the preview doesn't show them.
  const all = Array.from(new Set([...columns, ...value]));
  return (
    <div className="relative">
      <MultiColumnSelect columns={all} value={value} onChange={onChange} placeholder={placeholder} allowFreeText />
    </div>
  );
}

/** Rows of key → value pairs (renames, new columns, type changes). */
function PairRows({ rows, onChange, left, right, rightOptions, columns, addLabel, mono }: {
  rows: Array<[string, string]>; onChange: (rows: Array<[string, string]>) => void; left: string; right: string;
  rightOptions?: string[]; columns: string[]; addLabel: string; mono?: boolean;
}) {
  const listId = useId();
  const set = (i: number, j: 0 | 1, v: string) =>
    onChange(rows.map((r, k) => (k === i ? (j === 0 ? [v, r[1]] : [r[0], v]) : r)));
  return (
    <div className="space-y-2">
      <datalist id={listId}>{columns.map((c) => <option key={c} value={c} />)}</datalist>
      <div className="grid grid-cols-[1fr_1.4fr_auto] gap-2 text-[11px] text-gray-500 px-0.5">
        <span>{left}</span><span>{right}</span><span className="w-6" />
      </div>
      {rows.map(([k, v], i) => (
        <div key={i} className="grid grid-cols-[1fr_1.4fr_auto] gap-2 items-center">
          <input className={inputCls} list={listId} value={k} onChange={(e) => set(i, 0, e.target.value)} />
          {rightOptions ? (
            <select className={inputCls} value={v} onChange={(e) => set(i, 1, e.target.value)}>
              {!rightOptions.includes(v) && v && <option value={v}>{v}</option>}
              {rightOptions.map((o) => <option key={o} value={o}>{o}</option>)}
            </select>
          ) : (
            <input className={`${inputCls} ${mono ? 'font-mono text-xs' : ''}`} value={v} onChange={(e) => set(i, 1, e.target.value)} />
          )}
          <button type="button" onClick={() => onChange(rows.filter((_, k) => k !== i))}
            className="p-1 text-gray-400 hover:text-red-600" aria-label="Remove row">
            <Trash2 className="w-4 h-4" />
          </button>
        </div>
      ))}
      <button type="button" onClick={() => onChange([...rows, ['', rightOptions?.[0] ?? '']])}
        className="text-xs text-primary hover:underline flex items-center gap-1">
        <Plus className="w-3.5 h-3.5" />{addLabel}
      </button>
    </div>
  );
}

const toRows = (m: unknown): Array<[string, string]> =>
  Object.entries((m as Record<string, unknown>) || {}).map(([k, v]) => [k, String(v)]);
const fromRows = (rows: Array<[string, string]>) =>
  Object.fromEntries(rows.filter(([k]) => k.trim()).map(([k, v]) => [k.trim(), v]));

type FormProps = { draft: PipelineOp; set: (patch: Record<string, unknown>) => void; columns: string[] };

/** Ops that have a plain-words form. Others (and rare shapes of these) use FieldForm. */
function hasFriendlyForm(op: PipelineOp): boolean {
  const name = String(op.op).toLowerCase();
  if (name === 'rename') return !op.name_expression;
  if (name === 'with_columns') return !op.bulk_python_expressions;
  return ['sort', 'unique', 'drop_nulls', 'select', 'drop', 'head', 'limit', 'tail', 'sample', 'text_case', 'fill_null', 'filter', 'cast', 'group_by'].includes(name);
}

function FriendlyForm({ draft, set, columns }: FormProps) {
  switch (String(draft.op).toLowerCase()) {
    case 'sort':
      return (
        <>
          <div>
            <span className={labelCls}>Sort by</span>
            <ColumnPick columns={columns} value={asList(draft.by)} onChange={(by) => set({ by })} placeholder="Pick one or more columns…" />
            <p className={helpCls}>With several columns, ties in the first are broken by the next.</p>
          </div>
          <div>
            <span className={labelCls}>Order</span>
            <Segmented value={draft.descending ? 'desc' : 'asc'} onChange={(v) => set({ descending: v === 'desc' })} options={[
              { value: 'asc', label: 'Ascending (A→Z, 1→9)', icon: <ArrowUpNarrowWide className="w-4 h-4" /> },
              { value: 'desc', label: 'Descending (Z→A, 9→1)', icon: <ArrowDownWideNarrow className="w-4 h-4" /> },
            ]} />
          </div>
        </>
      );
    case 'unique':
      return (
        <>
          <div>
            <span className={labelCls}>Rows are duplicates when these columns match</span>
            <ColumnPick columns={columns} value={asList(draft.subset)} onChange={(subset) => set({ subset })} placeholder="All columns" />
            <p className={helpCls}>Leave empty to compare whole rows.</p>
          </div>
          <div>
            <span className={labelCls}>Of each set of duplicates, keep</span>
            <Segmented value={String(draft.keep || 'first')} onChange={(keep) => set({ keep })} options={[
              { value: 'first', label: 'The first' }, { value: 'last', label: 'The last' },
            ]} />
          </div>
        </>
      );
    case 'drop_nulls':
      return (
        <div>
          <span className={labelCls}>Remove rows that are blank in</span>
          <ColumnPick columns={columns} value={asList(draft.subset)} onChange={(subset) => set({ subset })} placeholder="Any column" />
          <p className={helpCls}>Leave empty to remove rows with a blank in any column.</p>
        </div>
      );
    case 'select':
      return (
        <div>
          <span className={labelCls}>Keep only these columns, in this order</span>
          <ColumnPick columns={columns} value={asList(draft.columns)} onChange={(c) => set({ columns: c })} />
        </div>
      );
    case 'drop':
      return (
        <div>
          <span className={labelCls}>Remove these columns</span>
          <ColumnPick columns={columns} value={asList(draft.columns)} onChange={(c) => set({ columns: c })} />
        </div>
      );
    case 'head': case 'limit': case 'tail':
      return (
        <div>
          <span className={labelCls}>{String(draft.op).toLowerCase() === 'tail' ? 'Keep the last' : 'Keep the first'}</span>
          <div className="flex items-center gap-2">
            <input type="number" min={1} className={`${inputCls} w-32`} value={Number(draft.n ?? 0)}
              onChange={(e) => set({ n: Number(e.target.value) })} />
            <span className="text-sm text-gray-600">rows</span>
          </div>
        </div>
      );
    case 'sample': {
      const byCount = draft.n != null;
      return (
        <>
          <div>
            <span className={labelCls}>Keep</span>
            <div className="flex items-center gap-2">
              <Segmented value={byCount ? 'n' : 'fraction'} onChange={(v) => (v === 'n'
                ? set({ n: Math.max(1, Math.round(Number(draft.fraction ?? 0.1) * 100)), fraction: undefined })
                : set({ fraction: 0.1, n: undefined }))} options={[
                { value: 'n', label: 'A number of rows' }, { value: 'fraction', label: 'A share of rows' },
              ]} />
              {byCount ? (
                <><input type="number" min={1} className={`${inputCls} w-28`} value={Number(draft.n)}
                  onChange={(e) => set({ n: Number(e.target.value) })} /><span className="text-sm text-gray-600">rows</span></>
              ) : (
                <><input type="number" min={1} max={100} className={`${inputCls} w-24`} value={Math.round(Number(draft.fraction ?? 0) * 1000) / 10}
                  onChange={(e) => set({ fraction: Number(e.target.value) / 100 })} /><span className="text-sm text-gray-600">% of rows</span></>
              )}
            </div>
          </div>
          <div>
            <span className={labelCls}>Which rows</span>
            <Segmented value={draft.random === false ? 'first' : 'random'} onChange={(v) => set({ random: v === 'random' ? undefined : false })} options={[
              { value: 'random', label: 'Random rows' }, { value: 'first', label: 'The first rows' },
            ]} />
            <p className={helpCls}>Rows keep their original order either way.</p>
          </div>
        </>
      );
    }
    case 'text_case':
      return (
        <>
          <div>
            <span className={labelCls}>Columns</span>
            <ColumnPick columns={columns} value={asList(draft.columns)} onChange={(c) => set({ columns: c })} />
          </div>
          <div>
            <span className={labelCls}>Make the text</span>
            <Segmented value={String(draft.case ?? 'title')} onChange={(v) => set({ case: v })} options={[
              { value: 'title', label: 'Title Case' }, { value: 'sentence', label: 'Sentence case' },
              { value: 'upper', label: 'UPPERCASE' }, { value: 'lower', label: 'lowercase' },
            ]} />
            <p className={helpCls}>Title Case capitalizes every word ("Sam Moore"); Sentence case only the first letter ("Sam moore").</p>
          </div>
        </>
      );
    case 'fill_null':
      return (
        <div>
          <span className={labelCls}>Fill blanks with</span>
          <input className={inputCls} value={String(draft.value ?? '')}
            onChange={(e) => {
              const t = e.target.value;
              set({ value: t.trim() !== '' && !isNaN(Number(t)) ? Number(t) : t });
            }} />
          <p className={helpCls}>A number or text. It fills blanks in every column.</p>
        </div>
      );
    case 'filter':
      return (
        <div>
          <span className={labelCls}>Keep rows where</span>
          <textarea className={`${inputCls} font-mono text-xs min-h-[72px]`} value={String(draft.predicate ?? '')}
            onChange={(e) => set({ predicate: e.target.value })} />
          <p className={helpCls}>
            A SQL condition, e.g. <code>amount &gt; 100 AND city = 'Boston'</code>. Put names with spaces in double quotes: <code>"Signed Up"</code>.
          </p>
        </div>
      );
    case 'rename':
      return (
        <div>
          <span className={labelCls}>Rename columns</span>
          <PairRows rows={toRows(draft.mapping)} onChange={(r) => set({ mapping: fromRows(r) })}
            left="Column" right="New name" columns={columns} addLabel="Rename another column" />
        </div>
      );
    case 'cast':
      return (
        <div>
          <span className={labelCls}>Change column types</span>
          <PairRows rows={toRows(draft.mapping)} onChange={(r) => set({ mapping: fromRows(r) })}
            left="Column" right="Type" rightOptions={CAST_TYPES} columns={columns} addLabel="Change another column" />
        </div>
      );
    case 'with_columns':
      return (
        <>
          {draft.expressions !== undefined && (
            <div>
              <span className={labelCls}>Set columns with SQL</span>
              <PairRows rows={toRows(draft.expressions)} onChange={(r) => set({ expressions: fromRows(r) })} mono
                left="Column (new or existing)" right="SQL expression" columns={columns} addLabel="Add a column" />
              <p className={helpCls}>e.g. <code>round(quantity * unit_price, 2)</code></p>
            </div>
          )}
          {draft.python_expressions !== undefined && (
            <div>
              <span className={labelCls}>Set columns with Python</span>
              <PairRows rows={toRows(draft.python_expressions)} onChange={(r) => set({ python_expressions: fromRows(r) })} mono
                left="Column (new or existing)" right="Python expression" columns={columns} addLabel="Add a column" />
              <p className={helpCls}>
                Each expression gives the whole column, e.g. <code>df['email'].str.strip().str.lower()</code> (pandas)
                or <code>pl.col("email").str.to_lowercase()</code> (polars).
              </p>
            </div>
          )}
        </>
      );
    case 'group_by': {
      type Agg = { out: string; col: string; agg: string };
      const aggs: Agg[] = Object.entries((draft.aggregations as Record<string, unknown>) || {}).map(([out, spec]) => {
        if (spec && typeof spec === 'object') {
          const s = spec as Record<string, unknown>;
          return { out, col: String(s.col ?? out), agg: String(s.agg ?? 'sum') };
        }
        return { out, col: out, agg: String(spec) };
      });
      const setAggs = (rows: Agg[]) => set({
        aggregations: Object.fromEntries(rows.filter((r) => r.out.trim()).map((r) => [r.out.trim(), { col: r.col, agg: r.agg }])),
      });
      const patch = (i: number, p: Partial<Agg>) => setAggs(aggs.map((x, k) => (k === i ? { ...x, ...p } : x)));
      return (
        <>
          <div>
            <span className={labelCls}>One row for each combination of</span>
            <ColumnPick columns={columns} value={asList(draft.group_by)} onChange={(g) => set({ group_by: g })} />
          </div>
          <div>
            <span className={labelCls}>Calculate</span>
            <div className="space-y-2">
              <div className="grid grid-cols-[1fr_1fr_1fr_auto] gap-2 text-[11px] text-gray-500 px-0.5">
                <span>Function</span><span>Of column</span><span>Save as</span><span className="w-6" />
              </div>
              {aggs.map((r, i) => (
                <div key={i} className="grid grid-cols-[1fr_1fr_1fr_auto] gap-2 items-center">
                  <select className={inputCls} value={r.agg} onChange={(e) => patch(i, { agg: e.target.value })}>
                    {!AGGS.includes(r.agg) && <option value={r.agg}>{r.agg}</option>}
                    {AGGS.map((a) => <option key={a} value={a}>{a}</option>)}
                  </select>
                  <select className={inputCls} value={r.col} onChange={(e) => patch(i, { col: e.target.value })}>
                    {!columns.includes(r.col) && <option value={r.col}>{r.col}</option>}
                    {columns.map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                  <input className={inputCls} value={r.out} onChange={(e) => patch(i, { out: e.target.value })} />
                  <button type="button" onClick={() => setAggs(aggs.filter((_, k) => k !== i))}
                    className="p-1 text-gray-400 hover:text-red-600" aria-label="Remove calculation">
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))}
              <button type="button" onClick={() => setAggs([...aggs, { out: `${columns[0] ?? 'value'}_sum`, col: columns[0] ?? '', agg: 'sum' }])}
                className="text-xs text-primary hover:underline flex items-center gap-1">
                <Plus className="w-3.5 h-3.5" />Add a calculation
              </button>
            </div>
          </div>
        </>
      );
    }
    default:
      return null;
  }
}

/** For ops without a plain-words form: one control per field of the op. */
function FieldForm({ draft, set }: FormProps) {
  const [text, setText] = useState<Record<string, string>>({});
  const keys = Object.keys(draft).filter((k) => k !== 'op');
  if (keys.length === 0) return <p className="text-sm text-gray-500">This step has no settings.</p>;
  return (
    <>
      {keys.map((k) => {
        const v = draft[k];
        const name = k.replace(/_/g, ' ');
        if (typeof v === 'boolean') {
          return (
            <label key={k} className="flex items-center gap-2 text-sm text-gray-700">
              <input type="checkbox" checked={v} onChange={(e) => set({ [k]: e.target.checked })} />{name}
            </label>
          );
        }
        if (typeof v === 'number' || typeof v === 'string') {
          return (
            <div key={k}>
              <span className={labelCls}>{name}</span>
              <input className={inputCls} type={typeof v === 'number' ? 'number' : 'text'} value={String(v)}
                onChange={(e) => set({ [k]: typeof v === 'number' ? Number(e.target.value) : e.target.value })} />
            </div>
          );
        }
        return (
          <div key={k}>
            <span className={labelCls}>{name} <span className="text-gray-400 font-normal">(JSON)</span></span>
            <textarea className={`${inputCls} font-mono text-xs min-h-[72px]`} value={text[k] ?? JSON.stringify(v, null, 2)}
              onChange={(e) => {
                setText((t) => ({ ...t, [k]: e.target.value }));
                try { set({ [k]: JSON.parse(e.target.value) }); } catch { /* still typing */ }
              }} />
          </div>
        );
      })}
    </>
  );
}

/** Leave out what the form added at its default, so an untouched step is saved exactly as it was written. */
function tidy(original: PipelineOp, next: PipelineOp): PipelineOp {
  const out: PipelineOp = { ...next };
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k];
  const defaults: Record<string, unknown> = { descending: false, keep: 'first' };
  for (const k of Object.keys(out)) {
    if (k in original) continue;
    const v = out[k];
    if ((k in defaults && v === defaults[k]) || (Array.isArray(v) && v.length === 0)) delete out[k];
  }
  // An empty subset means "all columns" to the library; write it as absent.
  if (Array.isArray(out.subset) && out.subset.length === 0) delete out.subset;
  return out;
}

export function PipelineOpEditor({ op, columns, onSave, onClose }: {
  op: PipelineOp; columns: string[]; onSave: (op: PipelineOp) => void; onClose: () => void;
}) {
  const [draft, setDraft] = useState<PipelineOp>(op);
  const set = (patch: Record<string, unknown>) => setDraft((d) => ({ ...d, ...patch } as PipelineOp));
  const { label } = describeOp(draft);

  return (
    <Dialog.Root open onOpenChange={(o) => { if (!o) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/30 z-[60]" />
        <Dialog.Content className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 bg-white rounded-lg shadow-xl z-[61] w-[580px] max-h-[85vh] flex flex-col">
          <div className="flex items-center justify-between px-5 py-3 border-b border-gray-200">
            <Dialog.Title className="text-base font-semibold text-gray-900">{label}</Dialog.Title>
            <Dialog.Close asChild>
              <button className="p-1 text-gray-400 hover:text-gray-700" aria-label="Close"><X className="w-4 h-4" /></button>
            </Dialog.Close>
          </div>
          <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
            {hasFriendlyForm(op)
              ? <FriendlyForm draft={draft} set={set} columns={columns} />
              : <FieldForm draft={draft} set={set} columns={columns} />}
          </div>
          <div className="flex justify-end gap-2 px-5 py-3 border-t border-gray-200">
            <button onClick={onClose} className="px-3 py-1.5 text-sm text-gray-700 border border-gray-300 rounded-md hover:bg-gray-50">Cancel</button>
            <button onClick={() => onSave(tidy(op, draft))} className="px-4 py-1.5 text-sm text-white bg-primary rounded-md hover:opacity-90">Apply</button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
