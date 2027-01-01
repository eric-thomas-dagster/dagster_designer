import { useEffect, useMemo, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import Editor from '@monaco-editor/react';
import {
  X, ShieldCheck, Loader2, Plus, Clock, Sparkles,
  Wand2, Code2, Layers, Play,
} from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { projectsApi, assetsApi, watchApi } from '@/services/api';
import { useProjectStore } from '@/hooks/useProject';
import { AddWatchedCheck } from './AddWatchedCheck';
import { cronToWords } from '@/lib/planSummary';
import { notify } from './Notifications';
import { useIsDarkMode } from '@/hooks/useIsDarkMode';

interface AddMonitorDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string;
  onSaved?: () => void;
  /** Pre-fill the target asset (e.g. opened from a specific asset's
   *  "New asset check" action) so the user doesn't have to re-pick it. */
  initialTargetAsset?: string;
}

type CheckKind =
  | 'freshness' | 'row_count' | 'null_ratio' | 'uniqueness'
  | 'accepted_values' | 'accepted_range' | 'not_null' | 'custom'
  // Broader enhanced-check kinds — free-form params via JSON at
  // config step. The wizard doesn't gatekeep, we just pass through.
  | 'distribution_drift' | 'regex_match' | 'schema_change'
  | 'referential_integrity' | 'duplicate_count' | 'stddev_check'
  | 'mean_shift' | 'quantile_check' | 'zero_count' | 'sum_check'
  | 'min_max_check' | 'anomaly_detection' | 'any';
type Implementation = 'enhanced_check' | 'dbt_test';

interface CheckKindDef {
  id: CheckKind;
  label: string;
  hint: string;
  icon: any;
  implementations: Implementation[];
  requires_column: boolean;
  group: 'core' | 'volume' | 'schema' | 'value' | 'anomaly' | 'custom';
  /** Default JSON params for the "advanced" branch. Empty for
   *  kinds that have first-class forms. */
  default_params?: Record<string, any>;
}

const CHECK_KINDS: CheckKindDef[] = [
  // Core presets — dedicated forms
  { id: 'freshness',            label: 'Freshness',            hint: 'Fail when the asset hasn\'t been updated for N seconds.',                     icon: Clock,       implementations: ['enhanced_check'],             requires_column: false,      group: 'core' },
  { id: 'row_count',            label: 'Row count',            hint: 'Volume drop / spike (min, max, Z-score anomaly).',                            icon: Layers,      implementations: ['enhanced_check'],             requires_column: false,         group: 'volume' },
  { id: 'null_ratio',           label: 'Null ratio',           hint: 'Fail when a column has more than X% nulls.',                                  icon: Sparkles,    implementations: ['enhanced_check'],             requires_column: true,      group: 'value' },
  { id: 'uniqueness',           label: 'Uniqueness',           hint: 'Every value in the column must be unique.',                                   icon: ShieldCheck, implementations: ['enhanced_check', 'dbt_test'], requires_column: true, group: 'value' },
  { id: 'not_null',             label: 'Not null',             hint: 'No null values in this column.',                                              icon: ShieldCheck, implementations: ['dbt_test', 'enhanced_check'], requires_column: true,               group: 'value' },
  { id: 'accepted_values',      label: 'Accepted values',      hint: 'Column value must be in a fixed set.',                                        icon: ShieldCheck, implementations: ['dbt_test', 'enhanced_check'], requires_column: true,        group: 'value' },
  { id: 'accepted_range',       label: 'Accepted range',       hint: 'Numeric column must fall in [min, max].',                                     icon: ShieldCheck, implementations: ['enhanced_check', 'dbt_test'], requires_column: true,   group: 'value' },
  // Advanced presets — JSON params
  { id: 'distribution_drift',   label: 'Distribution drift',   hint: 'KS test / PSI against a historical baseline.',                                icon: Sparkles,    implementations: ['enhanced_check'],             requires_column: true,      group: 'anomaly',  default_params: { column: '<col>', method: 'ks', p_threshold: 0.05, baseline_window: 30 } },
  { id: 'anomaly_detection',    label: 'Anomaly detection',    hint: 'Z-score / IQR against rolling history for any numeric metric.',                icon: Sparkles,    implementations: ['enhanced_check'],             requires_column: false,        group: 'anomaly',  default_params: { metric: 'row_count', method: 'zscore', threshold: 3.0, window: 30 } },
  { id: 'mean_shift',           label: 'Mean shift',           hint: 'Column mean drift vs historical baseline.',                                    icon: Sparkles,    implementations: ['enhanced_check'],             requires_column: true,            group: 'anomaly',  default_params: { column: '<col>', max_delta_pct: 20, baseline_window: 14 } },
  { id: 'stddev_check',         label: 'Stddev check',         hint: 'Column stddev inside an allowed band.',                                        icon: Sparkles,    implementations: ['enhanced_check'],             requires_column: true,            group: 'anomaly',  default_params: { column: '<col>', max_stddev: 10 } },
  { id: 'quantile_check',       label: 'Quantile check',       hint: 'P95 / P99 / any quantile against a threshold.',                                icon: Sparkles,    implementations: ['enhanced_check'],             requires_column: true,  group: 'anomaly',  default_params: { column: '<col>', quantile: 0.95, max_value: 1000 } },
  { id: 'regex_match',          label: 'Regex match',          hint: 'All values in a column match a regex pattern.',                                icon: Code2,       implementations: ['enhanced_check'],             requires_column: true,          group: 'value',    default_params: { column: '<col>', pattern: '^.+$' } },
  { id: 'schema_change',        label: 'Schema change',        hint: 'Fail if columns / types change vs a snapshot.',                                icon: ShieldCheck, implementations: ['enhanced_check'],             requires_column: false,         group: 'schema',   default_params: { fail_on: ['column_added', 'column_removed', 'type_changed'] } },
  { id: 'referential_integrity',label: 'Referential integrity',hint: 'Every value in col X must exist in ref(other).col Y.',                         icon: ShieldCheck, implementations: ['enhanced_check', 'dbt_test'], requires_column: true,  group: 'schema',   default_params: { column: '<col>', to_asset: '<other_asset>', to_column: '<col>' } },
  { id: 'duplicate_count',      label: 'Duplicate count',      hint: 'Count of duplicated key(s) below threshold.',                                  icon: ShieldCheck, implementations: ['enhanced_check'],             requires_column: true,           group: 'value',    default_params: { columns: ['<col>'], max_duplicates: 0 } },
  { id: 'zero_count',           label: 'Zero count',           hint: 'Fail if number of rows with 0 / null / missing key exceeds a threshold.',      icon: ShieldCheck, implementations: ['enhanced_check'],             requires_column: true,           group: 'volume',   default_params: { column: '<col>', max_zeros: 0 } },
  { id: 'sum_check',            label: 'Sum check',            hint: 'Column sum inside an allowed range.',                                          icon: ShieldCheck, implementations: ['enhanced_check'],             requires_column: true,        group: 'volume',   default_params: { column: '<col>', min_sum: 0 } },
  { id: 'min_max_check',        label: 'Min / max',            hint: 'Column min or max above / below a threshold.',                                 icon: ShieldCheck, implementations: ['enhanced_check'],             requires_column: true,         group: 'value',    default_params: { column: '<col>', min_of_min: null, max_of_max: null } },
  // Full escape hatches
  { id: 'custom',               label: 'Custom SQL / Python',  hint: 'Write your own logic — SQL for dbt tests, Python for enhanced checks.',        icon: Code2,       implementations: ['enhanced_check', 'dbt_test'], requires_column: false,         group: 'custom' },
  { id: 'any',                  label: 'Any kind (advanced)',  hint: 'Type any kind supported by your enhanced-check component. Params as JSON.',    icon: Wand2,       implementations: ['enhanced_check'],             requires_column: false,   group: 'custom',   default_params: {} },
];

