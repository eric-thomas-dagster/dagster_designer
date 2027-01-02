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
import { AssetPick } from './AssetPick';
import { OwnTime } from './AddCheck';
import { whenOf } from '@/lib/quickSchedule';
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

/** Opens the form for a late-data rule, for the table or file in `detail` if there is one. */
const NEW_LATE_RULE = 'designer:new-late-rule';

/** The ones the library has no step for, so they can't go to Dagster+. */
const NOT_LIVE = new Set<CheckKind>(['distribution_drift', 'schema_change', 'referential_integrity', 'any']);

const CHECK_KINDS: CheckKindDef[] = [
  // Core presets — dedicated forms
  { id: 'freshness',            label: 'How recent it is', hint: 'Fails when it hasn\'t been updated for a while.',                     icon: Clock,       implementations: ['enhanced_check'],             requires_column: false,      group: 'core' },
  { id: 'row_count',            label: 'Number of rows', hint: 'Too few, too many, or unusual.',                            icon: Layers,      implementations: ['enhanced_check'],             requires_column: false,         group: 'volume' },
  { id: 'null_ratio',           label: 'Share of blanks', hint: 'Fails when too much of a column is empty.',                                  icon: Sparkles,    implementations: ['enhanced_check'],             requires_column: true,      group: 'value' },
  { id: 'uniqueness',           label: 'No duplicates', hint: 'Every value in the column appears once.',                                   icon: ShieldCheck, implementations: ['enhanced_check', 'dbt_test'], requires_column: true, group: 'value' },
  { id: 'not_null',             label: 'No blanks', hint: 'Every row has a value in this column.',                                              icon: ShieldCheck, implementations: ['dbt_test', 'enhanced_check'], requires_column: true,               group: 'value' },
  { id: 'accepted_values',      label: 'Only these values', hint: 'The column holds nothing outside a fixed list.',                                        icon: ShieldCheck, implementations: ['dbt_test', 'enhanced_check'], requires_column: true,        group: 'value' },
  { id: 'accepted_range',       label: 'Between two numbers', hint: 'Every value is within a lowest and a highest.',                                     icon: ShieldCheck, implementations: ['enhanced_check', 'dbt_test'], requires_column: true,   group: 'value' },
  // Advanced presets — JSON params
  { id: 'distribution_drift',   label: 'Values spread differently', hint: 'Compares how the values are spread with earlier runs.',                                icon: Sparkles,    implementations: ['enhanced_check'],             requires_column: true,      group: 'anomaly',  default_params: { column: '<col>', method: 'ks', p_threshold: 0.05, baseline_window: 30 } },
  { id: 'mean_shift',           label: 'Average changed', hint: 'The average moved too far from earlier runs.',                                    icon: Sparkles,    implementations: ['enhanced_check'],             requires_column: true,            group: 'anomaly',  default_params: { column: '<col>', max_delta_pct: 20, baseline_window: 14 } },
  { id: 'stddev_check',         label: 'How much values vary', hint: 'Fails when values are too far apart.',                                        icon: Sparkles,    implementations: ['enhanced_check'],             requires_column: true,            group: 'anomaly',  default_params: { column: '<col>', max_stddev: 10 } },
  { id: 'quantile_check',       label: 'Highest few values', hint: 'The top 5% (or another part) stays under a limit.',                                icon: Sparkles,    implementations: ['enhanced_check'],             requires_column: true,  group: 'anomaly',  default_params: { column: '<col>', quantile: 0.95, max_value: 1000 } },
  { id: 'regex_match',          label: 'Follows a pattern', hint: 'Every value looks like the pattern says, such as an email address.',                                icon: Code2,       implementations: ['enhanced_check'],             requires_column: true,          group: 'value',    default_params: { column: '<col>', pattern: '^.+$' } },
  { id: 'schema_change',        label: 'Columns changed', hint: 'Fails when a column is added, gone or of another type.',                                icon: ShieldCheck, implementations: ['enhanced_check'],             requires_column: false,         group: 'schema',   default_params: { fail_on: ['column_added', 'column_removed', 'type_changed'] } },
  { id: 'referential_integrity',label: 'Exists in another table', hint: 'Every value is also in a column of another table.',                         icon: ShieldCheck, implementations: ['enhanced_check', 'dbt_test'], requires_column: true,  group: 'schema',   default_params: { column: '<col>', to_asset: '<other_asset>', to_column: '<col>' } },
  { id: 'duplicate_count',      label: 'Few duplicates', hint: 'No more repeated values than you allow.',                                  icon: ShieldCheck, implementations: ['enhanced_check'],             requires_column: true,           group: 'value',    default_params: { columns: ['<col>'], max_duplicates: 0 } },
  { id: 'zero_count',           label: 'Not too many zeros', hint: 'Counts the rows with a zero or nothing.',      icon: ShieldCheck, implementations: ['enhanced_check'],             requires_column: true,           group: 'volume',   default_params: { column: '<col>', max_zeros: 0 } },
  { id: 'sum_check',            label: 'Total of a column', hint: 'The total is within a lowest and a highest.',                                          icon: ShieldCheck, implementations: ['enhanced_check'],             requires_column: true,        group: 'volume',   default_params: { column: '<col>', min_sum: 0 } },
  { id: 'min_max_check',        label: 'Lowest and highest', hint: 'The smallest and largest value stay within limits.',                                 icon: ShieldCheck, implementations: ['enhanced_check'],             requires_column: true,         group: 'value',    default_params: { column: '<col>', min_of_min: null, max_of_max: null } },
  // Full escape hatches
  { id: 'custom',               label: 'Your own check', hint: 'Write it yourself, in SQL or Python.',        icon: Code2,       implementations: ['enhanced_check', 'dbt_test'], requires_column: false,         group: 'custom' },
  { id: 'any',                  label: 'Another kind (advanced)', hint: 'Type the name of a kind and its settings as JSON.',    icon: Wand2,       implementations: ['enhanced_check'],             requires_column: false,   group: 'custom',   default_params: {} },
];

