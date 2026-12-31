import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { X, Loader2, Plus, Sparkles, Layers, Database, FileText } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { API_BASE } from '@/services/api';
import { modelKeyName } from '@/lib/keyNames';
import { KeyNameField } from './KeyNameField';
import { notify } from './Notifications';
import { extractComponentId } from '@/lib/componentId';
import { TextSamplePreviewPanel } from './TextSamplePreviewPanel';
import type { ComponentInstance } from '@/types';
import { collectionFor } from '../lib/ragQuery';
import { LEARN, receiptStore, refreshTool } from '../lib/agentLookups';
import { DOCUMENT_METADATA, freeName, KNOWLEDGE_GROUP, knownColumns, takenNames } from '../lib/documentSources';
import { DocumentSourcePicker } from './DocumentSourcePicker';
import { saveGuided, ADDING_HINT } from '../lib/addStep';
import { choicesIn, defaultChoice, nameInStore, VECTOR_STORES } from '../lib/knowledgeStores';
import { StoreField } from './KnowledgeFields';
import { keepOtherSettings, without } from '../lib/guidedEdit';
import { CloseOnEsc } from './CloseOnEsc';
import { cleaningOf, cleaningSteps, DEFAULT_DAYS, expirySteps, kindFrom, SPLITS, splitSettings, type Cleaning, type TextKind } from '../lib/knowledgeCleaning';

/**
 * Bespoke config step for context_engineering_pipeline -- chunk, (optionally)
 * classify, embed, and write raw text into a searchable vector store.
 *
 * Two real, separate shapes covered here, both straight from the actual
 * Pydantic model (not the README summary):
 *
 * 1. Asset source, execution_mode='python' (the common case): read an
 *    existing DataFrame asset, run chunk/classify/embed/write_vector_store
 *    as Python/API calls. Full 4-stage builder below.
 * 2. Warehouse source (`source: {kind: warehouse_query, resource_key, sql}`),
 *    with a further choice: pull into Python here (same 4 stages, just
 *    sourced via SQL instead of an asset), or run the WHOLE chunk/classify/
 *    embed chain as one server-side query via a warehouse-native AI function
 *    (execution_mode='sql', only for snowflake_cortex/bigquery/databricks
 *    dialects) -- data never leaves the database. Pushdown mode has no
 *    write_vector_store equivalent (per the component's own docstring --
 *    there's no in-warehouse vector index that behaves like chromadb/
 *    pinecone/qdrant); it lands in `output_table` instead, which
 *    rag_pipeline queries directly.
 *
 * Multiple classify passes, mixing sources, or any other steps: shape falls
 * back to the raw generic form, same call made for ml_pipeline.
 */

const EMBED_PROVIDERS: Record<string, { label: string; modelDefault: string; needsApiKey: boolean; apiKeyDefault?: string }> = {
  sentence_transformers: { label: 'sentence-transformers (local, free)', modelDefault: 'all-MiniLM-L6-v2', needsApiKey: false },
  openai: { label: 'OpenAI', modelDefault: 'text-embedding-3-small', needsApiKey: true, apiKeyDefault: 'OPENAI_API_KEY' },
  cohere: { label: 'Cohere', modelDefault: 'embed-english-v3.0', needsApiKey: true, apiKeyDefault: 'COHERE_API_KEY' },
  litellm: { label: 'LiteLLM (any provider)', modelDefault: 'text-embedding-3-small', needsApiKey: false },
};

const VECTOR_STORE_PROVIDERS: Record<string, { label: string; connectionLabel: string; connectionPlaceholder: string; needsApiKey: boolean; apiKeyDefault?: string }> = {
  chromadb: { label: 'ChromaDB (local, free)', connectionLabel: 'Storage path', connectionPlaceholder: './chroma_db', needsApiKey: false },
  pinecone: { label: 'Pinecone', connectionLabel: 'Index name', connectionPlaceholder: 'my-index', needsApiKey: true, apiKeyDefault: 'PINECONE_API_KEY' },
  qdrant: { label: 'Qdrant', connectionLabel: 'URL', connectionPlaceholder: 'localhost', needsApiKey: false },
};

const SQL_DIALECTS: Record<string, string> = {
  snowflake_cortex: 'Snowflake (Cortex)',
  bigquery: 'BigQuery',
  databricks: 'Databricks',
};

// Best-effort guess from the resource's own name -- same lenient
// substring-match philosophy used everywhere else in this app (sourceKind
// guessing, etc.). duckdb/postgres/mysql resources have no native
// embedding/completion function, so they only ever get 'python' mode with
// a warehouse_query source, never the SQL pushdown option.
function guessDialect(resourceName: string): string | null {
  const n = resourceName.toLowerCase();
  if (n.includes('snowflake')) return 'snowflake_cortex';
  if (n.includes('bigquery') || /\bbq\b/.test(n)) return 'bigquery';
  if (n.includes('databricks')) return 'databricks';
  return null;
}

function Switch({ on, onChange, label, help, children }: { on: boolean; onChange: (on: boolean) => void; label: string; help: string; children?: ReactNode }) {
  return (
    <div>
      <label className="flex items-start gap-2 text-xs text-gray-700">
        <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} className="mt-0.5" />
        <span>{label}<span className="block text-[11px] text-gray-500">{help}</span></span>
      </label>
      {children && <div className="pl-6">{children}</div>}
    </div>
  );
}

