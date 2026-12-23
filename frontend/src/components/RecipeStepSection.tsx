import { ChevronDown, ChevronRight, Plus, Trash2, Wand2 } from 'lucide-react';
import { MultiColumnSelect } from './MultiColumnSelect';
import {
  CAST_LABELS,
  DATE_FORMAT_LABELS,
  STEP_KINDS,
  newStep,
  type CastTarget,
  type DateFormat,
  type RecipeStep,
  type StepKind,
} from '@/lib/recipeSteps';

const input = 'w-full text-xs border border-gray-300 rounded px-1.5 py-1';
const label = 'text-[10px] text-gray-500 block mb-0.5';

interface Props {
  kind: StepKind;
  /** Every step of the recipe's ordered list; this section shows and edits the ones of its kind. */
  steps: RecipeStep[];
  setSteps: (update: (steps: RecipeStep[]) => RecipeStep[]) => void;
  columns: string[];
  /** The rows the step will see, to pick sensible defaults for a new step. */
  rows?: Record<string, any>[];
  expanded: boolean;
  onToggle: () => void;
  /** Not in use and not opened: the sidebar shows only the steps in use. */
  hidden?: boolean;
}

/** One accordion section of the Transform editor for a step kind of the ordered recipe list (see lib/recipeSteps). */
export function RecipeStepSection({ kind, steps, setSteps, columns, rows, expanded, onToggle, hidden }: Props) {
  const meta = STEP_KINDS.find((k) => k.kind === kind)!;
  const mine = steps.map((s, i) => [s, i] as const).filter(([s]) => s.kind === kind);
  const update = (i: number, patch: Partial<RecipeStep>) =>
    setSteps((all) => all.map((s, j) => (j === i ? ({ ...s, ...patch } as RecipeStep) : s)));
  const remove = (i: number) => setSteps((all) => all.filter((_, j) => j !== i));
  const columnSelect = (value: string, onChange: (v: string) => void, placeholder = 'Column…') => (
    <select value={value} onChange={(e) => onChange(e.target.value)} className={input}>
      <option value="">{placeholder}</option>
      {columns.map((c) => <option key={c} value={c}>{c}</option>)}
    </select>
  );

  const body = (s: RecipeStep, i: number) => {
    switch (s.kind) {
      case 'cast':
        return (
          <div className="grid grid-cols-2 gap-1.5">
            <div><span className={label}>Column</span>{columnSelect(s.column, (v) => update(i, { column: v }))}</div>
            <div>
              <span className={label}>Becomes</span>
              <select value={s.to} onChange={(e) => update(i, { to: e.target.value as CastTarget })} className={input}>
                {(Object.keys(CAST_LABELS) as CastTarget[]).map((t) => <option key={t} value={t}>{CAST_LABELS[t]}</option>)}
              </select>
            </div>
          </div>
        );
      case 'parseDate':
        return (
          <>
            <div>
              <span className={label}>Column</span>
              {columnSelect(s.column, (v) => update(i, s.into === s.column ? { column: v, into: v } : { column: v }))}
            </div>
            <div>
              <span className={label}>Written like</span>
              <select value={s.format} onChange={(e) => update(i, { format: e.target.value as DateFormat })} className={input}>
                {(Object.keys(DATE_FORMAT_LABELS) as DateFormat[]).map((f) => <option key={f} value={f}>{DATE_FORMAT_LABELS[f]}</option>)}
              </select>
            </div>
            <div>
              <span className={label}>Save as (same name replaces the column)</span>
              <input type="text" value={s.into} onChange={(e) => update(i, { into: e.target.value })} className={input} />
            </div>
          </>
        );
      case 'coalesce':
        return (
          <>
            <div>
              <span className={label}>Columns, in order of preference</span>
              <MultiColumnSelect columns={columns} value={s.columns} onChange={(v) => update(i, { columns: v })} placeholder="Pick two or more…" />
            </div>
            <div>
              <span className={label}>New column</span>
              <input type="text" value={s.into} onChange={(e) => update(i, { into: e.target.value })} className={input} />
            </div>
          </>
        );
      case 'explode':
        return (
          <div className="grid grid-cols-2 gap-1.5">
            <div><span className={label}>Column</span>{columnSelect(s.column, (v) => update(i, { column: v }))}</div>
            <div>
              <span className={label}>Items separated by</span>
              <input type="text" value={s.delimiter} onChange={(e) => update(i, { delimiter: e.target.value })} className={input} placeholder="," />
            </div>
          </div>
        );
      case 'topN':
        return (
          <>
            <div>
              <span className={label}>For each</span>
              <MultiColumnSelect columns={columns} value={s.groupBy} onChange={(v) => update(i, { groupBy: v })} placeholder="Group column(s)…" />
            </div>
            <div className="grid grid-cols-[4rem_1fr] gap-1.5">
              <div>
                <span className={label}>Keep</span>
                <input type="number" min={1} value={s.n} onChange={(e) => update(i, { n: Math.max(1, Number(e.target.value) || 1) })} className={input} />
              </div>
              <div><span className={label}>Ranked by</span>{columnSelect(s.orderBy, (v) => update(i, { orderBy: v }), 'Current order')}</div>
            </div>
            {s.orderBy && (
              <select value={s.descending ? 'desc' : 'asc'} onChange={(e) => update(i, { descending: e.target.value === 'desc' })} className={input}>
                <option value="desc">Largest first</option>
                <option value="asc">Smallest first</option>
              </select>
            )}
          </>
        );
    }
  };

  return (
    <div id={`section-${kind}`} className={`border border-gray-200 rounded-lg bg-white overflow-hidden${hidden ? ' hidden' : ''}`}>
      <button onClick={onToggle} className="w-full px-4 py-3 flex items-center justify-between hover:bg-gray-50 transition-colors">
        <div className="flex items-center space-x-2">
          <Wand2 className="w-4 h-4 text-blue-600" />
          <span className="text-sm font-semibold text-gray-900">{meta.title}</span>
          {mine.length > 0 && <span className="text-xs text-gray-500">{mine.length}</span>}
        </div>
        {expanded ? <ChevronDown className="w-4 h-4 text-gray-500" /> : <ChevronRight className="w-4 h-4 text-gray-500" />}
      </button>
      {expanded && (
        <div className="px-4 pb-3 border-t border-gray-100">
          <p className="text-[11px] text-gray-500 mt-2">{meta.hint}</p>
          <div className="space-y-2 mt-2">
            {mine.map(([s, i]) => (
              <div key={i} className="relative bg-gray-50 border border-gray-200 rounded p-2 pr-7 space-y-1.5">
                <button onClick={() => remove(i)} className="absolute top-1.5 right-1.5 p-1 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded" title="Remove">
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
                {body(s, i)}
              </div>
            ))}
            <button onClick={() => setSteps((all) => [...all, newStep(kind, columns, rows)])} className="text-xs text-primary hover:underline flex items-center gap-1">
              <Plus className="w-3 h-3" /> Add
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
