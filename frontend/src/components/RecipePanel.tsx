import React from 'react';
import { Filter, ArrowDownUp, SortAsc, Sigma, Trash2, RotateCw, Wand2, Group, Calculator, Columns3, Package, PackageOpen, Play, X, Pencil, Lock, Database, ArrowDown } from 'lucide-react';
import type { Neighbor, RunsIn } from '@/lib/pipelineNeighbors';
import { FoldedPanel, HidePanel } from './SidePanel';

/**
 * Right-side "recipe" panel — shows every op currently applied to the
 * transform, in the fixed order they're applied. Each row has a delete
 * button that mutates the underlying state.
 * Clicking a row shows the data as of that op.
 */

export interface RecipeStep {
  id: string;
  icon: 'filter' | 'sort' | 'rank' | 'sigma' | 'rotate' | 'wand' | 'group' | 'calc' | 'cols' | 'package' | 'packageOpen' | 'play' | 'arrows';
  label: string;
  detail?: string;
  /** The tool it came from in another app, for who knows the job from there. */
  from?: string;
  /** Jump to this step's controls on the left so it can be changed. */
  onEdit?: () => void;
  /** Absent on a locked step. */
  onRemove?: () => void;
  /** A saved step the editor has no form for: shown read-only and saved back untouched. */
  locked?: boolean;
  /** Steps already saved in the pipeline vs ones added in this session (a divider separates them). */
  saved?: boolean;
}

const ICONS = {
  filter: Filter,
  sort: SortAsc,
  rank: SortAsc,
  sigma: Sigma,
  rotate: RotateCw,
  wand: Wand2,
  group: Group,
  calc: Calculator,
  cols: Columns3,
  package: Package,
  packageOpen: PackageOpen,
  play: Play,
  arrows: ArrowDownUp,
};

/** One step of the pipeline that `steps` is a part of. */
export interface PipelineStepRow { index: number; title: string; count: number; /** Why it can't be opened. */ closed?: string }

/** What feeds this pipeline, or takes its rows: one row each, and a click opens that pipeline. */
function Around({ name, all, onOpen }: { name: 'Comes from' | 'Goes to'; all: Neighbor[]; onOpen?: (n: Neighbor) => void }) {
  if (!all.length) return null;
  return (
    <section aria-label={name} className="rounded-md border border-dashed border-gray-300 px-2 py-1.5">
      <h4 className="flex items-center gap-1 text-[11px] text-gray-500"><ArrowDown className="h-3 w-3" aria-hidden />{name}</h4>
      {all.map((n) => {
        const place = n.runsIn === 'database' ? 'in your database' : n.runsIn === 'python' ? 'in Python' : '';
        const row = <><span className="min-w-0 flex-1 truncate">{n.title}</span>{place && <span className="flex-shrink-0 text-[10px] text-gray-400">{place}</span>}</>;
        const look = 'flex w-full items-center gap-2 rounded px-1 py-1 text-left text-xs';
        return n.open && onOpen
          ? <button key={n.key} type="button" onClick={() => onOpen(n)} title="Open its steps" className={`${look} font-medium text-primary hover:bg-white`}>{row}</button>
          : <div key={n.key} className={`${look} text-gray-700`}>{row}</div>;
      })}
    </section>
  );
}

interface RecipePanelProps {
  /** Where the steps run, and the pipelines and tables before and after this one. */
  runsIn?: RunsIn;
  from?: Neighbor[];
  to?: Neighbor[];
  onOpenNeighbor?: (n: Neighbor) => void;
  steps: RecipeStep[];
  /** All steps of the pipeline, when there are more than one: the open one shows `steps` under its name. */
  pipeline?: { rows: PipelineStepRow[]; current: number; onOpen: (index: number) => void };
  /** Offers a row for the data before the first op (`previewAtStep` -1). */
  hasStart?: boolean;
  onClearAll?: () => void;
  /** Click a step → preview shows data as of that step. null = show final result. */
  previewAtStep?: number | null;
  onSelectStep?: (index: number | null) => void;
  /** Given when something changed: Save stays in sight next to what it saves. */
  onSave?: () => void;
  saving?: boolean;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
}

