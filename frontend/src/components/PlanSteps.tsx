import { planSummary, stepTitle, type PlanPickLike } from '@/lib/planSummary';

export interface PlanStepPick extends PlanPickLike {
  reason?: string;
  upstream_asset_names?: string[];
}

interface PlanStepsProps {
  picks: PlanStepPick[];
  /** The planner's summary; a fallback is built from the picks when it is missing. */
  summary?: string | null;
  /** Shown under Details only: engineer-facing. */
  modelUsed?: string;
  tokens?: number;
  /** Prompt tokens read from the prompt cache (Claude Code), shown apart from `tokens`. */
  tokensCached?: number;
  /** False to leave the summary out (e.g. a card that shows an existing component, not a plan). */
  showSummary?: boolean;
}

function configEntries(config: Record<string, any> | null | undefined) {
  return Object.entries(config || {})
    .filter(([k]) => k !== 'asset_name' && k !== 'upstream_asset_keys')
    .filter(([, v]) => v !== null && v !== undefined && v !== '');
}

/**
 * The readable part of an AI plan card: a plain summary, then each pick as a numbered step (the component's name and
 * why), with the component ids, raw config, model and token count tucked under a "Details" disclosure that starts
 * closed. Used by the Dagster AI bar and by "Build an agent or pipeline".
 */
export function PlanSteps({ picks, summary, modelUsed, tokens, tokensCached, showSummary = true }: PlanStepsProps) {
  const text = showSummary ? planSummary({ summary, picks }) : '';
  return (
    <div className="text-sm">
      {text && <p className="text-gray-900 leading-snug" data-testid="plan-summary">{text}</p>}
      {picks.length > 0 && (
        <ol className={`${text ? 'mt-2 ' : ''}space-y-1.5`}>
          {picks.map((pick, i) => {
            const action = pick.action || 'add';
            const tone = action === 'remove' ? 'text-red-700' : action === 'edit' ? 'text-amber-700' : 'text-gray-900';
            return (
              <li key={i} className="flex gap-2">
                <span className="text-xs text-gray-400 w-5 flex-shrink-0 pt-0.5">{i + 1}.</span>
                <div className="min-w-0">
                  <div className={`font-medium ${tone}`}>{stepTitle(pick)}</div>
                  {pick.reason && <div className="text-xs text-gray-600">{pick.reason}</div>}
                </div>
              </li>
            );
          })}
        </ol>
      )}
      {(picks.length > 0 || modelUsed) && (
        <details className="mt-2 text-xs text-gray-500">
          <summary className="cursor-pointer select-none hover:text-gray-700">Details</summary>
          <div className="mt-1.5 space-y-2">
            {picks.map((pick, i) => {
              const entries = configEntries(pick.config);
              return (
                <div key={i}>
                  <div className="flex flex-wrap items-baseline gap-x-2">
                    <span className="text-gray-400">{i + 1}.</span>
                    <span className="font-mono text-gray-800">{pick.asset_name}</span>
                    <span className="uppercase tracking-wide text-[10px] text-gray-400">{pick.action || 'add'}</span>
                    {pick.component_type && <span className="font-mono text-gray-400">{pick.component_type}</span>}
                  </div>
                  {pick.upstream_asset_names && pick.upstream_asset_names.length > 0 && (
                    <div className="pl-5">
                      from: <span className="font-mono">{pick.upstream_asset_names.join(', ')}</span>
                    </div>
                  )}
                  {entries.length > 0 && (
                    <div className="mt-0.5 ml-5 text-[11px] font-mono text-gray-600 bg-gray-50 rounded px-2 py-1 space-y-0.5">
                      {entries.map(([k, v]) => (
                        <div key={k} className="truncate" title={`${k}: ${JSON.stringify(v)}`}>
                          <span className="text-gray-500">{k}</span>
                          {': '}
                          <span className="text-gray-800">{typeof v === 'string' ? v : JSON.stringify(v)}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
            {modelUsed && (
              <div className="text-gray-400">
                {modelUsed}
                {tokens !== undefined && ` · ${tokens.toLocaleString()} tokens`}
                {!!tokensCached && ` (+${tokensCached.toLocaleString()} cached)`}
              </div>
            )}
          </div>
        </details>
      )}
    </div>
  );
}