/** What else a kind asks for, besides its column: its name in the settings, what it is called here, and a start. */
type Ask = { key: string; label: string; start?: string; text?: boolean; asset?: boolean; need?: boolean };
const ASKS: Partial<Record<CheckKind, Ask[]>> = {
  sum_check: [{ key: 'min_sum', label: 'Lowest total' }, { key: 'max_sum', label: 'Highest total' }],
  min_max_check: [{ key: 'min_of_min', label: 'Smallest value allowed' }, { key: 'max_of_max', label: 'Largest value allowed' }],
  stddev_check: [{ key: 'min_stddev', label: 'Lowest standard deviation' }, { key: 'max_stddev', label: 'Highest standard deviation' }],
  mean_shift: [{ key: 'max_delta_pct', label: 'Most it may move, in %', start: '20', need: true }, { key: 'baseline_window', label: 'Compared with this many earlier runs', start: '14' }],
  duplicate_count: [{ key: 'max_duplicates', label: 'Most duplicates allowed', start: '0', need: true }],
  zero_count: [{ key: 'max_zeros', label: 'Most zeros allowed', start: '0', need: true }],
  regex_match: [{ key: 'pattern', label: 'Pattern (regular expression)', text: true, need: true }],
  quantile_check: [{ key: 'quantile', label: 'Which part, from 0 to 1', start: '0.95', need: true }, { key: 'max_value', label: 'Highest value allowed', need: true }],
  referential_integrity: [{ key: 'to_asset', label: 'The other table', asset: true, need: true }, { key: 'to_column', label: 'Its column', text: true, need: true }],
  distribution_drift: [{ key: 'baseline_window', label: 'Compared with this many earlier runs', start: '30' }],
  schema_change: [],
};
const AGES = { minutes: 60, hours: 3600, days: 86400 };

const GROUP_ORDER: Array<{ id: CheckKindDef['group']; label: string }> = [
  { id: 'core',    label: 'How recent' },
  { id: 'volume',  label: 'Rows and totals' },
  { id: 'value',   label: 'Values in a column' },
  { id: 'schema',  label: 'Columns and other tables' },
  { id: 'anomaly', label: 'Unusual changes' },
  { id: 'custom',  label: 'Your own' },
];

