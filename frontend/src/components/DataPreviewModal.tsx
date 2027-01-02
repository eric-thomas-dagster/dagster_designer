import { FoldedPanel, HidePanel } from './SidePanel';
import { CellValue } from './CellValue';
import { columnTypeWord } from '@/lib/columnType';
import { expectSteps } from '@/lib/stepEdits';
import React, { useState, useMemo } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { useProjectStore } from '@/hooks/useProject';
import { X, AlertCircle, Table as TableIcon, Wand2, Save, Filter, Columns3, Trash2, Eye, EyeOff, ChevronDown, ChevronRight, SortAsc, SortDesc, Sigma, Group, Calculator, ArrowDownUp, RotateCw, Play, Loader2, Plus, Package, BarChart3, Combine, } from 'lucide-react';
import { ReturnedValue } from './AgentAnswerView';
import { ColumnProfilePanel } from './ColumnProfilePanel';
import { assetsApi, projectsApi, partitionsApi, type AssetDataPreview, type DbtSteps } from '@/services/api';
import { notify, confirmDialog, promptDialog } from './Notifications';
import { stepTitle } from '@/lib/stepTitle';
import { useLibraryVersion, useUpgradeLibrary } from '@/lib/libraryVersion';
import { CommunityTransformPicker } from './CommunityTransformPicker';
import { ColumnHeaderSummary, ColumnProfileStrip, ColumnStatsToggle, computeProfile, useColumnStatsExpanded } from './ColumnProfileStrip';
import { AddStepPicker } from './AddStepPicker';
import { SuggestedNext } from './SuggestedNext';
import { RECIPE_CATALOG, type CatalogEntry } from '@/lib/recipeCatalog';
import { MultiColumnSelect } from './MultiColumnSelect';
import { RecipePanel, type RecipeStep } from './RecipePanel';
import { SuggestionsStrip } from './SuggestionsStrip';
import { SelectionSuggestionPopover } from './SelectionSuggestionPopover';
import { JoinConfigStep } from './JoinConfigStep';
import { computeColumnSuggestions, computeSelectionSuggestions, computeStepSuggestions, type TransformSuggestion } from '@/lib/transformSuggestions';
import { dbg } from '@/lib/debug';
import { describeOp, isEditableOp, recipeToPipelineOps, recipeToWarehouseOps, type PipelineEngine, type PipelineOp, type WarehouseDialect } from '@/lib/recipeOps';
import { PipelineOpEditor } from './PipelineOpEditor';
import { StepNeedsConnection, stepInTrouble } from './StepNeedsConnection';
import { openRecipeEditor, type ExistingPipeline } from '@/lib/recipeEditor';
import { neighbors, notMadeYet, type Neighbor } from '@/lib/pipelineNeighbors';
import { RecipeStepSection } from './RecipeStepSection';
import { SavedStepsNote } from './SavedStepsNote';
import { DbtSaveOptions, SaveWhereChoice, type SaveWhere } from './SaveDbtSteps';
import { applyStep, columnTraits, createdColumn, describeStep, isComplete, newStep, stepForColumn, STEP_KINDS, type RecipeStep as OrderedStep, type StepKind } from '@/lib/recipeSteps';

interface DataPreviewModalProps {
  isOpen: boolean;
  onClose: () => void;
  projectId: string;
  assetKey: string;
  assetName: string;
  onTransformerCreated?: (updatedProject: any) => void;
  /** The steps were saved as a dbt model (or sent to its repository). */
  onDbtSaved?: () => void;
  hasTransformerComponent?: boolean;
  existingComponentAttributes?: Record<string, any>;
  existingComponentId?: string; // ID of component being edited (if editing)
  /** "Edit steps" on a pandas_pipeline / polars_pipeline: the editor opens on one step's input (previewed by the
   *  backend from the step's own source or earlier steps) with its ops as saved recipe steps, and saving writes the
   *  ops back into that step of the component's defs.yaml. */
  existingPipeline?: ExistingPipeline;
  /** Optional initial mode. AssetIOPanel's "Transform" button opens the modal
      pre-flipped to transform mode instead of view. */
  initialMode?: 'view' | 'transform' | 'profile';
  /** Open the run dialog for a partitioned asset -- only wired up where the
   *  caller already has one available (GraphEditor). Where it's not, Run
   *  to here just tells the user where to go instead of materializing
   *  blind and failing. */
  onOpenRunDialog?: (assetKey: string) => void;
  /** Offer to train a model on the transformer asset just created/updated.
   *  This is the "ML handoff" -- the moment you've just cleaned up a
   *  DataFrame in the real Transform UI is exactly when you'd want to
   *  hand it to AutoML, not go find it again from a separate wizard.
   *  Omit this prop to keep the old close-and-done behavior (e.g. a
   *  caller with nowhere sensible to route the handoff to). */
  onHandoffToAutoML?: (newAssetKey: string) => void;
  /** Offer to join another asset onto the transformer asset just created --
   *  the other half of the "what's next" prompt alongside AutoML. */
  onHandoffToJoin?: (newAssetKey: string) => void;
}

interface FilterCondition {
  column: string;
  operator: 'equals' | 'not_equals' | 'contains' | 'not_contains' | 'greater_than' | 'less_than';
  value: string;
}

interface TransformConfig {
  columnsToKeep: string[] | null; // null means keep all
  columnsToDrop: string[] | null;
  columnRenames: Record<string, string> | null; // {"old_name": "new_name"}
  filters: FilterCondition[];
  dropDuplicates: boolean;
  dropNA: boolean;
  fillNAValue: string | null;
  sortBy: string[] | null;
  sortAscending: boolean;
  groupBy: string[] | null;
  aggregations: Record<string, string> | null;
  stringOperations: Array<{column: string, operation: string}> | null;
  stringReplace: Record<string, Record<string, string>> | null;
  calculatedColumns: Record<string, string> | null;
  pivotConfig: {index: string, columns: string, values: string, aggfunc: string} | null;
  unpivotConfig: {id_vars: string[], value_vars: string[], var_name: string, value_name: string} | null;
  limitRows: number | null;
  replaceOps: Array<{column: string; find: string; replace: string}> | null;
  splitOps: Array<{column: string; delimiter: string; into: string}> | null;
  windowOps: Array<{kind: string; orderBy: string; partitionBy: string; orderAsc: boolean; into: string}> | null;
}

/** Elements outside the dialog whose clicks and focus must not close it: column-picker portals, confirm dialogs, and
 *  the app's notices / status bar. */
const KEEP_OPEN_TARGETS = '[data-column-picker-dropdown], [data-confirm-dialog], [data-notice]';