export function RecipePanel({ runsIn, from = [], to = [], onOpenNeighbor, steps, pipeline, hasStart = false, onClearAll, previewAtStep = null, onSelectStep, onSave, saving = false, collapsed = false, onToggleCollapsed }: RecipePanelProps) {
  const openRow = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => { openRow.current?.scrollIntoView?.({ block: 'nearest' }); }, [pipeline?.current, collapsed]);
  if (collapsed) return <FoldedPanel side="right" name={`Recipe${steps.length > 0 ? ` (${steps.length})` : ''}`} onClick={() => onToggleCollapsed?.()} />;

  const first = hasStart ? -1 : 0;
  // Up and down walk through the ops, and on into the step before or after.
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!onSelectStep || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') || (e.target as HTMLElement).closest('input,textarea,select')) return;
    e.preventDefault();
    const by = e.key === 'ArrowUp' ? -1 : 1;
    const at = (previewAtStep ?? steps.length - 1) + by;
    if (at >= first && at < steps.length) { onSelectStep(at); return; }
    const near = pipeline?.rows.filter((r) => !r.closed && (by < 0 ? r.index < pipeline.current : r.index > pipeline.current)) ?? [];
    const next = by < 0 ? near[near.length - 1] : near[0];
    if (next) pipeline!.onOpen(next.index);
  };

  const ops = (
      <>
        {pipeline && steps.length > 0 && <div className="px-1 pt-0.5 text-[11px] text-gray-500">What this step does, in order:</div>}
        {hasStart && steps.length > 0 && (
          <button
            type="button"
            onClick={() => onSelectStep?.(previewAtStep === -1 ? null : -1)}
            className={`w-full rounded border px-2 py-1 text-left text-xs ${previewAtStep === -1 ? 'border-primary bg-white font-medium text-gray-900' : 'border-transparent text-gray-500 hover:bg-white hover:text-gray-900'}`}
          >
            Where it starts
          </button>
        )}
        {steps.length === 0 && (
          <div className="text-center py-8 px-3 text-xs text-gray-400">
            {pipeline ? 'This step only reads the data. It changes nothing yet. What you add on the left shows up here.' : 'No transforms yet. What you choose on the left shows up here, in order.'}
          </div>
        )}
        {steps.map((step, i) => {
          const Icon = ICONS[step.icon] ?? Filter;
          const isSelected = previewAtStep === i;
          const isPast = previewAtStep !== null && i > previewAtStep;
          const firstNew = !step.saved && i > 0 && steps[i - 1].saved;
          return (
            <React.Fragment key={step.id}>
            {firstNew && (
              <div className="text-[10px] uppercase tracking-wide text-gray-400 pt-2 pb-0.5 px-1">Added now</div>
            )}
            <div
              onClick={onSelectStep ? () => onSelectStep(isSelected ? null : i) : undefined}
              className={`group flex items-start gap-2 px-2 py-1.5 border rounded ${
                isSelected
                  ? 'bg-primary/5 border-primary'
                  : isPast
                  ? 'bg-gray-50 border-gray-200 opacity-50'
                  : 'bg-white border-gray-200 hover:border-primary/30'
              } ${onSelectStep ? 'cursor-pointer' : ''}`}
              title={onSelectStep ? 'Click to preview data at this step' : undefined}
            >
              {!pipeline && <div
                  className={`flex-shrink-0 w-5 h-5 rounded flex items-center justify-center text-[10px] font-semibold tabular-nums ${
                    isSelected ? 'bg-primary text-white' : 'bg-primary/10 text-primary'
                  }`}
                >
                  {i + 1}
                </div>}
              <Icon className="w-3.5 h-3.5 text-gray-500 flex-shrink-0 mt-0.5" />
              <div className="flex-1 min-w-0">
                <div className="line-clamp-2 break-words text-xs font-medium text-gray-900" title={step.from ? `${step.label} (was ${step.from})` : step.label}>
                  {step.label}
                </div>
                {step.detail && (
                  <div className="text-[10px] text-gray-500 truncate font-mono" title={step.detail}>
                    {step.detail}
                  </div>
                )}
              </div>
              {step.locked && (
                <span className="p-0.5 text-gray-400 flex-shrink-0" title="This one can't be changed here. It stays as it is when you save.">
                  <Lock className="w-3.5 h-3.5" />
                </span>
              )}
              {step.onEdit && (
                <button
                  onClick={(e) => { e.stopPropagation(); step.onEdit?.(); }}
                  className="opacity-0 group-hover:opacity-100 p-0.5 text-gray-400 hover:text-primary hover:bg-primary/10 rounded flex-shrink-0"
                  title="Edit step"
                  aria-label="Edit step"
                >
                  <Pencil className="w-3.5 h-3.5" />
                </button>
              )}
              {step.onRemove && (
                <button
                  onClick={(e) => { e.stopPropagation(); step.onRemove?.(); }}
                  className="opacity-0 group-hover:opacity-100 p-0.5 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded flex-shrink-0"
                  title="Remove step"
                  aria-label="Remove step"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
            </React.Fragment>
          );
        })}
        {previewAtStep !== null && onSelectStep && (
          <button
            onClick={() => onSelectStep(null)}
            className="w-full mt-2 py-1 text-[11px] text-primary hover:underline"
          >
            {pipeline ? 'Show what this step gives' : 'Show the final result'}
          </button>
        )}
      </>
  );

  return (
    <div className="w-72 transition-[width] duration-150 flex-shrink-0 border-l border-gray-200 bg-gray-50 flex flex-col overflow-hidden" onKeyDown={onKeyDown}>
      <div className="flex-shrink-0 px-3 py-2 border-b border-gray-200 bg-white flex items-center justify-between">
        <div className="flex items-center gap-1.5">
          <PackageOpen className="w-4 h-4 text-primary" />
          <span className="text-sm font-semibold text-gray-900">Recipe</span>
          {(pipeline || steps.length > 0) && (
            <span className="text-xs text-gray-400">{pipeline ? pipeline.rows.length : steps.length} step{!pipeline && steps.length === 1 ? '' : 's'}</span>
          )}
        </div>
        <div className="flex items-center gap-2">
          {steps.length > 0 && onClearAll && (!pipeline || steps.some((st) => !st.saved)) && (
            <button
              onClick={onClearAll}
              className="text-[11px] text-gray-500 hover:text-red-600 flex items-center gap-0.5"
              title={pipeline ? 'Remove what you added' : 'Remove all steps'}
            >
              <X className="w-3 h-3" />
              Clear
            </button>
          )}
          {onToggleCollapsed && (
            <HidePanel side="right" onClick={onToggleCollapsed} />
          )}
        </div>
      </div>

      {runsIn === 'database' && (
        <p className="flex flex-shrink-0 items-center gap-1.5 border-b border-gray-200 px-3 py-1.5 text-[11px] text-gray-600" title="These steps are turned into SQL. The rows stay in the database until a step takes them out.">
          <Database className="h-3.5 w-3.5 flex-shrink-0 text-primary" aria-hidden />These steps run in your database
        </p>
      )}
      <div className="flex-1 overflow-y-auto p-2 space-y-1">
        <Around name="Comes from" all={from} onOpen={onOpenNeighbor} />
        {!pipeline ? ops : pipeline.rows.map((row) => {
          const open = row.index === pipeline.current;
          return (
            <div key={row.index} ref={open ? openRow : undefined} className={open ? 'rounded-md border border-primary bg-primary/5' : undefined}>
              <button
                type="button"
                onClick={() => !open && pipeline.onOpen(row.index)}
                disabled={!!row.closed}
                aria-current={open ? 'step' : undefined}
                title={row.closed || (open ? undefined : 'Open this step')}
                className={`flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs ${open ? 'cursor-default font-semibold text-gray-900' : 'text-gray-600 hover:bg-white hover:text-gray-900 disabled:cursor-default disabled:opacity-50'}`}
              >
                <span className={`flex h-5 w-5 flex-shrink-0 items-center justify-center rounded-full text-[10px] font-semibold tabular-nums ${open ? 'bg-primary text-white' : 'bg-gray-200 text-gray-600'}`}>{row.index + 1}</span>
                <span className="min-w-0 flex-1 truncate">{row.title}</span>
                {!open && row.count > 0 && <span className="flex-shrink-0 text-[10px] text-gray-400">{row.count} change{row.count === 1 ? '' : 's'}</span>}
              </button>
              {open && <div className="space-y-1 px-1.5 pb-1.5">{ops}</div>}
            </div>
          );
        })}
        <Around name="Goes to" all={to} onOpen={onOpenNeighbor} />
      </div>

      {steps.length > 0 && (
        <div className="flex-shrink-0 px-3 py-2 border-t border-gray-200 bg-white text-[10px] text-gray-500">
          Click one, or use ↑ and ↓, to see the data at that point.
        </div>
      )}
      {onSave && (
        <div className="flex-shrink-0 border-t border-gray-200 bg-white p-2">
          <button type="button" onClick={onSave} disabled={saving} className="w-full rounded-md bg-green-600 px-3 py-2 text-sm font-semibold text-white hover:bg-green-700 disabled:opacity-50">{saving ? 'Saving…' : 'Save changes'}</button>
        </div>
      )}
    </div>
  );
}