const GROUP_ORDER: Array<{ id: CheckKindDef['group']; label: string }> = [
  { id: 'core',    label: 'Freshness & volume' },
  { id: 'volume',  label: 'Volume + counts' },
  { id: 'value',   label: 'Value integrity' },
  { id: 'schema',  label: 'Schema & referential' },
  { id: 'anomaly', label: 'Anomaly detection' },
  { id: 'custom',  label: 'Custom / escape hatches' },
];

const STARTER_CUSTOM_SQL = `-- Returns rows *when the check should fail*.
-- The asset is passed in as {{ ref('<asset>') }}.
select *
from {{ ref('<asset>') }}
where <predicate that should be false>
`;

const STARTER_CUSTOM_PYTHON = [
  '# The community EnhancedAssetCheck component invokes this with a DataFrame',
  '# named `df` and expects a boolean return: True == pass, False == fail.',
  '# Consult the component docs for the exact signature.',
  'return df["col"].notna().all()',
  '',
].join('\n');

export function AddMonitorDialog({ open, onOpenChange, projectId, onSaved, initialTargetAsset }: AddMonitorDialogProps) {
  const isDark = useIsDarkMode();
  // Step state — a very lightweight wizard. We show all sections at
  // once but scope validation to what's currently active.
  const [step, setStep] = useState<'kind' | 'target' | 'config' | 'schedule' | 'review'>('kind');
  const [generatingPreview, setGeneratingPreview] = useState(false);
  const [assets, setAssets] = useState<string[]>([]);
  const [dbtProjects, setDbtProjects] = useState<Array<{ relative_path: string; name: string }>>([]);
  const [dbtModels, setDbtModels] = useState<Array<{ unique_id: string; name: string; columns: string[] }>>([]);

  // Core config
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [checkKind, setCheckKind] = useState<CheckKind>('freshness');
  const [implementation, setImplementation] = useState<Implementation>('enhanced_check');
  const [severity, setSeverity] = useState<'error' | 'warn' | 'info'>('error');
  const [targetAsset, setTargetAsset] = useState<string>('');
  const [column, setColumn] = useState<string>('');
  const [dbtProjectPath, setDbtProjectPath] = useState<string>('');
  const [dbtModelUid, setDbtModelUid] = useState<string>('');

  // Kind-specific config
  const [maxAgeSeconds, setMaxAgeSeconds] = useState<string>('3600');
  const [minRowCount, setMinRowCount] = useState<string>('');
  const [maxRowCount, setMaxRowCount] = useState<string>('');
  const [rowZScore, setRowZScore] = useState<string>('');
  const [maxNullRatio, setMaxNullRatio] = useState<string>('0.05');
  const [acceptedValues, setAcceptedValues] = useState<string[]>([]);
  const [pendingValue, setPendingValue] = useState('');
  const [minValue, setMinValue] = useState<string>('');
  const [maxValue, setMaxValue] = useState<string>('');
  const [customSql, setCustomSql] = useState<string>(STARTER_CUSTOM_SQL);
  const [customPython, setCustomPython] = useState<string>(STARTER_CUSTOM_PYTHON);
  const [customLang, setCustomLang] = useState<'sql' | 'python'>('sql');
  // Advanced JSON params — used by any kind with `default_params`
  // that doesn't have a dedicated form. Also used by the "any" kind
  // where the user types the kind name themselves.
  const [advancedKindName, setAdvancedKindName] = useState<string>('');
  const [advancedParamsJson, setAdvancedParamsJson] = useState<string>('{}');

  // Schedule + routing
  const [scheduleMode, setScheduleMode] = useState<'none' | 'cron' | 'interval'>('none');
  const [scheduleCron, setScheduleCron] = useState<string>('0 * * * *');
  const [scheduleInterval, setScheduleInterval] = useState<string>('60');
  const [runOnMaterialize, setRunOnMaterialize] = useState<boolean>(true);

  const [saving, setSaving] = useState(false);

  // Tables from a watched database have their own, plainer form.
  const { data: watching } = useQuery({ queryKey: ['watch', projectId], queryFn: () => watchApi.databases(projectId), enabled: open, staleTime: 0 });
  const watchedTables = (watching?.databases ?? []).flatMap((d) => d.tables.map((t) => ({ key: t.key, label: `${d.connection}: ${[t.schema, t.name].filter(Boolean).join('.')}` })));
  const watchedIn = watching?.databases.find((d) => d.tables.some((t) => t.key === targetAsset));

  const kindDef = useMemo(() => CHECK_KINDS.find((k) => k.id === checkKind)!, [checkKind]);

  useEffect(() => {
    // If the current implementation isn't compatible with the picked
    // kind, snap to a compatible one.
    if (!kindDef.implementations.includes(implementation)) {
      setImplementation(kindDef.implementations[0]);
    }
  }, [checkKind, kindDef, implementation]);

  // Opened from a specific asset (e.g. "New asset check" on that asset's
  // detail page) -- pre-fill the target so the user doesn't re-pick it.
  useEffect(() => {
    if (open && initialTargetAsset) {
      setTargetAsset(initialTargetAsset);
    }
  }, [open, initialTargetAsset]);

  // Load all project assets on open (so target picker is populated).
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    // Assets come from the project graph — reuse listDbtProjects endpoint
    // to also give us the dbt options, and pull assets from window (we
    // don't have a dedicated /assets endpoint returning bare keys, so
    // parse from listDbtModels' target-asset-keys shape).
    Promise.all([
      projectsApi.listDbtProjects(projectId).catch(() => ({ projects: [] as any[] })),
      projectsApi.listMonitors(projectId).catch(() => ({ monitors: [] as any[], stats: {} })),
    ]).then(([dp, mon]) => {
      if (cancelled) return;
      setDbtProjects((dp as any).projects || []);
      const s = new Set<string>((useProjectStore.getState().currentProject?.graph?.nodes ?? []).filter((n) => (n.node_kind ?? n.data?.node_kind) === 'asset' && n.data?.asset_key).map((n) => String(n.data!.asset_key)));
      for (const m of ((mon as any).monitors || [])) for (const t of m.target_asset_keys) s.add(t);
      if (initialTargetAsset) s.add(initialTargetAsset);
      setAssets(Array.from(s).sort());
    });
    return () => { cancelled = true; };
  }, [open, projectId]);

  // When the user picks a dbt project (for dbt_test impl), fetch its models
  useEffect(() => {
    if (implementation !== 'dbt_test' || !dbtProjectPath) return;
    let cancelled = false;
    projectsApi.listDbtModels(projectId, dbtProjectPath).then((r) => {
      if (cancelled) return;
      setDbtModels(r.models.map((m) => ({ unique_id: m.unique_id, name: m.name, columns: Object.keys(m.columns ?? {}) })));
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [implementation, dbtProjectPath, projectId]);

  const selectedDbtModel = dbtModels.find((m) => m.unique_id === dbtModelUid);
  // Per-asset column lists, populated whenever an asset has been previewed
  // at least once -- same cache ComponentConfigModal's upstream-column
  // pickers already use (GET /assets/{id}/known-schemas). Lets enhanced
  // checks get a real column picker too, not just dbt tests (which already
  // had one, sourced from the dbt manifest instead).
  const [knownSchemas, setKnownSchemas] = useState<Record<string, { columns: string[]; dtypes: Record<string, string> }>>({});
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    assetsApi.knownSchemas(projectId).then((s) => {
      if (!cancelled) setKnownSchemas(s || {});
    }).catch(() => { /* cache empty is fine -- falls back to free text */ });
    return () => { cancelled = true; };
  }, [open, projectId]);

  const columnCandidates = implementation === 'dbt_test'
    ? (selectedDbtModel?.columns ?? [])
    : (knownSchemas[targetAsset]?.columns ?? []); // falls back to free text below when this asset has never been previewed

  const reset = () => {
    setStep('kind'); setName(''); setDescription(''); setCheckKind('freshness');
    setImplementation('enhanced_check'); setSeverity('error');
    setTargetAsset(''); setColumn(''); setDbtProjectPath(''); setDbtModelUid('');
    setMaxAgeSeconds('3600'); setMinRowCount(''); setMaxRowCount(''); setRowZScore('');
    setMaxNullRatio('0.05'); setAcceptedValues([]); setPendingValue('');
    setMinValue(''); setMaxValue('');
    setCustomSql(STARTER_CUSTOM_SQL); setCustomPython(STARTER_CUSTOM_PYTHON); setCustomLang('sql');
    setScheduleMode('none'); setScheduleCron('0 * * * *'); setScheduleInterval('60');
    setRunOnMaterialize(true);
  };

  // A name that fits, so nobody has to think one up. It can still be changed, or emptied.
  useEffect(() => {
    const on = implementation === 'dbt_test' ? selectedDbtModel?.name : targetAsset;
    if (step === 'review' && !name.trim() && on) setName(`${on}_${column}_${checkKind}`.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+/, ''));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  const submit = async () => {
    if (!name.trim()) { notify.error('Name is required.'); setStep('review'); return; }
    if (implementation === 'enhanced_check' && !targetAsset.trim()) { notify.error('Pick a target asset.'); setStep('target'); return; }
    if (implementation === 'dbt_test' && (!dbtProjectPath || !dbtModelUid)) { notify.error('Pick a dbt model.'); setStep('target'); return; }
    if (kindDef.requires_column && !column.trim() && implementation === 'enhanced_check') { notify.error('Pick a column.'); setStep('config'); return; }
    if (kindDef.requires_column && !column.trim() && implementation === 'dbt_test') { notify.error('Pick a column.'); setStep('config'); return; }
    // For advanced kinds (anything with default_params), send the
    // JSON blob rather than the flat form fields — that way the
    // wizard doesn't have to know every possible params schema.
    let paramsJson: Record<string, any> | null = null;
    let checkKindOverride: string | null = null;
    if (kindDef.default_params !== undefined) {
      try {
        paramsJson = advancedParamsJson.trim() ? JSON.parse(advancedParamsJson) : {};
      } catch (e) {
        notify.error('Params JSON is invalid — fix syntax and try again.');
        setStep('config');
        return;
      }
      if (checkKind === 'any') {
        if (!advancedKindName.trim()) {
          notify.error("Enter the kind name your enhanced-check component expects.");
          setStep('config');
          return;
        }
        checkKindOverride = advancedKindName.trim();
      }
    }
    setSaving(true);
    try {
      await projectsApi.addMonitor(projectId, {
        implementation,
        name: name.trim(),
        target_asset_key: implementation === 'dbt_test' ? (selectedDbtModel?.name ?? targetAsset) : targetAsset.trim(),
        check_kind: checkKind,
        params_json: paramsJson ?? undefined,
        check_kind_override: checkKindOverride ?? undefined,
        description: description.trim() || undefined,
        severity,
        max_age_seconds: checkKind === 'freshness' ? Number(maxAgeSeconds) : undefined,
        min_row_count: checkKind === 'row_count' && minRowCount ? Number(minRowCount) : undefined,
        max_row_count: checkKind === 'row_count' && maxRowCount ? Number(maxRowCount) : undefined,
        row_count_z_score: checkKind === 'row_count' && rowZScore ? Number(rowZScore) : undefined,
        column: kindDef.requires_column ? column.trim() : undefined,
        max_null_ratio: checkKind === 'null_ratio' ? Number(maxNullRatio) : undefined,
        accepted_values: checkKind === 'accepted_values' ? acceptedValues : undefined,
        min_value: checkKind === 'accepted_range' && minValue ? Number(minValue) : undefined,
        max_value: checkKind === 'accepted_range' && maxValue ? Number(maxValue) : undefined,
        custom_sql: checkKind === 'custom' && customLang === 'sql' ? customSql : undefined,
        custom_python: checkKind === 'custom' && customLang === 'python' ? customPython : undefined,
        schedule_cron: scheduleMode === 'cron' ? scheduleCron : undefined,
        schedule_interval_minutes: scheduleMode === 'interval' ? Number(scheduleInterval) : undefined,
        run_on_materialization: runOnMaterialize,
        dbt_relative_path: implementation === 'dbt_test' ? dbtProjectPath : undefined,
        dbt_model_unique_id: implementation === 'dbt_test' ? dbtModelUid : undefined,
      });
      // Writing the monitor's defs.yaml (or dbt test) doesn't update the
      // project's stored graph by itself -- same reason every other
      // "write a new component" dialog in the app (CreatePythonAssetDialog,
      // ComponentConfigModal, etc.) calls this right after a successful
      // save. Without it the Monitors page's own Refresh just re-reads
      // the same stale graph and looks like nothing happened.
      try { await projectsApi.regenerateAssets(projectId); } catch { /* best-effort -- the monitor itself was created fine */ }

      // A bad check config (invalid params_json shape, a dbt test the
      // generic macro rejects) can break the whole project's load.
      // Validate and undo via the existing monitor-delete endpoint.
      const { validateProjectOrRollback } = await import('@/lib/validateProjectOrRollback');
      const result = await validateProjectOrRollback(projectId, async () => {
        if (implementation === 'enhanced_check') {
          // monitor_id for an enhanced check is just the `name` we set.
          await projectsApi.deleteMonitor(projectId, { kind: 'enhanced_check', monitor_id: name.trim() });
        } else {
          // dbt test unique_ids include a dbt-generated hash we can't
          // construct client-side -- resolve it by re-listing monitors
          // (validate() above already triggered the reparse that makes
          // this one show up) and matching the one we just created.
          const { monitors } = await projectsApi.listMonitors(projectId);
          const match = monitors.find((m) => m.kind === 'dbt_test' && m.label?.includes(name.trim()));
          if (match) {
            await projectsApi.deleteMonitor(projectId, {
              kind: 'dbt_test',
              monitor_id: match.id,
              dbt_relative_path: dbtProjectPath,
            });
          }
        }
      });
      if (!result.ok) {
        notify.problem(`This monitor would have broken the project, so it was undone:\n${result.error}`, { title: 'Change undone' });
        setSaving(false);
        return;
      }

      notify.success(`Created monitor "${name}"`);
      onSaved?.();
      onOpenChange(false);
      reset();
    } catch (e: any) {
      const detail = e?.response?.data?.detail;
      if (e?.response?.status === 404) notify.error('Endpoint not found — restart the backend so the new /monitors endpoint loads.');
      else notify.error(detail || e?.message || 'Failed to create monitor.');
    } finally { setSaving(false); }
  };

  return (
    <Dialog.Root open={open} onOpenChange={(o) => { onOpenChange(o); if (!o) reset(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/40 z-40" />
        <Dialog.Content className="fixed left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 bg-white rounded-xl shadow-2xl w-[860px] max-w-[96vw] max-h-[92vh] flex flex-col overflow-hidden z-50">
          <div className="px-5 py-4 border-b border-gray-200 flex items-center justify-between bg-gradient-to-b from-white to-gray-50/50">
            <div>
              <Dialog.Title className="text-base font-semibold text-gray-900 flex items-center gap-2">
                <div className="w-8 h-8 rounded-lg bg-indigo-50 flex items-center justify-center">
                  <ShieldCheck className="w-4 h-4 text-indigo-600" />
                </div>
                New monitor
              </Dialog.Title>
              <p className="text-xs text-gray-500 mt-0.5 ml-10">A check on your data, and when it runs.</p>
            </div>
            <Dialog.Close className="p-1.5 hover:bg-gray-100 rounded text-gray-400 hover:text-gray-700">
              <X className="w-4 h-4" />
            </Dialog.Close>
          </div>

          {watchedIn && (
            <div className="flex-1 space-y-4 overflow-y-auto p-5">
              <label className="block text-sm">
                <span className="mb-1 block font-medium text-gray-900">Table</span>
                <select value={targetAsset} onChange={(e) => setTargetAsset(e.target.value)} className="w-full rounded-md border border-gray-300 bg-white px-2 py-1.5">
                  {watchedTables.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
                </select>
              </label>
              <AddWatchedCheck
                key={targetAsset} projectId={projectId} database={watchedIn} asset={targetAsset}
                onCancel={() => { if (initialTargetAsset) { onOpenChange(false); reset(); } else setTargetAsset(''); }}
                onSaved={() => { onSaved?.(); onOpenChange(false); reset(); }}
              />
            </div>
          )}
          {/* Steps */}
          <div className={watchedIn ? 'hidden' : 'contents'}>
          <div className="border-b border-gray-100 flex items-center px-5 gap-1 text-xs">
            {(['kind', 'target', 'config', 'schedule', 'review'] as const).map((s, i) => (
              <button
                key={s}
                onClick={() => setStep(s)}
                className={`px-3 py-2.5 border-b-2 -mb-px capitalize ${
                  step === s
                    ? 'text-blue-600 border-blue-600 font-medium'
                    : 'text-gray-600 border-transparent hover:text-gray-900'
                }`}
              >
                <span className="text-gray-400 mr-1">{i + 1}.</span>
                {s === 'kind' ? 'What' : s === 'target' ? 'Where' : s === 'config' ? 'How' : s === 'schedule' ? 'When' : 'Review'}
              </button>
            ))}
          </div>

          <div className="p-5 overflow-y-auto flex-1 space-y-5">
            {step === 'kind' && (
              <div className="space-y-4">
                {watchedTables.length > 0 && (
                  <label className="flex flex-wrap items-center gap-2 rounded-md border border-blue-200 bg-blue-50 px-3 py-2.5 text-sm text-gray-900">
                    For a table in a database you watch, pick it here:
                    <select aria-label="Watched table" value="" onChange={(e) => setTargetAsset(e.target.value)} className="min-w-0 flex-1 rounded-md border border-gray-300 bg-white px-2 py-1.5">
                      <option value="">Pick a table</option>
                      {watchedTables.map((t) => <option key={t.key} value={t.key}>{t.label}</option>)}
                    </select>
                  </label>
                )}
                <h3 className="text-sm font-semibold text-gray-900">What are we checking for?</h3>
                <p className="text-[11px] text-gray-500 -mt-2">
                  Enhanced Asset Checks support many more kinds than we can fit on one screen — the picker below is a
                  curated jumping-off point. Use <span className="font-mono">Any kind (advanced)</span> at the bottom to
                  configure any kind name + params your component supports.
                </p>
                {GROUP_ORDER.map((g) => {
                  const kinds = CHECK_KINDS.filter((k) => k.group === g.id);
                  if (kinds.length === 0) return null;
                  return (
                    <div key={g.id}>
                      <div className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 font-medium">{g.label}</div>
                      <div className="grid grid-cols-3 gap-2">
                        {kinds.map((k) => (
                          <button
                            key={k.id}
                            type="button"
                            onClick={() => {
                              setCheckKind(k.id);
                              if (k.default_params) {
                                setAdvancedParamsJson(JSON.stringify(k.default_params, null, 2));
                              }
                              if (k.id === 'any') {
                                setAdvancedKindName('');
                                setAdvancedParamsJson('{}');
                              }
                            }}
                            className={`text-left p-2.5 border rounded transition ${
                              checkKind === k.id
                                ? 'border-primary bg-primary/5 ring-1 ring-primary/20'
                                : 'border-gray-200 bg-white hover:border-gray-300'
                            }`}
                          >
                            <div className={`text-xs font-semibold flex items-center gap-1 ${checkKind === k.id ? 'text-primary' : 'text-gray-900'}`}>
                              <k.icon className="w-3.5 h-3.5" />
                              {k.label}
                            </div>
                            <div className="text-[10px] text-gray-500 mt-0.5 leading-snug">{k.hint}</div>
                          </button>
                        ))}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {step === 'target' && (
              <div className="space-y-4">
                <h3 className="text-sm font-semibold text-gray-900">Where does it run?</h3>

                {implementation === 'enhanced_check' && (
                  <div>
                    <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Target asset key</label>
                    <select
                      value={targetAsset}
                      onChange={(e) => setTargetAsset(e.target.value)}
                      className="w-full h-9 px-3 py-2 text-sm font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500"
                    >
                      <option value="">Select an asset…</option>
                      {assets.map((a) => <option key={a} value={a}>{a}</option>)}
                    </select>
                    {/* Enhanced asset checks are already the default,
                        universal way to create a monitor -- works on any
                        asset, no dbt project required. Making someone
                        choose "which implementation" up front when most
                        check kinds only ever support this one anyway was
                        pure friction. dbt test stays available (several
                        check kinds support both), just de-emphasized as a
                        secondary option instead of an equal-weight choice. */}
                    {kindDef.implementations.includes('dbt_test') && (
                      <button
                        type="button"
                        onClick={() => setImplementation('dbt_test')}
                        className="text-[10px] text-blue-600 hover:text-blue-800 mt-1.5 flex items-center gap-1"
                      >
                        <Wand2 className="w-3 h-3" /> Use a dbt generic test instead (writes to schema.yml)
                      </button>
                    )}
                  </div>
                )}

                {implementation === 'dbt_test' && (
                  <button
                    type="button"
                    onClick={() => setImplementation('enhanced_check')}
                    className="text-[10px] text-gray-500 hover:text-gray-700 flex items-center gap-1"
                  >
                    <Sparkles className="w-3 h-3" /> Use an enhanced asset check instead (works on any asset)
                  </button>
                )}

                {implementation === 'dbt_test' && (
                  <>
                    <div>
                      <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">dbt project</label>
                      <select
                        value={dbtProjectPath}
                        onChange={(e) => setDbtProjectPath(e.target.value)}
                        className="w-full h-9 px-3 py-2 text-sm border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
                      >
                        <option value="">— pick a dbt project —</option>
                        {dbtProjects.map((p) => <option key={p.relative_path} value={p.relative_path}>{p.name} ({p.relative_path})</option>)}
                      </select>
                    </div>
                    {dbtProjectPath && (
                      <div>
                        <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">dbt model</label>
                        <select
                          value={dbtModelUid}
                          onChange={(e) => setDbtModelUid(e.target.value)}
                          className="w-full h-9 px-3 py-2 text-sm font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
                        >
                          <option value="">— pick a model —</option>
                          {dbtModels.map((m) => <option key={m.unique_id} value={m.unique_id}>{m.name}</option>)}
                        </select>
                      </div>
                    )}
                  </>
                )}
              </div>
            )}

            {step === 'config' && (
              <div className="space-y-4">
                <h3 className="text-sm font-semibold text-gray-900">How does it fail?</h3>

                {/* Persistent target reminder — makes the "what table
                    am I configuring against" question un-ambiguous. */}
                <div className="p-2.5 bg-blue-50 border border-blue-200 rounded flex items-center gap-2 text-xs">
                  <Layers className="w-4 h-4 text-blue-700 flex-shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="text-gray-600 text-[10px] uppercase tracking-wider">Targeting</div>
                    {implementation === 'dbt_test' ? (
                      selectedDbtModel ? (
                        <div className="font-mono text-gray-900 truncate">
                          <span className="text-gray-500">{dbtProjects.find(p => p.relative_path === dbtProjectPath)?.name ?? dbtProjectPath}.</span>
                          {selectedDbtModel.name}
                          <span className="text-[10px] text-gray-500 ml-1">({selectedDbtModel.columns.length} columns)</span>
                        </div>
                      ) : (
                        <div className="text-rose-700 font-medium">
                          No dbt model picked — go back to the previous step to select one.
                        </div>
                      )
                    ) : (
                      targetAsset ? (
                        <div className="font-mono text-gray-900 truncate">{targetAsset}</div>
                      ) : (
                        <div className="text-rose-700 font-medium">
                          No asset picked — go back to the previous step to select one.
                        </div>
                      )
                    )}
                  </div>
                  <button
                    onClick={() => setStep('target')}
                    className="text-[11px] text-blue-700 hover:text-blue-900 underline decoration-dotted flex-shrink-0"
                  >
                    change
                  </button>
                </div>

                {/* Advanced JSON params — for kinds without a dedicated
                    form (or the "any" kind with a free-text kind name).
                    The community EnhancedAssetCheckComponent owns the
                    schema; we're just a text editor with sensible defaults. */}
                {kindDef.default_params !== undefined && (
                  <div className="space-y-3">
                    {checkKind === 'any' && (
                      <div>
                        <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Kind name</label>
                        <input value={advancedKindName} onChange={(e) => setAdvancedKindName(e.target.value)}
                          placeholder="e.g. distribution_drift"
                          className="w-full h-9 px-3 py-2 text-sm font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" />
                        <p className="text-[10px] text-gray-500 mt-0.5">Exact kind name your enhanced-check component expects.</p>
                      </div>
                    )}
                    <div>
                      <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">
                        Params (JSON)
                      </label>
                      <div className="border border-gray-200 rounded overflow-hidden">
                        <Editor
                          height="220px"
                          defaultLanguage="json"
                          value={advancedParamsJson}
                          onChange={(v) => setAdvancedParamsJson(v ?? '')}
                          theme={isDark ? 'vs-dark' : 'vs-light'}
                          options={{ minimap: { enabled: false }, fontSize: 12, scrollBeyondLastLine: false, wordWrap: 'on' }}
                        />
                      </div>
                      <p className="text-[10px] text-gray-500 mt-0.5">
                        Written verbatim to <code className="bg-gray-100 px-1 rounded">attributes.params</code> in the yaml.
                        Placeholder values (<code>&lt;col&gt;</code>) are for guidance — replace them.
                      </p>
                    </div>
                  </div>
                )}

                {kindDef.default_params === undefined && kindDef.requires_column && (
                  <div>
                    <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Column</label>
                    {columnCandidates.length > 0 ? (
                      <select value={column} onChange={(e) => setColumn(e.target.value)}
                        className="w-full h-9 px-3 py-2 text-sm font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white">
                        <option value="">— pick a column —</option>
                        {columnCandidates.map((c) => <option key={c} value={c}>{c}</option>)}
                      </select>
                    ) : (
                      <div className="space-y-1">
                        <input value={column} onChange={(e) => setColumn(e.target.value)} placeholder="column_name"
                          className="w-full h-9 px-3 py-2 text-sm font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" />
                        {/* Only offered for enhanced checks against a real,
                            already-picked asset -- dbt_test's own column
                            list comes from the manifest instead, and there's
                            nothing to preview before a target is chosen. A
                            real preview run (same one the Ingestions/asset
                            detail pages use) records the observed schema
                            into known-schemas, which is exactly what
                            unlocks the dropdown above on the next render. */}
                        {implementation === 'enhanced_check' && targetAsset && (
                          <button
                            type="button"
                            disabled={generatingPreview}
                            onClick={async () => {
                              setGeneratingPreview(true);
                              try {
                                await assetsApi.previewData(projectId, targetAsset);
                                const s = await assetsApi.knownSchemas(projectId);
                                setKnownSchemas(s || {});
                                if (!s?.[targetAsset]?.columns?.length) {
                                  notify.error('Preview ran but returned no columns -- the asset may not produce tabular data.');
                                }
                              } catch (e: any) {
                                notify.error(`Preview failed: ${e?.response?.data?.detail ?? e?.message ?? e}`);
                              } finally {
                                setGeneratingPreview(false);
                              }
                            }}
                            className="text-[10px] text-blue-600 hover:text-blue-800 flex items-center gap-1 disabled:opacity-50"
                          >
                            {generatingPreview ? <Loader2 className="w-3 h-3 animate-spin" /> : <Play className="w-3 h-3" />}
                            {generatingPreview ? 'Generating preview…' : 'Generate preview to pick a column'}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {checkKind === 'freshness' && (
                  <div>
                    <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Max age (seconds)</label>
                    <input value={maxAgeSeconds} onChange={(e) => setMaxAgeSeconds(e.target.value)} placeholder="3600"
                      className="w-full h-9 px-3 py-2 text-sm font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" />
                    <p className="text-[10px] text-gray-500 mt-0.5">Doesn’t pass when the last run was longer ago than this. 3600 is an hour, 86400 is a day.</p>
                  </div>
                )}

                {checkKind === 'row_count' && (
                  <div className="grid grid-cols-3 gap-3">
                    <div>
                      <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Min rows</label>
                      <input value={minRowCount} onChange={(e) => setMinRowCount(e.target.value)} placeholder="—"
                        className="w-full h-9 px-3 py-2 text-sm font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" />
                    </div>
                    <div>
                      <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Max rows</label>
                      <input value={maxRowCount} onChange={(e) => setMaxRowCount(e.target.value)} placeholder="—"
                        className="w-full h-9 px-3 py-2 text-sm font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" />
                    </div>
                    <div>
                      <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block" title="Anomaly detection: fail when the row count is N standard deviations from a rolling mean.">Z-score alert</label>
                      <input value={rowZScore} onChange={(e) => setRowZScore(e.target.value)} placeholder="3.0"
                        className="w-full h-9 px-3 py-2 text-sm font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" />
                    </div>
                    <p className="col-span-3 text-[10px] text-gray-500">Any subset works. Z-score is anomaly detection against recent runs.</p>
                  </div>
                )}

                {checkKind === 'null_ratio' && (
                  <div>
                    <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Max null ratio (0..1)</label>
                    <input value={maxNullRatio} onChange={(e) => setMaxNullRatio(e.target.value)} placeholder="0.05"
                      className="w-full h-9 px-3 py-2 text-sm font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" />
                    <p className="text-[10px] text-gray-500 mt-0.5">0.05 = fail when more than 5% of rows have null in this column.</p>
                  </div>
                )}

                {checkKind === 'accepted_values' && (
                  <div>
                    <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Accepted values</label>
                    <div className="flex items-center gap-1 mb-2">
                      <input value={pendingValue} onChange={(e) => setPendingValue(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter' && pendingValue.trim()) { e.preventDefault(); setAcceptedValues([...acceptedValues, pendingValue.trim()]); setPendingValue(''); } }}
                        placeholder="value (Enter to add)"
                        className="flex-1 px-2 py-1 text-sm font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" />
                      <button type="button" onClick={() => { if (pendingValue.trim()) { setAcceptedValues([...acceptedValues, pendingValue.trim()]); setPendingValue(''); } }}
                        className="px-3 py-1 text-xs bg-primary text-primary-foreground rounded">Add</button>
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {acceptedValues.map((v, i) => (
                        <span key={i} className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[11px] rounded bg-emerald-50 border border-emerald-200 text-emerald-700 font-mono">
                          {v}
                          <button type="button" onClick={() => setAcceptedValues(acceptedValues.filter((_, j) => j !== i))} className="hover:text-rose-600">×</button>
                        </span>
                      ))}
                    </div>
                  </div>
                )}

                {checkKind === 'accepted_range' && (
                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Min value</label>
                      <input value={minValue} onChange={(e) => setMinValue(e.target.value)} placeholder="0"
                        className="w-full h-9 px-3 py-2 text-sm font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" />
                    </div>
                    <div>
                      <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Max value</label>
                      <input value={maxValue} onChange={(e) => setMaxValue(e.target.value)} placeholder="—"
                        className="w-full h-9 px-3 py-2 text-sm font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" />
                    </div>
                  </div>
                )}

                {checkKind === 'custom' && (
                  <>
                    {implementation === 'enhanced_check' && (
                      <div className="flex items-center gap-0.5 bg-gray-100 rounded p-0.5 w-fit">
                        {(['sql', 'python'] as const).map((l) => (
                          <button key={l} type="button" onClick={() => setCustomLang(l)}
                            className={`px-2.5 py-1 text-xs rounded ${customLang === l ? 'bg-white shadow-sm font-medium text-gray-900' : 'text-gray-600'}`}>
                            {l.toUpperCase()}
                          </button>
                        ))}
                      </div>
                    )}
                    <div className="border border-gray-200 rounded overflow-hidden">
                      <Editor
                        height="220px"
                        defaultLanguage={customLang === 'python' && implementation === 'enhanced_check' ? 'python' : 'sql'}
                        language={customLang === 'python' && implementation === 'enhanced_check' ? 'python' : 'sql'}
                        value={customLang === 'python' && implementation === 'enhanced_check' ? customPython : customSql}
                        onChange={(v) => {
                          if (customLang === 'python' && implementation === 'enhanced_check') setCustomPython(v ?? '');
                          else setCustomSql(v ?? '');
                        }}
                        theme={isDark ? 'vs-dark' : 'vs-light'}
                        options={{ minimap: { enabled: false }, fontSize: 12, scrollBeyondLastLine: false, wordWrap: 'on' }}
                      />
                    </div>
                    <p className="text-[10px] text-gray-500">
                      {implementation === 'dbt_test'
                        ? 'Written as a singular dbt test — returns rows when the test fails.'
                        : 'Passed through to the enhanced-check component. Adjust the yaml after save if your component expects a different signature.'}
                    </p>
                  </>
                )}
              </div>
            )}

            {step === 'schedule' && (
              <div className="space-y-4">
                <h3 className="text-sm font-semibold text-gray-900">When does it run?</h3>
                <div className="space-y-2">
                  <label className="flex items-start gap-2 cursor-pointer">
                    <input type="checkbox" checked={runOnMaterialize} onChange={(e) => setRunOnMaterialize(e.target.checked)} className="mt-0.5 w-4 h-4" />
                    <div>
                      <div className="text-sm text-gray-900 font-medium">Every time the table or file is made</div>
                      <div className="text-[11px] text-gray-500">Right after it runs, on the new data. Best for most checks.</div>
                    </div>
                  </label>
                </div>
                <div>
                  <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Also on a schedule</label>
                  <div className="flex items-center gap-0.5 bg-gray-100 rounded p-0.5 w-fit mb-2">
                    {(['none', 'cron', 'interval'] as const).map((m) => (
                      <button key={m} type="button" onClick={() => setScheduleMode(m)}
                        className={`px-2.5 py-1 text-xs rounded ${scheduleMode === m ? 'bg-white shadow-sm font-medium text-gray-900' : 'text-gray-600'}`}>
                        {m === 'none' ? 'No extra schedule' : m === 'cron' ? 'Cron' : 'Every N minutes'}
                      </button>
                    ))}
                  </div>
                  {scheduleMode === 'cron' && (
                    <input value={scheduleCron} onChange={(e) => setScheduleCron(e.target.value)} placeholder="0 * * * *"
                      className="w-full h-9 px-3 py-2 text-sm font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" />
                  )}
                  {scheduleMode === 'interval' && (
                    <input value={scheduleInterval} onChange={(e) => setScheduleInterval(e.target.value)} placeholder="60"
                      className="w-full h-9 px-3 py-2 text-sm font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" />
                  )}
                </div>

              </div>
            )}

            {step === 'review' && (
              <div className="space-y-4">
                <h3 className="text-sm font-semibold text-gray-900">Review + save</h3>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Name</label>
                    <input value={name} onChange={(e) => setName(e.target.value)} aria-label="Name" placeholder="check_customers_freshness"
                      className="w-full h-9 px-3 py-2 text-sm font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" />
                  </div>
                  <div>
                    <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Severity</label>
                    <select value={severity} onChange={(e) => setSeverity(e.target.value as any)}
                      className="w-full h-9 px-3 py-2 text-sm border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white">
                      <option value="error">Error</option>
                      <option value="warn">Warn</option>
                      <option value="info">Info</option>
                    </select>
                  </div>
                  <div className="col-span-2">
                    <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Description (optional)</label>
                    <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What this monitor protects against"
                      className="w-full h-9 px-3 py-2 text-sm border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" />
                  </div>
                </div>
                <div className="p-3 bg-gray-50 border border-gray-200 rounded text-xs space-y-1">
                  <div className="flex items-baseline gap-2"><span className="text-gray-500 w-32">Check</span> <span className="font-mono">{kindDef.label}</span></div>
                  <div className="flex items-baseline gap-2"><span className="text-gray-500 w-32">Implementation</span> <span className="font-mono">{implementation}</span></div>
                  <div className="flex items-baseline gap-2"><span className="text-gray-500 w-32">Target</span> <span className="font-mono">{implementation === 'dbt_test' ? (selectedDbtModel?.name ?? '?') : targetAsset || '?'}</span></div>
                  {kindDef.requires_column && <div className="flex items-baseline gap-2"><span className="text-gray-500 w-32">Column</span> <span className="font-mono">{column || '?'}</span></div>}
                  <div className="flex items-baseline gap-2"><span className="text-gray-500 w-32">Schedule</span> <span className="font-mono">
                    {runOnMaterialize && 'every time it is made'}{runOnMaterialize && scheduleMode !== 'none' && ' + '}
                    {scheduleMode === 'cron' && (cronToWords(scheduleCron) ?? `cron ${scheduleCron}`).toLowerCase()}
                    {scheduleMode === 'interval' && `every ${scheduleInterval} minutes`}
                    {!runOnMaterialize && scheduleMode === 'none' && 'manual only'}
                  </span></div>
                </div>
                <p className="text-[10px] text-gray-500 italic">
                  {implementation === 'dbt_test'
                    ? 'Will be written to your dbt project\'s schema.yml (custom SQL → tests/*.sql).'
                    : 'Will be written to src/<project>/defs/monitors/<name>/defs.yaml — re-run Dagster to pick it up.'}
                </p>
              </div>
            )}
          </div>

          <div className="px-5 py-3 border-t border-gray-200 flex items-center justify-between gap-2">
            <button
              onClick={() => {
                const seq = ['kind', 'target', 'config', 'schedule', 'review'] as const;
                const i = seq.indexOf(step);
                if (i > 0) setStep(seq[i - 1]);
              }}
              disabled={step === 'kind'}
              className="px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100 rounded disabled:opacity-40"
            >
              Back
            </button>
            <div className="flex items-center gap-2">
              <button onClick={() => onOpenChange(false)} className="px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100 rounded">Cancel</button>
              {step !== 'review' ? (
                <button
                  onClick={() => {
                    const seq = ['kind', 'target', 'config', 'schedule', 'review'] as const;
                    const i = seq.indexOf(step);
                    if (i < seq.length - 1) setStep(seq[i + 1]);
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded"
                >
                  Next
                </button>
              ) : (
                <button
                  onClick={submit}
                  disabled={saving}
                  className="inline-flex items-center gap-1.5 px-4 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded disabled:opacity-50"
                >
                  {saving ? <Loader2 className="w-4 h-4 animate-spin" /> : <Plus className="w-4 h-4" />}
                  {saving ? 'Saving…' : 'Create monitor'}
                </button>
              )}
            </div>
          </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