export function DataPreviewModal({
  isOpen,
  onClose,
  projectId,
  assetKey,
  assetName,
  onTransformerCreated,
  onDbtSaved,
  // Saving steps installs what it needs (polars_pipeline / warehouse_pipeline, or the older transformer it falls back
  // to) on demand, so Transform is offered whether or not a transformer is installed yet. Pass false to hide it.
  hasTransformerComponent = true,
  existingComponentAttributes,
  existingComponentId,
  existingPipeline,
  initialMode = 'view',
  onOpenRunDialog,
  onHandoffToAutoML,
  onHandoffToJoin,
}: DataPreviewModalProps) {
  const [data, setData] = useState<AssetDataPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const installing = useProjectStore((s) => s.dependencyInstallStatus === 'installing');
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<'view' | 'transform' | 'profile'>(initialMode);
  const [saving, setSaving] = useState(false);
  // The project's copy of Eric's component library: a save can need a newer one (see offerLibraryUpgrade).
  const { data: libraryStatus } = useLibraryVersion(projectId);
  const upgradeLibrary = useUpgradeLibrary(projectId);
  // Set right after a successful create/update, to show the "what's
  // next" handoff prompt instead of closing immediately.
  const [justSavedAssetKey, setJustSavedAssetKey] = useState<string | null>(null);
  // How many rows the preview endpoint should return. Defaults to 100 for
  // fast responsiveness on click; Profile mode lets users request more so
  // histograms and top-N counts approach the true distribution.
  const [sampleLimit, setSampleLimit] = useState<number>(100);

  // Transform configuration
  const [selectedColumns, setSelectedColumns] = useState<Set<string>>(new Set());
  const [filters, setFilters] = useState<FilterCondition[]>([]);
  const [newAssetName, setNewAssetName] = useState('');

  // Additional transform options
  const [dropDuplicates, setDropDuplicates] = useState(false);
  const [dropNA, setDropNA] = useState(false);
  const [fillNAValue, setFillNAValue] = useState('');
  const [sortColumns, setSortColumns] = useState<string[]>([]);
  const [sortAscending, setSortAscending] = useState(true);
  const [groupByColumns, setGroupByColumns] = useState<string[]>([]);
  const [aggregations, setAggregations] = useState<Record<string, string>>({});
  // Draft state for the "add an aggregation" builder — previously read via
  // document.getElementById, which reset on every re-render and silently
  // dropped the user's picks. Controlled state fixes both.
  const [newAggColumn, setNewAggColumn] = useState('');
  const [newAggFunction, setNewAggFunction] = useState('');
  const [columnRenames, setColumnRenames] = useState<Record<string, string>>({});
  const [columnsToDrop, setColumnsToDrop] = useState<Set<string>>(new Set());
  const [openColumnMenu, setOpenColumnMenu] = useState<string | null>(null);
  const [statsExpanded, setStatsExpanded] = useColumnStatsExpanded();
  const [columnOrder, setColumnOrder] = useState<string[]>([]);

  // New advanced features
  const [stringOperations, setStringOperations] = useState<Array<{column: string, operation: string}>>([]);
  const [calculatedColumns, setCalculatedColumns] = useState<Record<string, string>>({});
  const [newCalcColName, setNewCalcColName] = useState('');
  const [newCalcColExpr, setNewCalcColExpr] = useState('');
  const [pivotConfig, setPivotConfig] = useState<Record<string, any> | null>(null);
  const [unpivotConfig, setUnpivotConfig] = useState<Record<string, any> | null>(null);
  const [limitRows, setLimitRows] = useState<number | null>(null);
  // Replace: {column, find, replace} — applied per row.
  const [replaceOps, setReplaceOps] = useState<Array<{column: string; find: string; replace: string}>>([]);
  // Split: {column, delimiter, into[]} — splits values on delimiter and
  // assigns each part to one of the `into` column names, left-to-right.
  const [splitOps, setSplitOps] = useState<Array<{column: string; delimiter: string; into: string}>>([]);
  // Window: {kind, orderBy, partitionBy, into} — adds one column per op.
  const [windowOps, setWindowOps] = useState<Array<{
    kind: 'rank' | 'row_number' | 'dense_rank';
    orderBy: string;
    partitionBy: string;
    orderAsc: boolean;
    into: string;
  }>>([]);
  // Count Matching: {column, operator, value, into, partitionBy} — emits a
  // new column whose value is COUNT of rows matching the condition,
  // optionally within a partition. e.g. count of orders where status =
  // 'completed' per customer_id.
  const [countMatchOps, setCountMatchOps] = useState<Array<{
    column: string;
    operator: 'equals' | 'not_equals' | 'greater_than' | 'less_than' | 'contains';
    value: string;
    into: string;
    partitionBy: string;
  }>>([]);
  // Case-When: {branches: [{condition, then}], else, into}. Universal
  // conditional column. Preview evaluates the condition as a pandas-query-
  // style expression; backend compiles to SQL CASE WHEN … END.
  const [caseWhenOps, setCaseWhenOps] = useState<Array<{
    branches: Array<{ column: string; operator: string; value: string; then: string }>;
    else: string;
    into: string;
  }>>([]);
  // Concat: {columns[], separator, into}. Joins multiple columns into one
  // string column with a separator.
  const [concatOps, setConcatOps] = useState<Array<{
    columns: string;  // comma-separated column names, order-preserving
    separator: string;
    into: string;
  }>>([]);
  // Date Extract: {column, part, into}. EXTRACT(YEAR/MONTH/DAY/DAYOFWEEK/HOUR
  // FROM col). part ∈ {year, month, day, dayofweek, hour}.
  const [dateExtractOps, setDateExtractOps] = useState<Array<{
    column: string;
    part: 'year' | 'month' | 'day' | 'dayofweek' | 'hour';
    into: string;
  }>>([]);
  // Substring: {column, start (1-based), length, into}
  const [substringOps, setSubstringOps] = useState<Array<{
    column: string;
    start: number;
    length: number | null;
    into: string;
  }>>([]);
  // Numeric: {column, op: 'round'|'floor'|'ceil'|'abs', digits, into}
  const [numericOps, setNumericOps] = useState<Array<{
    column: string;
    op: 'round' | 'floor' | 'ceil' | 'abs';
    digits: number;
    into: string;
  }>>([]);
  // Sample: {n or fraction, random}. n takes precedence if > 0.
  const [sampleConfig, setSampleConfig] = useState<{
    n: number | null;
    fraction: number | null;
    random: boolean;
  } | null>(null);
  // Bin/Bucket: {column, boundaries (csv of numbers), labels (csv, one more
  // than boundaries), into}. e.g. boundaries="10,20,30" labels="low,mid,high"
  // → three buckets: <=10 low, 10-20 mid, 20-30 high, >30 (unlabeled null).
  // Newer steps (change type, parse dates, first non-blank, split into rows, top N per group) as one ordered list;
  // see lib/recipeSteps. Applied right after renames, in the order added.
  const [orderedSteps, setOrderedSteps] = useState<OrderedStep[]>([]);
  const [binOps, setBinOps] = useState<Array<{
    column: string;
    boundaries: string;  // comma-separated ascending numbers
    labels: string;       // comma-separated labels; must be boundaries.length + 1 or missing = auto
    into: string;
  }>>([]);
  // Dedupe with subset: {subsetCols (csv), keep: 'first' | 'last'}. Applied
  // as its own step; leaves the boolean dropDuplicates untouched for the
  // "all columns" mode.
  const [dedupeSubset, setDedupeSubset] = useState<{ subsetCols: string; keep: 'first' | 'last' } | null>(null);
  // Cumulative sum: {column, partitionBy (csv, optional), orderBy (col),
  // orderAsc, into}. Compiles to SUM() OVER (PARTITION BY... ORDER BY...).
  const [cumsumOps, setCumsumOps] = useState<Array<{
    column: string;
    partitionBy: string;
    orderBy: string;
    orderAsc: boolean;
    into: string;
  }>>([]);
  // Fill forward/backward: {column, direction, partitionBy, orderBy}.
  // Fills null/empty values using the previous (ffill) or next (bfill) value
  // in the same partition, ordered by orderBy.
  const [fillDirectionOps, setFillDirectionOps] = useState<Array<{
    column: string;
    direction: 'ffill' | 'bfill';
    partitionBy: string;
    orderBy: string;
  }>>([]);

  // Suggestions -- Trifacta/Dataprep-style. Column suggestions are dismissed
  // by id (either applied or explicitly closed) so an already-handled one
  // doesn't keep reappearing; they're also naturally recomputed live off
  // the current transformed data, so fixing the underlying issue (e.g.
  // trimming whitespace) makes its own suggestion disappear on its own.
  const [dismissedSuggestionIds, setDismissedSuggestionIds] = useState<Set<string>>(new Set());
  // Selection-based suggestions ("Transformation by Example") -- set on
  // mouseup inside a transform-mode table cell when there's a real
  // selection; null closes the popover.
  const [selectionPopover, setSelectionPopover] = useState<{
    x: number; y: number; column: string; cellValue: string; selectedText: string; startOffset: number; endOffset: number;
  } | null>(null);

  // Step-view: when set, applies only the first N ops (0-indexed) and shows
  // that partial snapshot in the preview table. RecipePanel highlights the
  // corresponding step. Null = show final result (apply everything).
  const [previewAtStep, setPreviewAtStep] = useState<number | null>(null);

  // Saved steps of the pipeline being edited (existingPipeline). The data the editor works on is the upstream with
  // these applied by the library itself (backend preview); steps added now apply on top, in the browser.
  const [baseOps, setBaseOps] = useState<PipelineOp[]>(() => existingPipeline?.operations ?? []);
  /** -1 is before the first op. */
  const [baseStepView, setBaseStepView] = useState<number | null>(null);
  const [baseStepLoading, setBaseStepLoading] = useState(false);
  const [baseStepData, setBaseStepData] = useState<AssetDataPreview | null>(null);
  const [editingBaseOp, setEditingBaseOp] = useState<number | null>(null);
  const pipelineEngine: PipelineEngine = existingPipeline?.engine ?? 'polars';

  // Something dbt makes, opened from the map: its steps can become a dbt model next to it.
  const [dbtOfAsset, setDbtOfAsset] = useState<DbtSteps | null>(null);
  const [saveWhere, setSaveWhere] = useState<SaveWhere>('dbt');
  const [builtAs, setBuiltAs] = useState<'view' | 'table'>('view');
  const fromAsset = isOpen && mode === 'transform' && !existingPipeline && !existingComponentId;
  React.useEffect(() => {
    if (!fromAsset) return;
    let left = false;
    projectsApi.dbtModelOfAsset(projectId, assetKey).then((d) => { if (!left) setDbtOfAsset(d?.steps ?? null); }).catch(() => { /* then it is saved as a step */ });
    return () => { left = true; };
  }, [fromAsset, projectId, assetKey]);
  const dbtHome = existingPipeline?.dbt ?? (fromAsset ? dbtOfAsset : null);
  const asDbt = existingPipeline ? existingPipeline.dbt ?? null : saveWhere === 'dbt' ? dbtHome : null;
  /** A dbt model that doesn't exist yet: it still needs a name. */
  const newDbt = !!asDbt && !asDbt.model;
  // A name to start with, so a cleaned-up table is one click away. Typing over it is as easy as typing in an empty box.
  React.useEffect(() => {
    if (!fromAsset) return;
    const taken = new Set((useProjectStore.getState().currentProject?.graph?.nodes ?? []).map((n) => String(n.data?.asset_key ?? n.id).split('/').pop()));
    const first = `${assetKey.split('/').pop()!.replace(/[^A-Za-z0-9]+/g, '_').toLowerCase()}_cleaned`;
    let name = first;
    for (let i = 2; taken.has(name); i++) name = `${first}_${i}`;
    setNewAssetName((now) => now || name);
  }, [fromAsset, assetKey]);

  /** The first rows after some of the saved steps. */
  const previewOps = (operations: PipelineOp[], limit: number) => (existingPipeline!.dbt
    ? projectsApi.previewDbtSteps(projectId, { dbt_path: existingPipeline!.dbt.dbt_path, start: existingPipeline!.dbt.start, operations, limit })
    : assetsApi.previewPipelineOps(projectId, {
      componentId: existingPipeline!.componentId, stepIndex: existingPipeline!.stepIndex, engine: existingPipeline!.engine, operations, sampleLimit: limit,
    }));

  // Accordion state for transform sections
  const [expandedSections, setExpandedSections] = useState<Set<string>>(new Set());
  /** Sections folded before anything was filled in. They stay in view: folding is not removing. */
  const [foldedEmpty, setFoldedEmpty] = useState<Set<string>>(new Set());

  // Track if a filter_expression exists that can't be edited in the visual editor
  const [hasFilterExpression, setHasFilterExpression] = useState(false);
  const [filterExpressionValue, setFilterExpressionValue] = useState<string>('');

  // Load data when modal opens
  React.useEffect(() => {
    if (isOpen && !data && !loading) void loadData();
  }, [isOpen]);

  // Initialize selected columns when data loads. When the saved steps change the columns (editing a pipeline), a
  // selection that was "everything" follows the new columns instead of turning into a Hide-columns step.
  const prevColumnsRef = React.useRef<string[]>([]);
  React.useEffect(() => {
    if (data && data.columns && !existingComponentAttributes) {
      const prev = prevColumnsRef.current;
      const wasAll = selectedColumns.size === prev.length && prev.every((c) => selectedColumns.has(c));
      if (selectedColumns.size === 0 || wasAll) setSelectedColumns(new Set(data.columns));
      prevColumnsRef.current = data.columns;
    }
  }, [data]);

  // Editing a pipeline: open straight in Transform, and re-preview whenever a saved step is edited or removed.
  React.useEffect(() => {
    if (existingPipeline && isOpen) setMode('transform');
  }, [existingPipeline, isOpen]);
  const baseOpsKey = JSON.stringify(baseOps);
  const firstBaseOpsKey = React.useRef(baseOpsKey);
  React.useEffect(() => {
    if (!existingPipeline || baseOpsKey === firstBaseOpsKey.current) return;
    firstBaseOpsKey.current = baseOpsKey;
    setBaseStepView(null);
    loadData({ operations: baseOps });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseOpsKey]);
  // Clicking a saved step shows the data as of that step (previewed by the library, like the steps themselves).
  React.useEffect(() => {
    if (baseStepView === null || !existingPipeline) { setBaseStepData(null); setBaseStepLoading(false); return; }
    let cancelled = false;
    setBaseStepLoading(true);  // what is on screen stays until the new rows are here
    previewOps(baseOps.slice(0, baseStepView + 1), 500).then((r) => { if (!cancelled) setBaseStepData(r); })
      .catch((e) => { if (!cancelled) setBaseStepData({ success: false, error: e?.message || String(e) } as AssetDataPreview); })
      .finally(() => { if (!cancelled) setBaseStepLoading(false); });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [baseStepView]);

  // Load existing component configuration for editing
  React.useEffect(() => {
    if (existingComponentAttributes && data) {
      dbg('[DataPreviewModal] Loading existing config:', existingComponentAttributes);

      // Set the mode to transform so user can see/edit transformations
      setMode('transform');

      // Set the asset name from existing config (for editing mode)
      if (existingComponentAttributes.asset_name && existingComponentId) {
        setNewAssetName(existingComponentAttributes.asset_name);
      }

      // Load filter_columns (columns to keep)
      if (existingComponentAttributes.filter_columns) {
        const columns = existingComponentAttributes.filter_columns.split(',').map((c: string) => c.trim());
        setSelectedColumns(new Set(columns));
      }

      // Load rename_columns
      if (existingComponentAttributes.rename_columns) {
        try {
          const renames = JSON.parse(existingComponentAttributes.rename_columns);
          setColumnRenames(renames);
        } catch (e) {
          console.error('[DataPreviewModal] Failed to parse rename_columns:', e);
        }
      }

      // Load calculated_columns
      if (existingComponentAttributes.calculated_columns) {
        try {
          const calcs = JSON.parse(existingComponentAttributes.calculated_columns);
          setCalculatedColumns(calcs);
        } catch (e) {
          console.error('[DataPreviewModal] Failed to parse calculated_columns:', e);
        }
      }

      // Load drop_duplicates
      if (existingComponentAttributes.drop_duplicates !== undefined) {
        setDropDuplicates(existingComponentAttributes.drop_duplicates);
      }

      // Load filter_expression (pandas query)
      // Note: filter_expression is a pandas query string, which is different from our FilterCondition[]
      // We can't automatically convert complex pandas queries back to FilterCondition objects
      // But we should at least log that it exists so the user knows
      if (existingComponentAttributes.filter_expression) {
        setHasFilterExpression(true);
        setFilterExpressionValue(existingComponentAttributes.filter_expression);
        console.warn('[DataPreviewModal] filter_expression exists but cannot be loaded into visual editor:',
                     existingComponentAttributes.filter_expression);
        console.warn('[DataPreviewModal] To edit filter expressions, use the component config modal or create new filters in the visual editor');
      }

      // Load string_operations
      if (existingComponentAttributes.string_operations) {
        try {
          const ops = JSON.parse(existingComponentAttributes.string_operations);
          setStringOperations(ops);
        } catch (e) {
          console.error('[DataPreviewModal] Failed to parse string_operations:', e);
        }
      }

      // Load pivot_config
      if (existingComponentAttributes.pivot_config) {
        try {
          const pivot = JSON.parse(existingComponentAttributes.pivot_config);
          setPivotConfig(pivot);
        } catch (e) {
          console.error('[DataPreviewModal] Failed to parse pivot_config:', e);
        }
      }

      // Load unpivot_config
      if (existingComponentAttributes.unpivot_config) {
        try {
          const unpivot = JSON.parse(existingComponentAttributes.unpivot_config);
          setUnpivotConfig(unpivot);
        } catch (e) {
          console.error('[DataPreviewModal] Failed to parse unpivot_config:', e);
        }
      }

      // Load sort_by
      if (existingComponentAttributes.sort_by) {
        const sortCols = existingComponentAttributes.sort_by.split(',').map((c: string) => c.trim());
        setSortColumns(sortCols);
      }

      // Load limit_rows
      if (existingComponentAttributes.limit_rows !== undefined && existingComponentAttributes.limit_rows !== null) {
        const n = parseInt(String(existingComponentAttributes.limit_rows), 10);
        if (!isNaN(n)) setLimitRows(n);
      }

      // Load sort_ascending
      if (existingComponentAttributes.sort_ascending !== undefined) {
        setSortAscending(existingComponentAttributes.sort_ascending);
      }

      // Load group_by
      if (existingComponentAttributes.group_by) {
        const groupCols = existingComponentAttributes.group_by.split(',').map((c: string) => c.trim());
        setGroupByColumns(groupCols);
      }

      // Load aggregations
      if (existingComponentAttributes.aggregations) {
        try {
          const aggs = JSON.parse(existingComponentAttributes.aggregations);
          setAggregations(aggs);
        } catch (e) {
          console.error('[DataPreviewModal] Failed to parse aggregations:', e);
        }
      }

      // Load drop_na
      if (existingComponentAttributes.drop_na !== undefined) {
        setDropNA(existingComponentAttributes.drop_na);
      }

      // Load fill_na_value
      if (existingComponentAttributes.fill_na_value) {
        setFillNAValue(existingComponentAttributes.fill_na_value);
      }

      dbg('[DataPreviewModal] Loaded existing config successfully');
    }
  }, [existingComponentAttributes, data]);

  const [runningToHere, setRunningToHere] = useState(false);
  const [showCommunityPicker, setShowCommunityPicker] = useState(false);
  const [showJoinBuilder, setShowJoinBuilder] = useState(false);
  // On a narrow window the controls (320px) and recipe (288px) leave the data no room: they start collapsed to
  // labeled rails there, and fold away again when the window shrinks past these widths. A click opens either.
  const NARROW_FOR_CONTROLS = 1100;
  const NARROW_FOR_RECIPE = 1350;
  // Saved steps are what somebody comes to see: then the recipe stays, and the controls make room for it.
  const hasSaved = !!existingPipeline?.operations.length;
  const [opsSidebarCollapsed, setOpsSidebarCollapsed] = useState(() => typeof window !== 'undefined' && window.innerWidth < (hasSaved ? NARROW_FOR_RECIPE : NARROW_FOR_CONTROLS));
  const [recipePanelCollapsed, setRecipePanelCollapsed] = useState(() => typeof window !== 'undefined' && !hasSaved && window.innerWidth < NARROW_FOR_RECIPE);
  React.useEffect(() => {
    let last = window.innerWidth;
    const onResize = () => {
      const w = window.innerWidth;
      if (w < NARROW_FOR_CONTROLS && last >= NARROW_FOR_CONTROLS) setOpsSidebarCollapsed(true);
      if (w < NARROW_FOR_RECIPE && last >= NARROW_FOR_RECIPE) setRecipePanelCollapsed(true);
      last = w;
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const loadData = async (opts?: { sampleLimit?: number; noCache?: boolean; operations?: PipelineOp[] }) => {
    setLoading(true);
    setError(null);
    // What its last run made, while the steps are worked out again: opening them took five seconds of a spinner over rows
    // that were on screen a moment before.
    let answered = false;
    if (existingPipeline?.madeAs && !data && !opts?.operations) {
      void assetsApi.previewSaved(projectId, existingPipeline.madeAs, 100).then((kept) => { if (kept?.columns && !answered) setData(kept); }).catch(() => {});
    }

    try {
      const result = existingPipeline
        ? await previewOps(opts?.operations ?? baseOps, opts?.sampleLimit ?? Math.max(sampleLimit, 500))
        : await assetsApi.previewData(projectId, assetKey, {
            sampleLimit: opts?.sampleLimit ?? sampleLimit,
            noCache: opts?.noCache,
          });

      answered = true;
      if (!result.success) {
        setData((shown) => (existingPipeline ? null : shown));
        setError(result.error || 'Failed to load asset data');
      } else {
        setData(result);
      }
    } catch (err: any) {
      setError(err.message || 'Failed to load asset data');
    } finally {
      setLoading(false);
    }
  };

  // Empty-state "Run to here" — same materialize + auto-preview loop as the
  // node's play button, but triggered from inside the modal when the initial
  // preview came back with "not materialized". Keeps the click count low.
  const handleRunToHere = async (target: string = assetKey) => {
    if (await partitionsApi.isPartitioned(projectId, target)) {
      if (onOpenRunDialog) {
        onOpenRunDialog(target);
      } else {
        notify.info(`${target} runs one part at a time, such as a day. Run it from the map, where you can choose which.`);
      }
      return;
    }
    setRunningToHere(true);
    try {
      const result = await projectsApi.materialize(projectId, [`+${target}`]);
      if (!result.success) {
        const tail = (result.stderr || result.stdout || '').split('\n').slice(-4).join(' | ');
        notify.problem(tail || 'It stopped without saying why.', { title: `${target} didn’t run` });
        return;
      }
      notify.success(`${target} has run. Loading its data…`);
      // Reload the preview — the cache was just invalidated by materialize.
      await loadData();
    } catch (e) {
      notify.problem(e, { title: `${target} didn’t run` });
    } finally {
      setRunningToHere(false);
    }
  };

  // Preview may return an error that hints at needing materialization first
  // (typically a dbt / multi-key group where the underlying table doesn't
  // exist yet). Detect that so we can render the Run-to-here empty state
  // instead of just showing the raw error text.
  const project = useProjectStore((s) => s.currentProject);
  const around = useMemo(() => (existingPipeline ? neighbors(project, existingPipeline.componentId) : { from: [], to: [] }), [project, existingPipeline]);
  const waitsFor = notMadeYet(error, around.from);
  const trouble = waitsFor ? undefined : stepInTrouble(error, existingPipeline?.steps);
  const isNotMaterializedError = !!error && !trouble && (
    !!waitsFor ||
    /run to here/i.test(error) ||
    /only runs when you say so/i.test(error) ||
    /not materialized/i.test(error) ||
    /couldn.?t find materialized/i.test(error) ||
    /does not exist/i.test(error)
  );

  // Apply transformations to preview data
  const transformedData = useMemo(() => {
    if (!data || !data.data || mode !== 'transform') {
      return data;
    }

    let result = [...data.data];

    // Step counter — increments once per op that ACTIVATES (matches
    // recipeSteps.length exactly). previewAtStep=null → apply all; else
    // apply only ops 0..previewAtStep (inclusive).
    let stepIdx = -1;
    const gate = () => {
      stepIdx++;
      return previewAtStep === null || stepIdx <= previewAtStep;
    };

    // 1. filters
    filters.forEach(filter => {
      const filterValue = (filter.value ?? '').trim();
      if (!filter.column || !filterValue) return;
      if (!gate()) return;
      result = result.filter(row => {
        const value = row[filter.column];
        switch (filter.operator) {
          case 'equals':
            return String(value).toLowerCase() === filterValue.toLowerCase();
          case 'not_equals':
            return String(value).toLowerCase() !== filterValue.toLowerCase();
          case 'contains':
            return String(value).toLowerCase().includes(filterValue.toLowerCase());
          case 'not_contains':
            return !String(value).toLowerCase().includes(filterValue.toLowerCase());
          case 'greater_than':
            return Number(value) > Number(filterValue);
          case 'less_than':
            return Number(value) < Number(filterValue);
          default:
            return true;
        }
      });
    });

    // 2. Drop duplicates
    if (dropDuplicates && gate()) {
      const seen = new Set();
      result = result.filter(row => {
        const key = JSON.stringify(row);
        if (seen.has(key)) {
          return false;
        }
        seen.add(key);
        return true;
      });
    }

    // 3. Drop NA
    if (dropNA && gate()) {
      result = result.filter(row => {
        return Object.values(row).every(val => val !== null && val !== undefined && val !== '');
      });
    }

    // 4. Fill NA
    if (fillNAValue && gate()) {
      result = result.map(row => {
        const newRow: any = {};
        Object.keys(row).forEach(key => {
          const val = row[key];
          newRow[key] = (val === null || val === undefined || val === '') ? fillNAValue : val;
        });
        return newRow;
      });
    }

    // 5. Group by (and aggregate). Group-by with NO aggregations is valid and
    // means "distinct combinations of the group columns" (SQL's GROUP BY
    // semantics) -- it used to silently do nothing unless an aggregation was
    // also added.
    // Aggregations with NO group-by columns are valid too: one row aggregating
    // the whole table (SQL: SELECT MAX(x) FROM t) -- they used to be ignored.
    if ((groupByColumns.length > 0 || Object.keys(aggregations).length > 0) && gate()) {
      // Key on the real values (JSON), not a '|'-joined string, so values that
      // contain '|' don't merge/split wrongly and group values keep their type.
      const groups = new Map<string, any[]>();
      result.forEach(row => {
        const groupKey = JSON.stringify(groupByColumns.map(col => row[col]));
        const bucket = groups.get(groupKey);
        if (bucket) bucket.push(row);
        else groups.set(groupKey, [row]);
      });

      result = Array.from(groups.values()).map(rows => {
        const newRow: any = {};

        // Group by columns
        groupByColumns.forEach(col => {
          newRow[col] = rows[0][col];
        });

        // Aggregated columns
        Object.entries(aggregations).forEach(([col, func]) => {
          const values = rows.map(r => Number(r[col])).filter(v => !isNaN(v));

          switch (func) {
            case 'sum':
              newRow[col] = values.reduce((a, b) => a + b, 0);
              break;
            case 'count':
              newRow[col] = rows.length;
              break;
            case 'mean':
              newRow[col] = values.length > 0 ? values.reduce((a, b) => a + b, 0) / values.length : 0;
              break;
            case 'min':
              newRow[col] = values.length > 0 ? Math.min(...values) : null;
              break;
            case 'max':
              newRow[col] = values.length > 0 ? Math.max(...values) : null;
              break;
            case 'first':
              newRow[col] = rows[0][col];
              break;
            case 'last':
              newRow[col] = rows[rows.length - 1][col];
              break;
            default:
              newRow[col] = null;
          }
        });

        return newRow;
      });
    }

    // 6. Sorting
    if (sortColumns.length > 0 && gate()) {
      result = [...result].sort((a, b) => {
        for (const col of sortColumns) {
          const aVal = a[col];
          const bVal = b[col];

          // Try numeric comparison first
          const aNum = Number(aVal);
          const bNum = Number(bVal);

          let comparison = 0;
          if (!isNaN(aNum) && !isNaN(bNum)) {
            comparison = aNum - bNum;
          } else {
            comparison = String(aVal).localeCompare(String(bVal));
          }

          if (comparison !== 0) {
            return sortAscending ? comparison : -comparison;
          }
        }
        return 0;
      });
    }

    // 7. Apply column renames
    if (Object.keys(columnRenames).length > 0 && gate()) {
      result = result.map(row => {
        const newRow: any = {};
        Object.keys(row).forEach(key => {
          const newKey = columnRenames[key] || key;
          newRow[newKey] = row[key];
        });
        return newRow;
      });
    }

    // 7b. Ordered steps -- one gate per complete step, matching recipeSteps.
    orderedSteps.forEach(step => {
      if (!isComplete(step)) return;
      if (!gate()) return;
      result = applyStep(result, step);
    });

    // 8. Apply column-level Replace ops
    // Per-op iteration so the step counter matches recipeSteps 1:1.
    replaceOps.forEach(op => {
      if (!op.column || !op.find) return;
      if (!gate()) return;
      result = result.map(row => {
        const newRow = { ...row };
        const v = newRow[op.column];
        if (v === null || v === undefined) return newRow;
        const s = String(v);
        const isRegex = op.find.startsWith('/') && op.find.lastIndexOf('/') > 0;
        if (isRegex) {
          const last = op.find.lastIndexOf('/');
          try {
            const re = new RegExp(op.find.slice(1, last), op.find.slice(last + 1) || 'g');
            newRow[op.column] = s.replace(re, op.replace);
          } catch {
            newRow[op.column] = s.split(op.find).join(op.replace);
          }
        } else {
          newRow[op.column] = s.split(op.find).join(op.replace);
        }
        return newRow;
      });
    });

    // 9. Split ops
    splitOps.forEach(op => {
      if (!op.column || !op.delimiter || !op.into) return;
      if (!gate()) return;
      const targets = op.into.split(',').map(s => s.trim()).filter(Boolean);
      if (targets.length === 0) return;
      result = result.map(row => {
        const newRow = { ...row };
        const v = newRow[op.column];
        const s = v === null || v === undefined ? '' : String(v);
        const parts = s.split(op.delimiter);
        targets.forEach((t, i) => {
          newRow[t] = parts[i] ?? '';
        });
        return newRow;
      });
    });

    // 10. Case-When ops
    caseWhenOps.forEach(op => {
      if (!op.into) return;
      if (!gate()) return;
      result = result.map(row => {
          let out: any = op.else;
          for (const b of op.branches) {
            if (!b.column) continue;
            const v = row[b.column];
            const bv = b.value ?? '';
            const matches = (() => {
              const s = String(v ?? '').toLowerCase();
              const fv = bv.toLowerCase();
              switch (b.operator) {
                case 'equals': return s === fv;
                case 'not_equals': return s !== fv;
                case 'contains': return s.includes(fv);
                case 'greater_than': return Number(v) > Number(bv);
                case 'less_than': return Number(v) < Number(bv);
                default: return false;
              }
            })();
            if (matches) {
              out = b.then;
              break;
            }
          }
          return { ...row, [op.into]: out };
        });
    });

    // 11. Concat ops
    concatOps.forEach(op => {
      if (!op.into || !op.columns) return;
      if (!gate()) return;
      const cols = op.columns.split(',').map(s => s.trim()).filter(Boolean);
      if (cols.length === 0) return;
      result = result.map(row => {
        const parts = cols.map(c => String(row[c] ?? ''));
        return { ...row, [op.into]: parts.join(op.separator ?? '') };
      });
    });

    // 12. Date Extract ops
    dateExtractOps.forEach(op => {
      if (!op.column || !op.into) return;
      if (!gate()) return;
      result = result.map(row => {
        const raw = row[op.column];
        if (raw === null || raw === undefined || raw === '') {
          return { ...row, [op.into]: null };
        }
        const d = new Date(raw);
        if (isNaN(d.getTime())) return { ...row, [op.into]: null };
        let out: number | null = null;
        switch (op.part) {
          case 'year': out = d.getUTCFullYear(); break;
          case 'month': out = d.getUTCMonth() + 1; break;
          case 'day': out = d.getUTCDate(); break;
          case 'dayofweek': out = d.getUTCDay(); break;
          case 'hour': out = d.getUTCHours(); break;
        }
        return { ...row, [op.into]: out };
      });
    });

    // 13. Substring ops
    substringOps.forEach(op => {
      if (!op.column || !op.into) return;
      if (!gate()) return;
      result = result.map(row => {
        const raw = row[op.column];
        if (raw === null || raw === undefined) return { ...row, [op.into]: null };
        const s = String(raw);
        const start = Math.max(0, (op.start || 1) - 1);  // 1-based → 0-based
        const end = op.length === null || op.length === undefined ? s.length : start + op.length;
        return { ...row, [op.into]: s.substring(start, end) };
      });
    });

    // 14. Numeric ops (round / floor / ceil / abs)
    numericOps.forEach(op => {
      if (!op.column || !op.into) return;
      if (!gate()) return;
      result = result.map(row => {
        const v = Number(row[op.column]);
        if (isNaN(v)) return { ...row, [op.into]: null };
        let out: number;
        switch (op.op) {
          case 'floor': out = Math.floor(v); break;
          case 'ceil': out = Math.ceil(v); break;
          case 'abs': out = Math.abs(v); break;
          case 'round':
          default: {
            const digits = Math.max(0, op.digits ?? 0);
            const factor = Math.pow(10, digits);
            out = Math.round(v * factor) / factor;
          }
        }
        return { ...row, [op.into]: out };
      });
    });

    // 15a. Bin / Bucket
    binOps.forEach(op => {
      if (!op.column || !op.into || !op.boundaries) return;
      if (!gate()) return;
      const bounds = op.boundaries.split(',').map(s => Number(s.trim())).filter(n => !isNaN(n));
      const labels = op.labels ? op.labels.split(',').map(s => s.trim()) : [];
      if (bounds.length === 0) return;
      result = result.map(row => {
        const v = Number(row[op.column]);
        if (isNaN(v)) return { ...row, [op.into]: null };
        // Bucket = smallest boundary that v <= bound. Otherwise last "overflow" bin.
        let idx = bounds.length; // overflow slot
        for (let i = 0; i < bounds.length; i++) {
          if (v <= bounds[i]) { idx = i; break; }
        }
        const label = labels[idx] ?? (
          idx === 0 ? `≤${bounds[0]}` :
          idx === bounds.length ? `>${bounds[bounds.length - 1]}` :
          `${bounds[idx - 1]}-${bounds[idx]}`
        );
        return { ...row, [op.into]: label };
      });
    });

    // 15b. Dedupe with subset
    if (dedupeSubset && dedupeSubset.subsetCols && gate()) {
      const cols = dedupeSubset.subsetCols.split(',').map(s => s.trim()).filter(Boolean);
      if (cols.length > 0) {
        const seen = new Set<string>();
        const keepLast = dedupeSubset.keep === 'last';
        const filtered: any[] = [];
        const iter = keepLast ? [...result].reverse() : result;
        for (const row of iter) {
          const key = cols.map(c => String(row[c])).join('|');
          if (!seen.has(key)) {
            seen.add(key);
            filtered.push(row);
          }
        }
        result = keepLast ? filtered.reverse() : filtered;
      }
    }

    // 15c. Cumulative sum
    cumsumOps.forEach(op => {
      if (!op.column || !op.into || !op.orderBy) return;
      if (!gate()) return;
      const partKeys = op.partitionBy
        ? op.partitionBy.split(',').map(s => s.trim()).filter(Boolean)
        : [];
      const groups = new Map<string, number[]>();
      result.forEach((row, i) => {
        const key = partKeys.length > 0 ? partKeys.map(k => String(row[k])).join('|') : '__all__';
        const arr = groups.get(key) ?? [];
        arr.push(i);
        groups.set(key, arr);
      });
      for (const [, indices] of groups) {
        const sorted = [...indices].sort((a, b) => {
          const av = result[a][op.orderBy];
          const bv = result[b][op.orderBy];
          const cmp = av > bv ? 1 : av < bv ? -1 : 0;
          return op.orderAsc ? cmp : -cmp;
        });
        let running = 0;
        sorted.forEach((idx) => {
          const v = Number(result[idx][op.column]);
          if (!isNaN(v)) running += v;
          result[idx] = { ...result[idx], [op.into]: running };
        });
      }
    });

    // 15d. Fill forward / backward
    fillDirectionOps.forEach(op => {
      if (!op.column || !op.orderBy) return;
      if (!gate()) return;
      const partKeys = op.partitionBy
        ? op.partitionBy.split(',').map(s => s.trim()).filter(Boolean)
        : [];
      const groups = new Map<string, number[]>();
      result.forEach((row, i) => {
        const key = partKeys.length > 0 ? partKeys.map(k => String(row[k])).join('|') : '__all__';
        const arr = groups.get(key) ?? [];
        arr.push(i);
        groups.set(key, arr);
      });
      for (const [, indices] of groups) {
        const sorted = [...indices].sort((a, b) => {
          const av = result[a][op.orderBy];
          const bv = result[b][op.orderBy];
          return av > bv ? 1 : av < bv ? -1 : 0;
        });
        const iter = op.direction === 'bfill' ? [...sorted].reverse() : sorted;
        let last: any = null;
        for (const idx of iter) {
          const v = result[idx][op.column];
          if (v !== null && v !== undefined && v !== '') {
            last = v;
          } else if (last !== null) {
            result[idx] = { ...result[idx], [op.column]: last };
          }
        }
      }
    });

    // 15. Count Matching ops
    countMatchOps.forEach(op => {
      if (!op.column || !op.into || !op.value.trim()) return;
      if (!gate()) return;
      {
        const partKeys = op.partitionBy
          ? op.partitionBy.split(',').map(s => s.trim()).filter(Boolean)
          : [];
        // Group rows by partition; count matching within each group.
        const groups = new Map<string, number[]>();
        result.forEach((row, i) => {
          const key = partKeys.length > 0 ? partKeys.map(k => String(row[k])).join('|') : '__all__';
          const arr = groups.get(key) ?? [];
          arr.push(i);
          groups.set(key, arr);
        });
        for (const [, indices] of groups) {
          let count = 0;
          for (const idx of indices) {
            const v = result[idx][op.column];
            const s = String(v ?? '').toLowerCase();
            const fv = op.value.toLowerCase();
            switch (op.operator) {
              case 'equals': if (s === fv) count++; break;
              case 'not_equals': if (s !== fv) count++; break;
              case 'contains': if (s.includes(fv)) count++; break;
              case 'greater_than': if (Number(v) > Number(op.value)) count++; break;
              case 'less_than': if (Number(v) < Number(op.value)) count++; break;
            }
          }
          for (const idx of indices) {
            result[idx] = { ...result[idx], [op.into]: count };
          }
        }
      }
    });

    // 16. Window ops — rank / row_number / dense_rank
    windowOps.forEach(op => {
      if (!op.orderBy || !op.into) return;
      if (!gate()) return;
      const partKeys = op.partitionBy
        ? op.partitionBy.split(',').map(s => s.trim()).filter(Boolean)
        : [];
      const groups = new Map<string, number[]>();
      result.forEach((row, i) => {
        const key = partKeys.length > 0 ? partKeys.map(k => String(row[k])).join('|') : '__all__';
        const arr = groups.get(key) ?? [];
        arr.push(i);
        groups.set(key, arr);
      });
      for (const [, indices] of groups) {
        const sorted = [...indices].sort((a, b) => {
          const av = result[a][op.orderBy];
          const bv = result[b][op.orderBy];
          const cmp = av > bv ? 1 : av < bv ? -1 : 0;
          return op.orderAsc ? cmp : -cmp;
        });
        if (op.kind === 'row_number') {
          sorted.forEach((idx, r) => {
            result[idx] = { ...result[idx], [op.into]: r + 1 };
          });
        } else {
          let rank = 0;
          let denseRank = 0;
          let prevVal: any = Symbol('none');
          sorted.forEach((idx, r) => {
            const v = result[idx][op.orderBy];
            if (v !== prevVal) {
              rank = r + 1;
              denseRank++;
              prevVal = v;
            }
            result[idx] = { ...result[idx], [op.into]: op.kind === 'dense_rank' ? denseRank : rank };
          });
        }
      }
    });

    // 17. Apply string operations — one step per op
    stringOperations.forEach(op => {
      if (!gate()) return;
      result = result.map(row => {
        const newRow = { ...row };
        if (newRow[op.column] !== undefined && newRow[op.column] !== null) {
          const val = String(newRow[op.column]);
          switch (op.operation) {
            case 'upper': newRow[op.column] = val.toUpperCase(); break;
            case 'lower': newRow[op.column] = val.toLowerCase(); break;
            case 'title':
              newRow[op.column] = val.replace(/\w\S*/g, txt =>
                txt.charAt(0).toUpperCase() + txt.substr(1).toLowerCase()
              );
              break;
            case 'sentence': newRow[op.column] = val.charAt(0).toUpperCase() + val.slice(1).toLowerCase(); break;
            case 'trim': newRow[op.column] = val.trim(); break;
            case 'remove_punctuation':
              // Matches Python's str.translate(str.maketrans('', '',
              // string.punctuation)) -- same ASCII punctuation set both
              // backends strip via `_string_module.punctuation`.
              newRow[op.column] = val.replace(/[!"#$%&'()*+,\-./:;<=>?@[\]^_`{|}~\\]/g, '');
              break;
          }
        }
        return newRow;
      });
    });

    // 18. Apply calculated columns — one step per column
    Object.entries(calculatedColumns).forEach(([colName, expression]) => {
      if (!gate()) return;
      result = result.map(row => {
        const newRow = { ...row };
        try {
          let expr = expression;
          Object.keys(row).forEach(key => {
            const value = Number(row[key]);
            if (!isNaN(value)) {
              expr = expr.replace(new RegExp(`\\b${key}\\b`, 'g'), String(value));
            }
          });
          newRow[colName] = eval(expr);
        } catch {
          newRow[colName] = null;
        }
        return newRow;
      });
    });

    // 19. Drop columns
    if (columnsToDrop.size > 0 && gate()) {
      result = result.map(row => {
        const newRow: any = {};
        Object.keys(row).forEach(key => {
          if (!columnsToDrop.has(key)) {
            newRow[key] = row[key];
          }
        });
        return newRow;
      });
    }

    // Apply column selection (do this last to respect grouped columns)
    let finalColumns = data.columns || [];
    const columnsArray = Array.from(selectedColumns);

    // Every op that adds a NEW derived column contributes its `into` here.
    // We union these onto finalColumns so Split/Concat/Rank/CaseWhen/etc.
    // outputs appear in the preview header.
    const derivedColumns: string[] = [];
    const pushDerived = (name?: string) => {
      if (name && !derivedColumns.includes(name)) derivedColumns.push(name);
    };
    caseWhenOps.forEach(op => pushDerived(op.into));
    concatOps.forEach(op => pushDerived(op.into));
    dateExtractOps.forEach(op => pushDerived(op.into));
    substringOps.forEach(op => pushDerived(op.into));
    numericOps.forEach(op => pushDerived(op.into));
    countMatchOps.forEach(op => pushDerived(op.into));
    windowOps.forEach(op => pushDerived(op.into));
    binOps.forEach(op => pushDerived(op.into));
    cumsumOps.forEach(op => pushDerived(op.into));
    orderedSteps.forEach(step => { if (isComplete(step)) pushDerived(createdColumn(step) ?? undefined); });
    // Split's `into` is a csv of NEW column names.
    splitOps.forEach(op => {
      if (!op.into) return;
      op.into.split(',').map(s => s.trim()).filter(Boolean).forEach(pushDerived);
    });

    if (groupByColumns.length > 0 || Object.keys(aggregations).length > 0) {
      // If grouping/aggregating, show group columns + aggregated columns (no aggregations = distinct groups)
      finalColumns = [...groupByColumns, ...Object.keys(aggregations)];
      // Apply renames to column names
      finalColumns = finalColumns.map(col => columnRenames[col] || col);
    } else {
      // Start with all columns
      finalColumns = data.columns || [];

      // Apply renames
      finalColumns = finalColumns.map(col => columnRenames[col] || col);

      // Remove dropped columns
      finalColumns = finalColumns.filter(col => {
        // Check against original names
        const originalName = Object.keys(columnRenames).find(k => columnRenames[k] === col);
        return !columnsToDrop.has(originalName || col);
      });

      // Add calculated columns
      if (Object.keys(calculatedColumns).length > 0) {
        finalColumns = [...finalColumns, ...Object.keys(calculatedColumns)];
      }

      // Add derived columns from Split / Concat / CaseWhen / Rank / etc.
      // dedupe against what's already in finalColumns (some ops output into
      // an existing column name — Replace, for instance — which shouldn't
      // appear twice).
      derivedColumns.forEach(col => {
        if (!finalColumns.includes(col) && !columnsToDrop.has(col)) {
          finalColumns.push(col);
        }
      });

      // Apply column selection — treat "unchecked some columns" as a step
      // so it appears in the recipe and step-view honors it.
      if (columnsArray.length > 0 && columnsArray.length < (data.columns?.length || 0) && gate()) {
        const renamedSelected = columnsArray.map(col => columnRenames[col] || col);
        // Always include calculated columns even if not explicitly selected
        const calcColNames = Object.keys(calculatedColumns);
        finalColumns = finalColumns.filter(col => renamedSelected.includes(col) || calcColNames.includes(col));

        result = result.map(row => {
          const newRow: any = {};
          // Include both selected columns and calculated columns
          [...renamedSelected, ...calcColNames].forEach(col => {
            if (row.hasOwnProperty(col)) {
              newRow[col] = row[col];
            }
          });
          return newRow;
        });
      }
    }

    // Apply column ordering if specified
    if (columnOrder.length > 0) {
      // Reorder finalColumns based on columnOrder
      const orderedColumns = columnOrder.filter(col => finalColumns.includes(col));
      // Add any columns that weren't in columnOrder at the end
      const remainingColumns = finalColumns.filter(col => !columnOrder.includes(col));
      finalColumns = [...orderedColumns, ...remainingColumns];
    }

    // 21. Sample rows (before limit)
    if (sampleConfig && (sampleConfig.n || sampleConfig.fraction) && gate()) {
      const target = sampleConfig.n
        ? Math.min(sampleConfig.n, result.length)
        : Math.floor(result.length * (sampleConfig.fraction ?? 0));
      if (sampleConfig.random) {
        // Random rows, kept in their original order -- the same as the library's `sample` op.
        const idx = result.map((_, i) => i);
        for (let i = idx.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [idx[i], idx[j]] = [idx[j], idx[i]];
        }
        const keep = new Set(idx.slice(0, target));
        result = result.filter((_, i) => keep.has(i));
      } else {
        result = result.slice(0, target);
      }
    }

    // 22. Apply row limit
    if (limitRows !== null && limitRows > 0 && result.length > limitRows && gate()) {
      result = result.slice(0, limitRows);
    }

    return {
      ...data,
      data: result,
      columns: finalColumns,
      row_count: result.length,
      column_count: finalColumns.length,
    };
  }, [data, mode, previewAtStep, filters, selectedColumns, dropDuplicates, dropNA, fillNAValue, sortColumns, sortAscending, groupByColumns, aggregations, columnRenames, columnsToDrop, stringOperations, calculatedColumns, columnOrder, limitRows, replaceOps, splitOps, windowOps, countMatchOps, caseWhenOps, concatOps, dateExtractOps, substringOps, numericOps, sampleConfig, binOps, dedupeSubset, cumsumOps, fillDirectionOps, orderedSteps]);

  const toggleColumn = (column: string) => {
    const newSelected = new Set(selectedColumns);
    if (newSelected.has(column)) {
      newSelected.delete(column);
    } else {
      newSelected.add(column);
    }
    setSelectedColumns(newSelected);
  };

  const addFilter = () => {
    if (data && data.columns && data.columns.length > 0) {
      setFilters([...filters, { column: data.columns[0], operator: 'equals', value: '' }]);
    }
  };

  const updateFilter = (index: number, updates: Partial<FilterCondition>) => {
    const newFilters = [...filters];
    newFilters[index] = { ...newFilters[index], ...updates };
    setFilters(newFilters);
  };

  const removeFilter = (index: number) => {
    setFilters(filters.filter((_, i) => i !== index));
  };

  // Column menu actions
  const handleSortByColumn = (column: string, ascending: boolean) => {
    setSortColumns([column]);
    setSortAscending(ascending);
    setOpenColumnMenu(null);
  };

  const handleFilterColumn = (column: string) => {
    addFilter();
    // Update the last filter with this column
    setTimeout(() => {
      const lastFilterIndex = filters.length;
      if (lastFilterIndex >= 0) {
        updateFilter(lastFilterIndex, { column });
      }
    }, 0);
    setOpenColumnMenu(null);
  };

  const handleGroupByColumn = (column: string) => {
    if (!groupByColumns.includes(column)) {
      setGroupByColumns([...groupByColumns, column]);
    }
    setOpenColumnMenu(null);
  };

  const handleAggregateColumn = (column: string, func: string) => {
    setAggregations({ ...aggregations, [column]: func });
    setOpenColumnMenu(null);
  };

  const handleHideColumn = (column: string) => {
    const newSelected = new Set(selectedColumns);
    if (newSelected.has(column)) {
      newSelected.delete(column);
    }
    setSelectedColumns(newSelected);
    setOpenColumnMenu(null);
  };

  const handleShowColumn = (column: string) => {
    const newSelected = new Set(selectedColumns);
    newSelected.add(column);
    setSelectedColumns(newSelected);
    setOpenColumnMenu(null);
  };

  const handleRenameColumn = async (oldName: string) => {
    setOpenColumnMenu(null);
    const newName = (await promptDialog('New name', { title: `Rename "${oldName}"`, value: oldName, confirmLabel: 'Rename' }))?.trim();
    if (newName && newName !== oldName) {
      setColumnRenames((now) => ({ ...now, [oldName]: newName }));
    }
  };

  const handleDropColumn = (column: string) => {
    const newDropped = new Set(columnsToDrop);
    newDropped.add(column);
    setColumnsToDrop(newDropped);
    setOpenColumnMenu(null);
  };

  const handleUndropColumn = (column: string) => {
    const newDropped = new Set(columnsToDrop);
    newDropped.delete(column);
    setColumnsToDrop(newDropped);
    setOpenColumnMenu(null);
  };

  const handleStringOperation = (column: string, operation: string) => {
    // Check if operation already exists for this column
    const exists = stringOperations.find(op => op.column === column && op.operation === operation);
    if (!exists) {
      setStringOperations([...stringOperations, { column, operation }]);
    }
    setOpenColumnMenu(null);
  };

  // Single dispatch point for every suggestion action (both the column-
  // profile strip and the selection popover funnel through here) -- each
  // one is just the same op a manual control in this sidebar would add,
  // never a new capability.
  const applySuggestion = (s: TransformSuggestion) => {
    const a = s.action;
    switch (a.type) {
      case 'stringOp':
        setStringOperations((prev) => (prev.some((op) => op.column === a.column && op.operation === a.operation) ? prev : [...prev, { column: a.column, operation: a.operation }]));
        break;
      case 'dropDuplicates':
        setDropDuplicates(true);
        break;
      case 'splitOp':
        setSplitOps((prev) => [...prev, { column: a.column, delimiter: a.delimiter, into: a.into }]);
        break;
      case 'substringOp':
        setSubstringOps((prev) => [...prev, { column: a.column, start: a.start, length: a.length, into: a.into }]);
        break;
      case 'dateExtractOp':
        setDateExtractOps((prev) => [...prev, { column: a.column, part: a.part as 'year' | 'month' | 'day' | 'dayofweek' | 'hour', into: a.into }]);
        break;
      case 'numericOp':
        setNumericOps((prev) => [...prev, { column: a.column, op: a.op as 'round' | 'floor' | 'ceil' | 'abs', digits: a.digits, into: a.into }]);
        break;
      case 'fillDirectionOp':
        setFillDirectionOps((prev) => [...prev, { column: a.column, direction: a.direction, partitionBy: '', orderBy: '' }]);
        break;
      case 'excludeValues':
        // One not_equals filter per outlier value -- filters AND-combine
        // (see the transform pipeline's own sequential .filter() chain and
        // the backend's " and ".join(filter_parts)/" AND ".join(sql_parts)),
        // so N of these together correctly means "none of these values".
        setFilters((prev) => [...prev, ...a.values.map((v) => ({ column: a.column, operator: 'not_equals' as const, value: v }))]);
        break;
      case 'orderedStep':
        setOrderedSteps((prev) => [...prev, a.step]);
        break;
      case 'sort':
        handleSortByColumn(a.column, a.ascending);
        break;
    }
    setDismissedSuggestionIds((prev) => new Set(prev).add(s.id));
  };

  // Trifacta's "Transformation by Example" -- fires on mouseup inside a
  // transform-mode table cell. Reads window.getSelection() for the raw
  // text, then maps the selection's start/end back to character offsets
  // within THIS cell's own text node (not the page) via a Range comparison,
  // since getSelection() only gives you the DOM anchor/focus nodes/offsets,
  // not "where within this specific string".
  const handleCellMouseUp = (e: React.MouseEvent<HTMLTableCellElement>, column: string, cellValue: string) => {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
    const selectedText = sel.toString();
    if (!selectedText.trim()) return;

    const cellEl = e.currentTarget;
    if (!cellEl.contains(sel.anchorNode) || !cellEl.contains(sel.focusNode)) return;

    // Compute the selection's offset within the cell's full text by
    // measuring a Range from the start of the cell to each selection
    // boundary -- works regardless of which text node the selection
    // actually starts/ends in (here there's only ever one, but this stays
    // correct if the cell's rendering ever gets more structure).
    const preRange = document.createRange();
    preRange.selectNodeContents(cellEl);
    preRange.setEnd(sel.anchorNode!, sel.anchorOffset);
    const anchorOffset = preRange.toString().length;
    preRange.setEnd(sel.focusNode!, sel.focusOffset);
    const focusOffset = preRange.toString().length;
    const startOffset = Math.min(anchorOffset, focusOffset);
    const endOffset = Math.max(anchorOffset, focusOffset);

    const rect = sel.getRangeAt(0).getBoundingClientRect();
    setSelectionPopover({
      x: Math.min(rect.left, window.innerWidth - 300),
      y: rect.bottom + 6,
      column,
      cellValue,
      selectedText,
      startOffset,
      endOffset,
    });
  };

  const handleAddCalculatedColumn = () => {
    if (newCalcColName && newCalcColExpr) {
      setCalculatedColumns({ ...calculatedColumns, [newCalcColName]: newCalcColExpr });
      setNewCalcColName('');
      setNewCalcColExpr('');
    }
  };

  // Column reordering handlers
  const handleMoveColumnToBeginning = (column: string) => {
    const currentOrder = columnOrder.length > 0 ? columnOrder : (data?.columns || []);
    const newOrder = [column, ...currentOrder.filter(c => c !== column)];
    setColumnOrder(newOrder);
    setOpenColumnMenu(null);
  };

  const handleMoveColumnToEnd = (column: string) => {
    const currentOrder = columnOrder.length > 0 ? columnOrder : (data?.columns || []);
    const newOrder = [...currentOrder.filter(c => c !== column), column];
    setColumnOrder(newOrder);
    setOpenColumnMenu(null);
  };

  const handleShiftColumnLeft = (column: string) => {
    const currentOrder = columnOrder.length > 0 ? columnOrder : (data?.columns || []);
    const currentIndex = currentOrder.indexOf(column);
    if (currentIndex > 0) {
      const newOrder = [...currentOrder];
      [newOrder[currentIndex - 1], newOrder[currentIndex]] = [newOrder[currentIndex], newOrder[currentIndex - 1]];
      setColumnOrder(newOrder);
    }
    setOpenColumnMenu(null);
  };

  const handleShiftColumnRight = (column: string) => {
    const currentOrder = columnOrder.length > 0 ? columnOrder : (data?.columns || []);
    const currentIndex = currentOrder.indexOf(column);
    if (currentIndex < currentOrder.length - 1 && currentIndex !== -1) {
      const newOrder = [...currentOrder];
      [newOrder[currentIndex], newOrder[currentIndex + 1]] = [newOrder[currentIndex + 1], newOrder[currentIndex]];
      setColumnOrder(newOrder);
    }
    setOpenColumnMenu(null);
  };

  const toggleSection = (sectionId: string) => {
    const newExpanded = new Set(expandedSections);
    if (newExpanded.has(sectionId)) {
      newExpanded.delete(sectionId);
      if (!sectionsInUse.has(sectionId)) setFoldedEmpty((prev) => new Set(prev).add(sectionId));
    } else {
      newExpanded.add(sectionId);
    }
    setExpandedSections(newExpanded);
  };

  // Recipe step -> the accordion section holding its controls, so a step can be
  // edited (not just deleted). Steps with no dedicated section (rename, string
  // ops) get no Edit button.
  const sectionForStep = (stepId: string): string | null => {
    const base = stepId.replace(/-\d+$/, '').replace(/^calc-.*/, 'calc');
    const map: Record<string, string> = {
      filter: 'filters',
      dedupe: 'rows', dropna: 'rows', fillna: 'rows', limit: 'rows',
      group: 'aggregate', sort: 'sorting',
      dropcols: 'columns', colselect: 'columns',
      replace: 'replace', split: 'split', case: 'caseWhen', concat: 'concat',
      date: 'dateExtract', substr: 'substring', num: 'numeric', bin: 'bin',
      'dedupe-subset': 'dedupeSubset', cumsum: 'cumsum', fill: 'fillDir',
      count: 'countMatch', window: 'window', calc: 'calculated',
      pivot: 'reshape', unpivot: 'reshape', sample: 'sample',
      cast: 'cast', parseDate: 'parseDate', coalesce: 'coalesce', explode: 'explode', topN: 'topN',
    };
    return map[base] ?? null;
  };

  const revealSection = (sectionId: string) => {
    setOpsSidebarCollapsed(false);
    setExpandedSections((prev) => new Set(prev).add(sectionId));
    // Wait a frame so the section has rendered open before scrolling/focusing.
    requestAnimationFrame(() => {
      document.getElementById(`section-${sectionId}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      if (sectionId === 'aggregate') {
        setTimeout(() => document.getElementById('agg-column-select')?.focus(), 250);
      }
    });
  };

  /** The steps added in this session as pipeline ops (+ any step no op can express). A warehouse pipeline gets SQL
   *  ops written for its dialect. */
  const newStepOps = (engine: PipelineEngine, dialect?: WarehouseDialect | null) => {
    const state = {
    filters, dropDuplicates, dropNA, fillNAValue, groupByColumns, aggregations, sortColumns, sortAscending,
    columnRenames, replaceOps, splitOps, caseWhenOps, concatOps, dateExtractOps, substringOps, numericOps, binOps,
    dedupeSubset, cumsumOps, fillDirectionOps, countMatchOps, windowOps, stringOperations, calculatedColumns,
    columnsToDrop: Array.from(columnsToDrop), selectedColumns: Array.from(selectedColumns), allColumns: data?.columns ?? [],
    pivotConfig, unpivotConfig, sampleConfig, limitRows, steps: orderedSteps,
    orderedOutputColumns: columnOrder.length > 0 && previewAtStep === null ? (transformedData?.columns ?? null) : null,
    };
    return engine === 'warehouse' ? recipeToWarehouseOps(state, dialect || 'duckdb') : recipeToPipelineOps(state, engine);
  };

  /**
   * A save answered 409 ops_not_in_library: the project's copy of Eric's component library is too old for a step (e.g.
   * `sample`). Offer to upgrade it (the same upgrade as the sidebar's "Upgrade") so the caller can save again.
   * True = upgraded; false = the user said no or the upgrade failed (already told).
   */
  const offerLibraryUpgrade = async (detail: { missing?: string[] }, declineNote: string): Promise<boolean> => {
    const steps = (detail.missing || []).map((m) => `"${m}"`).join(', ') || 'one of these';
    const have = libraryStatus?.installed ? ` (v${libraryStatus.installed})` : '';
    const to = libraryStatus?.latest ? `v${libraryStatus.latest}` : 'the latest release';
    const ok = await confirmDialog(
      `This project's copy of Eric's component library${have} doesn't have the ${steps} step yet.\n\n` +
      `Upgrade the library to ${to} and save? Your other components keep working.\n\n${declineNote}`,
      { title: 'Library upgrade needed', confirmLabel: 'Upgrade the library and save', cancelLabel: 'Not now' },
    );
    if (!ok) return false;
    try {
      const r = await upgradeLibrary.mutateAsync();
      notify.success(`Component library upgraded to v${r.installed ?? r.latest}.`);
      return true;
    } catch (e) {
      notify.error(`Upgrade failed: ${(e as Error).message}`);
      return false;
    }
  };

  const saveAsDbt = async (home: DbtSteps) => {
    if (!home.model && !newAssetName.trim()) { notify.error('Give the model a name first.'); return; }
    const { operations, unsupportedSteps } = newStepOps('warehouse', home.dialect as WarehouseDialect);
    if (unsupportedSteps.length > 0) {
      notify.error(`${unsupportedSteps.join(', ')} can't be written as SQL for ${home.dialect} yet. Remove it and save again.`);
      return;
    }
    setSaving(true);
    try {
      const r = await projectsApi.saveDbtSteps(projectId, {
        dbt_path: home.dbt_path, start: home.start, operations: [...(existingPipeline ? baseOps : []), ...operations],
        name: home.model?.name ?? newAssetName.trim(), built_as: builtAs, model: home.model?.unique_id,
      });
      if (r.pull_request) {
        notify.success(`${r.added_to_open ? 'Added to the open pull request' : 'Opened a pull request'} in ${r.sent_to}: ${r.pull_request}`);
      } else {
        notify.success(`Saved the dbt model ${r.name}. Run it to see the result.`);
        void projectsApi.regenerateAssets(projectId, false).then((p) => onTransformerCreated?.(p))
          .catch(() => notify.warning('The model is saved, but the map couldn’t be refreshed yet.'));
      }
      onDbtSaved?.();
      handleClose();
    } catch (e) {
      notify.problem(e, { title: 'The model isn’t saved' });
    } finally {
      setSaving(false);
    }
  };

  const handleSaveAsNewAsset = async () => {
    if (asDbt) { await saveAsDbt(asDbt); return; }
    if (existingPipeline) {
      const { operations, unsupportedSteps } = newStepOps(existingPipeline.engine, existingPipeline.dialect);
      if (unsupportedSteps.length > 0) {
        notify.error(existingPipeline.engine === 'warehouse'
          ? `${unsupportedSteps.join(', ')} can't be written as SQL for ${existingPipeline.dialect || 'this warehouse'} yet. Remove it and save again.`
          : `${unsupportedSteps.join(', ')} can't be saved as a pipeline step yet. Remove it and save again.`);
        return;
      }
      setSaving(true);
      try {
        // At most one upgrade-and-retry: if the upgraded library still lacks the op, say so.
        for (let attempt = 0; ; attempt++) {
          try {
            const updatedProject = await assetsApi.updatePipelineRecipe(projectId, existingPipeline.componentId, [...baseOps, ...operations], existingPipeline.stepIndex);
            if (onTransformerCreated && updatedProject) onTransformerCreated(updatedProject);
            notify.success(`Saved the steps of ${existingPipeline.componentId}. Run it to see the result.`);
            handleClose();
            return;
          } catch (err: any) {
            const detail = err?.response?.data?.detail;
            if (attempt === 0 && detail?.code === 'ops_not_in_library'
                && await offerLibraryUpgrade(detail, 'Not now keeps the editor open; your steps aren\'t saved.')) {
              continue;
            }
            if (detail?.code !== 'ops_not_in_library' || attempt > 0) {
              notify.error(`Couldn't save the steps: ${detail?.message || detail || err.message}`);
            }
            return;
          }
        }
      } finally {
        setSaving(false);
      }
    }

    if (!newAssetName.trim()) {
      notify.error('Give the new step a name first.');
      return;
    }

    // A recipe is a pipeline from Eric's component library: a warehouse_pipeline (SQL run in the warehouse) when the
    // upstream lives in a warehouse, else a polars_pipeline. It falls back to the older SqlTransformerComponent /
    // DataFrameTransformerComponent when a step has no op (SQL this warehouse can't do portably), or the project's copy
    // of the library is too old for one of the ops -- the backend answers 409 ops_not_in_library then.
    let target: Awaited<ReturnType<typeof assetsApi.getWarehouseTarget>> | null = null;
    try {
      target = await assetsApi.getWarehouseTarget(projectId, assetKey);
    } catch {
      target = null;
    }
    const useWarehouse = !!(target?.warehouse && target.supported && target.dialect);
    const conversion = useWarehouse ? newStepOps('warehouse', target!.dialect as WarehouseDialect) : newStepOps('polars');
    let fallbackReason: string | null = null;
    if (target?.warehouse && !useWarehouse) {
      fallbackReason = `${assetName} lives in a warehouse, but ${target.reason ? target.reason.charAt(0).toLowerCase() + target.reason.slice(1) : 'its connection is unknown'} This asset uses the SQL transformer.`;
    } else if (conversion.unsupportedSteps.length > 0) {
      fallbackReason = useWarehouse
        ? `${conversion.unsupportedSteps.join(', ')} can't be written as ${target!.dialect} SQL yet, so this asset uses the SQL transformer.`
        : `${conversion.unsupportedSteps.join(', ')} has no pipeline step, so this asset uses the older transformer component.`;
    }
    if (!fallbackReason) {
      setSaving(true);
      for (let attempt = 0; ; attempt++) {
        try {
          const updatedProject = await assetsApi.createPipelineAsset(projectId, {
            sourceAssetKey: assetKey, newAssetName: newAssetName.trim(), operations: conversion.operations,
            engine: useWarehouse ? 'warehouse' : 'polars', check_later: true,
          });
          if (onTransformerCreated && updatedProject) onTransformerCreated(updatedProject);
          // The box is on the map. Reading the project, which says what it makes, takes seconds and nobody has to wait for it.
          const called = stepTitle(newAssetName.trim());
          void projectsApi.regenerateAssets(projectId, false).then((p) => onTransformerCreated?.(p))
            .catch((e) => notify.problem(e, { title: `${called} is saved, but the project doesn’t load` }));
          notify.success(`Added ${stepTitle(newAssetName.trim())}`);
          const createdAssetKey = newAssetName.trim().replace(/-/g, '_').replace(/ /g, '_').toLowerCase();
          if (onHandoffToAutoML || onHandoffToJoin) setJustSavedAssetKey(createdAssetKey);
          else handleClose();
          break;
        } catch (err: any) {
          const detail = err?.response?.data?.detail;
          if (detail?.code !== 'ops_not_in_library') {
            notify.error(`Failed to create asset: ${detail?.message || detail || err.message}`);
            setSaving(false);
            return;
          }
          // Offer the upgrade once; saying no (or a failed upgrade, or an upgrade that still lacks the op) saves
          // with the older transformer component instead.
          if (attempt === 0 && await offerLibraryUpgrade(detail, `Not now saves this asset with the older ${useWarehouse ? 'SQL transformer' : 'transformer component'} instead.`)) {
            continue;
          }
          fallbackReason = `${detail.message} Saved with the older ${useWarehouse ? 'SQL transformer' : 'transformer component'} for now.`;
          break;
        }
      }
      if (!fallbackReason) {
        setSaving(false);
        return;
      }
    }
    // The older transformer components have no form of the ordered steps: say so instead of saving without them.
    const orderedLabels = orderedSteps.filter(isComplete).map((st) => describeStep(st).label);
    if (orderedLabels.length > 0) {
      notify.error(`Nothing was saved: ${orderedLabels.join(', ')} can only be saved as a pipeline step, and this recipe can't be one here. Remove ${orderedLabels.length > 1 ? 'those steps' : 'that step'} to save it with the older transformer.`);
      setSaving(false);
      return;
    }
    notify.info(fallbackReason!);

    setSaving(true);
    try {
      const transformConfig: TransformConfig = {
        columnsToKeep: selectedColumns.size < (data?.columns?.length || 0) ? Array.from(selectedColumns) : null,
        columnsToDrop: columnsToDrop.size > 0 ? Array.from(columnsToDrop) : null,
        columnRenames: Object.keys(columnRenames).length > 0 ? columnRenames : null,
        filters: filters,
        dropDuplicates: dropDuplicates,
        dropNA: dropNA,
        fillNAValue: fillNAValue || null,
        sortBy: sortColumns.length > 0 ? sortColumns : null,
        sortAscending: sortAscending,
        groupBy: groupByColumns.length > 0 ? groupByColumns : null,
        aggregations: Object.keys(aggregations).length > 0 ? aggregations : null,
        stringOperations: stringOperations.length > 0 ? stringOperations : null,
        stringReplace: null, // TODO: Add UI
        calculatedColumns: Object.keys(calculatedColumns).length > 0 ? calculatedColumns : null,
        pivotConfig: pivotConfig as { index: string; columns: string; values: string; aggfunc: string } | null,
        unpivotConfig: unpivotConfig as { id_vars: string[]; value_vars: string[]; var_name: string; value_name: string } | null,
        limitRows: limitRows,
        replaceOps: replaceOps.filter((o) => o.column && o.find).length > 0
          ? replaceOps.filter((o) => o.column && o.find) : null,
        splitOps: splitOps.filter((o) => o.column && o.delimiter && o.into).length > 0
          ? splitOps.filter((o) => o.column && o.delimiter && o.into) : null,
        windowOps: windowOps.filter((o) => o.orderBy && o.into).length > 0
          ? windowOps.filter((o) => o.orderBy && o.into) : null,
        countMatchOps: countMatchOps.filter((o) => o.column && o.into && o.value).length > 0
          ? countMatchOps.filter((o) => o.column && o.into && o.value) : null,
        caseWhenOps: caseWhenOps.filter((o) => o.into && o.branches.some(b => b.column && b.value)).length > 0
          ? caseWhenOps.filter((o) => o.into && o.branches.some(b => b.column && b.value)) : null,
        concatOps: concatOps.filter((o) => o.into && o.columns).length > 0
          ? concatOps.filter((o) => o.into && o.columns) : null,
        dateExtractOps: dateExtractOps.filter((o) => o.column && o.into).length > 0
          ? dateExtractOps.filter((o) => o.column && o.into) : null,
        substringOps: substringOps.filter((o) => o.column && o.into).length > 0
          ? substringOps.filter((o) => o.column && o.into) : null,
        numericOps: numericOps.filter((o) => o.column && o.into).length > 0
          ? numericOps.filter((o) => o.column && o.into) : null,
        sampleConfig: sampleConfig && (sampleConfig.n || sampleConfig.fraction)
          ? sampleConfig : null,
        binOps: binOps.filter((o) => o.column && o.into && o.boundaries).length > 0
          ? binOps.filter((o) => o.column && o.into && o.boundaries) : null,
        dedupeSubset: dedupeSubset && dedupeSubset.subsetCols ? dedupeSubset : null,
        cumsumOps: cumsumOps.filter((o) => o.column && o.into && o.orderBy).length > 0
          ? cumsumOps.filter((o) => o.column && o.into && o.orderBy) : null,
        fillDirectionOps: fillDirectionOps.filter((o) => o.column && o.orderBy).length > 0
          ? fillDirectionOps.filter((o) => o.column && o.orderBy) : null,
      } as TransformConfig & Record<string, any>;

      // Call API to create new transformer asset
      dbg('[DataPreviewModal] Creating transformer with sourceAssetKey:', assetKey);
      dbg('[DataPreviewModal] Transform config:', transformConfig);
      expectSteps();
      const updatedProject = await assetsApi.createTransformerAsset(projectId, {
        sourceAssetKey: assetKey,
        newAssetName: newAssetName.trim(),
        transformConfig,
      });

      // Notify parent component to update project state
      if (onTransformerCreated && updatedProject) {
        onTransformerCreated(updatedProject);
      }

      notify.success(`Added ${stepTitle(newAssetName)}`);
      // The backend derives the real Dagster asset key the same way
      // SqlTransformConfigStep does client-side (component_id =
      // newAssetName.replace('-','_').replace(' ','_').lower()) --
      // see create_transformer_asset in assets.py.
      const createdAssetKey = newAssetName.trim().replace(/-/g, '_').replace(/ /g, '_').toLowerCase();
      if (onHandoffToAutoML || onHandoffToJoin) {
        setJustSavedAssetKey(createdAssetKey);
      } else {
        handleClose();
      }
    } catch (err: any) {
      notify.error(`Failed to create asset: ${err.message}`);
    } finally {
      setSaving(false);
    }
  };

  const handleClose = () => {
    setData(null);
    setError(null);
    setMode('view');
    setSelectedColumns(new Set());
    setFilters([]);
    setNewAssetName('');
    setDropDuplicates(false);
    setDropNA(false);
    setFillNAValue('');
    setSortColumns([]);
    setSortAscending(true);
    setGroupByColumns([]);
    setAggregations({});
    setColumnRenames({});
    setColumnsToDrop(new Set());
    setStringOperations([]);
    setCalculatedColumns({});
    setNewCalcColName('');
    setNewCalcColExpr('');
    setPivotConfig(null);
    setUnpivotConfig(null);
    setOrderedSteps([]);
    setBaseStepView(null);
    setEditingBaseOp(null);
    setExpandedSections(new Set());
    setFoldedEmpty(new Set());
    onClose();
  };

  const displayData = baseStepView !== null
    ? (baseStepData ?? data ?? { success: false, error: 'Loading this step…' } as AssetDataPreview)
    : mode === 'transform' ? transformedData : data;

  // Column-profile-driven suggestions, recomputed live off whatever's
  // CURRENTLY on screen (not the original raw data) -- fixing the
  // underlying issue (e.g. applying the trim suggestion) makes that
  // suggestion vanish on its own next render, same as it disappearing for
  // any other reason data changed shape.
  const columnSuggestions: TransformSuggestion[] = useMemo(() => {
    if (mode !== 'transform' || !displayData?.success || !displayData.data || !displayData.columns) return [];
    // What is added goes at the end, so nothing is suggested for the data halfway.
    if (baseStepView !== null && baseStepView < baseOps.length - 1) return [];
    const rows = displayData.data;
    const cols = displayData.columns;
    // Follow-ons: what usually comes next after a step already in the recipe.
    const followOns: TransformSuggestion[] = [];
    if (groupByColumns.length > 0 && sortColumns.length === 0) {
      const measure = cols.find((c) => !groupByColumns.includes(c) && rows.some((r) => typeof r[c] === 'number'));
      if (measure) {
        followOns.push({
          id: `follow-sort-${measure}`, column: measure,
          title: `Sort by "${measure}", largest first`,
          description: 'Puts the biggest groups at the top of the summary.',
          action: { type: 'sort', column: measure, ascending: false },
        });
      }
    }
    return [
      ...followOns,
      ...computeStepSuggestions(rows, cols, orderedSteps),
      ...computeColumnSuggestions(rows, cols, displayData.dtypes ?? undefined),
    ].filter((s) => !dismissedSuggestionIds.has(s.id));
  }, [mode, displayData, dismissedSuggestionIds, groupByColumns, sortColumns, orderedSteps]);

  const selectionSuggestions: TransformSuggestion[] = useMemo(() => {
    if (!selectionPopover) return [];
    return computeSelectionSuggestions(
      selectionPopover.column, selectionPopover.cellValue, selectionPopover.selectedText,
      selectionPopover.startOffset, selectionPopover.endOffset,
    );
  }, [selectionPopover]);

  // Recipe steps — flat, ordered list of every op currently configured, in
  // the order they're actually applied by the preview useMemo. Order MUST
  // match useMemo so the step counter (previewAtStep) lines up.
  const recipeSteps: RecipeStep[] = useMemo(() => {
    const steps: RecipeStep[] = [];
    // 1. filters
    filters.forEach((f, i) => {
      if (!f.column || !(f.value ?? '').trim()) return;
      const sym = { equals: '=', not_equals: '≠', contains: 'contains', not_contains: 'not contains', greater_than: '>', less_than: '<' }[f.operator] || f.operator;
      steps.push({
        id: `filter-${i}`,
        icon: 'filter',
        label: `Filter`,
        detail: `${f.column} ${sym} ${f.value}`,
        onRemove: () => setFilters((arr) => arr.filter((_, j) => j !== i)),
      });
    });
    // 2. drop duplicates
    if (dropDuplicates) {
      steps.push({ id: 'dedupe', icon: 'wand', label: 'Drop duplicates', onRemove: () => setDropDuplicates(false) });
    }
    // 3. drop NA
    if (dropNA) {
      steps.push({ id: 'dropna', icon: 'wand', label: 'Drop rows with NA', onRemove: () => setDropNA(false) });
    }
    // 4. fill NA
    if (fillNAValue) {
      steps.push({ id: 'fillna', icon: 'wand', label: 'Fill NA', detail: `with "${fillNAValue}"`, onRemove: () => setFillNAValue('') });
    }
    // 5. group by (+ optional aggregations; none = distinct groups)
    if (groupByColumns.length > 0 || Object.keys(aggregations).length > 0) {
      const aggCount = Object.keys(aggregations).length;
      steps.push({
        id: 'group', icon: 'group', label: groupByColumns.length > 0 ? 'Group by' : 'Aggregate',
        detail: groupByColumns.length === 0
          ? `${Object.entries(aggregations).map(([c, f]) => `${f}(${c})`).join(', ')} · whole table`
          : aggCount > 0 ? `${groupByColumns.join(', ')} · ${aggCount} calculation${aggCount === 1 ? '' : 's'}` : `${groupByColumns.join(', ')} · distinct values`,
        onRemove: () => { setGroupByColumns([]); setAggregations({}); },
      });
    }
    // 6. sort
    if (sortColumns.length > 0) {
      steps.push({ id: 'sort', icon: 'sort', label: `Sort ${sortAscending ? 'ASC' : 'DESC'}`, detail: sortColumns.join(', '), onRemove: () => setSortColumns([]) });
    }
    // 7. column renames
    if (Object.keys(columnRenames).length > 0) {
      steps.push({
        id: 'rename', icon: 'cols', label: 'Rename columns',
        detail: Object.entries(columnRenames).map(([k, v]) => `${k}→${v}`).join(', '),
        onRemove: () => setColumnRenames({}),
      });
    }
    // 7b. ordered steps
    orderedSteps.forEach((step, i) => {
      if (!isComplete(step)) return;
      const { label, detail } = describeStep(step);
      steps.push({
        id: `${step.kind}-${i}`, icon: step.kind === 'topN' ? 'play' : step.kind === 'explode' ? 'arrows' : 'calc', label, detail,
        onRemove: () => setOrderedSteps((arr) => arr.filter((_, j) => j !== i)),
      });
    });
    // 8. replace
    replaceOps.forEach((op, i) => {
      if (!op.column || !op.find) return;
      steps.push({ id: `replace-${i}`, icon: 'rotate', label: `Replace in ${op.column}`, detail: `"${op.find}" → "${op.replace}"`, onRemove: () => setReplaceOps((arr) => arr.filter((_, j) => j !== i)) });
    });
    // 9. split
    splitOps.forEach((op, i) => {
      if (!op.column || !op.delimiter || !op.into) return;
      steps.push({ id: `split-${i}`, icon: 'arrows', label: `Split ${op.column}`, detail: `on "${op.delimiter}" → ${op.into}`, onRemove: () => setSplitOps((arr) => arr.filter((_, j) => j !== i)) });
    });
    // 10. case-when
    caseWhenOps.forEach((op, i) => {
      if (!op.into) return;
      steps.push({ id: `case-${i}`, icon: 'filter', label: `Case-When → ${op.into}`, detail: `${op.branches.length} branch${op.branches.length === 1 ? '' : 'es'}`, onRemove: () => setCaseWhenOps((arr) => arr.filter((_, j) => j !== i)) });
    });
    // 11. concat
    concatOps.forEach((op, i) => {
      if (!op.into) return;
      steps.push({ id: `concat-${i}`, icon: 'arrows', label: `Concat → ${op.into}`, detail: op.columns.replace(/,/g, ` [${op.separator}] `), onRemove: () => setConcatOps((arr) => arr.filter((_, j) => j !== i)) });
    });
    // 12. date extract
    dateExtractOps.forEach((op, i) => {
      if (!op.column || !op.into) return;
      steps.push({ id: `date-${i}`, icon: 'calc', label: `Extract ${op.part} → ${op.into}`, detail: `from ${op.column}`, onRemove: () => setDateExtractOps((arr) => arr.filter((_, j) => j !== i)) });
    });
    // 13. substring
    substringOps.forEach((op, i) => {
      if (!op.column || !op.into) return;
      const lenPart = op.length === null || op.length === undefined ? 'to end' : `for ${op.length}`;
      steps.push({ id: `substr-${i}`, icon: 'wand', label: `Substring → ${op.into}`, detail: `from ${op.column} @ ${op.start} ${lenPart}`, onRemove: () => setSubstringOps((arr) => arr.filter((_, j) => j !== i)) });
    });
    // 14. numeric ops
    numericOps.forEach((op, i) => {
      if (!op.column || !op.into) return;
      const label = { round: 'Round', floor: 'Floor', ceil: 'Ceil', abs: 'Abs' }[op.op] || op.op;
      const detail = op.op === 'round' ? `${op.column} @ ${op.digits}dp` : op.column;
      steps.push({ id: `num-${i}`, icon: 'calc', label: `${label} → ${op.into}`, detail, onRemove: () => setNumericOps((arr) => arr.filter((_, j) => j !== i)) });
    });
    // 15a. bin
    binOps.forEach((op, i) => {
      if (!op.column || !op.into || !op.boundaries) return;
      steps.push({
        id: `bin-${i}`, icon: 'calc', label: `Bin ${op.column} → ${op.into}`,
        detail: `bounds: [${op.boundaries}]`,
        onRemove: () => setBinOps((arr) => arr.filter((_, j) => j !== i)),
      });
    });
    // 15b. dedupe subset
    if (dedupeSubset && dedupeSubset.subsetCols) {
      steps.push({
        id: 'dedupe-subset', icon: 'wand', label: `Dedupe (keep ${dedupeSubset.keep})`,
        detail: `by ${dedupeSubset.subsetCols}`,
        onRemove: () => setDedupeSubset(null),
      });
    }
    // 15c. cumsum
    cumsumOps.forEach((op, i) => {
      if (!op.column || !op.into || !op.orderBy) return;
      steps.push({
        id: `cumsum-${i}`, icon: 'sigma', label: `Cumsum ${op.column} → ${op.into}`,
        detail: `order by ${op.orderBy}${op.partitionBy ? ` per (${op.partitionBy})` : ''}`,
        onRemove: () => setCumsumOps((arr) => arr.filter((_, j) => j !== i)),
      });
    });
    // 15d. fill forward/backward
    fillDirectionOps.forEach((op, i) => {
      if (!op.column || !op.orderBy) return;
      steps.push({
        id: `fill-${i}`, icon: 'wand', label: `${op.direction === 'ffill' ? 'Forward-fill' : 'Backward-fill'} ${op.column}`,
        detail: `order by ${op.orderBy}${op.partitionBy ? ` per (${op.partitionBy})` : ''}`,
        onRemove: () => setFillDirectionOps((arr) => arr.filter((_, j) => j !== i)),
      });
    });
    // 15. count matching
    countMatchOps.forEach((op, i) => {
      if (!op.into) return;
      steps.push({ id: `count-${i}`, icon: 'sigma', label: `Count matching → ${op.into}`, detail: `where ${op.column} ${op.operator} ${op.value}${op.partitionBy ? ` per (${op.partitionBy})` : ''}`, onRemove: () => setCountMatchOps((arr) => arr.filter((_, j) => j !== i)) });
    });
    // 16. window
    windowOps.forEach((op, i) => {
      if (!op.orderBy || !op.into) return;
      const kindLabel = { rank: 'Rank', dense_rank: 'Dense rank', row_number: 'Row number' }[op.kind] || op.kind;
      steps.push({ id: `window-${i}`, icon: 'rank', label: `${kindLabel} → ${op.into}`, detail: `by ${op.orderBy} ${op.orderAsc ? 'ASC' : 'DESC'}${op.partitionBy ? ` per (${op.partitionBy})` : ''}`, onRemove: () => setWindowOps((arr) => arr.filter((_, j) => j !== i)) });
    });
    // 17. string ops
    stringOperations.forEach((op, i) => {
      steps.push({ id: `strop-${i}`, icon: 'wand', label: `${op.operation} ${op.column}`, onRemove: () => setStringOperations((arr) => arr.filter((_, j) => j !== i)) });
    });
    // 18. calculated columns
    Object.entries(calculatedColumns).forEach(([name, expr]) => {
      steps.push({
        id: `calc-${name}`, icon: 'calc', label: `Calc → ${name}`, detail: expr,
        onRemove: () => setCalculatedColumns((prev) => { const next = { ...prev }; delete next[name]; return next; }),
      });
    });
    // 19. drop columns (via column-menu Hide action)
    if (columnsToDrop.size > 0) {
      steps.push({ id: 'dropcols', icon: 'cols', label: 'Drop columns', detail: Array.from(columnsToDrop).join(', '), onRemove: () => setColumnsToDrop(new Set()) });
    }
    // 19b. Column-selection filter (checkboxes in Columns accordion). Only
    // shows up if at least one column has been unchecked. Restoring means
    // adding every original column back to the set.
    if (data?.columns && selectedColumns.size > 0 && selectedColumns.size < data.columns.length) {
      const unchecked = data.columns.filter((c) => !selectedColumns.has(c));
      steps.push({
        id: 'colselect',
        icon: 'cols',
        label: 'Hide columns',
        detail: unchecked.join(', '),
        onRemove: () => setSelectedColumns(new Set(data.columns)),
      });
    }
    // 20. pivot / unpivot
    if (pivotConfig) {
      steps.push({ id: 'pivot', icon: 'arrows', label: 'Pivot', onRemove: () => setPivotConfig(null) });
    }
    if (unpivotConfig) {
      steps.push({ id: 'unpivot', icon: 'arrows', label: 'Unpivot', onRemove: () => setUnpivotConfig(null) });
    }
    // 21. sample
    if (sampleConfig && (sampleConfig.n || sampleConfig.fraction)) {
      steps.push({
        id: 'sample', icon: 'wand', label: 'Sample',
        detail: sampleConfig.n ? `${sampleConfig.n} rows` : `${(sampleConfig.fraction ?? 0) * 100}%`,
        onRemove: () => setSampleConfig(null),
      });
    }
    // 22. limit
    if (limitRows !== null && limitRows > 0) {
      steps.push({ id: 'limit', icon: 'play', label: 'Limit', detail: `${limitRows} rows`, onRemove: () => setLimitRows(null) });
    }
    const newSteps = steps.map((st) => {
      const sec = sectionForStep(st.id);
      return sec ? { ...st, onEdit: () => revealSection(sec) } : st;
    });
    const savedSteps: RecipeStep[] = baseOps.map((op, i) => {
      const d = describeOp(op);
      const editable = isEditableOp(op, pipelineEngine);
      return {
        id: `saved-${i}`, icon: d.icon, label: d.label, detail: d.detail, from: d.from, saved: true, locked: !editable,
        onEdit: editable ? () => setEditingBaseOp(i) : undefined,
        onRemove: editable ? () => setBaseOps((arr) => arr.filter((_, j) => j !== i)) : undefined,
      };
    });
    return [...savedSteps, ...newSteps];
  }, [baseOps, pipelineEngine, filters, dropDuplicates, dropNA, fillNAValue, groupByColumns, aggregations, sortColumns, sortAscending, columnRenames, replaceOps, splitOps, caseWhenOps, concatOps, dateExtractOps, substringOps, numericOps, countMatchOps, windowOps, stringOperations, calculatedColumns, columnsToDrop, pivotConfig, unpivotConfig, sampleConfig, limitRows, binOps, dedupeSubset, cumsumOps, fillDirectionOps, orderedSteps, selectedColumns, data]);

  // ---- Closing: never throw away steps without asking ----
  /** Steps added or changed in this session and not saved yet. */
  const unsavedStepCount = () => {
    const added = recipeSteps.filter((st) => !st.saved).length;
    const draftSteps = orderedSteps.filter((st) => !isComplete(st)).length; // started but not filled in yet
    const savedChanged = JSON.stringify(baseOps) !== JSON.stringify(existingPipeline?.operations ?? []) ? 1 : 0;
    return added + draftSteps + savedChanged;
  };
  const closingRef = React.useRef(false);
  /** The editor's ×, Escape and a click outside all come here; a save closes through handleClose directly. */
  const requestClose = async () => {
    if (closingRef.current) return;
    const n = unsavedStepCount();
    if (n > 0) {
      closingRef.current = true;
      try {
        const discard = await confirmDialog(
          `You have ${n} step${n === 1 ? '' : 's'} that ${n === 1 ? "hasn't" : "haven't"} been saved. Close the editor and lose ${n === 1 ? 'it' : 'them'}?`,
          { title: 'Discard unsaved steps?', destructive: true, confirmLabel: 'Discard and close', cancelLabel: 'Keep editing' },
        );
        if (!discard) return;
      } finally {
        closingRef.current = false;
      }
    }
    handleClose();
  };

  // ---- Sidebar layout: only the sections in use (or just opened) are shown; "Add a step" opens the rest. ----
  /** Something to save, when a pipeline's step is open. */
  const changed = !!existingPipeline && (recipeSteps.some((st) => !st.saved) || JSON.stringify(baseOps) !== JSON.stringify(existingPipeline.operations));
  const mayLeave = async (what: string): Promise<boolean> => {
    const unsaved = recipeSteps.filter((st) => !st.saved).length || (changed ? 1 : 0);
    return unsaved === 0 || await confirmDialog(`${what}? ${unsaved === 1 ? 'The change you made here isn\'t' : `The ${unsaved} changes you made here aren't`} saved yet.`, { title: 'Not saved yet', destructive: true, confirmLabel: 'Open it' });
  };
  const sectionsInUse = useMemo(
    () => new Set(recipeSteps.map((st) => sectionForStep(st.id)).filter((x): x is string => !!x)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [recipeSteps],
  );
  const sectionVisible = (id: string) => expandedSections.has(id) || sectionsInUse.has(id) || foldedEmpty.has(id);
  const ALL_SECTIONS = RECIPE_CATALOG.flatMap((g) => g.entries).filter((e) => !e.special).map((e) => e.section);
  const visibleSectionCount = ALL_SECTIONS.filter(sectionVisible).length;
  const ORDERED_KINDS = new Set<string>(STEP_KINDS.map((k) => k.kind));
  const stepColumns = Array.from(new Set([...(data?.columns ?? []), ...orderedSteps.map(createdColumn).filter((c): c is string => !!c)]));
  const stepRows = transformedData?.data ?? data?.data ?? [];

  const pickCatalogStep = (entry: CatalogEntry) => {
    if (entry.special === 'library') { setShowCommunityPicker(true); return; }
    if (entry.special === 'join') { setShowJoinBuilder(true); return; }
    if (ORDERED_KINDS.has(entry.section)) {
      setOrderedSteps((prev) => [...prev, newStep(entry.section as StepKind, stepColumns, stepRows)]);
    } else if (entry.section === 'filters') {
      addFilter();
    }
    revealSection(entry.section);
  };

  /** A column name not already taken. */
  const freshName = (base: string) => {
    const taken = new Set([...stepColumns, ...(displayData?.columns ?? [])]);
    let name = base, n = 2;
    while (taken.has(name)) name = `${base}_${n++}`;
    return name;
  };

  /** The steps a column's menu offers first, chosen by what its values look like (text, numbers, dates, lists,
   *  blanks), each added already aimed at that column. */
  const columnMenuSteps = (col: string): Array<{ label: string; run: () => void }> => {
    const rows = displayData?.data ?? [];
    if (!rows.length) return [];
    const t = columnTraits(col, rows);
    const kind = computeProfile(rows, col, displayData?.dtypes?.[col]).kind;
    const items: Array<{ label: string; run: () => void }> = [];
    const addStep = (k: StepKind) => () => { setOrderedSteps((p) => [...p, stepForColumn(k, col, stepColumns, rows)]); revealSection(k); };
    const isText = kind === 'string' && !t.numericText;
    const isNumber = kind === 'numeric' || t.numbers || t.numericText;
    if (t.numericText) items.push({ label: 'Make it a number column', run: addStep('cast') });
    if (t.dateText) items.push({ label: 'Read as dates', run: addStep('parseDate') });
    if (kind === 'date' || t.dateText) {
      items.push({ label: 'Year, month or weekday', run: () => { setDateExtractOps((p) => [...p, { column: col, part: 'year', into: freshName(`${col}_year`) }]); revealSection('dateExtract'); } });
    }
    if (t.listDelimiter) items.push({ label: `One row per item (split on "${t.listDelimiter.delimiter}")`, run: addStep('explode') });
    if (isText && !t.dateText) {
      items.push({ label: 'Find and replace', run: () => { setReplaceOps((p) => [...p, { column: col, find: '', replace: '' }]); revealSection('replace'); } });
      const delim = ['-', '/', '_', '|', ' '].find((d) => rows.filter((r) => String(r[col] ?? '').includes(d)).length >= rows.length * 0.6) ?? '-';
      items.push({ label: 'Split into columns', run: () => { setSplitOps((p) => [...p, { column: col, delimiter: delim, into: `${freshName(`${col}_1`)},${freshName(`${col}_2`)}` }]); revealSection('split'); } });
      items.push({ label: 'Trim spaces', run: () => handleStringOperation(col, 'trim') });
    }
    if (isNumber && !t.numericText) {
      items.push({ label: 'Round', run: () => { setNumericOps((p) => [...p, { column: col, op: 'round', digits: 2, into: freshName(`${col}_rounded`) }]); revealSection('numeric'); } });
      items.push({ label: 'Bucket into ranges', run: () => { setBinOps((p) => [...p, { column: col, boundaries: '', labels: '', into: freshName(`${col}_band`) }]); revealSection('bin'); } });
      items.push({ label: 'Rank rows by this', run: () => { setWindowOps((p) => [...p, { kind: 'rank', orderBy: col, partitionBy: '', orderAsc: false, into: freshName(`${col}_rank`) }]); revealSection('window'); } });
      items.push({ label: 'Top 3 per group by this', run: addStep('topN') });
      items.push({ label: 'Running total', run: () => { setCumsumOps((p) => [...p, { column: col, partitionBy: '', orderBy: '', orderAsc: true, into: freshName(`${col}_running`) }]); revealSection('cumsum'); } });
    }
    if (t.blanks > 0) {
      items.push({ label: `Fill ${t.blanks} blank${t.blanks === 1 ? '' : 's'} from another column`, run: addStep('coalesce') });
      items.push({ label: 'Fill blanks from the row above', run: () => { setFillDirectionOps((p) => [...p, { column: col, direction: 'ffill', partitionBy: '', orderBy: '' }]); revealSection('fillDir'); } });
    }
    items.push({ label: 'Keep one row per value', run: () => { setDedupeSubset({ subsetCols: col, keep: 'first' }); revealSection('dedupeSubset'); } });
    if (!t.numericText) items.push({ label: 'Change type', run: addStep('cast') });
    return items;
  };

  return (
    <Dialog.Root open={isOpen} onOpenChange={(open) => { if (!open) void requestClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 bg-black/50 z-50" />
        <Dialog.Content
          className="fixed top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 bg-white rounded-lg shadow-xl z-50 w-[95vw] h-[90vh] max-md:w-screen max-md:h-[100dvh] max-md:rounded-none flex flex-col"
          // Whitelist column-picker portals: they render outside Dialog.Content
          // (in document.body) so we can escape overflow + transform ancestors,
          // but Radix's focus-trap / auto-close would otherwise treat clicks
          // and focus in the picker as "outside" the dialog. Same for confirmDialog
          // (e.g. "Upgrade the library and save"), and for the app's notices and status bar: dismissing a toast
          // must not close the editor.
          onInteractOutside={(e) => {
            const t = e.target as HTMLElement | null;
            if (t?.closest?.(KEEP_OPEN_TARGETS)) e.preventDefault();
          }}
          onFocusOutside={(e) => {
            const t = e.target as HTMLElement | null;
            if (t?.closest?.(KEEP_OPEN_TARGETS)) e.preventDefault();
          }}
          onPointerDownOutside={(e) => {
            const t = e.target as HTMLElement | null;
            if (t?.closest?.(KEEP_OPEN_TARGETS)) e.preventDefault();
          }}
        >
          {/* Header */}
          <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200">
            <div className="flex items-center space-x-3">
              <TableIcon className="w-5 h-5 text-blue-600" />
              <div>
                <Dialog.Title className="text-lg font-semibold text-gray-900">
                  {newDbt && existingPipeline ? 'New dbt model' : existingPipeline ? `Edit steps: ${stepTitle(existingPipeline.steps.length > 1 ? existingPipeline.steps.find((st) => st.index === existingPipeline.stepIndex)?.id ?? existingPipeline.componentId : existingPipeline.componentId)}` : `${mode === 'view' ? 'The data' : 'Transform'}: ${stepTitle(assetName)}`}
                </Dialog.Title>
                {existingPipeline && (
                  <div className="text-sm text-gray-600 mt-0.5 flex items-center gap-2 flex-wrap">
                    {existingPipeline.steps.length > 1 && <span>Step {existingPipeline.stepIndex + 1} of {existingPipeline.steps.length} in {stepTitle(existingPipeline.componentId)} ·</span>}
                    <span>Starts from {/^(asset|step) /.test(existingPipeline.sourceLabel) ? `“${stepTitle(existingPipeline.sourceLabel.replace(/^(asset|step) /, ''))}”` : existingPipeline.sourceLabel}</span>
                  </div>
                )}
                {displayData && displayData.success && (
                  <div className="text-sm text-gray-500 mt-1">
                    {loading && <span role="status" className="mr-2 inline-flex items-center gap-1 text-xs"><Loader2 className="h-3 w-3 animate-spin" /> Checking for newer data…</span>}
                    {displayData.row_count?.toLocaleString()} rows × {displayData.column_count} columns
                    {baseStepView !== null && (baseStepLoading
                      ? <span role="status" className="ml-2 inline-flex items-center gap-1 text-xs"><Loader2 className="h-3 w-3 animate-spin" /> Getting the data at that point…</span>
                      : <span className="ml-2 text-primary">{baseStepView < 0 ? 'before any change' : `after: ${recipeSteps[baseStepView]?.label ?? baseStepView + 1}`}</span>)}
                    {displayData.sample_limit && data?.row_count && data.row_count > displayData.sample_limit && (
                      <span className="ml-2 text-amber-600">
                        (showing first {displayData.sample_limit.toLocaleString()} rows)
                      </span>
                    )}
                  </div>
                )}
              </div>
            </div>

            <div className="flex items-center space-x-2">
              {/* Mode Toggle */}
              <div className="flex items-center space-x-1 bg-gray-100 p-1 rounded-lg">
                <button
                  onClick={() => setMode('view')}
                  className={`px-3 py-1.5 text-sm font-medium rounded transition-colors ${
                    mode === 'view'
                      ? 'bg-white text-gray-900 shadow-sm'
                      : 'text-gray-600 hover:text-gray-900'
                  }`}
                >
                  <Eye className="w-4 h-4 inline mr-1.5" />
                  View
                </button>
                {hasTransformerComponent && (
                  <button
                    onClick={() => setMode('transform')}
                    className={`px-3 py-1.5 text-sm font-medium rounded transition-colors ${
                      mode === 'transform'
                        ? 'bg-white text-gray-900 shadow-sm'
                        : 'text-gray-600 hover:text-gray-900'
                    }`}
                  >
                    <Wand2 className="w-4 h-4 inline mr-1.5" />
                    Transform
                  </button>
                )}
                <button
                  onClick={() => setMode('profile')}
                  className={`px-3 py-1.5 text-sm font-medium rounded transition-colors ${
                    mode === 'profile'
                      ? 'bg-white text-gray-900 shadow-sm'
                      : 'text-gray-600 hover:text-gray-900'
                  }`}
                  title="Column-by-column profile with distributions and warnings"
                >
                  <BarChart3 className="w-4 h-4 inline mr-1.5" />
                  Profile
                </button>
              </div>

              <Dialog.Close asChild>
                <button
                  className="p-2 hover:bg-gray-100 rounded-lg transition-colors"
                  aria-label="Close"
                >
                  <X className="w-5 h-5 text-gray-500" />
                </button>
              </Dialog.Close>
            </div>
          </div>

          <div className="flex-1 flex overflow-hidden">
            {/* Transform Controls Sidebar */}
            {mode === 'transform' && (
              <div className={`${opsSidebarCollapsed ? 'w-9' : 'w-80 border-r border-gray-200'} transition-[width] duration-150 flex-shrink-0 flex flex-col overflow-hidden`}>
              {opsSidebarCollapsed ? (
                <FoldedPanel name="Change the data" onClick={() => setOpsSidebarCollapsed(false)} />
              ) : (
              <div className="flex-1 overflow-y-auto p-4 bg-gray-50 flex flex-col">
                <HidePanel className="-mt-1 mb-2 self-end" onClick={() => setOpsSidebarCollapsed(true)} />
                {/* One searchable list of every step (library components and joins included) instead of a long
                    accordion; the sections below show only the steps in use. */}
                <AddStepPicker onPick={pickCatalogStep} />
                <SuggestedNext
                  limit={visibleSectionCount > 0 ? 2 : 4}
                  suggestions={columnSuggestions}
                  onApply={applySuggestion}
                  onDismiss={(id) => setDismissedSuggestionIds((prev) => new Set(prev).add(id))}
                />
                {visibleSectionCount > 0 && (
                  <div className="px-1 mb-1.5 text-[11px] font-semibold uppercase tracking-wide text-gray-400">Your steps</div>
                )}
                {visibleSectionCount === 0 && (
                  <p className="px-1 mb-2 text-xs text-gray-500 leading-relaxed">
                    Add a step above, pick one from a column's <ChevronDown className="inline w-3 h-3" /> menu, or take a
                    suggestion. {baseOps.length ? 'The steps it has are in the recipe.' : 'Your steps show here.'}
                  </p>
                )}
                <div className="space-y-2 flex-1">
                  {/* Accordion Section: Column Selection */}
                  <div id="section-columns" className={`border border-gray-200 rounded-lg bg-white overflow-hidden${sectionVisible('columns') ? '' : ' hidden'}`}>
                    <button
                      onClick={() => toggleSection('columns')}
                      className="w-full px-4 py-3 flex items-center justify-between hover:bg-gray-50 transition-colors"
                    >
                      <div className="flex items-center space-x-2">
                        <Columns3 className="w-4 h-4 text-blue-600" />
                        <span className="text-sm font-semibold text-gray-900">Columns</span>
                        <span className="text-xs text-gray-500">
                          {(displayData?.columns?.length ?? data?.columns?.length) || 0}
                        </span>
                      </div>
                      {expandedSections.has('columns') ? (
                        <ChevronDown className="w-4 h-4 text-gray-500" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-gray-500" />
                      )}
                    </button>
                    {expandedSections.has('columns') && (
                      <div className="px-4 pb-3 border-t border-gray-100">
                        <div className="space-y-1 max-h-72 overflow-y-auto mt-3">
                          {/* Show the CURRENT columns — post-transform in transform
                              mode, so group-by output is reflected here — with the
                              inline compact profile from ColumnProfileStrip. Users
                              can toggle input columns via the checkbox when the
                              column exists in the source data; derived/aggregation
                              outputs are shown without a checkbox. */}
                          {(displayData?.columns ?? data?.columns ?? []).map((col) => {
                            const isInputCol = !!data?.columns?.includes(col);
                            const dtype = displayData?.dtypes?.[col] ?? data?.dtypes?.[col];
                            return (
                              <div key={col} className="hover:bg-gray-50 rounded px-1.5 py-1">
                                <div className="flex items-center gap-2">
                                  {isInputCol ? (
                                    <input
                                      type="checkbox"
                                      checked={selectedColumns.has(col)}
                                      onChange={() => toggleColumn(col)}
                                      className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500 flex-shrink-0"
                                      title="Include this column in the output"
                                    />
                                  ) : (
                                    <span className="w-4 h-4 flex-shrink-0" title="Derived / aggregation output" />
                                  )}
                                  <span className="text-sm text-gray-700 flex-1 truncate" title={col}>{col}</span>
                                  {dtype && <span className="text-[10px] text-gray-500" title={dtype}>{columnTypeWord(dtype) ?? dtype}</span>}
                                </div>
                                {displayData?.data && (
                                  <div className="pl-6">
                                    <ColumnProfileStrip
                                      rows={displayData.data}
                                      column={col}
                                      dtype={dtype}
                                      compact
                                    />
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Accordion Section: Filters */}
                  <div id="section-filters" className={`border border-gray-200 rounded-lg bg-white overflow-hidden${sectionVisible('filters') ? '' : ' hidden'}`}>
                    <button
                      onClick={() => toggleSection('filters')}
                      className="w-full px-4 py-3 flex items-center justify-between hover:bg-gray-50 transition-colors"
                    >
                      <div className="flex items-center space-x-2">
                        <Filter className="w-4 h-4 text-blue-600" />
                        <span className="text-sm font-semibold text-gray-900">Filters</span>
                        {filters.length > 0 && (
                          <span className="text-xs bg-blue-100 text-blue-700 px-2 py-0.5 rounded-full">
                            {filters.length}
                          </span>
                        )}
                      </div>
                      {expandedSections.has('filters') ? (
                        <ChevronDown className="w-4 h-4 text-gray-500" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-gray-500" />
                      )}
                    </button>
                    {expandedSections.has('filters') && (
                      <div className="px-4 pb-3 border-t border-gray-100">
                        <button
                          onClick={addFilter}
                          className="w-full mt-3 mb-3 text-xs text-blue-600 hover:text-blue-700 font-medium px-3 py-2 border border-blue-200 rounded-lg hover:bg-blue-50 transition-colors"
                        >
                          + Add Filter
                        </button>
                        {hasFilterExpression && (
                          <div className="mb-3 p-3 bg-yellow-50 border border-yellow-200 rounded-lg">
                            <div className="flex items-start space-x-2">
                              <AlertCircle className="w-4 h-4 text-yellow-600 mt-0.5 flex-shrink-0" />
                              <div className="flex-1">
                                <p className="text-xs font-semibold text-yellow-900 mb-1">
                                  Existing Filter Expression Detected
                                </p>
                                <p className="text-xs text-yellow-800 mb-2">
                                  This component has a filter expression that cannot be edited in the visual editor:
                                </p>
                                <code className="block text-xs bg-yellow-100 text-yellow-900 px-2 py-1 rounded border border-yellow-300 mb-2 font-mono">
                                  {filterExpressionValue}
                                </code>
                                <p className="text-xs text-yellow-800">
                                  To modify this filter, edit it in the component config modal. Any new filters created here will be separate.
                                </p>
                              </div>
                            </div>
                          </div>
                        )}
                        <div className="space-y-3">
                          {filters.map((filter, idx) => (
                            <div key={idx} className="border border-gray-200 rounded-lg p-3 bg-gray-50 space-y-2">
                              <div className="flex items-center justify-between">
                                <span className="text-xs font-medium text-gray-700">Filter {idx + 1}</span>
                                <button
                                  onClick={() => removeFilter(idx)}
                                  className="text-red-600 hover:text-red-700"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                              <select
                                value={filter.column}
                                onChange={(e) => updateFilter(idx, { column: e.target.value })}
                                className="w-full text-sm border border-gray-300 rounded px-2 py-1.5 bg-white"
                              >
                                {data?.columns?.map((col) => (
                                  <option key={col} value={col}>{col}</option>
                                ))}
                              </select>
                              <select
                                value={filter.operator}
                                onChange={(e) => updateFilter(idx, { operator: e.target.value as any })}
                                className="w-full text-sm border border-gray-300 rounded px-2 py-1.5 bg-white"
                              >
                                <option value="equals">Equals</option>
                                <option value="not_equals">Not Equals</option>
                                <option value="contains">Contains</option>
                                <option value="not_contains">Does Not Contain</option>
                                <option value="greater_than">Greater Than</option>
                                <option value="less_than">Less Than</option>
                              </select>
                              <input
                                type="text"
                                value={filter.value}
                                onChange={(e) => updateFilter(idx, { value: e.target.value })}
                                placeholder="Filter value..."
                                className="w-full text-sm border border-gray-300 rounded px-2 py-1.5 bg-white"
                              />
                            </div>
                          ))}
                          {filters.length === 0 && (
                            <p className="text-xs text-gray-500 italic text-center py-2">No filters applied</p>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Accordion Section: Row Operations */}
                  <div id="section-rows" className={`border border-gray-200 rounded-lg bg-white overflow-hidden${sectionVisible('rows') ? '' : ' hidden'}`}>
                    <button
                      onClick={() => toggleSection('rows')}
                      className="w-full px-4 py-3 flex items-center justify-between hover:bg-gray-50 transition-colors"
                    >
                      <div className="flex items-center space-x-2">
                        <RotateCw className="w-4 h-4 text-blue-600" />
                        <span className="text-sm font-semibold text-gray-900">Row Operations</span>
                      </div>
                      {expandedSections.has('rows') ? (
                        <ChevronDown className="w-4 h-4 text-gray-500" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-gray-500" />
                      )}
                    </button>
                    {expandedSections.has('rows') && (
                      <div className="px-4 pb-3 border-t border-gray-100">
                        <div className="space-y-2 mt-3">
                          <label className="flex items-center space-x-2 cursor-pointer hover:bg-gray-50 p-1.5 rounded">
                            <input
                              type="checkbox"
                              checked={dropDuplicates}
                              onChange={(e) => setDropDuplicates(e.target.checked)}
                              className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500"
                            />
                            <span className="text-sm text-gray-700">Drop Duplicates</span>
                          </label>
                          <label className="flex items-center space-x-2 cursor-pointer hover:bg-gray-50 p-1.5 rounded">
                            <input
                              type="checkbox"
                              checked={dropNA}
                              onChange={(e) => setDropNA(e.target.checked)}
                              className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500"
                            />
                            <span className="text-sm text-gray-700">Drop Rows with NA</span>
                          </label>
                          <div className="pt-2">
                            <label className="text-xs text-gray-600 mb-1 block">Fill NA with value:</label>
                            <input
                              type="text"
                              value={fillNAValue}
                              onChange={(e) => setFillNAValue(e.target.value)}
                              placeholder="e.g., 0 or N/A"
                              className="w-full text-sm border border-gray-300 rounded px-2 py-1.5"
                            />
                          </div>
                          <div className="pt-2">
                            <label className="text-xs text-gray-600 mb-1 block">Limit rows (top N):</label>
                            <input
                              type="number"
                              min={1}
                              value={limitRows ?? ''}
                              onChange={(e) => {
                                const raw = e.target.value.trim();
                                setLimitRows(raw === '' ? null : Math.max(1, parseInt(raw, 10) || 1));
                              }}
                              placeholder="e.g., 100 (leave blank for all)"
                              className="w-full text-sm border border-gray-300 rounded px-2 py-1.5"
                            />
                            <p className="text-[11px] text-gray-500 mt-1">
                              Applies after sort/filter; SQL mode compiles to LIMIT N.
                            </p>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>

                  {STEP_KINDS.map(({ kind }) => (
                    <RecipeStepSection
                      key={kind}
                      kind={kind}
                      steps={orderedSteps}
                      setSteps={setOrderedSteps}
                      columns={stepColumns}
                      rows={stepRows}
                      expanded={expandedSections.has(kind)}
                      onToggle={() => toggleSection(kind)}
                      hidden={!sectionVisible(kind)}
                    />
                  ))}

                  {/* Accordion Section: Sorting */}
                  <div id="section-sorting" className={`border border-gray-200 rounded-lg bg-white overflow-hidden${sectionVisible('sorting') ? '' : ' hidden'}`}>
                    <button
                      onClick={() => toggleSection('sorting')}
                      className="w-full px-4 py-3 flex items-center justify-between hover:bg-gray-50 transition-colors"
                    >
                      <div className="flex items-center space-x-2">
                        <ArrowDownUp className="w-4 h-4 text-blue-600" />
                        <span className="text-sm font-semibold text-gray-900">Sorting</span>
                        {sortColumns.length > 0 && (
                          <span className="text-xs bg-blue-100 text-blue-700 px-2 py-0.5 rounded-full">
                            {sortColumns.length}
                          </span>
                        )}
                      </div>
                      {expandedSections.has('sorting') ? (
                        <ChevronDown className="w-4 h-4 text-gray-500" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-gray-500" />
                      )}
                    </button>
                    {expandedSections.has('sorting') && (
                      <div className="px-4 pb-3 border-t border-gray-100">
                        <div className="space-y-2 mt-3">
                          <label className="text-xs text-gray-600 mb-1 block">Sort by columns:</label>
                          <select
                            multiple
                            value={sortColumns}
                            onChange={(e) => setSortColumns(Array.from(e.target.selectedOptions, option => option.value))}
                            className="w-full text-sm border border-gray-300 rounded px-2 py-1.5 h-24"
                          >
                            {data?.columns?.map((col) => (
                              <option key={col} value={col}>{col}</option>
                            ))}
                          </select>
                          <label className="flex items-center space-x-2 cursor-pointer hover:bg-gray-50 p-1.5 rounded">
                            <input
                              type="checkbox"
                              checked={sortAscending}
                              onChange={(e) => setSortAscending(e.target.checked)}
                              className="w-4 h-4 text-blue-600 border-gray-300 rounded focus:ring-blue-500"
                            />
                            <span className="text-sm text-gray-700">Ascending</span>
                          </label>
                          <p className="text-xs text-gray-500 italic">Hold Ctrl/Cmd to select multiple</p>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Accordion Section: Group & Aggregate */}
                  <div id="section-aggregate" className={`border border-gray-200 rounded-lg bg-white overflow-hidden${sectionVisible('aggregate') ? '' : ' hidden'}`}>
                    <button
                      onClick={() => toggleSection('aggregate')}
                      className="w-full px-4 py-3 flex items-center justify-between hover:bg-gray-50 transition-colors"
                    >
                      <div className="flex items-center space-x-2">
                        <Sigma className="w-4 h-4 text-blue-600" />
                        <span className="text-sm font-semibold text-gray-900">Group & Aggregate</span>
                      </div>
                      {expandedSections.has('aggregate') ? (
                        <ChevronDown className="w-4 h-4 text-gray-500" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-gray-500" />
                      )}
                    </button>
                    {expandedSections.has('aggregate') && (
                      <div className="px-4 pb-3 border-t border-gray-100">
                        <div className="space-y-3 mt-3">
                          <div>
                            <label className="text-xs text-gray-600 mb-1 block">Group by columns:</label>
                            <MultiColumnSelect
                              columns={data?.columns || []}
                              value={groupByColumns}
                              onChange={setGroupByColumns}
                              placeholder="pick columns to group by…"
                              onClose={() => {
                                // Natural next step after choosing group columns: pick an aggregation.
                                if (groupByColumns.length > 0 && Object.keys(aggregations).length === 0) {
                                  setTimeout(() => document.getElementById('agg-column-select')?.focus(), 50);
                                }
                              }}
                            />
                            {groupByColumns.length > 0 && Object.keys(aggregations).length === 0 && (
                              <p className="text-xs text-gray-500 mt-1">
                                No aggregations yet: this returns each distinct combination of the group columns. Add
                                one below (e.g. count) to summarize the other columns.
                              </p>
                            )}
                          </div>
                          <div>
                            <label className="text-xs text-gray-600 mb-1 block">Aggregations:</label>
                            <div className="space-y-2">
                              {/* Aggregation Builder */}
                              <div className="flex gap-2">
                                <select
                                  id="agg-column-select"
                                  value={newAggColumn}
                                  onChange={(e) => setNewAggColumn(e.target.value)}
                                  className="min-w-0 flex-1 text-xs border border-gray-300 rounded px-2 py-1.5"
                                >
                                  <option value="" disabled>Select column...</option>
                                  {data?.columns?.filter(col => !groupByColumns.includes(col)).map((col) => (
                                    <option key={col} value={col}>{col}</option>
                                  ))}
                                </select>
                                <select
                                  value={newAggFunction}
                                  onChange={(e) => setNewAggFunction(e.target.value)}
                                  className="w-24 text-xs border border-gray-300 rounded px-2 py-1.5"
                                >
                                  <option value="" disabled>Function...</option>
                                  <option value="sum">sum</option>
                                  <option value="count">count</option>
                                  <option value="mean">mean</option>
                                  <option value="min">min</option>
                                  <option value="max">max</option>
                                  <option value="first">first</option>
                                  <option value="last">last</option>
                                </select>
                                <button
                                  onClick={() => {
                                    if (newAggColumn && newAggFunction) {
                                      setAggregations({
                                        ...aggregations,
                                        [newAggColumn]: newAggFunction,
                                      });
                                      setNewAggColumn('');
                                      setNewAggFunction('');
                                    }
                                  }}
                                  disabled={!newAggColumn || !newAggFunction}
                                  className="px-2 py-1 text-xs font-medium text-white bg-blue-600 rounded hover:bg-blue-700 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                                >
                                  Add
                                </button>
                              </div>

                              {/* Current Aggregations */}
                              {Object.keys(aggregations).length > 0 && (
                                <div className="border border-gray-200 rounded mt-2">
                                  <table className="w-full text-xs">
                                    <thead className="bg-gray-50 border-b border-gray-200">
                                      <tr>
                                        <th className="px-2 py-1.5 text-left font-medium text-gray-700">Column</th>
                                        <th className="px-2 py-1.5 text-left font-medium text-gray-700">Function</th>
                                        <th className="px-2 py-1.5 w-8"></th>
                                      </tr>
                                    </thead>
                                    <tbody>
                                      {Object.entries(aggregations).map(([col, func]) => (
                                        <tr key={col} className="border-b border-gray-100 last:border-0">
                                          <td className="px-2 py-1.5 text-gray-900">{col}</td>
                                          <td className="px-2 py-1.5">
                                            <span className="inline-flex items-center px-2 py-0.5 rounded text-xs font-medium bg-blue-100 text-blue-800">
                                              {func}
                                            </span>
                                          </td>
                                          <td className="px-2 py-1.5 text-right">
                                            <button
                                              onClick={() => {
                                                const newAggs = { ...aggregations };
                                                delete newAggs[col];
                                                setAggregations(newAggs);
                                              }}
                                              className="text-red-600 hover:text-red-800"
                                              title="Remove"
                                            >
                                              <X className="w-3 h-3" />
                                            </button>
                                          </td>
                                        </tr>
                                      ))}
                                    </tbody>
                                  </table>
                                </div>
                              )}
                              <p className="text-xs text-gray-500 mt-1">
                                {Object.keys(aggregations).length > 0 && groupByColumns.length === 0
                                  ? 'No group-by columns: these aggregate the whole table into a single row.'
                                  : 'Select a column and aggregation function to add'}
                              </p>
                            </div>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Accordion Section: Calculated Columns */}
                  <div id="section-calculated" className={`border border-gray-200 rounded-lg bg-white overflow-hidden${sectionVisible('calculated') ? '' : ' hidden'}`}>
                    <button
                      onClick={() => toggleSection('calculated')}
                      className="w-full px-4 py-3 flex items-center justify-between hover:bg-gray-50 transition-colors"
                    >
                      <div className="flex items-center space-x-2">
                        <Calculator className="w-4 h-4 text-blue-600" />
                        <span className="text-sm font-semibold text-gray-900">Calculated Columns</span>
                        {Object.keys(calculatedColumns).length > 0 && (
                          <span className="text-xs bg-blue-100 text-blue-700 px-2 py-0.5 rounded-full">
                            {Object.keys(calculatedColumns).length}
                          </span>
                        )}
                      </div>
                      {expandedSections.has('calculated') ? (
                        <ChevronDown className="w-4 h-4 text-gray-500" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-gray-500" />
                      )}
                    </button>
                    {expandedSections.has('calculated') && (
                      <div className="px-4 pb-3 border-t border-gray-100">
                        <div className="space-y-3 mt-3">
                          <div>
                            <label className="text-xs text-gray-600 mb-1 block">New Column Name:</label>
                            <input
                              type="text"
                              value={newCalcColName}
                              onChange={(e) => setNewCalcColName(e.target.value)}
                              placeholder="e.g., total_price"
                              className="w-full text-sm border border-gray-300 rounded px-2 py-1.5"
                            />
                          </div>
                          <div>
                            <label className="text-xs text-gray-600 mb-1 block">Expression (pandas eval):</label>
                            <input
                              type="text"
                              value={newCalcColExpr}
                              onChange={(e) => setNewCalcColExpr(e.target.value)}
                              placeholder="e.g., price * quantity"
                              className="w-full text-sm border border-gray-300 rounded px-2 py-1.5 font-mono"
                            />
                            <p className="text-xs text-gray-500 mt-1">
                              Use column names and operators: +, -, *, /, **
                            </p>
                          </div>
                          <button
                            onClick={handleAddCalculatedColumn}
                            disabled={!newCalcColName.trim() || !newCalcColExpr.trim()}
                            className="w-full px-3 py-1.5 text-sm font-medium text-white bg-blue-600 rounded hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
                          >
                            Add Calculated Column
                          </button>
                          {Object.keys(calculatedColumns).length > 0 && (
                            <div className="border-t border-gray-200 pt-2 mt-2">
                              <p className="text-xs text-gray-600 mb-2">Current:</p>
                              <div className="space-y-1">
                                {Object.entries(calculatedColumns).map(([colName, expr]) => (
                                  <div key={colName} className="flex items-center justify-between text-xs bg-gray-50 rounded px-2 py-1.5">
                                    <div className="flex-1 min-w-0 truncate">
                                      <span className="font-medium text-gray-900">{colName}</span>
                                      <span className="text-gray-500 mx-1">=</span>
                                      <span className="text-gray-700 font-mono">{expr}</span>
                                    </div>
                                    <button
                                      onClick={() => {
                                        const newCalcs = { ...calculatedColumns };
                                        delete newCalcs[colName];
                                        setCalculatedColumns(newCalcs);
                                      }}
                                      className="ml-2 text-red-600 hover:text-red-800 flex-shrink-0"
                                      title="Remove"
                                    >
                                      <X className="w-3 h-3" />
                                    </button>
                                  </div>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Accordion Section: Replace */}
                  <div id="section-replace" className={`border border-gray-200 rounded-lg bg-white overflow-hidden${sectionVisible('replace') ? '' : ' hidden'}`}>
                    <button
                      onClick={() => toggleSection('replace')}
                      className="w-full px-4 py-3 flex items-center justify-between hover:bg-gray-50 transition-colors"
                    >
                      <div className="flex items-center space-x-2">
                        <RotateCw className="w-4 h-4 text-blue-600" />
                        <span className="text-sm font-semibold text-gray-900">Replace</span>
                        {replaceOps.length > 0 && <span className="text-xs text-gray-500">{replaceOps.length}</span>}
                      </div>
                      {expandedSections.has('replace') ? (
                        <ChevronDown className="w-4 h-4 text-gray-500" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-gray-500" />
                      )}
                    </button>
                    {expandedSections.has('replace') && (
                      <div className="px-4 pb-3 border-t border-gray-100">
                        <div className="space-y-2 mt-3">
                          {replaceOps.map((op, i) => (
                            <div key={i} className="bg-gray-50 border border-gray-200 rounded p-2 space-y-1.5">
                              <div className="flex items-center justify-between">
                                <select
                                  value={op.column}
                                  onChange={(e) => setReplaceOps(ops => ops.map((o, j) => j === i ? { ...o, column: e.target.value } : o))}
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1 flex-1 mr-1"
                                >
                                  <option value="">Column…</option>
                                  {data?.columns?.map(c => <option key={c} value={c}>{c}</option>)}
                                </select>
                                <button
                                  onClick={() => setReplaceOps(ops => ops.filter((_, j) => j !== i))}
                                  className="p-1 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded flex-shrink-0"
                                  title="Remove replace"
                                  aria-label="Remove replace"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                              <input
                                type="text"
                                value={op.find}
                                onChange={(e) => setReplaceOps(ops => ops.map((o, j) => j === i ? { ...o, find: e.target.value } : o))}
                                placeholder="find (literal or /regex/g)"
                                className="w-full text-xs border border-gray-300 rounded px-1.5 py-1"
                              />
                              <input
                                type="text"
                                value={op.replace}
                                onChange={(e) => setReplaceOps(ops => ops.map((o, j) => j === i ? { ...o, replace: e.target.value } : o))}
                                placeholder="replace with"
                                className="w-full text-xs border border-gray-300 rounded px-1.5 py-1"
                              />
                            </div>
                          ))}
                          <button
                            onClick={() => setReplaceOps(ops => [...ops, { column: data?.columns?.[0] || '', find: '', replace: '' }])}
                            className="text-xs text-primary hover:underline flex items-center gap-1"
                          >
                            <Plus className="w-3 h-3" /> Add replace
                          </button>
                          <p className="text-[10px] text-gray-500">
                            Literal text by default; wrap in <code className="font-mono bg-gray-100 px-1 rounded">/regex/flags</code> for regex.
                          </p>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Accordion Section: Split */}
                  <div id="section-split" className={`border border-gray-200 rounded-lg bg-white overflow-hidden${sectionVisible('split') ? '' : ' hidden'}`}>
                    <button
                      onClick={() => toggleSection('split')}
                      className="w-full px-4 py-3 flex items-center justify-between hover:bg-gray-50 transition-colors"
                    >
                      <div className="flex items-center space-x-2">
                        <ArrowDownUp className="w-4 h-4 text-blue-600" />
                        <span className="text-sm font-semibold text-gray-900">Split Column</span>
                        {splitOps.length > 0 && <span className="text-xs text-gray-500">{splitOps.length}</span>}
                      </div>
                      {expandedSections.has('split') ? (
                        <ChevronDown className="w-4 h-4 text-gray-500" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-gray-500" />
                      )}
                    </button>
                    {expandedSections.has('split') && (
                      <div className="px-4 pb-3 border-t border-gray-100">
                        <div className="space-y-2 mt-3">
                          {splitOps.map((op, i) => (
                            <div key={i} className="space-y-1 bg-gray-50 border border-gray-200 rounded p-2">
                              <div className="grid grid-cols-[1fr_1fr_auto] gap-1">
                                <select
                                  value={op.column}
                                  onChange={(e) => setSplitOps(ops => ops.map((o, j) => j === i ? { ...o, column: e.target.value } : o))}
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1"
                                >
                                  <option value="">Column…</option>
                                  {data?.columns?.map(c => <option key={c} value={c}>{c}</option>)}
                                </select>
                                <input
                                  type="text"
                                  value={op.delimiter}
                                  onChange={(e) => setSplitOps(ops => ops.map((o, j) => j === i ? { ...o, delimiter: e.target.value } : o))}
                                  placeholder="delimiter (e.g. , or |)"
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1"
                                />
                                <button
                                  onClick={() => setSplitOps(ops => ops.filter((_, j) => j !== i))}
                                  className="text-gray-400 hover:text-red-600"
                                  title="Remove"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                              <div>
                                <label className="text-[10px] text-gray-500 block mb-1">Into new columns (order matters)</label>
                                <MultiColumnSelect
                                  columns={data?.columns || []}
                                  value={op.into ? op.into.split(',').map(s => s.trim()).filter(Boolean) : []}
                                  onChange={(cols) =>
                                    setSplitOps(ops => ops.map((o, j) => j === i ? { ...o, into: cols.join(',') } : o))
                                  }
                                  placeholder="click to type new column names…"
                                  allowFreeText
                                  hideExistingColumns
                                />
                                <p className="text-[10px] text-gray-500 mt-1">
                                  Split creates new columns. Click above, type a name, press Enter to add.
                                </p>
                              </div>
                            </div>
                          ))}
                          <button
                            onClick={() => setSplitOps(ops => [...ops, { column: data?.columns?.[0] || '', delimiter: ',', into: '' }])}
                            className="text-xs text-primary hover:underline flex items-center gap-1"
                          >
                            <Plus className="w-3 h-3" /> Add split
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Accordion Section: Window / Ranking */}
                  <div id="section-window" className={`border border-gray-200 rounded-lg bg-white overflow-hidden${sectionVisible('window') ? '' : ' hidden'}`}>
                    <button
                      onClick={() => toggleSection('window')}
                      className="w-full px-4 py-3 flex items-center justify-between hover:bg-gray-50 transition-colors"
                    >
                      <div className="flex items-center space-x-2">
                        <SortAsc className="w-4 h-4 text-blue-600" />
                        <span className="text-sm font-semibold text-gray-900">Rank & Row Number</span>
                        {windowOps.length > 0 && <span className="text-xs text-gray-500">{windowOps.length}</span>}
                      </div>
                      {expandedSections.has('window') ? (
                        <ChevronDown className="w-4 h-4 text-gray-500" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-gray-500" />
                      )}
                    </button>
                    {expandedSections.has('window') && (
                      <div className="px-4 pb-3 border-t border-gray-100">
                        <div className="space-y-2 mt-3">
                          {windowOps.map((op, i) => (
                            <div key={i} className="space-y-1 bg-gray-50 border border-gray-200 rounded p-2">
                              <div className="grid grid-cols-[1fr_1fr_auto] gap-1">
                                <select
                                  value={op.kind}
                                  onChange={(e) => setWindowOps(ops => ops.map((o, j) => j === i ? { ...o, kind: e.target.value as any } : o))}
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1"
                                >
                                  <option value="rank">RANK()</option>
                                  <option value="dense_rank">DENSE_RANK()</option>
                                  <option value="row_number">ROW_NUMBER()</option>
                                </select>
                                <input
                                  type="text"
                                  value={op.into}
                                  onChange={(e) => setWindowOps(ops => ops.map((o, j) => j === i ? { ...o, into: e.target.value } : o))}
                                  placeholder="new column name"
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1"
                                />
                                <button
                                  onClick={() => setWindowOps(ops => ops.filter((_, j) => j !== i))}
                                  className="text-gray-400 hover:text-red-600"
                                  title="Remove"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                              <div className="grid grid-cols-[auto_1fr_auto] gap-1 items-center">
                                <span className="text-[10px] text-gray-500">ORDER BY</span>
                                <select
                                  value={op.orderBy}
                                  onChange={(e) => setWindowOps(ops => ops.map((o, j) => j === i ? { ...o, orderBy: e.target.value } : o))}
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1"
                                >
                                  <option value="">Column…</option>
                                  {data?.columns?.map(c => <option key={c} value={c}>{c}</option>)}
                                </select>
                                <button
                                  onClick={() => setWindowOps(ops => ops.map((o, j) => j === i ? { ...o, orderAsc: !o.orderAsc } : o))}
                                  className="text-[10px] px-1.5 py-1 border border-gray-300 rounded hover:bg-gray-100"
                                  title="Toggle sort direction"
                                >
                                  {op.orderAsc ? 'ASC' : 'DESC'}
                                </button>
                              </div>
                              <div className="grid grid-cols-[auto_1fr] gap-1 items-start">
                                <span className="text-[10px] text-gray-500 pt-1.5">PARTITION BY</span>
                                <MultiColumnSelect
                                  columns={data?.columns || []}
                                  value={op.partitionBy ? op.partitionBy.split(',').map(s => s.trim()).filter(Boolean) : []}
                                  onChange={(cols) =>
                                    setWindowOps(ops => ops.map((o, j) => j === i ? { ...o, partitionBy: cols.join(',') } : o))
                                  }
                                  placeholder="(optional) partition columns…"
                                />
                              </div>
                            </div>
                          ))}
                          <button
                            onClick={() => setWindowOps(ops => [...ops, {
                              kind: 'rank' as const,
                              orderBy: data?.columns?.[0] || '',
                              partitionBy: '',
                              orderAsc: true,
                              into: `rank_${ops.length + 1}`,
                            }])}
                            className="text-xs text-primary hover:underline flex items-center gap-1"
                          >
                            <Plus className="w-3 h-3" /> Add ranking
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Accordion Section: Count Matching */}
                  <div id="section-countMatch" className={`border border-gray-200 rounded-lg bg-white overflow-hidden${sectionVisible('countMatch') ? '' : ' hidden'}`}>
                    <button
                      onClick={() => toggleSection('countMatch')}
                      className="w-full px-4 py-3 flex items-center justify-between hover:bg-gray-50 transition-colors"
                    >
                      <div className="flex items-center space-x-2">
                        <Sigma className="w-4 h-4 text-blue-600" />
                        <span className="text-sm font-semibold text-gray-900">Count Matching</span>
                        {countMatchOps.length > 0 && <span className="text-xs text-gray-500">{countMatchOps.length}</span>}
                      </div>
                      {expandedSections.has('countMatch') ? (
                        <ChevronDown className="w-4 h-4 text-gray-500" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-gray-500" />
                      )}
                    </button>
                    {expandedSections.has('countMatch') && (
                      <div className="px-4 pb-3 border-t border-gray-100">
                        <div className="space-y-2 mt-3">
                          {countMatchOps.map((op, i) => (
                            <div key={i} className="bg-gray-50 border border-gray-200 rounded p-2 space-y-1.5">
                              <div className="flex items-center justify-between">
                                <input
                                  type="text"
                                  value={op.into}
                                  onChange={(e) => setCountMatchOps(ops => ops.map((o, j) => j === i ? { ...o, into: e.target.value } : o))}
                                  placeholder="new column name"
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1 flex-1 mr-1"
                                />
                                <button
                                  onClick={() => setCountMatchOps(ops => ops.filter((_, j) => j !== i))}
                                  className="p-1 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded flex-shrink-0"
                                  title="Remove"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                              <div className="text-[10px] text-gray-500">
                                Count rows where
                              </div>
                              <div className="grid grid-cols-[1fr_auto_1fr] gap-1">
                                <select
                                  value={op.column}
                                  onChange={(e) => setCountMatchOps(ops => ops.map((o, j) => j === i ? { ...o, column: e.target.value } : o))}
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1"
                                >
                                  <option value="">Column…</option>
                                  {data?.columns?.map(c => <option key={c} value={c}>{c}</option>)}
                                </select>
                                <select
                                  value={op.operator}
                                  onChange={(e) => setCountMatchOps(ops => ops.map((o, j) => j === i ? { ...o, operator: e.target.value as any } : o))}
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1"
                                >
                                  <option value="equals">=</option>
                                  <option value="not_equals">≠</option>
                                  <option value="greater_than">&gt;</option>
                                  <option value="less_than">&lt;</option>
                                  <option value="contains">contains</option>
                                </select>
                                <input
                                  type="text"
                                  value={op.value}
                                  onChange={(e) => setCountMatchOps(ops => ops.map((o, j) => j === i ? { ...o, value: e.target.value } : o))}
                                  placeholder="value"
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1"
                                />
                              </div>
                              <div>
                                <label className="text-[10px] text-gray-500 block mb-0.5">PARTITION BY (optional)</label>
                                <MultiColumnSelect
                                  columns={data?.columns || []}
                                  value={op.partitionBy ? op.partitionBy.split(',').map(s => s.trim()).filter(Boolean) : []}
                                  onChange={(cols) =>
                                    setCountMatchOps(ops => ops.map((o, j) => j === i ? { ...o, partitionBy: cols.join(',') } : o))
                                  }
                                  placeholder="count globally, or per group…"
                                />
                              </div>
                            </div>
                          ))}
                          <button
                            onClick={() => setCountMatchOps(ops => [...ops, {
                              column: data?.columns?.[0] || '',
                              operator: 'equals',
                              value: '',
                              into: `count_${ops.length + 1}`,
                              partitionBy: '',
                            }])}
                            className="text-xs text-primary hover:underline flex items-center gap-1"
                          >
                            <Plus className="w-3 h-3" /> Add count-matching
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Accordion Section: Case-When */}
                  <div id="section-caseWhen" className={`border border-gray-200 rounded-lg bg-white overflow-hidden${sectionVisible('caseWhen') ? '' : ' hidden'}`}>
                    <button
                      onClick={() => toggleSection('caseWhen')}
                      className="w-full px-4 py-3 flex items-center justify-between hover:bg-gray-50 transition-colors"
                    >
                      <div className="flex items-center space-x-2">
                        <Filter className="w-4 h-4 text-blue-600" />
                        <span className="text-sm font-semibold text-gray-900">Case-When</span>
                        {caseWhenOps.length > 0 && <span className="text-xs text-gray-500">{caseWhenOps.length}</span>}
                      </div>
                      {expandedSections.has('caseWhen') ? (
                        <ChevronDown className="w-4 h-4 text-gray-500" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-gray-500" />
                      )}
                    </button>
                    {expandedSections.has('caseWhen') && (
                      <div className="px-4 pb-3 border-t border-gray-100">
                        <div className="space-y-2 mt-3">
                          {caseWhenOps.map((op, i) => (
                            <div key={i} className="bg-gray-50 border border-gray-200 rounded p-2 space-y-1.5">
                              <div className="flex items-center justify-between">
                                <input
                                  type="text"
                                  value={op.into}
                                  onChange={(e) => setCaseWhenOps(ops => ops.map((o, j) => j === i ? { ...o, into: e.target.value } : o))}
                                  placeholder="new column name"
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1 flex-1 mr-1"
                                />
                                <button
                                  onClick={() => setCaseWhenOps(ops => ops.filter((_, j) => j !== i))}
                                  className="p-1 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded flex-shrink-0"
                                  title="Remove"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                              {op.branches.map((b, bi) => (
                                <div key={bi} className="bg-white border border-gray-200 rounded p-1.5 space-y-1">
                                  <div className="flex items-center justify-between">
                                    <span className="text-[10px] text-gray-500">WHEN</span>
                                    <button
                                      onClick={() => setCaseWhenOps(ops => ops.map((o, j) => j === i ? { ...o, branches: o.branches.filter((_, k) => k !== bi) } : o))}
                                      className="text-gray-300 hover:text-red-600"
                                      title="Remove branch"
                                    >
                                      <X className="w-3 h-3" />
                                    </button>
                                  </div>
                                  <div className="grid grid-cols-[1fr_auto_1fr] gap-1">
                                    <select
                                      value={b.column}
                                      onChange={(e) => setCaseWhenOps(ops => ops.map((o, j) => j === i ? { ...o, branches: o.branches.map((br, k) => k === bi ? { ...br, column: e.target.value } : br) } : o))}
                                      className="text-xs border border-gray-300 rounded px-1.5 py-1"
                                    >
                                      <option value="">Column…</option>
                                      {data?.columns?.map(c => <option key={c} value={c}>{c}</option>)}
                                    </select>
                                    <select
                                      value={b.operator}
                                      onChange={(e) => setCaseWhenOps(ops => ops.map((o, j) => j === i ? { ...o, branches: o.branches.map((br, k) => k === bi ? { ...br, operator: e.target.value } : br) } : o))}
                                      className="text-xs border border-gray-300 rounded px-1.5 py-1"
                                    >
                                      <option value="equals">=</option>
                                      <option value="not_equals">≠</option>
                                      <option value="greater_than">&gt;</option>
                                      <option value="less_than">&lt;</option>
                                      <option value="contains">contains</option>
                                    </select>
                                    <input
                                      type="text"
                                      value={b.value}
                                      onChange={(e) => setCaseWhenOps(ops => ops.map((o, j) => j === i ? { ...o, branches: o.branches.map((br, k) => k === bi ? { ...br, value: e.target.value } : br) } : o))}
                                      placeholder="value"
                                      className="text-xs border border-gray-300 rounded px-1.5 py-1"
                                    />
                                  </div>
                                  <div className="grid grid-cols-[auto_1fr] gap-1 items-center">
                                    <span className="text-[10px] text-gray-500">THEN</span>
                                    <input
                                      type="text"
                                      value={b.then}
                                      onChange={(e) => setCaseWhenOps(ops => ops.map((o, j) => j === i ? { ...o, branches: o.branches.map((br, k) => k === bi ? { ...br, then: e.target.value } : br) } : o))}
                                      placeholder="output value"
                                      className="text-xs border border-gray-300 rounded px-1.5 py-1"
                                    />
                                  </div>
                                </div>
                              ))}
                              <button
                                onClick={() => setCaseWhenOps(ops => ops.map((o, j) => j === i ? { ...o, branches: [...o.branches, { column: data?.columns?.[0] || '', operator: 'equals', value: '', then: '' }] } : o))}
                                className="text-[10px] text-primary hover:underline flex items-center gap-1"
                              >
                                <Plus className="w-2.5 h-2.5" /> Add WHEN branch
                              </button>
                              <div className="grid grid-cols-[auto_1fr] gap-1 items-center pt-1 border-t border-gray-200">
                                <span className="text-[10px] text-gray-500">ELSE</span>
                                <input
                                  type="text"
                                  value={op.else}
                                  onChange={(e) => setCaseWhenOps(ops => ops.map((o, j) => j === i ? { ...o, else: e.target.value } : o))}
                                  placeholder="default value"
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1"
                                />
                              </div>
                            </div>
                          ))}
                          <button
                            onClick={() => setCaseWhenOps(ops => [...ops, {
                              branches: [{ column: data?.columns?.[0] || '', operator: 'equals', value: '', then: '' }],
                              else: '',
                              into: `case_${ops.length + 1}`,
                            }])}
                            className="text-xs text-primary hover:underline flex items-center gap-1"
                          >
                            <Plus className="w-3 h-3" /> Add case-when
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Accordion Section: Concat Columns */}
                  <div id="section-concat" className={`border border-gray-200 rounded-lg bg-white overflow-hidden${sectionVisible('concat') ? '' : ' hidden'}`}>
                    <button
                      onClick={() => toggleSection('concat')}
                      className="w-full px-4 py-3 flex items-center justify-between hover:bg-gray-50 transition-colors"
                    >
                      <div className="flex items-center space-x-2">
                        <ArrowDownUp className="w-4 h-4 text-blue-600" />
                        <span className="text-sm font-semibold text-gray-900">Concat Columns</span>
                        {concatOps.length > 0 && <span className="text-xs text-gray-500">{concatOps.length}</span>}
                      </div>
                      {expandedSections.has('concat') ? (
                        <ChevronDown className="w-4 h-4 text-gray-500" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-gray-500" />
                      )}
                    </button>
                    {expandedSections.has('concat') && (
                      <div className="px-4 pb-3 border-t border-gray-100">
                        <div className="space-y-2 mt-3">
                          {concatOps.map((op, i) => (
                            <div key={i} className="bg-gray-50 border border-gray-200 rounded p-2 space-y-1.5">
                              <div className="flex items-center justify-between">
                                <input
                                  type="text"
                                  value={op.into}
                                  onChange={(e) => setConcatOps(ops => ops.map((o, j) => j === i ? { ...o, into: e.target.value } : o))}
                                  placeholder="new column name (e.g. full_name)"
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1 flex-1 mr-1"
                                />
                                <button
                                  onClick={() => setConcatOps(ops => ops.filter((_, j) => j !== i))}
                                  className="p-1 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded flex-shrink-0"
                                  title="Remove"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                              <MultiColumnSelect
                                columns={data?.columns || []}
                                value={op.columns ? op.columns.split(',').map(s => s.trim()).filter(Boolean) : []}
                                onChange={(cols) =>
                                  setConcatOps(ops => ops.map((o, j) => j === i ? { ...o, columns: cols.join(',') } : o))
                                }
                                placeholder="pick columns to concat (in order)…"
                              />
                              <div className="grid grid-cols-[auto_1fr] gap-1 items-center">
                                <span className="text-[10px] text-gray-500">SEPARATOR</span>
                                <input
                                  type="text"
                                  value={op.separator}
                                  onChange={(e) => setConcatOps(ops => ops.map((o, j) => j === i ? { ...o, separator: e.target.value } : o))}
                                  placeholder="e.g. space, comma, empty"
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1"
                                />
                              </div>
                            </div>
                          ))}
                          <button
                            onClick={() => setConcatOps(ops => [...ops, { columns: '', separator: ' ', into: `concat_${ops.length + 1}` }])}
                            className="text-xs text-primary hover:underline flex items-center gap-1"
                          >
                            <Plus className="w-3 h-3" /> Add concat
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Accordion Section: Date Extract */}
                  <div id="section-dateExtract" className={`border border-gray-200 rounded-lg bg-white overflow-hidden${sectionVisible('dateExtract') ? '' : ' hidden'}`}>
                    <button
                      onClick={() => toggleSection('dateExtract')}
                      className="w-full px-4 py-3 flex items-center justify-between hover:bg-gray-50 transition-colors"
                    >
                      <div className="flex items-center space-x-2">
                        <Calculator className="w-4 h-4 text-blue-600" />
                        <span className="text-sm font-semibold text-gray-900">Date Extract</span>
                        {dateExtractOps.length > 0 && <span className="text-xs text-gray-500">{dateExtractOps.length}</span>}
                      </div>
                      {expandedSections.has('dateExtract') ? (
                        <ChevronDown className="w-4 h-4 text-gray-500" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-gray-500" />
                      )}
                    </button>
                    {expandedSections.has('dateExtract') && (
                      <div className="px-4 pb-3 border-t border-gray-100">
                        <div className="space-y-2 mt-3">
                          {dateExtractOps.map((op, i) => (
                            <div key={i} className="bg-gray-50 border border-gray-200 rounded p-2 space-y-1.5">
                              <div className="flex items-center justify-between">
                                <input
                                  type="text"
                                  value={op.into}
                                  onChange={(e) => setDateExtractOps(ops => ops.map((o, j) => j === i ? { ...o, into: e.target.value } : o))}
                                  placeholder="new column name"
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1 flex-1 mr-1"
                                />
                                <button
                                  onClick={() => setDateExtractOps(ops => ops.filter((_, j) => j !== i))}
                                  className="p-1 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded flex-shrink-0"
                                  title="Remove"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                              <div className="grid grid-cols-[1fr_1fr] gap-1">
                                <select
                                  value={op.column}
                                  onChange={(e) => setDateExtractOps(ops => ops.map((o, j) => j === i ? { ...o, column: e.target.value } : o))}
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1"
                                >
                                  <option value="">Date column…</option>
                                  {data?.columns?.map(c => <option key={c} value={c}>{c}</option>)}
                                </select>
                                <select
                                  value={op.part}
                                  onChange={(e) => setDateExtractOps(ops => ops.map((o, j) => j === i ? { ...o, part: e.target.value as any } : o))}
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1"
                                >
                                  <option value="year">Year</option>
                                  <option value="month">Month</option>
                                  <option value="day">Day</option>
                                  <option value="dayofweek">Day of week</option>
                                  <option value="hour">Hour</option>
                                </select>
                              </div>
                            </div>
                          ))}
                          <button
                            onClick={() => setDateExtractOps(ops => [...ops, { column: data?.columns?.[0] || '', part: 'year', into: `date_part_${ops.length + 1}` }])}
                            className="text-xs text-primary hover:underline flex items-center gap-1"
                          >
                            <Plus className="w-3 h-3" /> Add date extract
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Accordion Section: Substring */}
                  <div id="section-substring" className={`border border-gray-200 rounded-lg bg-white overflow-hidden${sectionVisible('substring') ? '' : ' hidden'}`}>
                    <button
                      onClick={() => toggleSection('substring')}
                      className="w-full px-4 py-3 flex items-center justify-between hover:bg-gray-50 transition-colors"
                    >
                      <div className="flex items-center space-x-2">
                        <Wand2 className="w-4 h-4 text-blue-600" />
                        <span className="text-sm font-semibold text-gray-900">Substring</span>
                        {substringOps.length > 0 && <span className="text-xs text-gray-500">{substringOps.length}</span>}
                      </div>
                      {expandedSections.has('substring') ? <ChevronDown className="w-4 h-4 text-gray-500" /> : <ChevronRight className="w-4 h-4 text-gray-500" />}
                    </button>
                    {expandedSections.has('substring') && (
                      <div className="px-4 pb-3 border-t border-gray-100">
                        <div className="space-y-2 mt-3">
                          {substringOps.map((op, i) => (
                            <div key={i} className="bg-gray-50 border border-gray-200 rounded p-2 space-y-1.5">
                              <div className="flex items-center justify-between">
                                <input
                                  type="text"
                                  value={op.into}
                                  onChange={(e) => setSubstringOps(ops => ops.map((o, j) => j === i ? { ...o, into: e.target.value } : o))}
                                  placeholder="new column name"
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1 flex-1 mr-1"
                                />
                                <button
                                  onClick={() => setSubstringOps(ops => ops.filter((_, j) => j !== i))}
                                  className="p-1 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded flex-shrink-0"
                                  title="Remove"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                              <div className="grid grid-cols-[1fr_auto_auto] gap-1 items-center">
                                <select
                                  value={op.column}
                                  onChange={(e) => setSubstringOps(ops => ops.map((o, j) => j === i ? { ...o, column: e.target.value } : o))}
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1"
                                >
                                  <option value="">Column…</option>
                                  {data?.columns?.map(c => <option key={c} value={c}>{c}</option>)}
                                </select>
                                <input
                                  type="number"
                                  min={1}
                                  value={op.start}
                                  onChange={(e) => setSubstringOps(ops => ops.map((o, j) => j === i ? { ...o, start: Math.max(1, parseInt(e.target.value, 10) || 1) } : o))}
                                  placeholder="start"
                                  className="w-16 text-xs border border-gray-300 rounded px-1.5 py-1"
                                  title="Start position (1-based)"
                                />
                                <input
                                  type="number"
                                  min={0}
                                  value={op.length ?? ''}
                                  onChange={(e) => {
                                    const raw = e.target.value.trim();
                                    setSubstringOps(ops => ops.map((o, j) => j === i ? { ...o, length: raw === '' ? null : Math.max(0, parseInt(raw, 10) || 0) } : o));
                                  }}
                                  placeholder="len"
                                  className="w-16 text-xs border border-gray-300 rounded px-1.5 py-1"
                                  title="Length (blank = to end)"
                                />
                              </div>
                            </div>
                          ))}
                          <button
                            onClick={() => setSubstringOps(ops => [...ops, { column: data?.columns?.[0] || '', start: 1, length: null, into: `substr_${ops.length + 1}` }])}
                            className="text-xs text-primary hover:underline flex items-center gap-1"
                          >
                            <Plus className="w-3 h-3" /> Add substring
                          </button>
                          <p className="text-[10px] text-gray-500">Start is 1-based. Blank length = to end of string.</p>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Accordion Section: Numeric Ops */}
                  <div id="section-numeric" className={`border border-gray-200 rounded-lg bg-white overflow-hidden${sectionVisible('numeric') ? '' : ' hidden'}`}>
                    <button
                      onClick={() => toggleSection('numeric')}
                      className="w-full px-4 py-3 flex items-center justify-between hover:bg-gray-50 transition-colors"
                    >
                      <div className="flex items-center space-x-2">
                        <Calculator className="w-4 h-4 text-blue-600" />
                        <span className="text-sm font-semibold text-gray-900">Numeric (round / floor / ceil / abs)</span>
                        {numericOps.length > 0 && <span className="text-xs text-gray-500">{numericOps.length}</span>}
                      </div>
                      {expandedSections.has('numeric') ? <ChevronDown className="w-4 h-4 text-gray-500" /> : <ChevronRight className="w-4 h-4 text-gray-500" />}
                    </button>
                    {expandedSections.has('numeric') && (
                      <div className="px-4 pb-3 border-t border-gray-100">
                        <div className="space-y-2 mt-3">
                          {numericOps.map((op, i) => (
                            <div key={i} className="bg-gray-50 border border-gray-200 rounded p-2 space-y-1.5">
                              <div className="flex items-center justify-between">
                                <input
                                  type="text"
                                  value={op.into}
                                  onChange={(e) => setNumericOps(ops => ops.map((o, j) => j === i ? { ...o, into: e.target.value } : o))}
                                  placeholder="new column name"
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1 flex-1 mr-1"
                                />
                                <button
                                  onClick={() => setNumericOps(ops => ops.filter((_, j) => j !== i))}
                                  className="p-1 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded flex-shrink-0"
                                  title="Remove"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                              <div className="grid grid-cols-[1fr_auto_auto] gap-1">
                                <select
                                  value={op.column}
                                  onChange={(e) => setNumericOps(ops => ops.map((o, j) => j === i ? { ...o, column: e.target.value } : o))}
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1"
                                >
                                  <option value="">Column…</option>
                                  {data?.columns?.map(c => <option key={c} value={c}>{c}</option>)}
                                </select>
                                <select
                                  value={op.op}
                                  onChange={(e) => setNumericOps(ops => ops.map((o, j) => j === i ? { ...o, op: e.target.value as any } : o))}
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1"
                                >
                                  <option value="round">Round</option>
                                  <option value="floor">Floor</option>
                                  <option value="ceil">Ceil</option>
                                  <option value="abs">Abs</option>
                                </select>
                                {op.op === 'round' && (
                                  <input
                                    type="number"
                                    min={0}
                                    value={op.digits}
                                    onChange={(e) => setNumericOps(ops => ops.map((o, j) => j === i ? { ...o, digits: Math.max(0, parseInt(e.target.value, 10) || 0) } : o))}
                                    placeholder="dp"
                                    className="w-16 text-xs border border-gray-300 rounded px-1.5 py-1"
                                    title="Decimal places"
                                  />
                                )}
                              </div>
                            </div>
                          ))}
                          <button
                            onClick={() => setNumericOps(ops => [...ops, { column: data?.columns?.[0] || '', op: 'round', digits: 2, into: `num_${ops.length + 1}` }])}
                            className="text-xs text-primary hover:underline flex items-center gap-1"
                          >
                            <Plus className="w-3 h-3" /> Add numeric op
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Accordion Section: Sample */}
                  <div id="section-sample" className={`border border-gray-200 rounded-lg bg-white overflow-hidden${sectionVisible('sample') ? '' : ' hidden'}`}>
                    <button
                      onClick={() => toggleSection('sample')}
                      className="w-full px-4 py-3 flex items-center justify-between hover:bg-gray-50 transition-colors"
                    >
                      <div className="flex items-center space-x-2">
                        <Wand2 className="w-4 h-4 text-blue-600" />
                        <span className="text-sm font-semibold text-gray-900">Sample</span>
                        {sampleConfig && (sampleConfig.n || sampleConfig.fraction) && <span className="text-xs text-gray-500">1</span>}
                      </div>
                      {expandedSections.has('sample') ? <ChevronDown className="w-4 h-4 text-gray-500" /> : <ChevronRight className="w-4 h-4 text-gray-500" />}
                    </button>
                    {expandedSections.has('sample') && (
                      <div className="px-4 pb-3 border-t border-gray-100">
                        <div className="space-y-2 mt-3">
                          <div className="grid grid-cols-2 gap-2">
                            <div>
                              <label className="text-[10px] text-gray-600 block mb-1">N rows</label>
                              <input
                                type="number"
                                min={0}
                                value={sampleConfig?.n ?? ''}
                                onChange={(e) => {
                                  const raw = e.target.value.trim();
                                  const n = raw === '' ? null : Math.max(0, parseInt(raw, 10) || 0);
                                  setSampleConfig((prev) => ({
                                    n,
                                    fraction: n ? null : prev?.fraction ?? null,
                                    random: prev?.random ?? true,
                                  }));
                                }}
                                placeholder="e.g. 1000"
                                className="w-full text-xs border border-gray-300 rounded px-1.5 py-1"
                              />
                            </div>
                            <div>
                              <label className="text-[10px] text-gray-600 block mb-1">or Fraction (0-1)</label>
                              <input
                                type="number"
                                min={0}
                                max={1}
                                step={0.05}
                                value={sampleConfig?.fraction ?? ''}
                                onChange={(e) => {
                                  const raw = e.target.value.trim();
                                  const f = raw === '' ? null : Math.max(0, Math.min(1, parseFloat(raw) || 0));
                                  setSampleConfig((prev) => ({
                                    n: f ? null : prev?.n ?? null,
                                    fraction: f,
                                    random: prev?.random ?? true,
                                  }));
                                }}
                                placeholder="0.10 = 10%"
                                className="w-full text-xs border border-gray-300 rounded px-1.5 py-1"
                              />
                            </div>
                          </div>
                          <label className="flex items-center gap-2 text-xs cursor-pointer">
                            <input
                              type="checkbox"
                              checked={sampleConfig?.random ?? true}
                              onChange={(e) => setSampleConfig((prev) => ({
                                n: prev?.n ?? null,
                                fraction: prev?.fraction ?? null,
                                random: e.target.checked,
                              }))}
                              className="w-4 h-4"
                            />
                            <span className="text-gray-700">Random sample (uncheck for top-N)</span>
                          </label>
                          {sampleConfig && (sampleConfig.n || sampleConfig.fraction) && (
                            <button
                              onClick={() => setSampleConfig(null)}
                              className="text-xs text-red-600 hover:underline"
                            >
                              Clear sample
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Accordion Section: Bin / Bucket */}
                  <div id="section-bin" className={`border border-gray-200 rounded-lg bg-white overflow-hidden${sectionVisible('bin') ? '' : ' hidden'}`}>
                    <button
                      onClick={() => toggleSection('bin')}
                      className="w-full px-4 py-3 flex items-center justify-between hover:bg-gray-50 transition-colors"
                    >
                      <div className="flex items-center space-x-2">
                        <Sigma className="w-4 h-4 text-blue-600" />
                        <span className="text-sm font-semibold text-gray-900">Bin / Bucket</span>
                        {binOps.length > 0 && <span className="text-xs text-gray-500">{binOps.length}</span>}
                      </div>
                      {expandedSections.has('bin') ? <ChevronDown className="w-4 h-4 text-gray-500" /> : <ChevronRight className="w-4 h-4 text-gray-500" />}
                    </button>
                    {expandedSections.has('bin') && (
                      <div className="px-4 pb-3 border-t border-gray-100">
                        <div className="space-y-2 mt-3">
                          {binOps.map((op, i) => (
                            <div key={i} className="bg-gray-50 border border-gray-200 rounded p-2 space-y-1.5">
                              <div className="flex items-center justify-between">
                                <input
                                  type="text"
                                  value={op.into}
                                  onChange={(e) => setBinOps(ops => ops.map((o, j) => j === i ? { ...o, into: e.target.value } : o))}
                                  placeholder="new column name"
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1 flex-1 mr-1"
                                />
                                <button
                                  onClick={() => setBinOps(ops => ops.filter((_, j) => j !== i))}
                                  className="p-1 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded flex-shrink-0"
                                  title="Remove"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                              <select
                                value={op.column}
                                onChange={(e) => setBinOps(ops => ops.map((o, j) => j === i ? { ...o, column: e.target.value } : o))}
                                className="w-full text-xs border border-gray-300 rounded px-1.5 py-1"
                              >
                                <option value="">Numeric column…</option>
                                {data?.columns?.map(c => <option key={c} value={c}>{c}</option>)}
                              </select>
                              <div>
                                <label className="text-[10px] text-gray-500 block mb-0.5">Bin boundaries (comma-separated, ascending)</label>
                                <input
                                  type="text"
                                  value={op.boundaries}
                                  onChange={(e) => setBinOps(ops => ops.map((o, j) => j === i ? { ...o, boundaries: e.target.value } : o))}
                                  placeholder="e.g. 10,20,50,100"
                                  className="w-full text-xs border border-gray-300 rounded px-1.5 py-1"
                                />
                              </div>
                              <div>
                                <label className="text-[10px] text-gray-500 block mb-0.5">Labels (optional; N+1 for N boundaries)</label>
                                <input
                                  type="text"
                                  value={op.labels}
                                  onChange={(e) => setBinOps(ops => ops.map((o, j) => j === i ? { ...o, labels: e.target.value } : o))}
                                  placeholder="e.g. low,medium,high,vip"
                                  className="w-full text-xs border border-gray-300 rounded px-1.5 py-1"
                                />
                              </div>
                            </div>
                          ))}
                          <button
                            onClick={() => setBinOps(ops => [...ops, { column: data?.columns?.[0] || '', boundaries: '', labels: '', into: `bin_${ops.length + 1}` }])}
                            className="text-xs text-primary hover:underline flex items-center gap-1"
                          >
                            <Plus className="w-3 h-3" /> Add bin
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Accordion Section: Dedupe with subset */}
                  <div id="section-dedupeSubset" className={`border border-gray-200 rounded-lg bg-white overflow-hidden${sectionVisible('dedupeSubset') ? '' : ' hidden'}`}>
                    <button
                      onClick={() => toggleSection('dedupeSubset')}
                      className="w-full px-4 py-3 flex items-center justify-between hover:bg-gray-50 transition-colors"
                    >
                      <div className="flex items-center space-x-2">
                        <Wand2 className="w-4 h-4 text-blue-600" />
                        <span className="text-sm font-semibold text-gray-900">Dedupe by subset</span>
                        {dedupeSubset && <span className="text-xs text-gray-500">1</span>}
                      </div>
                      {expandedSections.has('dedupeSubset') ? <ChevronDown className="w-4 h-4 text-gray-500" /> : <ChevronRight className="w-4 h-4 text-gray-500" />}
                    </button>
                    {expandedSections.has('dedupeSubset') && (
                      <div className="px-4 pb-3 border-t border-gray-100">
                        <div className="space-y-2 mt-3">
                          <div>
                            <label className="text-[10px] text-gray-500 block mb-1">Match on columns</label>
                            <MultiColumnSelect
                              columns={data?.columns || []}
                              value={dedupeSubset?.subsetCols ? dedupeSubset.subsetCols.split(',').map(s => s.trim()).filter(Boolean) : []}
                              onChange={(cols) =>
                                setDedupeSubset({
                                  subsetCols: cols.join(','),
                                  keep: dedupeSubset?.keep ?? 'first',
                                })
                              }
                              placeholder="pick key columns…"
                            />
                          </div>
                          <div>
                            <label className="text-[10px] text-gray-500 block mb-1">Keep</label>
                            <div className="flex gap-1">
                              {(['first', 'last'] as const).map(k => (
                                <button
                                  key={k}
                                  onClick={() => setDedupeSubset(prev => ({
                                    subsetCols: prev?.subsetCols ?? '',
                                    keep: k,
                                  }))}
                                  className={`flex-1 text-xs px-2 py-1 border rounded ${
                                    (dedupeSubset?.keep ?? 'first') === k
                                      ? 'border-primary bg-primary/5 text-primary'
                                      : 'border-gray-300 text-gray-700 hover:bg-gray-50'
                                  }`}
                                >
                                  {k}
                                </button>
                              ))}
                            </div>
                          </div>
                          {dedupeSubset && (
                            <button
                              onClick={() => setDedupeSubset(null)}
                              className="text-xs text-red-600 hover:underline"
                            >
                              Clear dedupe
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Accordion Section: Cumulative sum */}
                  <div id="section-cumsum" className={`border border-gray-200 rounded-lg bg-white overflow-hidden${sectionVisible('cumsum') ? '' : ' hidden'}`}>
                    <button
                      onClick={() => toggleSection('cumsum')}
                      className="w-full px-4 py-3 flex items-center justify-between hover:bg-gray-50 transition-colors"
                    >
                      <div className="flex items-center space-x-2">
                        <Sigma className="w-4 h-4 text-blue-600" />
                        <span className="text-sm font-semibold text-gray-900">Cumulative Sum</span>
                        {cumsumOps.length > 0 && <span className="text-xs text-gray-500">{cumsumOps.length}</span>}
                      </div>
                      {expandedSections.has('cumsum') ? <ChevronDown className="w-4 h-4 text-gray-500" /> : <ChevronRight className="w-4 h-4 text-gray-500" />}
                    </button>
                    {expandedSections.has('cumsum') && (
                      <div className="px-4 pb-3 border-t border-gray-100">
                        <div className="space-y-2 mt-3">
                          {cumsumOps.map((op, i) => (
                            <div key={i} className="bg-gray-50 border border-gray-200 rounded p-2 space-y-1.5">
                              <div className="flex items-center justify-between">
                                <input
                                  type="text"
                                  value={op.into}
                                  onChange={(e) => setCumsumOps(ops => ops.map((o, j) => j === i ? { ...o, into: e.target.value } : o))}
                                  placeholder="new column name"
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1 flex-1 mr-1"
                                />
                                <button
                                  onClick={() => setCumsumOps(ops => ops.filter((_, j) => j !== i))}
                                  className="p-1 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded flex-shrink-0"
                                  title="Remove"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                              <select
                                value={op.column}
                                onChange={(e) => setCumsumOps(ops => ops.map((o, j) => j === i ? { ...o, column: e.target.value } : o))}
                                className="w-full text-xs border border-gray-300 rounded px-1.5 py-1"
                              >
                                <option value="">Numeric column…</option>
                                {data?.columns?.map(c => <option key={c} value={c}>{c}</option>)}
                              </select>
                              <div className="grid grid-cols-[auto_1fr_auto] gap-1 items-center">
                                <span className="text-[10px] text-gray-500">ORDER BY</span>
                                <select
                                  value={op.orderBy}
                                  onChange={(e) => setCumsumOps(ops => ops.map((o, j) => j === i ? { ...o, orderBy: e.target.value } : o))}
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1"
                                >
                                  <option value="">Column…</option>
                                  {data?.columns?.map(c => <option key={c} value={c}>{c}</option>)}
                                </select>
                                <button
                                  onClick={() => setCumsumOps(ops => ops.map((o, j) => j === i ? { ...o, orderAsc: !o.orderAsc } : o))}
                                  className="text-[10px] px-1.5 py-1 border border-gray-300 rounded hover:bg-gray-100"
                                >
                                  {op.orderAsc ? 'ASC' : 'DESC'}
                                </button>
                              </div>
                              <div>
                                <label className="text-[10px] text-gray-500 block mb-0.5">PARTITION BY (optional)</label>
                                <MultiColumnSelect
                                  columns={data?.columns || []}
                                  value={op.partitionBy ? op.partitionBy.split(',').map(s => s.trim()).filter(Boolean) : []}
                                  onChange={(cols) =>
                                    setCumsumOps(ops => ops.map((o, j) => j === i ? { ...o, partitionBy: cols.join(',') } : o))
                                  }
                                  placeholder="reset per group…"
                                />
                              </div>
                            </div>
                          ))}
                          <button
                            onClick={() => setCumsumOps(ops => [...ops, { column: data?.columns?.[0] || '', partitionBy: '', orderBy: data?.columns?.[0] || '', orderAsc: true, into: `cumsum_${ops.length + 1}` }])}
                            className="text-xs text-primary hover:underline flex items-center gap-1"
                          >
                            <Plus className="w-3 h-3" /> Add cumsum
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Accordion Section: Fill forward/backward */}
                  <div id="section-fillDir" className={`border border-gray-200 rounded-lg bg-white overflow-hidden${sectionVisible('fillDir') ? '' : ' hidden'}`}>
                    <button
                      onClick={() => toggleSection('fillDir')}
                      className="w-full px-4 py-3 flex items-center justify-between hover:bg-gray-50 transition-colors"
                    >
                      <div className="flex items-center space-x-2">
                        <ArrowDownUp className="w-4 h-4 text-blue-600" />
                        <span className="text-sm font-semibold text-gray-900">Fill Forward / Backward</span>
                        {fillDirectionOps.length > 0 && <span className="text-xs text-gray-500">{fillDirectionOps.length}</span>}
                      </div>
                      {expandedSections.has('fillDir') ? <ChevronDown className="w-4 h-4 text-gray-500" /> : <ChevronRight className="w-4 h-4 text-gray-500" />}
                    </button>
                    {expandedSections.has('fillDir') && (
                      <div className="px-4 pb-3 border-t border-gray-100">
                        <div className="space-y-2 mt-3">
                          {fillDirectionOps.map((op, i) => (
                            <div key={i} className="bg-gray-50 border border-gray-200 rounded p-2 space-y-1.5">
                              <div className="flex items-center justify-between">
                                <div className="flex gap-1">
                                  {(['ffill', 'bfill'] as const).map(d => (
                                    <button
                                      key={d}
                                      onClick={() => setFillDirectionOps(ops => ops.map((o, j) => j === i ? { ...o, direction: d } : o))}
                                      className={`text-xs px-2 py-1 border rounded ${
                                        op.direction === d
                                          ? 'border-primary bg-primary/5 text-primary'
                                          : 'border-gray-300 text-gray-700 hover:bg-gray-50'
                                      }`}
                                    >
                                      {d === 'ffill' ? 'Forward' : 'Backward'}
                                    </button>
                                  ))}
                                </div>
                                <button
                                  onClick={() => setFillDirectionOps(ops => ops.filter((_, j) => j !== i))}
                                  className="p-1 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded flex-shrink-0"
                                  title="Remove"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                              <select
                                value={op.column}
                                onChange={(e) => setFillDirectionOps(ops => ops.map((o, j) => j === i ? { ...o, column: e.target.value } : o))}
                                className="w-full text-xs border border-gray-300 rounded px-1.5 py-1"
                              >
                                <option value="">Column to fill…</option>
                                {data?.columns?.map(c => <option key={c} value={c}>{c}</option>)}
                              </select>
                              <div className="grid grid-cols-[auto_1fr] gap-1 items-center">
                                <span className="text-[10px] text-gray-500">ORDER BY</span>
                                <select
                                  value={op.orderBy}
                                  onChange={(e) => setFillDirectionOps(ops => ops.map((o, j) => j === i ? { ...o, orderBy: e.target.value } : o))}
                                  className="text-xs border border-gray-300 rounded px-1.5 py-1"
                                >
                                  <option value="">Column…</option>
                                  {data?.columns?.map(c => <option key={c} value={c}>{c}</option>)}
                                </select>
                              </div>
                              <div>
                                <label className="text-[10px] text-gray-500 block mb-0.5">PARTITION BY (optional)</label>
                                <MultiColumnSelect
                                  columns={data?.columns || []}
                                  value={op.partitionBy ? op.partitionBy.split(',').map(s => s.trim()).filter(Boolean) : []}
                                  onChange={(cols) =>
                                    setFillDirectionOps(ops => ops.map((o, j) => j === i ? { ...o, partitionBy: cols.join(',') } : o))
                                  }
                                  placeholder="restart per group…"
                                />
                              </div>
                            </div>
                          ))}
                          <button
                            onClick={() => setFillDirectionOps(ops => [...ops, { column: data?.columns?.[0] || '', direction: 'ffill', partitionBy: '', orderBy: data?.columns?.[0] || '' }])}
                            className="text-xs text-primary hover:underline flex items-center gap-1"
                          >
                            <Plus className="w-3 h-3" /> Add fill
                          </button>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Accordion Section: Advanced Reshaping */}
                  <div id="section-reshape" className={`border border-gray-200 rounded-lg bg-white overflow-hidden${sectionVisible('reshape') ? '' : ' hidden'}`}>
                    <button
                      onClick={() => toggleSection('reshape')}
                      className="w-full px-4 py-3 flex items-center justify-between hover:bg-gray-50 transition-colors"
                    >
                      <div className="flex items-center space-x-2">
                        <TableIcon className="w-4 h-4 text-blue-600" />
                        <span className="text-sm font-semibold text-gray-900">Pivot & Unpivot</span>
                      </div>
                      {expandedSections.has('reshape') ? (
                        <ChevronDown className="w-4 h-4 text-gray-500" />
                      ) : (
                        <ChevronRight className="w-4 h-4 text-gray-500" />
                      )}
                    </button>
                    {expandedSections.has('reshape') && (
                      <div className="px-4 pb-3 border-t border-gray-100">
                        <div className="space-y-4 mt-3">
                          <div>
                            <label className="text-xs font-medium text-gray-700 mb-2 block">Pivot (Long → Wide):</label>
                            <div className="space-y-2 bg-blue-50 border border-blue-200 rounded p-3">
                              <div className="grid grid-cols-2 gap-2">
                                <div>
                                  <label className="text-xs text-gray-600 mb-1 block">Index (Row labels):</label>
                                  <select
                                    value={pivotConfig?.index || ''}
                                    onChange={(e) => setPivotConfig(e.target.value ? { ...pivotConfig, index: e.target.value } : null)}
                                    className="w-full text-xs border border-gray-300 rounded px-2 py-1.5 bg-white"
                                  >
                                    <option value="">Select column...</option>
                                    {data?.columns?.map((col) => (
                                      <option key={col} value={col}>{col}</option>
                                    ))}
                                  </select>
                                </div>
                                <div>
                                  <label className="text-xs text-gray-600 mb-1 block">Columns:</label>
                                  <select
                                    value={pivotConfig?.columns || ''}
                                    onChange={(e) => setPivotConfig(e.target.value ? { ...pivotConfig, columns: e.target.value } : null)}
                                    className="w-full text-xs border border-gray-300 rounded px-2 py-1.5 bg-white"
                                  >
                                    <option value="">Select column...</option>
                                    {data?.columns?.map((col) => (
                                      <option key={col} value={col}>{col}</option>
                                    ))}
                                  </select>
                                </div>
                                <div>
                                  <label className="text-xs text-gray-600 mb-1 block">Values (Data):</label>
                                  <select
                                    value={pivotConfig?.values || ''}
                                    onChange={(e) => setPivotConfig(e.target.value ? { ...pivotConfig, values: e.target.value } : null)}
                                    className="w-full text-xs border border-gray-300 rounded px-2 py-1.5 bg-white"
                                  >
                                    <option value="">Select column...</option>
                                    {data?.columns?.map((col) => (
                                      <option key={col} value={col}>{col}</option>
                                    ))}
                                  </select>
                                </div>
                                <div>
                                  <label className="text-xs text-gray-600 mb-1 block">Aggregation:</label>
                                  <select
                                    value={pivotConfig?.aggfunc || 'sum'}
                                    onChange={(e) => setPivotConfig(pivotConfig ? { ...pivotConfig, aggfunc: e.target.value } : null)}
                                    className="w-full text-xs border border-gray-300 rounded px-2 py-1.5 bg-white"
                                  >
                                    <option value="sum">sum</option>
                                    <option value="mean">mean</option>
                                    <option value="count">count</option>
                                    <option value="min">min</option>
                                    <option value="max">max</option>
                                    <option value="first">first</option>
                                    <option value="last">last</option>
                                  </select>
                                </div>
                              </div>
                              {pivotConfig && pivotConfig.index && pivotConfig.columns && pivotConfig.values && (
                                <div className="flex items-center justify-between bg-white border border-blue-300 rounded px-2 py-1.5">
                                  <div className="text-xs text-gray-700">
                                    <span className="font-medium">Active:</span> {pivotConfig.index} × {pivotConfig.columns} → {pivotConfig.values} ({pivotConfig.aggfunc || 'sum'})
                                  </div>
                                  <button
                                    onClick={() => setPivotConfig(null)}
                                    className="text-red-600 hover:text-red-800"
                                    title="Clear pivot"
                                  >
                                    <X className="w-3 h-3" />
                                  </button>
                                </div>
                              )}
                              <p className="text-xs text-gray-600">
                                Converts long-format data to wide-format (e.g., date × category → amounts)
                              </p>
                            </div>
                          </div>
                          <div>
                            <label className="text-xs font-medium text-gray-700 mb-2 block">Unpivot (Wide → Long):</label>
                            <div className="space-y-3 bg-green-50 border border-green-200 rounded p-3">
                              <div className="grid grid-cols-2 gap-3">
                                <div>
                                  <label className="text-xs text-gray-600 mb-1 block font-medium">ID Variables (Keep as-is):</label>
                                  <div className="bg-white border border-gray-300 rounded px-2 py-1.5 max-h-32 overflow-y-auto">
                                    {data?.columns?.map((col) => (
                                      <label key={col} className="flex items-center space-x-2 py-1 hover:bg-gray-50 cursor-pointer">
                                        <input
                                          type="checkbox"
                                          checked={unpivotConfig?.id_vars?.includes(col) || false}
                                          onChange={(e) => {
                                            const currentIdVars: string[] = unpivotConfig?.id_vars || [];
                                            const newIdVars = e.target.checked
                                              ? [...currentIdVars, col]
                                              : currentIdVars.filter((c: string) => c !== col);
                                            setUnpivotConfig({ ...unpivotConfig, id_vars: newIdVars });
                                          }}
                                          className="w-3 h-3 text-green-600 rounded"
                                        />
                                        <span className="text-xs text-gray-900">{col}</span>
                                      </label>
                                    ))}
                                  </div>
                                </div>
                                <div>
                                  <label className="text-xs text-gray-600 mb-1 block font-medium">Value Variables (Unpivot):</label>
                                  <div className="bg-white border border-gray-300 rounded px-2 py-1.5 max-h-32 overflow-y-auto">
                                    {data?.columns?.map((col) => (
                                      <label key={col} className="flex items-center space-x-2 py-1 hover:bg-gray-50 cursor-pointer">
                                        <input
                                          type="checkbox"
                                          checked={unpivotConfig?.value_vars?.includes(col) || false}
                                          onChange={(e) => {
                                            const currentValueVars: string[] = unpivotConfig?.value_vars || [];
                                            const newValueVars = e.target.checked
                                              ? [...currentValueVars, col]
                                              : currentValueVars.filter((c: string) => c !== col);
                                            setUnpivotConfig({ ...unpivotConfig, value_vars: newValueVars });
                                          }}
                                          className="w-3 h-3 text-green-600 rounded"
                                        />
                                        <span className="text-xs text-gray-900">{col}</span>
                                      </label>
                                    ))}
                                  </div>
                                </div>
                              </div>
                              <div className="grid grid-cols-2 gap-2">
                                <div>
                                  <label className="text-xs text-gray-600 mb-1 block">Variable Name (column name):</label>
                                  <input
                                    type="text"
                                    value={unpivotConfig?.var_name || ''}
                                    onChange={(e) => setUnpivotConfig({ ...unpivotConfig, var_name: e.target.value })}
                                    placeholder="variable"
                                    className="w-full text-xs border border-gray-300 rounded px-2 py-1.5"
                                  />
                                </div>
                                <div>
                                  <label className="text-xs text-gray-600 mb-1 block">Value Name (column name):</label>
                                  <input
                                    type="text"
                                    value={unpivotConfig?.value_name || ''}
                                    onChange={(e) => setUnpivotConfig({ ...unpivotConfig, value_name: e.target.value })}
                                    placeholder="value"
                                    className="w-full text-xs border border-gray-300 rounded px-2 py-1.5"
                                  />
                                </div>
                              </div>
                              {unpivotConfig && unpivotConfig.id_vars?.length > 0 && unpivotConfig.value_vars?.length > 0 && (
                                <div className="flex items-center justify-between bg-white border border-green-300 rounded px-2 py-1.5">
                                  <div className="text-xs text-gray-700">
                                    <span className="font-medium">Active:</span> Keep {unpivotConfig.id_vars.join(', ')} | Unpivot {unpivotConfig.value_vars.length} columns
                                  </div>
                                  <button
                                    onClick={() => setUnpivotConfig(null)}
                                    className="text-red-600 hover:text-red-800"
                                    title="Clear unpivot"
                                  >
                                    <X className="w-3 h-3" />
                                  </button>
                                </div>
                              )}
                              <p className="text-xs text-gray-600">
                                Converts wide-format data to long-format (e.g., Q1, Q2, Q3 columns → quarter & value columns)
                              </p>
                            </div>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Save as New Asset - Sticky Bottom */}
                  <div className="mt-auto pt-4 border-t-2 border-gray-300 bg-white">
                    <div className="space-y-3">
                      <h3 className="text-sm font-semibold text-gray-900 flex items-center">
                        <Save className="w-4 h-4 mr-2 text-green-600" />
                        {(existingPipeline && !newDbt) || existingComponentId ? 'Save your changes' : dbtHome && !existingPipeline ? 'Save it as' : asDbt ? 'Save it as a dbt model' : 'Save it as a new step'}
                      </h3>
                      {dbtHome && !existingPipeline && <SaveWhereChoice home={dbtHome} value={saveWhere} onChange={setSaveWhere} />}
                      {existingPipeline && !newDbt ? (
                        <p className="text-xs text-gray-500">
                          {changed ? `Keeps these steps in “${stepTitle(existingPipeline.componentId)}”, in this order.` : 'Nothing to save yet.'}
                        </p>
                      ) : (
                      <input
                        type="text"
                        value={newAssetName}
                        onChange={(e) => setNewAssetName(e.target.value)}
                        aria-label="Name"
                        placeholder={asDbt ? 'e.g., customers_by_city' : 'e.g., transformed_customers'}
                        disabled={!!existingComponentId}
                        className="w-full text-sm border border-gray-300 rounded-lg px-3 py-2.5 focus:ring-2 focus:ring-green-500 focus:border-transparent disabled:bg-gray-100 disabled:cursor-not-allowed"
                      />
                      )}
                      {asDbt && <DbtSaveOptions home={asDbt} builtAs={builtAs} onBuiltAs={setBuiltAs} />}
                      <button
                        onClick={handleSaveAsNewAsset}
                        disabled={(existingPipeline && !changed) || ((!existingPipeline || newDbt) && !newAssetName.trim()) || saving}
                        className="w-full px-4 py-3 text-sm font-semibold text-white bg-green-600 rounded-lg hover:bg-green-700 disabled:opacity-50 disabled:cursor-not-allowed transition-all shadow-sm hover:shadow-md"
                      >
                        {saving ? (
                          <span className="flex items-center justify-center">
                            <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white mr-2"></div>
                            {existingComponentId || existingPipeline ? 'Saving…' : 'Adding it…'}
                          </span>
                        ) : (
                          asDbt?.sent_to ? 'Send as a pull request' : existingComponentId || (existingPipeline && !newDbt) ? 'Save changes' : asDbt ? 'Save the dbt model' : 'Save the step'
                        )}
                      </button>
                    </div>
                  </div>
                </div>
              </div>
              )}
              </div>
            )}

            {/* Data Table */}
            <div className="flex-1 overflow-auto p-6">
              {!existingPipeline && !existingComponentId && <div className="-mx-6 -mt-6 mb-4"><SavedStepsNote projectId={projectId} assetKey={assetKey} onOpen={handleClose} /></div>}
              {loading && !data && (
                <div className="flex items-center justify-center h-full">
                  <div className="text-center">
                    <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-blue-600 mx-auto mb-4"></div>
                    <p className="text-gray-600">{installing ? 'Getting this project ready…' : 'Loading the data…'}</p>
                    <p className="text-xs text-gray-400 mt-2">
                      {installing ? 'A new project takes up to a minute the first time. The data shows here when it’s done.' : 'Runs the steps before this one to get a sample. Usually a few seconds.'}
                    </p>
                  </div>
                </div>
              )}

              {error && isNotMaterializedError && !loading && (
                <div className="flex items-center justify-center h-full">
                  <div className="bg-amber-50 border border-amber-200 rounded-lg p-6 max-w-xl text-center">
                    <Play className="w-8 h-8 text-amber-600 mx-auto mb-3" />
                    <h3 className="text-base font-medium text-gray-900 mb-1">
                      No data to show yet
                    </h3>
                    <p className="text-sm text-gray-600 mb-4">
                      {waitsFor ? `“${stepTitle(waitsFor)}” isn’t made yet. Run the steps that make it, and the rows show up here.` : 'This step hasn’t run yet. Run it, and the steps before it, to see its data here.'}
                    </p>
                    <button
                      onClick={() => void handleRunToHere(waitsFor)}
                      disabled={runningToHere}
                      className="inline-flex items-center gap-2 px-4 py-2 text-sm font-medium bg-primary text-primary-foreground rounded-md hover:bg-accent disabled:opacity-60"
                    >
                      {runningToHere ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          Running…
                        </>
                      ) : (
                        <>
                          <Play className="w-4 h-4 fill-current" />
                          Run to here
                        </>
                      )}
                    </button>
                    <details className="mt-4 text-left">
                      <summary className="text-xs text-gray-500 cursor-pointer hover:text-gray-700">
                        Details
                      </summary>
                      <p className="text-xs text-gray-500 mt-2 whitespace-pre-wrap">{error}</p>
                    </details>
                  </div>
                </div>
              )}

              {trouble && error && !loading && <StepNeedsConnection projectId={projectId} componentId={existingPipeline!.componentId} step={trouble} error={error} onReady={() => void loadData({ noCache: true })} />}
              {error && !trouble && !isNotMaterializedError && (
                <div className="flex items-center justify-center h-full">
                  <div className="bg-red-50 border border-red-200 rounded-lg p-6 max-w-2xl">
                    <div className="flex items-start space-x-3">
                      <AlertCircle className="w-5 h-5 text-red-600 mt-0.5 flex-shrink-0" />
                      <div>
                        <h3 className="text-sm font-medium text-red-900 mb-1">
                          Can't show the data yet
                        </h3>
                        <p className="text-sm text-red-700">{error}</p>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {displayData?.success && !displayData.columns && displayData.value != null && <ReturnedValue value={displayData.value} />}

              {mode === 'profile' && displayData && displayData.success && displayData.data && displayData.columns && (
                <div className="space-y-3">
                  {/* Sample-size control — bump this to profile more rows.
                      Fires a fresh preview (no_cache) so the backend re-runs
                      the asset with the new sample_limit. */}
                  <div className="flex items-center gap-3 bg-white border border-gray-200 rounded-lg px-4 py-2.5">
                    <label className="text-sm text-gray-700">Sample size:</label>
                    <select
                      value={sampleLimit}
                      onChange={(e) => {
                        const n = parseInt(e.target.value, 10);
                        setSampleLimit(n);
                        loadData({ sampleLimit: n, noCache: true });
                      }}
                      className="text-sm border border-gray-300 rounded px-2 py-1"
                    >
                      <option value={100}>100 rows (default)</option>
                      <option value={500}>500 rows</option>
                      <option value={1000}>1,000 rows</option>
                      <option value={5000}>5,000 rows</option>
                      <option value={10000}>10,000 rows</option>
                    </select>
                    <span className="text-xs text-gray-500">
                      Bigger samples give more accurate distributions but take longer to load.
                    </span>
                  </div>
                  <div className="border border-gray-200 rounded-lg bg-gray-50">
                    <ColumnProfilePanel
                      rows={displayData.data}
                      columns={displayData.columns}
                      dtypes={displayData.dtypes ?? undefined}
                      totalRows={displayData.row_count ?? displayData.data.length}
                    />
                  </div>
                </div>
              )}

              {mode === 'transform' && opsSidebarCollapsed && (
                <SuggestionsStrip
                  suggestions={columnSuggestions}
                  onApply={applySuggestion}
                  onApplyAll={() => columnSuggestions.forEach(applySuggestion)}
                  onDismiss={(id) => setDismissedSuggestionIds((prev) => new Set(prev).add(id))}
                />
              )}

              {mode !== 'profile' && displayData && displayData.success && displayData.data && displayData.columns && (
                <>
                <div className="flex justify-end mb-1">
                  <ColumnStatsToggle expanded={statsExpanded} onChange={setStatsExpanded} />
                </div>
                <div className="border border-gray-200 rounded-lg overflow-hidden">
                  <div className="overflow-x-auto">
                    <table className="min-w-full divide-y divide-gray-200">
                      <thead className="bg-gray-50">
                        <tr>
                          {displayData.columns.map((col, idx) => (
                            <th
                              key={idx}
                              className="px-4 py-2.5 text-left align-top text-sm font-semibold text-gray-900 whitespace-nowrap"
                            >
                              <div className="flex items-start justify-between group">
                                <div className="flex flex-col flex-1 min-w-[6rem]">
                                  <span className="truncate">{col}</span>
                                  {/* Collapsed: fill bar + "text · 2 blank"; expanded: the full profile */}
                                  {statsExpanded && displayData.dtypes && displayData.dtypes[col] && (
                                    <span className="text-[10px] text-gray-500 font-normal mt-0.5" title={displayData.dtypes[col]}>
                                      {columnTypeWord(displayData.dtypes[col]) ?? displayData.dtypes[col]}
                                    </span>
                                  )}
                                  {displayData.data && (statsExpanded ? (
                                    <ColumnProfileStrip
                                      rows={displayData.data}
                                      column={col}
                                      dtype={displayData.dtypes?.[col]}
                                    />
                                  ) : (
                                    <ColumnHeaderSummary
                                      rows={displayData.data}
                                      column={col}
                                      dtype={displayData.dtypes?.[col]}
                                    />
                                  ))}
                                </div>
                                {mode === 'transform' && (
                                  <DropdownMenu.Root open={openColumnMenu === col} onOpenChange={(open) => setOpenColumnMenu(open ? col : null)}>
                                    <DropdownMenu.Trigger asChild>
                                      <button className="ml-2 p-1 rounded hover:bg-gray-200 opacity-0 group-hover:opacity-100 transition-opacity">
                                        <ChevronDown className="w-3.5 h-3.5 text-gray-600" />
                                      </button>
                                    </DropdownMenu.Trigger>
                                    <DropdownMenu.Portal>
                                      <DropdownMenu.Content
                                        className="min-w-[220px] max-h-[var(--radix-dropdown-menu-content-available-height)] overflow-y-auto bg-white rounded-lg shadow-lg border border-gray-200 p-1 z-[100]"
                                        sideOffset={5}
                                        collisionPadding={8}
                                      >
                                        {/* Steps for this column first, chosen by what its values look like */}
                                        {(() => {
                                          const items = columnMenuSteps(col);
                                          if (!items.length) return null;
                                          return (
                                            <>
                                              <DropdownMenu.Label className="flex items-center gap-1.5 px-3 pt-1.5 pb-1 text-[11px] font-medium text-violet-700">
                                                <Wand2 className="w-3.5 h-3.5" /> Suggested
                                              </DropdownMenu.Label>
                                              {items.slice(0, 4).map((it) => (
                                                <DropdownMenu.Item
                                                  key={it.label}
                                                  className="flex items-center px-3 py-1.5 text-sm text-gray-800 rounded hover:bg-violet-50 cursor-pointer outline-none"
                                                  onSelect={() => { it.run(); setOpenColumnMenu(null); }}
                                                >
                                                  {it.label}
                                                </DropdownMenu.Item>
                                              ))}
                                              {items.length > 4 && (
                                                <DropdownMenu.Sub>
                                                  <DropdownMenu.SubTrigger className="flex items-center justify-between px-3 py-1.5 text-sm text-gray-600 rounded hover:bg-gray-100 cursor-pointer outline-none">
                                                    More steps <ChevronRight className="w-3.5 h-3.5" />
                                                  </DropdownMenu.SubTrigger>
                                                  <DropdownMenu.Portal>
                                                    <DropdownMenu.SubContent className="min-w-[200px] bg-white rounded-lg shadow-lg border border-gray-200 p-1 z-[100]" sideOffset={2}>
                                                      {items.slice(4).map((it) => (
                                                        <DropdownMenu.Item
                                                          key={it.label}
                                                          className="px-3 py-1.5 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                                                          onSelect={() => { it.run(); setOpenColumnMenu(null); }}
                                                        >
                                                          {it.label}
                                                        </DropdownMenu.Item>
                                                      ))}
                                                    </DropdownMenu.SubContent>
                                                  </DropdownMenu.Portal>
                                                </DropdownMenu.Sub>
                                              )}
                                              <DropdownMenu.Separator className="h-px bg-gray-200 my-1" />
                                            </>
                                          );
                                        })()}

                                        {/* Visibility */}
                                        <DropdownMenu.Item
                                          className="flex items-center px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                                          onSelect={() => selectedColumns.has(col) ? handleHideColumn(col) : handleShowColumn(col)}
                                        >
                                          {selectedColumns.has(col) ? (
                                            <><EyeOff className="w-4 h-4 mr-2" /> Hide Column</>
                                          ) : (
                                            <><Eye className="w-4 h-4 mr-2" /> Show Column</>
                                          )}
                                        </DropdownMenu.Item>

                                        <DropdownMenu.Separator className="h-px bg-gray-200 my-1" />

                                        {/* Sorting */}
                                        <DropdownMenu.Item
                                          className="flex items-center px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                                          onSelect={() => handleSortByColumn(col, true)}
                                        >
                                          <SortAsc className="w-4 h-4 mr-2" /> Sort Ascending
                                        </DropdownMenu.Item>
                                        <DropdownMenu.Item
                                          className="flex items-center px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                                          onSelect={() => handleSortByColumn(col, false)}
                                        >
                                          <SortDesc className="w-4 h-4 mr-2" /> Sort Descending
                                        </DropdownMenu.Item>

                                        <DropdownMenu.Separator className="h-px bg-gray-200 my-1" />

                                        {/* Filter */}
                                        <DropdownMenu.Item
                                          className="flex items-center px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                                          onSelect={() => handleFilterColumn(col)}
                                        >
                                          <Filter className="w-4 h-4 mr-2" /> Add Filter
                                        </DropdownMenu.Item>

                                        <DropdownMenu.Separator className="h-px bg-gray-200 my-1" />

                                        {/* Rename Column */}
                                        <DropdownMenu.Item
                                          className="flex items-center px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                                          onSelect={() => handleRenameColumn(col)}
                                        >
                                          <Columns3 className="w-4 h-4 mr-2" /> Rename Column
                                        </DropdownMenu.Item>

                                        {/* Drop Column */}
                                        <DropdownMenu.Item
                                          className="flex items-center px-3 py-2 text-sm text-red-600 rounded hover:bg-red-50 cursor-pointer outline-none"
                                          onSelect={() => columnsToDrop.has(col) ? handleUndropColumn(col) : handleDropColumn(col)}
                                        >
                                          <Trash2 className="w-4 h-4 mr-2" />
                                          {columnsToDrop.has(col) ? 'Undrop Column' : 'Drop Column'}
                                        </DropdownMenu.Item>

                                        <DropdownMenu.Separator className="h-px bg-gray-200 my-1" />

                                        {/* Column Reordering */}
                                        <DropdownMenu.Sub>
                                          <DropdownMenu.SubTrigger className="flex items-center px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none">
                                            <ArrowDownUp className="w-4 h-4 mr-2" /> Reorder →
                                          </DropdownMenu.SubTrigger>
                                          <DropdownMenu.Portal>
                                            <DropdownMenu.SubContent
                                              className="min-w-[180px] bg-white rounded-lg shadow-lg border border-gray-200 p-1 z-[100]"
                                              sideOffset={2}
                                            >
                                              <DropdownMenu.Item
                                                className="px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                                                onSelect={() => handleMoveColumnToBeginning(col)}
                                              >
                                                Move to Beginning
                                              </DropdownMenu.Item>
                                              <DropdownMenu.Item
                                                className="px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                                                onSelect={() => handleShiftColumnLeft(col)}
                                              >
                                                Shift Left
                                              </DropdownMenu.Item>
                                              <DropdownMenu.Item
                                                className="px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                                                onSelect={() => handleShiftColumnRight(col)}
                                              >
                                                Shift Right
                                              </DropdownMenu.Item>
                                              <DropdownMenu.Item
                                                className="px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                                                onSelect={() => handleMoveColumnToEnd(col)}
                                              >
                                                Move to End
                                              </DropdownMenu.Item>
                                            </DropdownMenu.SubContent>
                                          </DropdownMenu.Portal>
                                        </DropdownMenu.Sub>

                                        <DropdownMenu.Separator className="h-px bg-gray-200 my-1" />

                                        {/* Group By */}
                                        <DropdownMenu.Item
                                          className="flex items-center px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                                          onSelect={() => handleGroupByColumn(col)}
                                        >
                                          <Group className="w-4 h-4 mr-2" /> Group By
                                        </DropdownMenu.Item>

                                        {/* Aggregations */}
                                        <DropdownMenu.Sub>
                                          <DropdownMenu.SubTrigger className="flex items-center px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none">
                                            <Sigma className="w-4 h-4 mr-2" /> Aggregate →
                                          </DropdownMenu.SubTrigger>
                                          <DropdownMenu.Portal>
                                            <DropdownMenu.SubContent
                                              className="min-w-[150px] bg-white rounded-lg shadow-lg border border-gray-200 p-1 z-[100]"
                                              sideOffset={2}
                                            >
                                              <DropdownMenu.Item
                                                className="px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                                                onSelect={() => handleAggregateColumn(col, 'sum')}
                                              >
                                                Sum
                                              </DropdownMenu.Item>
                                              <DropdownMenu.Item
                                                className="px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                                                onSelect={() => handleAggregateColumn(col, 'count')}
                                              >
                                                Count
                                              </DropdownMenu.Item>
                                              <DropdownMenu.Item
                                                className="px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                                                onSelect={() => handleAggregateColumn(col, 'mean')}
                                              >
                                                Mean
                                              </DropdownMenu.Item>
                                              <DropdownMenu.Item
                                                className="px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                                                onSelect={() => handleAggregateColumn(col, 'min')}
                                              >
                                                Min
                                              </DropdownMenu.Item>
                                              <DropdownMenu.Item
                                                className="px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                                                onSelect={() => handleAggregateColumn(col, 'max')}
                                              >
                                                Max
                                              </DropdownMenu.Item>
                                            </DropdownMenu.SubContent>
                                          </DropdownMenu.Portal>
                                        </DropdownMenu.Sub>

                                        {/* Text operations: not offered on number or date columns */}
                                        {['string', 'null'].includes(computeProfile(displayData?.data ?? [], col, displayData?.dtypes?.[col]).kind) && (<>
                                        <DropdownMenu.Sub>
                                          <DropdownMenu.SubTrigger className="flex items-center px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none">
                                            <Columns3 className="w-4 h-4 mr-2" /> Text →
                                          </DropdownMenu.SubTrigger>
                                          <DropdownMenu.Portal>
                                            <DropdownMenu.SubContent
                                              className="min-w-[150px] bg-white rounded-lg shadow-lg border border-gray-200 p-1 z-[100]"
                                              sideOffset={2}
                                            >
                                              <DropdownMenu.Item
                                                className="px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                                                onSelect={() => handleStringOperation(col, 'upper')}
                                              >
                                                UPPERCASE
                                              </DropdownMenu.Item>
                                              <DropdownMenu.Item
                                                className="px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                                                onSelect={() => handleStringOperation(col, 'lower')}
                                              >
                                                lowercase
                                              </DropdownMenu.Item>
                                              <DropdownMenu.Item
                                                className="px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                                                onSelect={() => handleStringOperation(col, 'title')}
                                              >
                                                Title Case
                                              </DropdownMenu.Item>
                                              <DropdownMenu.Item
                                                className="px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                                                onSelect={() => handleStringOperation(col, 'sentence')}
                                              >
                                                Sentence case
                                              </DropdownMenu.Item>
                                              <DropdownMenu.Item
                                                className="px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                                                onSelect={() => handleStringOperation(col, 'trim')}
                                              >
                                                Trim Whitespace
                                              </DropdownMenu.Item>
                                              <DropdownMenu.Item
                                                className="px-3 py-2 text-sm text-gray-700 rounded hover:bg-gray-100 cursor-pointer outline-none"
                                                onSelect={() => handleStringOperation(col, 'remove_punctuation')}
                                              >
                                                Remove Punctuation
                                              </DropdownMenu.Item>
                                            </DropdownMenu.SubContent>
                                          </DropdownMenu.Portal>
                                        </DropdownMenu.Sub>
                                        </>)}
                                      </DropdownMenu.Content>
                                    </DropdownMenu.Portal>
                                  </DropdownMenu.Root>
                                )}
                              </div>
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody className="bg-white divide-y divide-gray-200">
                        {displayData.data.map((row, rowIdx) => (
                          <tr key={rowIdx} className="hover:bg-gray-50">
                            {displayData.columns!.map((col, colIdx) => (
                              <td
                                key={colIdx}
                                className="px-4 py-3 text-sm text-gray-900 whitespace-nowrap"
                                onMouseUp={mode === 'transform' && row[col] !== null && row[col] !== undefined ? (e) => handleCellMouseUp(e, col, String(row[col])) : undefined}
                              >
                                <CellValue value={row[col]} column={col} longText={mode !== 'transform'} />
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
                </>
              )}
            </div>
            {editingBaseOp !== null && baseOps[editingBaseOp] && (
              <PipelineOpEditor
                op={baseOps[editingBaseOp]}
                columns={Array.from(new Set([...(baseStepData?.columns ?? []), ...(data?.columns ?? [])].map(String)))}
                onClose={() => setEditingBaseOp(null)}
                onSave={(op) => {
                  const i = editingBaseOp;
                  setBaseOps((arr) => arr.map((o, j) => (j === i ? op : o)));
                  setEditingBaseOp(null);
                }}
              />
            )}
            {mode === 'transform' && (
              <RecipePanel
                runsIn={existingPipeline?.engine === 'warehouse' ? 'database' : undefined}
                from={around.from}
                to={around.to}
                onOpenNeighbor={async (n: Neighbor) => { if (n.open && await mayLeave(`Open ${n.title}`)) openRecipeEditor(n.open.componentId, n.open.step); }}
                steps={recipeSteps}
                hasStart={!!existingPipeline && baseOps.length > 0}
                onSave={existingPipeline && changed && !newDbt ? handleSaveAsNewAsset : undefined}
                saving={saving}
                pipeline={existingPipeline && existingPipeline.steps.length > 1 ? {
                  current: existingPipeline.stepIndex,
                  rows: existingPipeline.steps.map((st) => ({ index: st.index, title: stepTitle(st.id), count: st.op_count ?? 0, closed: st.editable ? undefined : st.reason || "It can't be changed here." })),
                  onOpen: async (next) => { if (await mayLeave('Open another step')) openRecipeEditor(existingPipeline.componentId, next); },
                } : undefined}
                previewAtStep={baseStepView ?? (previewAtStep !== null ? baseOps.length + previewAtStep : null)}
                onSelectStep={(i) => {
                  if (i === null) { setBaseStepView(null); setPreviewAtStep(null); }
                  else if (i < baseOps.length) { setPreviewAtStep(null); setBaseStepView(i); }
                  else { setBaseStepView(null); setPreviewAtStep(i - baseOps.length); }
                }}
                onClearAll={() => {
                  setPreviewAtStep(null);
                  setBaseStepView(null);
                  setFilters([]);
                  setCaseWhenOps([]);
                  setConcatOps([]);
                  setDateExtractOps([]);
                  setCountMatchOps([]);
                  setReplaceOps([]);
                  setSplitOps([]);
                  setWindowOps([]);
                  setDropDuplicates(false);
                  setDropNA(false);
                  setFillNAValue('');
                  setSortColumns([]);
                  setGroupByColumns([]);
                  setAggregations({});
                  setColumnRenames({});
                  setColumnsToDrop(new Set());
                  setStringOperations([]);
                  setCalculatedColumns({});
                  setPivotConfig(null);
                  setUnpivotConfig(null);
                  setLimitRows(null);
                  setSubstringOps([]);
                  setNumericOps([]);
                  setSampleConfig(null);
                  setBinOps([]);
                  setDedupeSubset(null);
                  setCumsumOps([]);
                  setFillDirectionOps([]);
                  setOrderedSteps([]);
                }}
                collapsed={recipePanelCollapsed}
                onToggleCollapsed={() => setRecipePanelCollapsed((v) => !v)}
              />
            )}
          </div>

          {/* Footer */}
          {data && data.success && mode === 'view' && (
            <div className="px-6 py-4 border-t border-gray-200 bg-gray-50">
              <button
                onClick={() => loadData({ noCache: true })}
                disabled={loading}
                className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
              >
                {loading ? 'Refreshing...' : 'Refresh Data'}
              </button>
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>

      {/* Selection-based suggestions ("Transformation by Example") --
          floats over everything via fixed positioning, closed on Apply or
          by clicking its own X. */}
      {selectionPopover && (
        <SelectionSuggestionPopover
          x={selectionPopover.x}
          y={selectionPopover.y}
          selectedText={selectionPopover.selectedText}
          suggestions={selectionSuggestions}
          onApply={(s) => { applySuggestion(s); setSelectionPopover(null); }}
          onClose={() => setSelectionPopover(null)}
        />
      )}

      {/* Community transform picker — nested modal on top of this one. */}
      <CommunityTransformPicker
        open={showCommunityPicker}
        onOpenChange={setShowCommunityPicker}
        projectId={projectId}
        upstreamAssetKey={assetKey}
        onInstalled={({ instanceName }) => {
          // Close the preview modal so the user can see the new node land
          // on the graph and configure it. onTransformerCreated triggers a
          // project reload upstream.
          if (onTransformerCreated) onTransformerCreated(null);
          onClose();
          notify.info(`Configure "${instanceName}" from the graph to fill in its attributes.`);
        }}
      />

      {/* Join builder, opened directly from this asset -- no separate
          hub-level entry point; this asset is always the left side.
          Nested inside a real Dialog.Content (not just Dialog.Portal
          alone -- confirmed live that Portal alone isn't enough, Radix's
          focus-trap/inert-exemption tracking keys off Content
          specifically): this modal is itself nested inside THIS
          component's own open Dialog, and Radix marks every non-Content
          layer inert while a Dialog is open -- same "clicks get killed"
          issue MultiColumnSelect's own comment describes, confirmed live
          first as the whole modal not opening, then as its own <select>
          elements not responding once Portal-only wrapping opened it.
          `className="contents"` keeps Content itself invisible in layout
          terms -- JoinConfigStep already renders its own full "fixed
          inset-0" modal chrome, so Content only needs to exist for
          Radix's bookkeeping, not add a second visual layer. */}
      {showJoinBuilder && (
        <Dialog.Root open onOpenChange={(next) => { if (!next) setShowJoinBuilder(false); }}>
          <Dialog.Portal>
            <Dialog.Content className="contents" onOpenAutoFocus={(e) => e.preventDefault()}>
              <Dialog.Title className="sr-only">Join two assets</Dialog.Title>
              <Dialog.Description className="sr-only">Combine this asset with another one already in the project.</Dialog.Description>
              <JoinConfigStep
                initialLeftAssetKey={assetKey}
                onDone={() => {
                  setShowJoinBuilder(false);
                  if (onTransformerCreated) onTransformerCreated(null);
                }}
                onClose={() => setShowJoinBuilder(false)}
              />
            </Dialog.Content>
          </Dialog.Portal>
        </Dialog.Root>
      )}

      {/* "What's next" handoff prompt -- shown right after a successful
          create/update instead of closing immediately, so training a
          model on the data you just cleaned up is one click away rather
          than a separate trip back through a wizard. */}
      {justSavedAssetKey && (onHandoffToAutoML || onHandoffToJoin) && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-[60]">
          <div className="bg-white rounded-lg shadow-xl w-full max-w-md p-6 space-y-4">
            <div className="flex items-center gap-2">
              <Package className="w-5 h-5 text-emerald-600" />
              <h3 className="text-base font-semibold text-gray-900">Asset saved</h3>
            </div>
            <p className="text-sm text-gray-600">
              <span className="font-mono text-gray-800">{justSavedAssetKey}</span> is ready. Do something with it now, or come back to it later.
            </p>
            <div className="flex flex-wrap justify-end gap-2 pt-2">
              <button
                onClick={handleClose}
                className="px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-100 rounded-md"
              >
                Not now
              </button>
              {onHandoffToJoin && (
                <button
                  onClick={() => {
                    const key = justSavedAssetKey;
                    setJustSavedAssetKey(null);
                    onHandoffToJoin(key);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-indigo-700 border border-indigo-200 bg-indigo-50 rounded-md hover:bg-indigo-100"
                >
                  <Combine className="w-3.5 h-3.5" /> Join in another asset
                </button>
              )}
              {onHandoffToAutoML && (
                <button
                  onClick={() => {
                    const key = justSavedAssetKey;
                    setJustSavedAssetKey(null);
                    onHandoffToAutoML(key);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded-md hover:bg-accent"
                >
                  <BarChart3 className="w-3.5 h-3.5" /> Train a model (AutoML)
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </Dialog.Root>
  );
}