export function ContextEngineeringConfigStep({
  componentType,
  component,
  initialAttributes,
  onDone,
  onClose,
  onReviewKnowledgeBase,
  onBuildGraph,
}: {
  componentType: string;
  component?: ComponentInstance | null;
  initialAttributes?: Record<string, any>;
  onDone: () => void;
  onClose: () => void;
  onReviewKnowledgeBase?: (component: ComponentInstance) => void;
  /** Offered on a new knowledge base: go on to a graph that reads the same passages. */
  onBuildGraph?: (assetKey: string) => void;
}) {
  const { currentProject } = useProjectStore();
  const isEditing = !!component;
  const seedAttrs = component?.attributes || initialAttributes || {};
  const seedSource: any = seedAttrs.source;
  // One line of steps, each reading the one before: a step put in between is read too.
  const seedSteps: any[] = (seedAttrs.steps || []).map((s: any) => without(s, ['source']));
  const seedChunk = seedSteps.find((s) => s.op === 'chunk') || {};
  const seedClassify = seedSteps.find((s) => s.op === 'classify');
  const seedEmbed = seedSteps.find((s) => s.op === 'embed') || {};
  const seedWrite = seedSteps.find((s) => s.op === 'write_vector_store') || {};

  // Which existing asset to read from, when sourceMode='asset' -- state,
  // not a const derived from props, since this screen now owns picking it
  // (previously forced through SingleComponentWizard's source step before
  // ever reaching here, which hid the warehouse path entirely behind a
  // "pick a CSV first" gate with no way to skip it).
  const [upstreamAssetKey, setUpstreamAssetKey] = useState<string | undefined>(seedAttrs.upstream_asset_key);

  const [assetName, setAssetName] = useState<string>(
    seedAttrs.asset_name || component?.label || (upstreamAssetKey ? `${upstreamAssetKey}_kb` : 'knowledge_base'),
  );
  const [assetNameTouched, setAssetNameTouched] = useState<boolean>(!!(seedAttrs.asset_name || component?.label));
  const taken = useMemo(() => (currentProject ? takenNames(currentProject) : new Set<string>()), [currentProject]);
  const handleAssetNameChange = (v: string) => { setAssetNameTouched(true); setAssetName(v); };

  // Source: an existing asset (default, simple) vs. querying a warehouse
  // directly. Only known for certain when editing an existing instance;
  // a fresh install has neither yet -- the user picks one on this screen.
  const [sourceMode, setSourceMode] = useState<'asset' | 'warehouse'>(seedSource ? 'warehouse' : 'asset');

  useEffect(() => {
    // assetName's default above only fires once, at mount -- before a
    // source has even been picked on a fresh add (upstreamAssetKey starts
    // undefined now that this screen owns picking it). Re-derive the
    // default once a source lands, same as every other bespoke step's
    // "<source>_<suffix>" convention, but never clobber a name the user
    // already typed themselves.
    if (!assetNameTouched && sourceMode === 'asset' && upstreamAssetKey) {
      setAssetName(freeName(`${upstreamAssetKey}_kb`, taken));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [upstreamAssetKey, sourceMode]);

  const [resources, setResources] = useState<{ name: string }[]>([]);
  const [resourcesLoading, setResourcesLoading] = useState(false);
  const [resourceKey, setResourceKey] = useState<string>(seedSource?.resource_key || '');
  // A registered Dagster resource (preferred -- reusable across every
  // component that reads this warehouse, and the only path that supports
  // SQL-pushdown mode below) vs. a bare SQLAlchemy connection string via
  // an env var (quicker for a one-off, no resource registration needed --
  // but python-mode only: _run_sql_mode still hard-requires resource_key
  // in the real component, unlike the python-mode ingestion path which
  // now accepts either).
  const [warehouseAuthMode, setWarehouseAuthMode] = useState<'resource' | 'connection_string'>(
    seedSource?.database_url_env_var ? 'connection_string' : 'resource',
  );
  const [databaseUrlEnvVar, setDatabaseUrlEnvVar] = useState<string>(seedSource?.database_url_env_var || '');
  const [sourceSql, setSourceSql] = useState<string>(seedSource?.sql || '');
  const dialectGuess = warehouseAuthMode === 'resource' && resourceKey ? guessDialect(resourceKey) : null;
  const [runMode, setRunMode] = useState<'python' | 'sql'>(seedAttrs.execution_mode === 'sql' ? 'sql' : 'python');
  const [sqlDialect, setSqlDialect] = useState<string>(seedAttrs.sql_dialect || dialectGuess || '');
  const [outputTable, setOutputTable] = useState<string>(seedAttrs.output_table || '');

  const switchWarehouseAuthMode = (mode: 'resource' | 'connection_string') => {
    setWarehouseAuthMode(mode);
    if (mode === 'connection_string') setRunMode('python');
  };

  useEffect(() => {
    if (sourceMode !== 'warehouse' || !currentProject || resources.length > 0 || resourcesLoading) return;
    setResourcesLoading(true);
    fetch(`${API_BASE}/templates/resources/${currentProject.id}`)
      .then((r) => r.json())
      .then((body) => setResources(body.resources || []))
      .catch(() => notify.error('Failed to load registered resources.'))
      .finally(() => setResourcesLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceMode, currentProject]);

  useEffect(() => {
    // Once a resource is picked (and no explicit dialect was seeded),
    // adopt the guess -- but only auto-flip TO pushdown, never away from
    // it, so an explicit user choice of 'python' mode is never overridden.
    if (sourceMode === 'warehouse' && resourceKey && !seedAttrs.sql_dialect) {
      const guess = guessDialect(resourceKey);
      if (guess) {
        setSqlDialect(guess);
        setRunMode((prev) => (prev === 'python' && !seedAttrs.execution_mode ? 'sql' : prev));
      } else {
        setSqlDialect('');
        setRunMode('python');
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resourceKey]);

  const [idColumn, setIdColumn] = useState<string>(seedAttrs.id_column || '');
  const [textColumn, setTextColumn] = useState<string>(seedAttrs.text_column || '');
  const [availableColumns, setAvailableColumns] = useState<string[]>([]);
  const idWasExplicitlySet = !!seedAttrs.id_column;
  const textWasExplicitlySet = !!seedAttrs.text_column;
  const handleColumnsResolved = (cols: string[]) => {
    setAvailableColumns(cols);
    if (!idWasExplicitlySet && !idColumn && cols.length > 0) {
      setIdColumn(cols.find((c) => /^id$|_id$/i.test(c)) || cols[0]);
    }
    if (!textWasExplicitlySet && !textColumn && cols.length > 0) {
      setTextColumn(cols.find((c) => /text|body|content|description/i.test(c)) || cols[cols.length - 1]);
    }
  };
  const [metadataColumns, setMetadataColumns] = useState<string>((seedAttrs.metadata_columns || []).join(', '));

  const pickSource = (key: string) => {
    // A website, repository or folder always returns the same columns, so they're known before it has ever run.
    const node = useProjectStore.getState().currentProject?.graph.nodes.find((n) => ((n.data as any)?.asset_key || n.id) === key);
    const known = knownColumns((node?.data as any)?.component_type);
    setUpstreamAssetKey(key);
    setAvailableColumns(known);
    setIdColumn(known[0] ?? '');
    setTextColumn(known[1] ?? '');
    setMetadataColumns(known.length ? DOCUMENT_METADATA.join(', ') : '');
    // Pages and files repeat their menus and footers. In a table, two rows that say the same are still two rows.
    clean({ repeats: known.length > 0 });
    const from = currentProject?.components.find((c) => (c.attributes?.asset_name || c.id) === key);
    splitAs(kindFrom(from?.component_type, from?.attributes));
  };

  // Governance + receipts (both optional). `receipts` reads retrieval receipts written by the context_receipt_store
  // RESOURCE (installed from the Resources tab) back into every rebuild; python mode names that resource by
  // `resource_key`, sql mode reads the receipt tables directly via `dataset`.
  const seedReceipts = (seedAttrs.receipts || {}) as Record<string, any>;
  const [sensitivity, setSensitivity] = useState<string>(seedAttrs.context_policy?.sensitivity || '');
  const [receiptsOn, setReceiptsOn] = useState<boolean>(!!seedAttrs.receipts || !isEditing);
  const [receiptsResourceKey, setReceiptsResourceKey] = useState<string>(seedReceipts.resource_key || '');
  const [receiptsDataset, setReceiptsDataset] = useState<string>(seedReceipts.dataset || '');
  const [receiptsWindowDays, setReceiptsWindowDays] = useState<number>(seedReceipts.window_days ?? 30);

  // Stage 1: chunk (always on)
  const [chunkSize, setChunkSize] = useState<number>(seedChunk.chunk_size ?? 500);
  const [chunkOverlap, setChunkOverlap] = useState<number>(seedChunk.chunk_overlap ?? 50);
  const [preserveSentences, setPreserveSentences] = useState<boolean>(seedChunk.preserve_sentences ?? true);
  const [cleaning, setCleaning] = useState<Cleaning>(() => cleaningOf(seedSteps));
  const clean = (change: Partial<Cleaning>) => setCleaning((was) => ({ ...was, ...change }));
  const splitAs = (kind: TextKind) => {
    // A length somebody chose stays.
    if (chunkSize === SPLITS[cleaning.kind].size && chunkOverlap === SPLITS[cleaning.kind].overlap) { setChunkSize(SPLITS[kind].size); setChunkOverlap(SPLITS[kind].overlap); }
    clean({ kind });
  };

  // Stage 2: classify (optional). Pushdown mode ignores `mode` entirely
  // (always uses the warehouse's native classify function), so that
  // sub-choice only renders in python mode.
  const [classifyEnabled, setClassifyEnabled] = useState<boolean>(!!seedClassify);
  const [candidateLabels, setCandidateLabels] = useState<string[]>(seedClassify?.candidate_labels || []);
  const [newLabel, setNewLabel] = useState('');
  const [classifyMode, setClassifyMode] = useState<'zero_shot' | 'llm'>(seedClassify?.mode || 'zero_shot');
  const [classifyModel, setClassifyModel] = useState<string>(seedClassify?.model || '');
  const [classifyApiKeyEnvVar, setClassifyApiKeyEnvVar] = useState<string>(seedClassify?.api_key_env_var || 'OPENAI_API_KEY');

  // Stage 3: embed (always on). Pushdown mode ignores `provider` (implied
  // by sql_dialect) -- only `model` matters there.
  const [embedProvider, setEmbedProvider] = useState<string>(seedEmbed.provider || 'sentence_transformers');
  const [embedModel, setEmbedModel] = useState<string>(seedEmbed.model || '');
  const [embedApiKeyEnvVar, setEmbedApiKeyEnvVar] = useState<string>(seedEmbed.api_key_env_var || '');

  // Stage 4: write_vector_store -- python mode only, no SQL equivalent.
  const vectorStores = useMemo(() => choicesIn(currentProject?.components || [], VECTOR_STORES), [currentProject]);
  // A saved connection's name, '' for the project's own folder, or 'other' for a store filled in on this step.
  const [keepIn, setKeepIn] = useState<string>(() => {
    if (seedAttrs.vector_store_resource_key) return seedAttrs.vector_store_resource_key;
    if (seedWrite.op) return (seedWrite.provider || 'chromadb') === 'chromadb' && !seedWrite.connection_string ? '' : 'other';
    return defaultChoice(vectorStores)?.key ?? '';
  });
  const [ownProvider, setStoreProvider] = useState<string>(seedWrite.provider || 'chromadb');
  const [andGraph, setAndGraph] = useState(false);
  const connection = keepIn === 'other' ? '' : keepIn;
  const storeProvider = connection ? vectorStores.find((c) => c.key === connection)?.provider ?? ownProvider : keepIn === 'other' ? ownProvider : 'chromadb';
  const [ownAddress, setConnectionString] = useState<string>(seedWrite.connection_string || '');
  const connectionString = keepIn === 'other' ? ownAddress : '';
  const [collectionName, setCollectionName] = useState<string>(seedWrite.collection_name || '');
  const [storeApiKeyEnvVar, setStoreApiKeyEnvVar] = useState<string>(seedWrite.api_key_env_var || '');

  // Real value here is many independent per-source chains landing in the
  // SAME knowledge base -- confirmed against dbt Labs' own jaffle-logistics
  // reference project (five source-specific chunk/classify/embed chains --
  // legal docs, incident reports, CRM notes, call transcripts, support
  // tickets -- unioned into one knowledge_base model). This component has
  // no multi-source concept of its own (exactly one upstream_asset_key OR
  // source per instance), so "many sources, one KB" here means many
  // context_engineering_pipeline instances, each with its own source/
  // columns/chunk/classify config, all write_vector_store-ing into the
  // same provider+connection_string+collection_name -- upsert semantics
  // already merge them, no union step needed. Discovered by scanning this
  // project's OTHER instances of this same component for their
  // write_vector_store step, not tracked as separate state anywhere.
  const knownKnowledgeBases = useMemo(() => {
    if (!currentProject) return [];
    const seen = new Map<string, { key: string; label: string; provider: string; connection: string; connectionString: string; collectionName: string; sourceCount: number }>();
    for (const c of currentProject.components) {
      if (component && c.id === component.id) continue;
      if (extractComponentId(c.component_type) !== 'context_engineering_pipeline') continue;
      const steps: any[] = c.attributes?.steps || [];
      const write = steps.find((s) => s.op === 'write_vector_store');
      if (!write) continue;
      const provider = write.provider || 'chromadb';
      const through = c.attributes?.vector_store_resource_key || '';
      const connStr = through ? '' : write.connection_string || VECTOR_STORE_PROVIDERS[provider]?.connectionPlaceholder || '';
      const collName = write.collection_name || '';
      if (!collName) continue;
      const key = `${provider}::${through}::${connStr}::${collName}`;
      const existing = seen.get(key);
      if (existing) {
        existing.sourceCount += 1;
      } else {
        seen.set(key, { key, label: collName, provider, connection: through, connectionString: connStr, collectionName: collName, sourceCount: 1 });
      }
    }
    return Array.from(seen.values());
  }, [currentProject, component]);

  const matchedExistingKB = knownKnowledgeBases.find(
    (kb) => kb.provider === storeProvider && kb.connection === connection && (!!connection || kb.connectionString === (connectionString || VECTOR_STORE_PROVIDERS[storeProvider]?.connectionPlaceholder)) && kb.collectionName === collectionName,
  );
  const [kbChoice, setKbChoice] = useState<'new' | string>(matchedExistingKB?.key || 'new');
  const joiningExistingKB = kbChoice !== 'new';

  const joinKnowledgeBase = (kb: (typeof knownKnowledgeBases)[number]) => {
    setKbChoice(kb.key);
    setKeepIn(kb.connection || 'other');
    setStoreProvider(kb.provider);
    setConnectionString(kb.connectionString);
    setCollectionName(kb.collectionName);
  };
  const startNewKnowledgeBase = () => {
    setKbChoice('new');
    setCollectionName('');
  };

  const [saving, setSaving] = useState(false);

  const addLabel = () => {
    const l = newLabel.trim();
    if (l && !candidateLabels.includes(l)) setCandidateLabels((prev) => [...prev, l]);
    setNewLabel('');
  };
  const removeLabel = (l: string) => setCandidateLabels((prev) => prev.filter((x) => x !== l));

  const pushdown = sourceMode === 'warehouse' && runMode === 'sql';

  // Only Chroma deletes what is out of date.
  const expires = !pushdown && storeProvider === 'chromadb';

  const nameTaken = !isEditing && !saving && taken.has(assetName.trim());
  // Said next to the button, as some of it is under More options.
  const missing = (sourceMode === 'asset' ? !upstreamAssetKey : !(warehouseAuthMode === 'resource' ? resourceKey : databaseUrlEnvVar.trim())) ? 'Pick where the text comes from.'
    : sourceMode === 'warehouse' && !sourceSql.trim() ? 'Write the query that reads the text.'
      : !assetName.trim() ? 'Give it a name.'
        : nameTaken ? 'Another step has this name.'
          : !textColumn.trim() || !idColumn.trim() ? 'Pick the text column and the ID column.'
            : pushdown && !(sqlDialect && outputTable.trim()) ? 'Say which table it is saved in.'
              : classifyEnabled && !candidateLabels.length ? 'Add a category, or don’t sort passages. It is under More options.' : null;
  const canSave = !missing;

  const handleSave = async () => {
    if (!currentProject || !canSave || saving) return;
    setSaving(true);
    try {
      const componentId = extractComponentId(componentType) || 'context_engineering_pipeline';

      const steps: any[] = [
        { id: 'chunks', ...(pushdown ? seedChunk : splitSettings(seedChunk, cleaning.kind, idColumn.trim())), op: 'chunk', chunk_size: chunkSize, chunk_overlap: chunkOverlap, preserve_sentences: preserveSentences },
      ];
      steps.push(...cleaningSteps(pushdown ? { ...cleaning, personal: false } : cleaning, seedSteps));
      if (classifyEnabled) {
        const classifyStep: any = { id: 'classified', ...without(seedClassify || {}, ['mode', 'model', 'api_key_env_var']), op: 'classify', candidate_labels: candidateLabels };
        if (!pushdown) {
          classifyStep.mode = classifyMode;
          if (classifyMode === 'llm') {
            if (classifyModel.trim()) classifyStep.model = classifyModel.trim();
            if (classifyApiKeyEnvVar.trim()) classifyStep.api_key_env_var = classifyApiKeyEnvVar.trim();
          }
        }
        steps.push(classifyStep);
      }
      if (expires) steps.push(...expirySteps(cleaning, seedSteps));
      const embedStep: any = { id: 'embedded', ...without(seedEmbed, ['provider', 'model', 'api_key_env_var']), op: 'embed' };
      if (!pushdown) {
        embedStep.provider = embedProvider;
        if (EMBED_PROVIDERS[embedProvider]?.needsApiKey && embedApiKeyEnvVar.trim()) embedStep.api_key_env_var = embedApiKeyEnvVar.trim();
      }
      if (embedModel.trim()) embedStep.model = embedModel.trim();
      steps.push(embedStep);

      if (!pushdown) {
        const writeStep: any = { id: 'indexed', ...without(seedWrite, ['connection_string', 'api_key_env_var', 'purge_expired']), op: 'write_vector_store', provider: storeProvider };
        if (expires && cleaning.days) writeStep.purge_expired = true;
        if (connectionString.trim()) writeStep.connection_string = connectionString.trim();
        writeStep.collection_name = collectionName.trim() || nameInStore(storeProvider, collectionFor(assetName));
        if (keepIn === 'other' && VECTOR_STORE_PROVIDERS[storeProvider]?.needsApiKey && storeApiKeyEnvVar.trim()) writeStep.api_key_env_var = storeApiKeyEnvVar.trim();
        steps.push(writeStep);
      }

      const config: Record<string, any> = {
        name: assetName.trim(),
        asset_name: assetName.trim(),
        id_column: idColumn.trim(),
        text_column: textColumn.trim(),
        ...(isEditing ? {} : { group_name: KNOWLEDGE_GROUP }),
        ...(connection && !pushdown ? { vector_store_resource_key: connection } : {}),
        steps,
      };
      if (sourceMode === 'asset') {
        config.upstream_asset_key = upstreamAssetKey;
      } else {
        config.source = {
          kind: 'warehouse_query',
          sql: sourceSql.trim(),
          ...(warehouseAuthMode === 'resource' ? { resource_key: resourceKey } : { database_url_env_var: databaseUrlEnvVar.trim() }),
        };
        if (pushdown) {
          config.execution_mode = 'sql';
          config.sql_dialect = sqlDialect;
          config.output_table = outputTable.trim();
        }
      }
      const metaCols = metadataColumns.split(',').map((s) => s.trim()).filter(Boolean);
      if (metaCols.length > 0) config.metadata_columns = metaCols;
      if (sensitivity) config.context_policy = { ...(seedAttrs.context_policy || {}), sensitivity };
      // In a warehouse it needs to be told where the ratings are.
      if (receiptsOn && (!pushdown || receiptsDataset.trim())) {
        config.receipts = {
          ...seedReceipts,
          ...(pushdown ? { dataset: receiptsDataset.trim() } : { resource_key: receiptsResourceKey.trim() || await receiptStore(currentProject.id, currentProject.components) }),
          window_days: receiptsWindowDays,
          quarantine: seedReceipts.quarantine || LEARN.quarantine,
        };
      }

      await saveGuided(currentProject.id, componentId, keepOtherSettings(seedAttrs, config, [
        'upstream_asset_key', 'source', 'execution_mode', 'sql_dialect', 'output_table', 'metadata_columns', 'context_policy', 'receipts',
        'vector_store_resource_key',
      ]), {
        install: !isEditing,
        said: isEditing ? `Updated "${assetName.trim()}".` : pushdown ? `Added "${assetName.trim()}". It runs in the warehouse.` : `Added "${assetName.trim()}". Run it to build the knowledge base.`,
        close: () => (andGraph && onBuildGraph ? onBuildGraph(assetName.trim()) : onDone()),
        // Agents that look things up in it have to look where it is kept now.
        then: !isEditing ? undefined : () => refreshTool(currentProject.id, useProjectStore.getState().currentProject?.components ?? [], assetName.trim())
          .catch((e) => notify.problem(String(e?.message ?? e), { title: "Saved, but agents can't look things up in it yet" })),
      });
    } catch (e: any) {
      notify.error(`Failed to save: ${e?.message ?? e}`);
    } finally {
      setSaving(false);
    }
  };

  // Pages and files always have the same columns, so there is nothing to choose there.
  const documents = sourceMode === 'asset' && knownColumns((currentProject?.graph.nodes.find((n) => ((n.data as any)?.asset_key || n.id) === upstreamAssetKey)?.data as any)?.component_type).length > 0;
  const columns = (
    <div className="grid grid-cols-2 gap-3">
      <div>
        <label className="block text-xs font-medium text-gray-700 mb-1">ID column</label>
        {sourceMode === 'asset' && availableColumns.length > 0 ? (
          <select
            value={availableColumns.includes(idColumn) ? idColumn : ''}
            onChange={(e) => setIdColumn(e.target.value)}
            className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white font-mono"
          >
            {!availableColumns.includes(idColumn) && <option value="" disabled>{idColumn || 'pick a column'}</option>}
            {availableColumns.map((c) => (<option key={c} value={c}>{c}</option>))}
          </select>
        ) : (
          <input
            type="text"
            value={idColumn}
            onChange={(e) => setIdColumn(e.target.value)}
            placeholder="ticket_id"
            className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
          />
        )}
        <p className="text-[10px] text-gray-400 mt-0.5">So an answer can point back to the row it came from.</p>
      </div>
      <div>
        <label className="block text-xs font-medium text-gray-700 mb-1">Text column</label>
        {sourceMode === 'asset' && availableColumns.length > 0 ? (
          <select
            value={availableColumns.includes(textColumn) ? textColumn : ''}
            onChange={(e) => setTextColumn(e.target.value)}
            className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white font-mono"
          >
            {!availableColumns.includes(textColumn) && <option value="" disabled>{textColumn || 'pick a column'}</option>}
            {availableColumns.map((c) => (<option key={c} value={c}>{c}</option>))}
          </select>
        ) : (
          <input
            type="text"
            value={textColumn}
            onChange={(e) => setTextColumn(e.target.value)}
            placeholder="body"
            className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
          />
        )}
      </div>
    </div>
  );
  const picking = sourceMode === 'asset' && !upstreamAssetKey;
  const chosen = [cleaning.repeats && 'Repeats are left out', !pushdown && cleaning.personal && 'Personal data is hidden', expires && cleaning.days && `Forgets what is gone after ${cleaning.days} days`, classifyEnabled && 'Sorted into categories', !pushdown && embedProvider !== 'sentence_transformers' && `Made searchable with ${EMBED_PROVIDERS[embedProvider]?.label || embedProvider}`,
    pushdown ? 'Everything runs inside your warehouse' : !joiningExistingKB && `Kept in ${connection || (keepIn ? VECTOR_STORE_PROVIDERS[storeProvider]?.label : 'this project')}`].filter(Boolean).join('. ');

  return (
    <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
      <CloseOnEsc onClose={onClose} />
      <div className="bg-white rounded-lg shadow-xl w-full max-w-6xl h-[90vh] flex flex-col">
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200">
          <div className="flex items-center gap-2">
            <Layers className="w-5 h-5 text-primary" />
            <h2 className="text-lg font-semibold">{isEditing ? 'Edit knowledge base' : 'Build a knowledge base'}</h2>
          </div>
          <button onClick={onClose} aria-label="Close">
            <X className="w-5 h-5 text-gray-400 hover:text-gray-600" />
          </button>
        </div>

        <div className="flex-1 overflow-hidden grid grid-cols-1 sm:grid-cols-[1fr_420px]">
          {sourceMode === 'asset' && !upstreamAssetKey ? (
            <DocumentSourcePicker onPick={pickSource} />
          ) : sourceMode === 'asset' ? (
            <TextSamplePreviewPanel upstreamAssetKey={upstreamAssetKey} column={textColumn} onColumnsChange={handleColumnsResolved} />
          ) : (
            <div className="overflow-y-auto px-6 py-4 space-y-3 bg-gray-50">
              <p className="text-[11px] font-medium text-gray-500">There is no preview of a query, so check that the column names are the ones it returns.</p>

              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">Connect via</label>
                <div className="flex gap-2 mb-1">
                  <button
                    onClick={() => switchWarehouseAuthMode('resource')}
                    className={`flex-1 px-2.5 py-1.5 text-xs rounded-md border ${warehouseAuthMode === 'resource' ? 'bg-primary text-primary-foreground border-primary' : 'border-gray-300 text-gray-600 hover:bg-gray-50'}`}
                  >
                    A saved connection
                  </button>
                  <button
                    onClick={() => switchWarehouseAuthMode('connection_string')}
                    className={`flex-1 px-2.5 py-1.5 text-xs rounded-md border ${warehouseAuthMode === 'connection_string' ? 'bg-primary text-primary-foreground border-primary' : 'border-gray-300 text-gray-600 hover:bg-gray-50'}`}
                  >
                    A connection string
                  </button>
                </div>
                <p className="text-[10px] text-gray-400 mb-1.5">
                  {warehouseAuthMode === 'resource'
                    ? 'Best for most: other steps can use it too, and the work can be done inside the warehouse.'
                    : 'For using it once. The text is always read out of the database first.'}
                </p>
              </div>

              {warehouseAuthMode === 'resource' ? (
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Connection</label>
                  {resourcesLoading ? (
                    <div className="flex items-center gap-2 text-xs text-gray-400"><Loader2 className="w-3.5 h-3.5 animate-spin" /> Loading your connections…</div>
                  ) : resources.length === 0 ? (
                    <p className="text-xs text-amber-600">This project has no connections yet. Add one under Connections, or use a connection string.</p>
                  ) : (
                    <select
                      value={resourceKey}
                      onChange={(e) => setResourceKey(e.target.value)}
                      className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white font-mono"
                    >
                      <option value="" disabled>Pick a connection</option>
                      {resources.map((r) => (<option key={r.name} value={r.name}>{r.name}</option>))}
                    </select>
                  )}
                </div>
              ) : (
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Connection string</label>
                  <KeyNameField label="Connection string" usual="DATABASE_URL" value={databaseUrlEnvVar} onChange={setDatabaseUrlEnvVar}>
                    <input
                      type="text"
                      value={databaseUrlEnvVar}
                      onChange={(e) => setDatabaseUrlEnvVar(e.target.value)}
                      placeholder="DATABASE_URL"
                      className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                    />
                  </KeyNameField>
                  <p className="text-[10px] text-gray-400 mt-0.5">The connection string itself looks like <span className="font-mono">postgresql://user:pass@host/db</span>.</p>
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">SQL query</label>
                <textarea
                  value={sourceSql}
                  onChange={(e) => setSourceSql(e.target.value)}
                  rows={8}
                  placeholder={`SELECT ticket_id, body, customer_id\nFROM support_tickets\nWHERE created_at > CURRENT_DATE - 7`}
                  className="w-full px-2.5 py-1.5 text-xs border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                />
                <p className="text-[10px] text-gray-400 mt-0.5">Must return the ID/text/metadata columns you reference below.</p>
              </div>
            </div>
          )}

          <div className="space-y-5 overflow-y-auto px-6 py-4">
            <p className="text-sm text-gray-600">Your text is split into short passages that can be searched by meaning, so AI can answer from it and say where each answer came from.</p>

            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Where does the text come from?</label>
              <div className="flex gap-2">
                <button
                  onClick={() => setSourceMode('asset')}
                  disabled={isEditing}
                  className={`flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs rounded-md border disabled:opacity-50 disabled:cursor-not-allowed ${sourceMode === 'asset' ? 'bg-primary text-primary-foreground border-primary' : 'border-gray-300 text-gray-600 hover:bg-gray-50'}`}
                >
                  <FileText className="w-3.5 h-3.5" /> Documents or a table
                </button>
                <button
                  onClick={() => setSourceMode('warehouse')}
                  disabled={isEditing}
                  className={`flex-1 inline-flex items-center justify-center gap-1.5 px-2.5 py-1.5 text-xs rounded-md border disabled:opacity-50 disabled:cursor-not-allowed ${sourceMode === 'warehouse' ? 'bg-primary text-primary-foreground border-primary' : 'border-gray-300 text-gray-600 hover:bg-gray-50'}`}
                >
                  <Database className="w-3.5 h-3.5" /> A warehouse query
                </button>
              </div>
              {isEditing && <p className="text-[10px] text-gray-400 mt-0.5">Source can't be changed after creation.</p>}
              {!isEditing && sourceMode === 'asset' && upstreamAssetKey && (
                <p className="text-[10px] text-gray-500 mt-0.5">
                  Reading from <span className="font-mono text-gray-700">{upstreamAssetKey}</span>.{' '}
                  <button onClick={() => setUpstreamAssetKey(undefined)} className="text-blue-600 hover:underline">Change</button>
                </p>
              )}
            </div>

            {picking ? <p className="text-xs text-gray-500">Pick your text first. The rest is filled in for you, and you can change it.</p> : <>
            {sourceMode === 'warehouse' && resourceKey && (
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">How should this run?</label>
                <div className="flex gap-2">
                  <button
                    onClick={() => setRunMode('python')}
                    className={`flex-1 px-2.5 py-1.5 text-xs rounded-md border ${runMode === 'python' ? 'bg-primary text-primary-foreground border-primary' : 'border-gray-300 text-gray-600 hover:bg-gray-50'}`}
                  >
                    Read the text out first
                  </button>
                  <button
                    onClick={() => dialectGuess && setRunMode('sql')}
                    disabled={!dialectGuess}
                    className={`flex-1 px-2.5 py-1.5 text-xs rounded-md border disabled:opacity-40 disabled:cursor-not-allowed ${runMode === 'sql' ? 'bg-primary text-primary-foreground border-primary' : 'border-gray-300 text-gray-600 hover:bg-gray-50'}`}
                  >
                    Inside the warehouse
                  </button>
                </div>
                <p className="text-[10px] text-gray-400 mt-0.5">
                  {dialectGuess
                    ? 'Inside the warehouse, your text never leaves the database.'
                    : 'Only Snowflake, BigQuery and Databricks can do it inside the warehouse.'}
                </p>
                {pushdown && (
                  <div className="grid grid-cols-2 gap-3 mt-2">
                    <div>
                      <label className="block text-xs font-medium text-gray-700 mb-1">Which warehouse</label>
                      <select
                        value={sqlDialect}
                        onChange={(e) => setSqlDialect(e.target.value)}
                        className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
                      >
                        {Object.entries(SQL_DIALECTS).map(([id, label]) => (<option key={id} value={id}>{label}</option>))}
                      </select>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-gray-700 mb-1">Table it is saved in</label>
                      <input
                        type="text"
                        value={outputTable}
                        onChange={(e) => setOutputTable(e.target.value)}
                        placeholder="analytics.support_kb"
                        className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                      />
                    </div>
                  </div>
                )}
              </div>
            )}

            <div>
              <label className="block text-xs font-medium text-gray-700 mb-1">Name</label>
              <input
                type="text"
                value={assetName}
                onChange={(e) => handleAssetNameChange(e.target.value)}
                disabled={isEditing}
                className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono disabled:bg-gray-50 disabled:text-gray-400"
              />
              {isEditing && <p className="text-[10px] text-gray-400 mt-0.5">Can't be renamed after creation.</p>}
              {nameTaken && <p className="text-[11px] text-red-600 mt-0.5">Another step has this name.</p>}
            </div>

            {!documents && columns}

            {!pushdown && knownKnowledgeBases.length > 0 && !isEditing && (
              <div className="space-y-1.5">
                <p className="text-[11px] text-gray-500">
                  Add this text to a knowledge base you already have, or start a new one. Adding never replaces what's in it.
                </p>
                <div className="space-y-1">
                  {knownKnowledgeBases.map((kb) => (
                    <button
                      key={kb.key}
                      onClick={() => joinKnowledgeBase(kb)}
                      className={`w-full flex items-center justify-between px-2.5 py-2 text-left border rounded-md text-xs ${kbChoice === kb.key ? 'border-primary bg-blue-50/60' : 'border-gray-200 hover:border-blue-300 hover:bg-blue-50/40'}`}
                    >
                      <div>
                        <div className="font-medium text-gray-900">Add to "{kb.label}"</div>
                        <div className="text-gray-400 font-mono">{VECTOR_STORE_PROVIDERS[kb.provider]?.label || kb.provider}, {kb.sourceCount} source{kb.sourceCount === 1 ? '' : 's'} already in it</div>
                      </div>
                    </button>
                  ))}
                  <button
                    onClick={startNewKnowledgeBase}
                    className={`w-full flex items-center px-2.5 py-2 text-left border rounded-md text-xs ${kbChoice === 'new' ? 'border-primary bg-blue-50/60' : 'border-gray-200 hover:border-blue-300 hover:bg-blue-50/40'}`}
                  >
                    <div className="font-medium text-gray-900">Start a new knowledge base</div>
                  </button>
                </div>
              </div>
            )}

            {!isEditing && !pushdown && onBuildGraph && (
              <label className="flex items-start gap-2 text-xs text-gray-700">
                <input type="checkbox" checked={andGraph} onChange={(e) => setAndGraph(e.target.checked)} className="mt-0.5" />
                <span>Then build a knowledge graph from it too<span className="block text-[11px] text-gray-500">Finds the people, things and links in the same passages. You choose the AI model next.</span></span>
              </label>
            )}

            <details open={isEditing} className="border-t border-gray-100 pt-3 group">
              <summary className="cursor-pointer select-none text-xs font-medium text-gray-700 hover:text-gray-900">
                More options
                {chosen && <span className="block text-[11px] font-normal text-gray-500 mt-0.5">{chosen}.</span>}
              </summary>
              <div className="space-y-4 pt-4">
            <section aria-label="Tidy up the text" className="space-y-2.5">
              <h3 className="text-xs font-semibold text-gray-700">Tidy up the text</h3>
              {!pushdown && (
                <label className="block text-xs font-medium text-gray-700">What kind of text is it?
                  <select value={cleaning.kind} onChange={(e) => splitAs(e.target.value as TextKind)} className="mt-1 w-full px-2.5 py-1.5 text-sm font-normal border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white">
                    {(Object.keys(SPLITS) as TextKind[]).map((k) => <option key={k} value={k}>{SPLITS[k].label}</option>)}
                  </select>
                  <span className="block mt-0.5 text-[11px] font-normal text-gray-500">Split {SPLITS[cleaning.kind].help.charAt(0).toLowerCase() + SPLITS[cleaning.kind].help.slice(1)}</span>
                </label>
              )}
              <Switch on={cleaning.repeats} onChange={(repeats) => clean({ repeats })} label="Leave out repeats" help="Menus, footers and copied paragraphs are kept once, so answers don't come from the same text twice." />
              {!pushdown && <Switch on={cleaning.personal} onChange={(personal) => clean({ personal })} label="Hide personal data" help="Email addresses, phone, card and US social security numbers become [EMAIL], [PHONE] and so on. Names and street addresses are not found, and other columns you keep stay as they are." />}
              {expires && (
                <Switch on={!!cleaning.days} onChange={(on) => clean({ days: on ? DEFAULT_DAYS : null })} label="Forget documents that are gone" help="When a document no longer turns up in its source, its passages are deleted.">
                  {cleaning.days !== null && (
                    <label className="mt-1.5 flex items-center gap-1.5 text-xs text-gray-700">After
                      <input type="number" min={1} value={cleaning.days} onChange={(e) => clean({ days: Math.max(1, Number(e.target.value) || 1) })} aria-label="Days" className="w-16 px-2 py-1 text-sm border border-gray-300 rounded-md" /> days, the next time it is built
                    </label>
                  )}
                </Switch>
              )}
            </section>

            <div className="space-y-3 border-t border-gray-100 pt-4">
              {documents && columns}
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">
                  Other columns to keep <span className="text-gray-400 font-normal">(optional)</span>
                </label>
                <input
                  type="text"
                  value={metadataColumns}
                  onChange={(e) => setMetadataColumns(e.target.value)}
                  placeholder="customer_id, created_at"
                  className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                />
                <p className="text-[10px] text-gray-400 mt-0.5">Separate with commas. Kept with the text, so a search can filter by them.</p>
              </div>
            </div>

            <div className="border-t border-gray-100 pt-4">
              <h3 className="text-xs font-semibold text-gray-700 uppercase tracking-wider mb-2">How the text is split</h3>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Passage length (characters)</label>
                  <input
                    type="number"
                    min={1}
                    value={chunkSize}
                    onChange={(e) => setChunkSize(Math.max(1, Number(e.target.value) || 1))}
                    className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-gray-700 mb-1">Shared with the next</label>
                  <input
                    type="number"
                    min={0}
                    value={chunkOverlap}
                    onChange={(e) => setChunkOverlap(Math.max(0, Number(e.target.value) || 0))}
                    className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                  />
                </div>
              </div>
              {!pushdown && cleaning.kind === 'text' && (
                <label className="flex items-center gap-2 text-xs text-gray-700 mt-2">
                  <input type="checkbox" checked={preserveSentences} onChange={(e) => setPreserveSentences(e.target.checked)} />
                  Don't cut sentences in half
                </label>
              )}
            </div>

            <div className="border-t border-gray-100 pt-4">
              <label className="flex items-center gap-2 mb-2">
                <input type="checkbox" checked={classifyEnabled} onChange={(e) => setClassifyEnabled(e.target.checked)} />
                <h3 className="text-xs font-semibold text-gray-700 uppercase tracking-wider">Sort passages into categories</h3>
              </label>
              {classifyEnabled && (
                <div className="space-y-2.5 pl-6">
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">Categories</label>
                    <div className="flex flex-wrap gap-1.5 mb-1.5">
                      {candidateLabels.map((l) => (
                        <span key={l} className="inline-flex items-center gap-1 px-1.5 py-1 text-xs bg-violet-50 text-violet-700 border border-violet-100 rounded-md font-mono">
                          {l}
                          <button onClick={() => removeLabel(l)} className="text-violet-400 hover:text-violet-700 flex-shrink-0">
                            <X className="w-3 h-3" />
                          </button>
                        </span>
                      ))}
                      {candidateLabels.length === 0 && <span className="text-xs text-gray-400 italic py-1">No categories yet.</span>}
                    </div>
                    <div className="flex gap-1.5">
                      <input
                        type="text"
                        value={newLabel}
                        onChange={(e) => setNewLabel(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addLabel(); } }}
                        placeholder="add a category"
                        className="flex-1 px-2.5 py-1.5 text-xs border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                      />
                      <button onClick={addLabel} disabled={!newLabel.trim()} className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-gray-600 border border-gray-300 rounded-md hover:bg-gray-50 disabled:opacity-50">
                        <Plus className="w-3.5 h-3.5" /> Add
                      </button>
                    </div>
                    {pushdown && <p className="text-[10px] text-gray-400 mt-1">The warehouse does this itself, so there is no model or key to choose.</p>}
                  </div>
                  {!pushdown && (
                    <>
                      <div className="flex gap-2">
                        <button
                          onClick={() => setClassifyMode('zero_shot')}
                          className={`flex-1 px-2.5 py-1.5 text-xs rounded-md border ${classifyMode === 'zero_shot' ? 'bg-primary text-primary-foreground border-primary' : 'border-gray-300 text-gray-600 hover:bg-gray-50'}`}
                        >
                          Zero-shot (local, free)
                        </button>
                        <button
                          onClick={() => setClassifyMode('llm')}
                          className={`flex-1 px-2.5 py-1.5 text-xs rounded-md border ${classifyMode === 'llm' ? 'bg-primary text-primary-foreground border-primary' : 'border-gray-300 text-gray-600 hover:bg-gray-50'}`}
                        >
                          LLM judgment
                        </button>
                      </div>
                      {classifyMode === 'llm' && (
                        <div className="grid grid-cols-2 gap-3">
                          <div>
                            <label className="block text-xs font-medium text-gray-700 mb-1">Model</label>
                            <input
                              type="text"
                              value={classifyModel}
                              onChange={(e) => setClassifyModel(e.target.value)}
                              placeholder="gpt-5.4-mini"
                              className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                            />
                          </div>
                          <div>
                            <label className="block text-xs font-medium text-gray-700 mb-1">API key</label>
                            <KeyNameField label="API key for sorting" usual={modelKeyName(classifyModel)} value={classifyApiKeyEnvVar} onChange={setClassifyApiKeyEnvVar}>
                              <input
                                type="text"
                                value={classifyApiKeyEnvVar}
                                onChange={(e) => setClassifyApiKeyEnvVar(e.target.value)}
                                className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                              />
                            </KeyNameField>
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>

            <div className="border-t border-gray-100 pt-4">
              <h3 className="text-xs font-semibold text-gray-700 uppercase tracking-wider mb-2">What makes it searchable</h3>
              <div className="space-y-2.5">
                {!pushdown && (
                  <select
                    value={embedProvider}
                    onChange={(e) => { setEmbedProvider(e.target.value); setEmbedModel(''); }}
                    className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
                  >
                    {Object.entries(EMBED_PROVIDERS).map(([id, p]) => (<option key={id} value={id}>{p.label}</option>))}
                  </select>
                )}
                {pushdown && <p className="text-[10px] text-gray-400">The warehouse does this itself.</p>}
                <div className={`grid ${!pushdown && EMBED_PROVIDERS[embedProvider]?.needsApiKey ? 'grid-cols-2' : 'grid-cols-1'} gap-3`}>
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">Model {pushdown && <span className="text-gray-400 font-normal">(optional)</span>}</label>
                    <input
                      type="text"
                      value={embedModel}
                      onChange={(e) => setEmbedModel(e.target.value)}
                      placeholder={!pushdown ? EMBED_PROVIDERS[embedProvider]?.modelDefault : undefined}
                      className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                    />
                  </div>
                  {!pushdown && EMBED_PROVIDERS[embedProvider]?.needsApiKey && (
                    <div>
                      <label className="block text-xs font-medium text-gray-700 mb-1">API key</label>
                      <KeyNameField label="API key for making it searchable" usual={EMBED_PROVIDERS[embedProvider].apiKeyDefault!} value={embedApiKeyEnvVar} onChange={setEmbedApiKeyEnvVar} optional>
                        <input
                          type="text"
                          value={embedApiKeyEnvVar}
                          onChange={(e) => setEmbedApiKeyEnvVar(e.target.value)}
                          placeholder={EMBED_PROVIDERS[embedProvider]?.apiKeyDefault}
                          className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                        />
                      </KeyNameField>
                    </div>
                  )}
                </div>
              </div>
            </div>

            {!pushdown && (
              <div className="border-t border-gray-100 pt-4">
                <h3 className="text-xs font-semibold text-gray-700 uppercase tracking-wider mb-2">Where it's kept</h3>

                {joiningExistingKB && !isEditing ? (
                  <p className="text-xs text-gray-500">
                    Joining <span className="font-mono text-gray-700">{collectionName}</span> in {connection || connectionString}, with the text already there.
                  </p>
                ) : (
                  <div className="space-y-2.5">
                    <StoreField label="Keep it in" value={keepIn} onChange={setKeepIn} choices={vectorStores} kinds={VECTOR_STORES}
                local="A folder in this project (free)" other="Another database, filled in here" disabled={isEditing && !!matchedExistingKB}
                help={keepIn === '' ? 'Fine to start with. To share it or deploy it, connect a vector database.' : undefined} />
                    {keepIn === 'other' && (
                    <select
                      value={storeProvider}
                      onChange={(e) => { setStoreProvider(e.target.value); setConnectionString(''); }}
                      className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 bg-white"
                    >
                      {Object.entries(VECTOR_STORE_PROVIDERS).map(([id, p]) => (<option key={id} value={id}>{p.label}</option>))}
                    </select>
                    )}
                    <div className={`grid ${keepIn === 'other' && storeProvider !== 'pinecone' ? 'grid-cols-2' : 'grid-cols-1'} gap-3`}>
                      {keepIn === 'other' && storeProvider !== 'pinecone' && (
                      <div>
                        <label className="block text-xs font-medium text-gray-700 mb-1">{VECTOR_STORE_PROVIDERS[storeProvider]?.connectionLabel}</label>
                        <input
                          type="text"
                          value={connectionString}
                          onChange={(e) => setConnectionString(e.target.value)}
                          placeholder={VECTOR_STORE_PROVIDERS[storeProvider]?.connectionPlaceholder}
                          className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                        />
                      </div>
                      )}
                      <div>
                        <label className="block text-xs font-medium text-gray-700 mb-1">Its name there</label>
                        <input
                          type="text"
                          value={collectionName}
                          onChange={(e) => setCollectionName(e.target.value)}
                          placeholder={nameInStore(storeProvider, collectionFor(assetName || 'context'))}
                          className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                        />
                      </div>
                    </div>
                    {keepIn === 'other' && VECTOR_STORE_PROVIDERS[storeProvider]?.needsApiKey && (
                      <div>
                        <label className="block text-xs font-medium text-gray-700 mb-1">API key</label>
                        <KeyNameField label="API key for where it is kept" usual={VECTOR_STORE_PROVIDERS[storeProvider].apiKeyDefault!} value={storeApiKeyEnvVar} onChange={setStoreApiKeyEnvVar} optional>
                          <input
                            type="text"
                            value={storeApiKeyEnvVar}
                            onChange={(e) => setStoreApiKeyEnvVar(e.target.value)}
                            placeholder={VECTOR_STORE_PROVIDERS[storeProvider]?.apiKeyDefault}
                            className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                          />
                        </KeyNameField>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
            <div className="border-t border-gray-100 pt-4 space-y-3">
              <h3 className="text-xs font-semibold text-gray-700 uppercase tracking-wider">Access and feedback</h3>
              <div>
                <label className="block text-xs font-medium text-gray-700 mb-1">Sensitivity</label>
                <select
                  value={sensitivity}
                  onChange={(e) => setSensitivity(e.target.value)}
                  className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500"
                >
                  <option value="">Not declared</option>
                  <option value="public">public</option>
                  <option value="internal">internal</option>
                  <option value="confidential">confidential</option>
                  <option value="restricted">restricted</option>
                </select>
                <p className="text-[10px] text-gray-400 mt-0.5">Recorded on the asset so a retrieval gateway can enforce it.</p>
              </div>
              <label className="flex items-start gap-2 text-xs text-gray-700">
                <input type="checkbox" checked={receiptsOn} onChange={(e) => setReceiptsOn(e.target.checked)} className="mt-0.5" />
                <span>
                  Learn from ratings
                  <span className="block text-[10px] text-gray-400">{pushdown
                    ? 'Each time it is built it reads how people rated the answers it was used for, and searches leave out what keeps being rated badly. It does nothing until you say where those ratings are kept.'
                    : 'Each time it is built it reads how people rated the answers it was used for, and agents no longer get the passages that keep being rated badly. Nothing is deleted. This also adds a receipt store, which keeps the ratings, if the project has none.'}</span>
                </span>
              </label>
              {receiptsOn && (
                <div className="grid grid-cols-2 gap-3">
                  {(pushdown || seedReceipts.resource_key) && <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">{pushdown ? 'Where ratings are kept' : 'Receipt store'}</label>
                    <input
                      type="text"
                      value={pushdown ? receiptsDataset : receiptsResourceKey}
                      onChange={(e) => (pushdown ? setReceiptsDataset(e.target.value) : setReceiptsResourceKey(e.target.value))}
                      placeholder={pushdown ? 'my-project.context_receipts' : 'context_receipts'}
                      className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                    />
                  </div>}
                  <div>
                    <label className="block text-xs font-medium text-gray-700 mb-1">Days to look back</label>
                    <input
                      type="number"
                      min={1}
                      value={receiptsWindowDays}
                      onChange={(e) => setReceiptsWindowDays(Math.max(1, Number(e.target.value) || 1))}
                      className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                    />
                  </div>
                </div>
              )}
            </div>
              </div>
            </details>
            </>}

            {pushdown && (
              <div className="border-t border-gray-100 pt-4">
                <h3 className="text-xs font-semibold text-gray-700 uppercase tracking-wider mb-1">Ask it questions</h3>
                <p className="text-xs text-gray-500">It is saved in <span className="font-mono text-gray-700">{outputTable || 'your output table'}</span>. A step that answers questions can search that table directly.</p>
              </div>
            )}
          </div>
        </div>

        <div className="flex justify-end gap-2 px-6 py-4 border-t border-gray-200">
          {isEditing && onReviewKnowledgeBase && !pushdown && (
            <button
              onClick={() => onReviewKnowledgeBase(component!)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-emerald-700 border border-emerald-200 bg-emerald-50 rounded-md hover:bg-emerald-100 mr-auto"
            >
              <Layers className="w-3.5 h-3.5" /> Review chunks
            </button>
          )}
          {(saving || missing) && <span role="status" className="self-center text-xs text-gray-500 mr-auto">{saving ? ADDING_HINT : missing}</span>}
          <button onClick={onClose} className="px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-100 rounded-md">
            Cancel
          </button>
          <button
            onClick={handleSave}
            disabled={!canSave || saving}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded-md hover:bg-accent disabled:opacity-50"
          >
            {saving ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
            {saving ? 'Saving…' : isEditing ? 'Save changes' : 'Build knowledge base'}
          </button>
        </div>
      </div>
    </div>
  );
}