const STARTER_CUSTOM_SQL = `-- Find the rows that are wrong. No rows means it is fine.
-- Put the name of the table in ref().
select *
from {{ ref('<asset>') }}
where <predicate that should be false>
`;

const STARTER_CUSTOM_PYTHON = [
  '# The data is in df. The last line says whether it is fine: True or False.',
  'df["col"].notna().all()',
  '',
].join('\n');

export function AddMonitorDialog({ open, onOpenChange, projectId, onSaved, initialTargetAsset }: AddMonitorDialogProps) {
  const isDark = useIsDarkMode();
  const live = useProjectStore((s) => !!s.currentProject?.is_dagster_plus);
  // Step state — a very lightweight wizard. We show all sections at
  // once but scope validation to what's currently active.
  const [step, setStep] = useState<'kind' | 'target' | 'config' | 'review'>('kind');
  const [generatingPreview, setGeneratingPreview] = useState(false);
  const [assets, setAssets] = useState<Array<{ key: string; where?: string }>>([]);
  const [dbtProjects, setDbtProjects] = useState<Array<{ relative_path: string; name: string }>>([]);
  const [dbtModels, setDbtModels] = useState<Array<{ unique_id: string; name: string; columns: string[] }>>([]);

  // Core config
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [checkKind, setCheckKind] = useState<CheckKind>(live ? 'row_count' : 'freshness');
  const [implementation, setImplementation] = useState<Implementation>('enhanced_check');
  const [severity, setSeverity] = useState<'error' | 'warn' | 'info'>('error');
  const [targetAsset, setTargetAsset] = useState<string>('');
  const [column, setColumn] = useState<string>('');
  const [dbtProjectPath, setDbtProjectPath] = useState<string>('');
  const [dbtModelUid, setDbtModelUid] = useState<string>('');

  /** When it also runs by itself, besides each time the table or file is made. */
  const [cron, setCron] = useState<string | undefined>();
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

  // Kind-specific config
  const [maxAgeSeconds, setMaxAgeSeconds] = useState<string>('1');
  const [ageIn, setAgeIn] = useState<keyof typeof AGES>('days');
  const [rows, setRows] = useState<'between' | 'usual'>('between');
  const [asked, setAsked] = useState<Record<string, string>>({});
  const [minRowCount, setMinRowCount] = useState<string>('');
  const [maxRowCount, setMaxRowCount] = useState<string>('');
  const [rowZScore, setRowZScore] = useState<string>('3');
  const [maxNullPercent, setMaxNullPercent] = useState<string>('5');
  const [acceptedValues, setAcceptedValues] = useState<string[]>([]);
  const [pendingValue, setPendingValue] = useState('');
  const [minValue, setMinValue] = useState<string>('');
  const [maxValue, setMaxValue] = useState<string>('');
  const [customSql, setCustomSql] = useState<string>(STARTER_CUSTOM_SQL);
  const [customPython, setCustomPython] = useState<string>(STARTER_CUSTOM_PYTHON);
  const [customLang, setCustomLang] = useState<'sql' | 'python'>(live ? 'python' : 'sql');
  // Advanced JSON params — used by any kind with `default_params`
  // that doesn't have a dedicated form. Also used by the "any" kind
  // where the user types the kind name themselves.
  const [advancedKindName, setAdvancedKindName] = useState<string>('');
  const [advancedParamsJson, setAdvancedParamsJson] = useState<string>('{}');

  // Schedule + routing

  const [saving, setSaving] = useState(false);

  // Tables from a watched database have their own, plainer form.
  const { data: watching } = useQuery({ queryKey: ['watch', projectId], queryFn: () => watchApi.databases(projectId), enabled: open, staleTime: 0 });
  const watchedTables = (watching?.databases ?? []).flatMap((d) => d.tables.map((t) => ({ key: t.key, label: `${d.connection}: ${[t.schema, t.name].filter(Boolean).join('.')}` })));
  const watchedIn = watching?.databases.find((d) => d.tables.some((t) => t.key === targetAsset));

  const asks = ASKS[checkKind];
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
      const s = new Map<string, string | undefined>();
      for (const n of useProjectStore.getState().currentProject?.graph?.nodes ?? []) if ((n.node_kind ?? n.data?.node_kind) === 'asset' && n.data?.asset_key) s.set(String(n.data.asset_key), (live && String((n.data as { code_location?: string }).code_location ?? '')) || n.data.group_name || undefined);
      for (const m of ((mon as any).monitors || [])) for (const t of m.target_asset_keys) if (!s.has(t)) s.set(t, undefined);
      if (initialTargetAsset && !s.has(initialTargetAsset)) s.set(initialTargetAsset, undefined);
      setAssets([...s].map(([key, where]) => ({ key, where })).sort((a, b) => a.key.localeCompare(b.key)));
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

  const { data: dagsterColumns, isFetching: lookingUp } = useQuery({
    queryKey: ['asset-columns', projectId, targetAsset], queryFn: () => projectsApi.assetColumns(projectId, targetAsset),
    enabled: open && implementation === 'enhanced_check' && !!targetAsset && !knownSchemas[targetAsset], staleTime: 60_000, retry: false,
  });
  const columnCandidates = implementation === 'dbt_test'
    ? (selectedDbtModel?.columns ?? [])
    : (knownSchemas[targetAsset]?.columns ?? dagsterColumns ?? []); // typed in when nobody knows them yet

  const reset = () => {
    setStep('kind'); setName(''); setDescription(''); setCheckKind(live ? 'row_count' : 'freshness');
    setImplementation('enhanced_check'); setSeverity('error');
    setTargetAsset(''); setColumn(''); setDbtProjectPath(''); setDbtModelUid('');
    setMaxAgeSeconds('1'); setAgeIn('days'); setRows('between'); setAsked({}); setMinRowCount(''); setMaxRowCount(''); setRowZScore('3');
    setMaxNullPercent('5'); setAcceptedValues([]); setPendingValue('');
    setMinValue(''); setMaxValue('');
    setCustomSql(STARTER_CUSTOM_SQL); setCustomPython(STARTER_CUSTOM_PYTHON); setCustomLang(live ? 'python' : 'sql');
    setCron(undefined);
  };

  // A name that fits, so nobody has to think one up. It can still be changed, or emptied.
  useEffect(() => {
    const on = implementation === 'dbt_test' ? selectedDbtModel?.name : targetAsset;
    if (step === 'review' && !name.trim() && on) setName(`${on}_${column}_${checkKind}`.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^[^a-z]+/, ''));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step]);

  /** What is missing, and the step it is asked on. */
  const missing = (): [string, typeof step] | null => {
    if (implementation === 'enhanced_check' && !targetAsset.trim()) return ['Pick the table or file to check.', 'target'];
    if (implementation === 'dbt_test' && (!dbtProjectPath || !dbtModelUid)) return ['Pick a dbt model.', 'target'];
    if (kindDef.requires_column && !column.trim()) return ['Pick a column.', 'config'];
    if (checkKind === 'row_count' && rows === 'between' && !minRowCount && !maxRowCount) return ['Say the fewest or the most rows.', 'config'];
    if (checkKind === 'accepted_range' && !minValue && !maxValue) return ['Say the lowest or the highest number.', 'config'];
    if (checkKind === 'accepted_values' && !acceptedValues.length) return ['Add at least one value.', 'config'];
    if (checkKind !== 'any' && asks) {
      const given = asks.map((a) => ({ ...a, value: (asked[a.key] ?? a.start ?? '').trim() }));
      const empty = given.find((a) => a.need && !a.value);
      if (empty) return [`Fill in "${empty.label}".`, 'config'];
      if (given.length && !given.some((a) => a.value)) return ['Fill in at least one of the limits.', 'config'];
      const wrong = given.find((a) => a.value && !a.text && !a.asset && Number.isNaN(Number(a.value)));
      if (wrong) return [`"${wrong.label}" needs a number.`, 'config'];
    }
    return null;
  };
  const stop = (say: string, at: typeof step) => { notify.error(say); setStep(at); };

  const submit = async () => {
    const lacks = missing();
    if (lacks) return stop(...lacks);
    if (!name.trim()) return stop('Give it a name.', 'review');
    let paramsJson: Record<string, any> | null = null;
    let checkKindOverride: string | null = null;
    if (checkKind === 'any') {
      try { paramsJson = advancedParamsJson.trim() ? JSON.parse(advancedParamsJson) : {}; } catch { return stop('The settings are not valid JSON.', 'config'); }
      if (!advancedKindName.trim()) return stop('Type the name of the kind.', 'config');
      checkKindOverride = advancedKindName.trim();
    } else if (asks) {
      const given = asks.map((a) => ({ ...a, value: (asked[a.key] ?? a.start ?? '').trim() }));
      paramsJson = {
        ...kindDef.default_params, column: kindDef.requires_column ? column.trim() : undefined,
        ...(checkKind === 'duplicate_count' ? { columns: [column.trim()] } : {}),
        ...Object.fromEntries(asks.map((a) => [a.key, undefined])),
        ...Object.fromEntries(given.filter((a) => a.value).map((a) => [a.key, a.text || a.asset ? a.value : Number(a.value)])),
      };
    }
    setSaving(true);
    try {
      const added = await projectsApi.addMonitor(projectId, {
        implementation,
        name: name.trim(),
        target_asset_key: implementation === 'dbt_test' ? (selectedDbtModel?.name ?? targetAsset) : targetAsset.trim(),
        check_kind: checkKind,
        params_json: paramsJson ?? undefined,
        check_kind_override: checkKindOverride ?? undefined,
        description: description.trim() || undefined,
        severity,
        max_age_seconds: checkKind === 'freshness' ? Number(maxAgeSeconds) * AGES[ageIn] : undefined,
        min_row_count: checkKind === 'row_count' && rows === 'between' && minRowCount ? Number(minRowCount) : undefined,
        max_row_count: checkKind === 'row_count' && rows === 'between' && maxRowCount ? Number(maxRowCount) : undefined,
        row_count_z_score: checkKind === 'row_count' && rows === 'usual' ? Number(rowZScore) : undefined,
        column: kindDef.requires_column ? column.trim() : undefined,
        max_null_ratio: checkKind === 'null_ratio' ? Number(maxNullPercent) / 100 : undefined,
        accepted_values: checkKind === 'accepted_values' ? acceptedValues : undefined,
        min_value: checkKind === 'accepted_range' && minValue ? Number(minValue) : undefined,
        max_value: checkKind === 'accepted_range' && maxValue ? Number(maxValue) : undefined,
        custom_sql: checkKind === 'custom' && customLang === 'sql' ? customSql : undefined,
        custom_python: checkKind === 'custom' && customLang === 'python' ? customPython : undefined,
        schedule_cron: implementation === 'dbt_test' ? undefined : cron,
        schedule_timezone: cron ? timezone : undefined,
        run_on_materialization: true,
        dbt_relative_path: implementation === 'dbt_test' ? dbtProjectPath : undefined,
        dbt_model_unique_id: implementation === 'dbt_test' ? dbtModelUid : undefined,
      });
      if (live) {
        // The project on this computer is empty: reading it again would replace the live map with nothing.
        notify.success(added.draft ? 'Saved as a draft. It runs on Dagster+ once its pull request is merged.' : `"${name}" is in your sandbox. Nothing live changed.`);
        if (added.draft) window.dispatchEvent(new Event('designer:open-drafts'));
        onSaved?.();
        onOpenChange(false);
        reset();
        return;
      }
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
            {(['kind', 'target', 'config', 'review'] as const).map((s, i) => (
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
                {s === 'kind' ? 'What' : s === 'target' ? 'Where' : s === 'config' ? 'How' : 'Review'}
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
                {GROUP_ORDER.map((g) => {
                  const kinds = CHECK_KINDS.filter((k) => k.group === g.id && !(live && NOT_LIVE.has(k.id)));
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
                              // On Dagster+ this is a late-data rule, which has its own form.
                              if (live && k.id === 'freshness') {
                                onOpenChange(false);
                                window.dispatchEvent(new CustomEvent(NEW_LATE_RULE, { detail: targetAsset || initialTargetAsset }));
                                return;
                              }
                              setCheckKind(k.id);
                              setAsked({});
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
                <h3 className="text-sm font-semibold text-gray-900">Which table or file?</h3>

                {implementation === 'enhanced_check' && (
                  <div>
                    <AssetPick assets={assets} value={targetAsset} onChange={(k) => { setTargetAsset(k); setColumn(''); }} />
                    {/* Enhanced asset checks are already the default,
                        universal way to create a monitor -- works on any
                        asset, no dbt project required. Making someone
                        choose "which implementation" up front when most
                        check kinds only ever support this one anyway was
                        pure friction. dbt test stays available (several
                        check kinds support both), just de-emphasized as a
                        secondary option instead of an equal-weight choice. */}
                    {!live && kindDef.implementations.includes('dbt_test') && (
                      <button
                        type="button"
                        onClick={() => setImplementation('dbt_test')}
                        className="text-[10px] text-blue-600 hover:text-blue-800 mt-1.5 flex items-center gap-1"
                      >
                        <Wand2 className="w-3 h-3" /> Write it as a dbt test instead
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
                    <Sparkles className="w-3 h-3" /> Check any table or file instead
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
                <h3 className="text-sm font-semibold text-gray-900">When does it fail?</h3>

                {/* Persistent target reminder — makes the "what table
                    am I configuring against" question un-ambiguous. */}
                <div className="p-2.5 bg-blue-50 border border-blue-200 rounded flex items-center gap-2 text-xs">
                  <Layers className="w-4 h-4 text-blue-700 flex-shrink-0" />
                  <div className="min-w-0 flex-1">
                    <div className="text-gray-600 text-[10px] uppercase tracking-wider">Checking</div>
                    {implementation === 'dbt_test' ? (
                      selectedDbtModel ? (
                        <div className="font-mono text-gray-900 truncate">
                          <span className="text-gray-500">{dbtProjects.find(p => p.relative_path === dbtProjectPath)?.name ?? dbtProjectPath}.</span>
                          {selectedDbtModel.name}
                          <span className="text-[10px] text-gray-500 ml-1">({selectedDbtModel.columns.length} columns)</span>
                        </div>
                      ) : (
                        <div className="text-rose-700 font-medium">
                          No dbt model picked yet. Go back a step to pick it.
                        </div>
                      )
                    ) : (
                      targetAsset ? (
                        <div className="font-mono text-gray-900 truncate">{targetAsset}</div>
                      ) : (
                        <div className="text-rose-700 font-medium">
                          Nothing picked yet. Go back a step to pick it.
                        </div>
                      )
                    )}
                  </div>
                  <button
                    onClick={() => setStep('target')}
                    className="text-[11px] text-blue-700 hover:text-blue-900 underline decoration-dotted flex-shrink-0"
                  >
                    Change
                  </button>
                </div>

                {checkKind === 'any' && (
                  <div className="space-y-3">
                    <label className="block text-sm"><span className="mb-1 block text-gray-700">Kind</span>
                      <input value={advancedKindName} onChange={(e) => setAdvancedKindName(e.target.value)} placeholder="distribution_drift" className="w-full h-9 px-3 py-2 text-sm border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono" /></label>
                    <div>
                      <span className="mb-1 block text-sm text-gray-700">Its settings, as JSON</span>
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
                    </div>
                  </div>
                )}

                {kindDef.requires_column && (
                  <div>
                    <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Column</label>
                    {columnCandidates.length > 0 ? (
                      <select value={column} onChange={(e) => setColumn(e.target.value)}
                        className="w-full h-9 px-3 py-2 text-sm font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white">
                        <option value="">Pick a column</option>
                        {columnCandidates.map((c) => <option key={c} value={c}>{c}</option>)}
                      </select>
                    ) : (
                      <div className="space-y-1">
                        <input value={column} onChange={(e) => setColumn(e.target.value)} aria-label="Column" placeholder={lookingUp ? 'Looking up its columns…' : 'Type the name of the column'}
                          className="w-full h-9 px-3 py-2 text-sm font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" />
                        {/* Only offered for enhanced checks against a real,
                            already-picked asset -- dbt_test's own column
                            list comes from the manifest instead, and there's
                            nothing to preview before a target is chosen. A
                            real preview run (same one the Ingestions/asset
                            detail pages use) records the observed schema
                            into known-schemas, which is exactly what
                            unlocks the dropdown above on the next render. */}
                        {!live && implementation === 'enhanced_check' && targetAsset && (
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
                                  notify.error('No columns found. It may not be a table.');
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
                            {generatingPreview ? 'Looking…' : 'Look at the data to pick a column'}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                )}

                {asks && asks.length > 0 && (
                  <div className="grid grid-cols-2 gap-3">
                    {asks.map((a) => a.asset ? (
                      <div key={a.key} className="col-span-2"><span className="mb-1 block text-sm text-gray-700">{a.label}</span><AssetPick label={a.label} assets={assets} value={asked[a.key] ?? ''} onChange={(k) => setAsked({ ...asked, [a.key]: k })} /></div>
                    ) : (
                      <label key={a.key} className={`block text-sm ${a.text ? 'col-span-2' : ''}`}><span className="mb-1 block text-gray-700">{a.label}</span>
                        <input value={asked[a.key] ?? a.start ?? ''} onChange={(e) => setAsked({ ...asked, [a.key]: e.target.value })} inputMode={a.text ? undefined : 'decimal'} placeholder={a.need ? '' : 'No limit'} className="w-full h-9 px-3 py-2 text-sm border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" /></label>
                    ))}
                  </div>
                )}
                {checkKind === 'schema_change' && <p className="text-sm text-gray-700">When a column is added, gone or of another type than the last time. There is nothing to fill in.</p>}

                {checkKind === 'freshness' && (
                  <div className="flex flex-wrap items-center gap-2 text-sm text-gray-700">
                    When it was last made more than
                    <input value={maxAgeSeconds} onChange={(e) => setMaxAgeSeconds(e.target.value)} aria-label="How long" inputMode="decimal" className="w-20 h-9 px-3 py-2 text-sm border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" />
                    <select value={ageIn} onChange={(e) => setAgeIn(e.target.value as keyof typeof AGES)} aria-label="Minutes, hours or days" className="h-9 rounded border border-gray-300 bg-white px-2 text-sm">
                      {Object.keys(AGES).map((u) => <option key={u}>{u}</option>)}
                    </select>
                    ago.
                  </div>
                )}

                {checkKind === 'row_count' && (
                  <div className="space-y-3 text-sm text-gray-700">
                    <select value={rows} onChange={(e) => setRows(e.target.value as typeof rows)} aria-label="Which numbers are fine" className="h-9 rounded border border-gray-300 bg-white px-2 text-sm">
                      <option value="between">When the number of rows is outside these limits</option>
                      <option value="usual">When the number of rows is unusual, compared with earlier runs</option>
                    </select>
                    {rows === 'between' ? (
                      <div className="grid grid-cols-2 gap-3">
                        <label className="block"><span className="mb-1 block">Fewest rows</span><input value={minRowCount} onChange={(e) => setMinRowCount(e.target.value)} inputMode="numeric" placeholder="No limit" className="w-full h-9 px-3 py-2 text-sm border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" /></label>
                        <label className="block"><span className="mb-1 block">Most rows</span><input value={maxRowCount} onChange={(e) => setMaxRowCount(e.target.value)} inputMode="numeric" placeholder="No limit" className="w-full h-9 px-3 py-2 text-sm border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" /></label>
                      </div>
                    ) : (
                      <label className="block"><span className="mb-1 block">How unusual</span>
                        <select value={rowZScore} onChange={(e) => setRowZScore(e.target.value)} className="h-9 rounded border border-gray-300 bg-white px-2 text-sm">
                          <option value="2">A bit: warns sooner</option><option value="3">Clearly</option><option value="4">Only when very unusual</option>
                        </select>
                      </label>
                    )}
                  </div>
                )}

                {checkKind === 'null_ratio' && (
                  <div className="flex flex-wrap items-center gap-2 text-sm text-gray-700">
                    When more than
                    <input value={maxNullPercent} onChange={(e) => setMaxNullPercent(e.target.value)} aria-label="Percent" inputMode="decimal" className="w-20 h-9 px-3 py-2 text-sm border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" />
                    % of the rows have nothing in this column.
                  </div>
                )}

                {checkKind === 'accepted_values' && (
                  <div>
                    <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Allowed values</label>
                    <div className="flex items-center gap-1 mb-2">
                      <input value={pendingValue} onChange={(e) => setPendingValue(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter' && pendingValue.trim()) { e.preventDefault(); setAcceptedValues([...acceptedValues, pendingValue.trim()]); setPendingValue(''); } }}
                        placeholder="Type a value and press Enter"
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
                      <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Lowest</label>
                      <input value={minValue} onChange={(e) => setMinValue(e.target.value)} placeholder="0"
                        className="w-full h-9 px-3 py-2 text-sm font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" />
                    </div>
                    <div>
                      <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Highest</label>
                      <input value={maxValue} onChange={(e) => setMaxValue(e.target.value)} placeholder="No limit"
                        className="w-full h-9 px-3 py-2 text-sm font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" />
                    </div>
                  </div>
                )}

                {checkKind === 'custom' && (
                  <>
                    {!live && implementation === 'enhanced_check' && (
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
                        ? 'Saved as a dbt test. It fails when the query returns rows.'
                        : customLang === 'sql' ? 'A query that finds the wrong rows. It passes when there are none.' : 'Python that returns True when the data is fine. The data is in df.'}
                    </p>
                  </>
                )}
              </div>
            )}

            {step === 'review' && (
              <div className="space-y-4">
                <h3 className="text-sm font-semibold text-gray-900">Check it and save</h3>
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Name</label>
                    <input value={name} onChange={(e) => setName(e.target.value)} aria-label="Name" placeholder="check_customers_freshness"
                      className="w-full h-9 px-3 py-2 text-sm font-mono border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" />
                  </div>
                  <div>
                    <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">When it fails</label>
                    <select aria-label="When it fails" value={severity} onChange={(e) => setSeverity(e.target.value as any)}
                      className="w-full h-9 px-3 py-2 text-sm border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white">
                      <option value="error">It counts as a problem</option>
                      <option value="warn">It only warns</option>
                    </select>
                  </div>
                  {implementation === 'dbt_test' && <div className="col-span-2">
                    <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">Description (optional)</label>
                    <input value={description} onChange={(e) => setDescription(e.target.value)} placeholder="What this monitor protects against"
                      className="w-full h-9 px-3 py-2 text-sm border border-gray-300 rounded focus:outline-none focus:ring-2 focus:ring-blue-500" />
                  </div>}
                </div>
                {implementation !== 'dbt_test' && (
                  <div>
                    <label className="text-[10px] uppercase tracking-wider text-gray-500 mb-1 block">When it runs</label>
                    <OwnTime label="When it runs" rest="Each time the table or file is made" own="Each time it is made, and also by itself" start={whenOf('0 6 * * *')} timezone={timezone} cron={cron} onChange={setCron} />
                    {cron !== undefined && <p className="mt-1 text-xs text-gray-600">At that time only the check runs. The table or file isn&apos;t made again.</p>}
                  </div>
                )}
                <div className="p-3 bg-gray-50 border border-gray-200 rounded text-xs space-y-1">
                  <div className="flex items-baseline gap-2"><span className="text-gray-500 w-32">Check</span> <span className="font-mono">{kindDef.label}</span></div>
                  <div className="flex items-baseline gap-2"><span className="text-gray-500 w-32">Target</span> <span className="font-mono">{implementation === 'dbt_test' ? (selectedDbtModel?.name ?? '?') : targetAsset || '?'}</span></div>
                  {kindDef.requires_column && <div className="flex items-baseline gap-2"><span className="text-gray-500 w-32">Column</span> <span className="font-mono">{column || '?'}</span></div>}
                </div>
                {(live || implementation === 'dbt_test') && <p className="text-xs text-gray-600">{live ? 'It waits as a draft, and runs on Dagster+ once its pull request is merged.' : 'It becomes a test in your dbt project.'}</p>}
              </div>
            )}
          </div>

          <div className="px-5 py-3 border-t border-gray-200 flex items-center justify-between gap-2">
            <button
              onClick={() => {
                const seq = ['kind', 'target', 'config', 'review'] as const;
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
                    const seq = ['kind', 'target', 'config', 'review'] as const;
                    const i = seq.indexOf(step);
                    // Said here, and not at the very end.
                    const lacks = missing();
                    if (lacks && seq.indexOf(lacks[1]) <= i) return notify.error(lacks[0]);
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
