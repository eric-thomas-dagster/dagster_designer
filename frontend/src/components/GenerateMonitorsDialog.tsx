import { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { X, Sparkles, Loader2, Plus, Check, ChevronRight, ShieldAlert } from 'lucide-react';
import { projectsApi } from '@/services/api';
import { useProjectStore } from '@/hooks/useProject';
import { notify } from './Notifications';

type CoverageRec = Awaited<ReturnType<typeof projectsApi.coverageRecommendations>>['recommendations'][number];

interface GenerateMonitorsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  onGenerated?: () => void;
}

type Proposal = Awaited<ReturnType<typeof projectsApi.generateMonitors>>['proposals'][number];

/**
 * "Generate monitors with AI" — pick an asset, Claude proposes a
 * starter pack of enhanced-check monitors. User reviews each proposal
 * (with Claude's reasoning + editable params) and hits Create all to
 * hand each accepted one to POST /monitors.
 *
 * Design goals:
 *  • Fast to try — asset picker autocompletes from the current project
 *  • Transparent — every proposal shows Claude's "why", the params
 *    yaml, and can be individually toggled off before creation
 *  • Idempotent-ish — names default to Claude's snake_case suggestion;
 *    the backend rejects duplicates so re-runs don't clobber
 */
export function GenerateMonitorsDialog({ open, onOpenChange, projectId, onGenerated }: GenerateMonitorsDialogProps) {
  const { currentProject } = useProjectStore();
  const [step, setStep] = useState<'target' | 'review'>('target');
  const [asset, setAsset] = useState('');
  const [availableAssets, setAvailableAssets] = useState<string[]>([]);
  const [recommendations, setRecommendations] = useState<CoverageRec[]>([]);
  const [loadingRecs, setLoadingRecs] = useState(false);
  const [coverageMeta, setCoverageMeta] = useState<{ total_assets: number; unmonitored_asset_count: number } | null>(null);
  const [focus, setFocus] = useState<string>('');
  const [maxProposals, setMaxProposals] = useState<number>(5);
  const [proposals, setProposals] = useState<Proposal[]>([]);
  const [accepted, setAccepted] = useState<Set<number>>(new Set());
  const [loading, setLoading] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    // Populate the asset picker from EVERY asset in the project graph
    // (not just already-monitored ones). Previously the picker sourced
    // from existing monitor targets, so users couldn't pick an
    // unmonitored asset — exactly backwards from the intent.
    const projectAssets: string[] = [];
    if (currentProject) {
      for (const n of currentProject.graph.nodes) {
        if ((n as any).node_kind === 'asset' || n.type === 'asset') {
          const k = n.data?.asset_key || n.data?.label || n.id;
          if (k) projectAssets.push(k);
        }
      }
    }
    setAvailableAssets(Array.from(new Set(projectAssets)).sort());

    // Fire the heuristic ranker so the user gets a "here are the
    // assets that need monitors most" list at the top of the dialog.
    setLoadingRecs(true);
    projectsApi.coverageRecommendations(projectId, 8).then((r) => {
      if (cancelled) return;
      setRecommendations(r.recommendations);
      setCoverageMeta({ total_assets: r.total_assets, unmonitored_asset_count: r.unmonitored_asset_count });
    }).catch(() => {
      if (!cancelled) { setRecommendations([]); setCoverageMeta(null); }
    }).finally(() => { if (!cancelled) setLoadingRecs(false); });

    return () => { cancelled = true; };
  }, [open, projectId, currentProject]);

  const reset = () => {
    setStep('target'); setAsset(''); setFocus(''); setMaxProposals(5);
    setProposals([]); setAccepted(new Set()); setError(null);
  };

  const generate = async () => {
    if (!asset.trim()) { notify.error('Pick an asset to protect.'); return; }
    setLoading(true); setError(null);
    try {
      const r = await projectsApi.generateMonitors(projectId, {
        asset_key: asset.trim(),
        max_proposals: maxProposals,
        focus: focus.trim() || null,
      });
      setProposals(r.proposals);
      setAccepted(new Set(r.proposals.map((_, i) => i))); // default: accept all
      setStep('review');
    } catch (e: any) {
      const detail = e?.response?.data?.detail;
      if (typeof detail === 'string' && (detail.includes('API key') || detail.includes('ANTHROPIC') || detail.includes('OPENAI'))) {
        setError('Set ANTHROPIC_API_KEY (preferred) or OPENAI_API_KEY on the backend and restart.');
      } else if (e?.response?.status === 404) {
        setError('Endpoint not found — restart the backend so the new /monitors/generate endpoint loads.');
      } else {
        setError(detail || e?.message || 'Generation failed.');
      }
    } finally { setLoading(false); }
  };

  const createAll = async () => {
    if (accepted.size === 0) { notify.error('Accept at least one proposal.'); return; }
    setCreating(true);
    let ok = 0, fail = 0, drafts = 0;
    const createdNames: string[] = [];
    // Each addMonitor call writes to its own independent
    // defs/monitors/<name>/ directory -- no shared file between them, so
    // these are safe to fire concurrently instead of one at a time
    // (was previously a sequential for-loop awaiting each call in turn,
    // which just serializes N network round-trips for no reason).
    const results = await Promise.allSettled(
      Array.from(accepted).map((i) => {
        const p = proposals[i];
        return projectsApi.addMonitor(projectId, {
          implementation: 'enhanced_check',
          name: p.name,
          target_asset_key: asset,
          check_kind: p.check_kind,
          description: p.description,
          severity: (p.severity as any) || 'error',
          column: p.column || undefined,
          params_json: p.params,
          schedule_cron: p.schedule_cron || undefined,
          schedule_timezone: p.schedule_cron ? Intl.DateTimeFormat().resolvedOptions().timeZone : undefined,
          run_on_materialization: p.run_on_materialization ?? true,
        }).then((r) => { if (r.draft) drafts++; return p.name; });
      })
    );
    for (const result of results) {
      if (result.status === 'fulfilled') {
        createdNames.push(result.value);
        ok++;
      } else {
        console.error('addMonitor failed:', result.reason);
        fail++;
      }
    }
    // With Dagster+ open the project on this computer is empty: reading it again would replace the live map with nothing.
    if (ok > 0 && !currentProject?.is_dagster_plus) {
      // Each addMonitor call above only writes a defs.yaml -- it doesn't
      // update the project's stored graph, so the Monitors page's own
      // Refresh would just re-read the same stale list. Every other
      // "write a new component" flow in the app (CreatePythonAssetDialog,
      // ComponentConfigModal, AddMonitorDialog, ...) rescans right after
      // a successful save for exactly this reason.
      try { await projectsApi.regenerateAssets(projectId); } catch { /* best-effort -- the monitors themselves were created fine */ }

      // One validate call for the whole accepted batch (not per-item --
      // these are typically applied several at once) rather than per-item,
      // since a bad params_json shape on any one of them breaks the WHOLE
      // project's load. Roll back every monitor this batch just created.
      const { validateProjectOrRollback } = await import('@/lib/validateProjectOrRollback');
      const result = await validateProjectOrRollback(projectId, async () => {
        for (const name of createdNames) {
          try {
            await projectsApi.deleteMonitor(projectId, { kind: 'enhanced_check', monitor_id: name });
          } catch (e) {
            console.error('Rollback: failed to delete monitor', name, e);
          }
        }
      });
      if (!result.ok) {
        setCreating(false);
        notify.problem(`These monitors would have broken the project, so they were undone:\n${result.error}`, { title: 'Change undone' });
        return;
      }
    }
    setCreating(false);
    if (drafts > 0) { notify.success(`Saved ${drafts} check${drafts === 1 ? '' : 's'} as one draft. ${drafts === 1 ? 'It runs' : 'They run'} on Dagster+ once the pull request is merged.`); window.dispatchEvent(new Event('designer:open-drafts')); }
    else if (ok > 0) notify.success(`Created ${ok} monitor${ok === 1 ? '' : 's'}${currentProject?.is_dagster_plus ? ' in your sandbox. Nothing live changed.' : ''}`);
    if (fail > 0) notify.error(`${fail} proposal${fail === 1 ? '' : 's'} could not be added${drafts ? ' to a live project' : ''}.`);
    if (ok > 0) {
      onGenerated?.();
      onOpenChange(false);
      reset();
    }
  };

  const toggle = (i: number) => {
    const next = new Set(accepted);
    if (next.has(i)) next.delete(i); else next.add(i);
    setAccepted(next);
  };

  return (
    <Dialog.Root open={open} onOpenChange={(o) => { onOpenChange(o); if (!o) reset(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/40 z-40" />
        <Dialog.Content className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 bg-white rounded-xl shadow-2xl w-[900px] max-w-[96vw] max-h-[92vh] flex flex-col overflow-hidden z-50">
          <div className="px-5 py-4 border-b border-gray-200 flex items-center justify-between bg-gradient-to-b from-white to-gray-50/50">
            <div>
              <Dialog.Title className="text-base font-semibold text-gray-900 flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-indigo-500 to-violet-500 flex items-center justify-center">
                  <Sparkles className="w-4 h-4 text-white" />
                </div>
                Generate monitors with AI
              </Dialog.Title>
              <p className="text-xs text-gray-500 mt-0.5 ml-10">
                Pick an asset — Claude proposes a starter pack of enhanced-check monitors based on its schema + lineage.
              </p>
            </div>
            <Dialog.Close className="p-1.5 hover:bg-gray-100 rounded text-gray-400 hover:text-gray-700">
              <X className="w-4 h-4" />
            </Dialog.Close>
          </div>

          <div className="p-5 overflow-y-auto flex-1 space-y-4">
            {step === 'target' && (
              <>
                {/* Cheap-heuristic recommendation list — surfaces assets
                    that need monitors most so the user doesn't have to
                    guess which one to run Claude against. No LLM here;
                    just downstream fan-out + coverage-gap scoring. */}
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-[10px] uppercase tracking-wider text-gray-500 flex items-center gap-1.5">
                      <ShieldAlert className="w-3 h-3" />
                      Suggested assets · needs monitors most
                    </label>
                    {coverageMeta && (
                      <span className="text-[10px] text-gray-500">
                        {coverageMeta.unmonitored_asset_count} / {coverageMeta.total_assets} assets have no monitors
                      </span>
                    )}
                  </div>
                  <div className="border border-gray-200 rounded overflow-hidden">
                    {loadingRecs ? (
                      <div className="p-3 flex items-center gap-2 text-xs text-gray-500">
                        <Loader2 className="w-3 h-3 animate-spin" /> Scanning your project…
                      </div>
                    ) : recommendations.length === 0 ? (
                      <div className="p-3 text-xs text-gray-500 italic">
                        No unmonitored assets found — every asset in this project has at least one monitor already.
                      </div>
                    ) : (
                      <ul className="divide-y divide-gray-100 max-h-64 overflow-auto">
                        {recommendations.map((r) => {
                          const isPicked = asset === r.asset_key;
                          return (
                            <li key={r.asset_key}>
                              <button
                                type="button"
                                onClick={() => setAsset(r.asset_key)}
                                className={`w-full text-left px-3 py-2 hover:bg-indigo-50 flex items-start gap-2 ${isPicked ? 'bg-indigo-50/70' : ''}`}
                              >
                                <ChevronRight className={`w-3.5 h-3.5 mt-0.5 text-indigo-500 ${isPicked ? 'opacity-100' : 'opacity-0'}`} />
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-baseline gap-2 flex-wrap">
                                    <span className="font-mono text-xs font-medium text-gray-900 truncate">{r.asset_key}</span>
                                    <span className="text-[10px] text-gray-400">score {Math.round(r.score)}</span>
                                  </div>
                                  <div className="text-[10.5px] text-gray-600 mt-0.5">
                                    {r.reasons.join(' · ')}
                                  </div>
                                </div>
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                </div>

                <div>
                  <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Asset to protect</label>
                  <input
                    list="gen-assets"
                    value={asset}
                    onChange={(e) => setAsset(e.target.value)}
                    placeholder="e.g. jaffle_shop/customers"
                    className="w-full px-3 py-2 text-sm font-mono border border-gray-300 rounded"
                  />
                  <datalist id="gen-assets">
                    {availableAssets.map((a) => <option key={a} value={a} />)}
                  </datalist>
                  <p className="text-[10px] text-gray-500 mt-0.5">
                    {availableAssets.length} asset{availableAssets.length === 1 ? '' : 's'} in this project — start typing to filter, or click a suggestion above.
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Focus (optional)</label>
                    <input
                      value={focus}
                      onChange={(e) => setFocus(e.target.value)}
                      placeholder="e.g. 'freshness', 'volume', 'null rates'"
                      className="w-full px-3 py-2 text-sm border border-gray-300 rounded"
                    />
                    <p className="text-[10px] text-gray-500 mt-0.5">Nudge Claude toward a category. Leave blank for a balanced starter pack.</p>
                  </div>
                  <div>
                    <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">How many?</label>
                    <input
                      type="number"
                      value={maxProposals}
                      min={1}
                      max={10}
                      onChange={(e) => setMaxProposals(Number(e.target.value))}
                      className="w-full px-3 py-2 text-sm font-mono border border-gray-300 rounded"
                    />
                    <p className="text-[10px] text-gray-500 mt-0.5">Cap on proposals. 5 is a good starting point.</p>
                  </div>
                </div>
                {error && (
                  <div className="p-2 bg-rose-50 border border-rose-200 rounded text-xs text-rose-800">{error}</div>
                )}
              </>
            )}

            {step === 'review' && (
              <>
                <div className="p-2.5 bg-indigo-50 border border-indigo-200 rounded flex items-center gap-2 text-xs">
                  <Sparkles className="w-4 h-4 text-indigo-600 flex-shrink-0" />
                  <div className="flex-1">
                    <div className="text-indigo-900 font-medium">
                      Claude proposed {proposals.length} monitor{proposals.length === 1 ? '' : 's'} for
                      <span className="font-mono ml-1">{asset}</span>
                    </div>
                    <div className="text-[11px] text-indigo-700 mt-0.5">
                      Uncheck any you don't want. Params + name are pre-filled — tweak them on the monitor detail page after create.
                    </div>
                  </div>
                  <button
                    onClick={() => setStep('target')}
                    className="text-[11px] text-indigo-700 hover:text-indigo-900 underline decoration-dotted flex-shrink-0"
                  >
                    change asset
                  </button>
                </div>

                {proposals.length === 0 ? (
                  <div className="p-6 text-center text-xs text-gray-500 italic">
                    Claude didn't return any proposals. Try adding a focus hint or picking a different asset.
                  </div>
                ) : (
                  <ul className="space-y-2">
                    {proposals.map((p, i) => (
                      <li
                        key={i}
                        onClick={() => toggle(i)}
                        className={`border rounded-lg p-3 cursor-pointer transition ${
                          accepted.has(i)
                            ? 'border-indigo-300 bg-indigo-50/50 ring-1 ring-indigo-100'
                            : 'border-gray-200 bg-gray-50/30 opacity-60'
                        }`}
                      >
                        <div className="flex items-start gap-2">
                          <div className={`w-5 h-5 rounded flex items-center justify-center flex-shrink-0 mt-0.5 ${
                            accepted.has(i) ? 'bg-indigo-600' : 'bg-gray-300'
                          }`}>
                            {accepted.has(i) && <Check className="w-3 h-3 text-white" />}
                          </div>
                          <div className="flex-1 min-w-0">
                            <div className="flex items-baseline gap-2 flex-wrap">
                              <span className="font-mono text-sm font-semibold text-gray-900">{p.name}</span>
                              <span className="px-1.5 py-0.5 text-[10px] rounded bg-violet-50 border border-violet-200 text-violet-700 font-mono">
                                {p.check_kind}
                              </span>
                              {p.column && (
                                <span className="text-[11px] text-gray-500">on <span className="font-mono text-gray-700">{p.column}</span></span>
                              )}
                              {p.severity && (
                                <span className={`text-[10px] font-medium ${p.severity === 'error' ? 'text-rose-700' : p.severity === 'warn' ? 'text-amber-700' : 'text-gray-500'}`}>
                                  · {p.severity}
                                </span>
                              )}
                            </div>
                            {p.description && (
                              <p className="text-xs text-gray-700 mt-1">{p.description}</p>
                            )}
                            {p.reasoning && (
                              <p className="text-[11px] text-indigo-700 mt-1 italic">
                                <Sparkles className="w-3 h-3 inline mr-0.5" />
                                {p.reasoning}
                              </p>
                            )}
                            {Object.keys(p.params || {}).length > 0 && (
                              <pre className="text-[10px] font-mono text-gray-500 bg-white border border-gray-100 rounded p-2 mt-2 overflow-auto max-h-24">
                                {JSON.stringify(p.params, null, 2)}
                              </pre>
                            )}
                          </div>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}

                {error && (
                  <div className="p-2 bg-rose-50 border border-rose-200 rounded text-xs text-rose-800">{error}</div>
                )}
              </>
            )}
          </div>

          <div className="px-5 py-3 border-t border-gray-200 flex items-center justify-between gap-2">
            {step === 'review' && (
              <button
                onClick={() => setStep('target')}
                className="px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100 rounded"
              >
                Back
              </button>
            )}
            <div className="flex items-center gap-2 ml-auto">
              <button onClick={() => onOpenChange(false)} className="px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100 rounded">Cancel</button>
              {step === 'target' ? (
                <button
                  onClick={generate}
                  disabled={loading || !asset.trim()}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 text-sm font-medium bg-indigo-600 text-white rounded hover:bg-indigo-700 disabled:opacity-50"
                >
                  {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <Sparkles className="w-4 h-4" />}
                  {loading ? 'Asking Claude…' : 'Generate'}
                </button>
              ) : (
                <button
                  onClick={createAll}
                  disabled={creating || accepted.size === 0}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 text-sm font-medium bg-indigo-600 text-white rounded hover:bg-indigo-700 disabled:opacity-50"
                >
                  {creating ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
                  {creating ? 'Creating…' : `Create ${accepted.size} monitor${accepted.size === 1 ? '' : 's'}`}
                </button>
              )}
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
