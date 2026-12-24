import { useEffect, useMemo, useState } from 'react';
import { X, Loader2, Share2 } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { notify } from './Notifications';
import { choicesIn, defaultChoice, GRAPH_STORES } from '@/lib/knowledgeStores';
import { addStep, ADDING_HINT } from '@/lib/addStep';
import { buildKnowledgeGraphConfig, graphFile, PASSAGE_COLUMN, passagesIn } from '@/lib/knowledgeGraph';
import { freeName, knownColumns, takenNames } from '@/lib/documentSources';
import { DocumentSourcePicker } from './DocumentSourcePicker';
import { firstModel, modelIsReady, ModelFields, StoreField, type ModelChoice } from './KnowledgeFields';
import { TextSamplePreviewPanel } from './TextSamplePreviewPanel';

const INPUT = 'w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-500';

/** Guided settings for knowledge_graph_builder: which text, which model reads it, and where the graph goes. The rest
 *  (chunk sizes, merging similar names, schemas) keeps its defaults and stays in the step's own settings. */
export function KnowledgeGraphConfigStep({ initialSource, onDone, onClose }: {
  /** A table or knowledge base to start from. */
  initialSource?: string;
  onDone: () => void;
  onClose: () => void;
}) {
  const { currentProject, loadProject } = useProjectStore();
  const databases = useMemo(() => choicesIn(currentProject?.components || [], GRAPH_STORES), [currentProject]);
  const knowledgeBases = useMemo(() => passagesIn(currentProject?.components || []), [currentProject]);

  const [source, setSource] = useState('');
  const [columns, setColumns] = useState<string[]>([]);
  const [idColumn, setIdColumn] = useState('');
  const [textColumn, setTextColumn] = useState('');
  const [typedName, setTypedName] = useState<string | null>(null);
  const [entityTypes, setEntityTypes] = useState('');
  const [model, setModel] = useState<ModelChoice>(() => firstModel(currentProject?.components || []));
  const [graphConnection, setGraphConnection] = useState(() => defaultChoice(databases)?.key ?? '');
  const [saving, setSaving] = useState(false);

  const knowledgeBase = knowledgeBases.find((k) => k.assetName === source);
  const taken = useMemo(() => (currentProject ? takenNames(currentProject) : new Set<string>()), [currentProject]);
  const assetName = (typedName ?? (source ? freeName(`${source.split('/').pop()!.replace(/_kb$/, '')}_graph`, taken) : '')).trim();
  const nameProblem = !saving && taken.has(assetName) ? 'Another step has this name.' : null;
  const canSave = !nameProblem && !!(source && assetName && idColumn.trim() && textColumn.trim() && modelIsReady(model));

  const pickSource = (key: string) => {
    const base = passagesIn(useProjectStore.getState().currentProject?.components || []).find((k) => k.assetName === key);
    if (base) { setSource(key); setColumns([]); setIdColumn(base.idColumn); setTextColumn(PASSAGE_COLUMN); return; }
    const node = useProjectStore.getState().currentProject?.graph.nodes.find((n) => ((n.data as any)?.asset_key || n.id) === key);
    const known = knownColumns((node?.data as any)?.component_type);
    setSource(key); setColumns(known); setIdColumn(known[0] ?? ''); setTextColumn(known[1] ?? '');
  };
  const onColumns = (cols: string[]) => {
    setColumns(cols);
    setIdColumn((c) => c || cols.find((x) => /^id$|_id$/i.test(x)) || cols[0]);
    setTextColumn((c) => c || cols.find((x) => /text|body|content|description|notes?$/i.test(x)) || cols[cols.length - 1]);
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (initialSource) pickSource(initialSource); }, []);

  const save = async () => {
    if (!currentProject || !canSave || saving) return;
    setSaving(true);
    try {
      const body = await addStep(currentProject.id, 'knowledge_graph_builder', buildKnowledgeGraphConfig({
        assetName, upstreamAssetKey: source, idColumn: idColumn.trim(), textColumn: textColumn.trim(), provider: model.provider,
        model: model.model.trim(), apiKeyEnvVar: model.apiKeyEnvVar.trim(), modelConnection: model.connection, entityTypes,
        graphStore: databases.find((d) => d.key === graphConnection), fromKnowledgeBase: !!knowledgeBase,
      }));
      if (!body.assets_regenerated) {
        notify.error(`It wasn't added, because Dagster couldn't load it:\n\n${body.regenerate_error || 'Unknown error'}`);
        return;
      }
      await loadProject(currentProject.id);
      notify.success(`Added "${assetName}". Run it to build the graph.`);
      if (body.dependency_warning) notify.problem(body.dependency_warning, { title: 'Added, but not ready to run' });
      onDone();
    } catch (e: any) {
      notify.error(`Couldn't add the knowledge graph: ${e?.message ?? e}`);
    } finally {
      setSaving(false);
    }
  };

  const column = (label: string, value: string, set: (v: string) => void, help: string) => (
    <label className="block text-xs font-medium text-gray-700">{label}
      {columns.length > 0
        ? <select value={value} onChange={(e) => set(e.target.value)} className={`${INPUT} mt-1`}>{columns.map((c) => <option key={c}>{c}</option>)}</select>
        : <input value={value} onChange={(e) => set(e.target.value)} className={`${INPUT} mt-1`} />}
      <span className="block text-[10px] font-normal text-gray-400 mt-0.5">{help}</span>
    </label>
  );

  return (
    <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
      <div role="dialog" aria-label="Build a knowledge graph" className="bg-white rounded-lg shadow-xl w-full max-w-5xl max-h-[90vh] flex flex-col">
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200">
          <div className="flex items-center gap-2">
            <Share2 className="w-5 h-5 text-primary" />
            <h2 className="text-base font-semibold text-gray-900">Build a knowledge graph</h2>
          </div>
          <button onClick={onClose} aria-label="Close" className="p-1 text-gray-400 hover:text-gray-600"><X className="w-5 h-5" /></button>
        </div>

        {!source ? <DocumentSourcePicker onPick={pickSource} knowledgeBases={knowledgeBases.map((k) => k.assetName)} /> : (
          <div className="flex-1 min-h-0 grid grid-cols-1 sm:grid-cols-2">
            <div className="overflow-y-auto px-6 py-4 space-y-4">
              <p className="text-sm text-gray-500">An AI model reads your text and records who and what it mentions, and how they’re connected.</p>
              <p className="text-xs text-gray-600">Reading from <span className="font-mono text-gray-900">{source}</span>. <button onClick={() => pickSource('')} className="text-primary hover:underline">Change</button></p>
              {knowledgeBase ? (
                <p className="text-xs text-gray-600 rounded-md bg-blue-50 border border-blue-100 px-3 py-2">It reads the passages your knowledge base already made. Nothing is fetched or split again.</p>
              ) : (
                <div className="grid grid-cols-2 gap-3">
                  {column('Text column', textColumn, setTextColumn, 'What the model reads.')}
                  {column('ID column', idColumn, setIdColumn, 'Tells you which row a fact came from.')}
                </div>
              )}
              <label className="block text-xs font-medium text-gray-700">What to look for (optional)
                <input value={entityTypes} onChange={(e) => setEntityTypes(e.target.value)} placeholder="person, company, product" className={`${INPUT} mt-1`} />
                <span className="block text-[10px] font-normal text-gray-400 mt-0.5">Separate with commas. Leave empty to find anything.</span>
              </label>
              <ModelFields value={model} onChange={setModel} />
              <StoreField label="Keep it in" value={graphConnection} onChange={setGraphConnection} choices={databases} kinds={GRAPH_STORES}
                local="A file in this project" help={graphConnection ? undefined : assetName && graphFile(assetName)} />
              <label className="block text-xs font-medium text-gray-700">Name
                <input value={typedName ?? assetName} onChange={(e) => setTypedName(e.target.value)} className={`${INPUT} mt-1 font-mono`} />
                {nameProblem && <span className="block text-[11px] font-normal text-red-600 mt-0.5">{nameProblem}</span>}
              </label>
            </div>
            <TextSamplePreviewPanel upstreamAssetKey={source || undefined} column={textColumn} onColumnsChange={onColumns} />
          </div>
        )}

        <div className="px-6 py-3 border-t border-gray-200 flex items-center justify-end gap-2">
          {saving && <span className="text-xs text-gray-500 mr-auto">{ADDING_HINT}</span>}
          <button onClick={onClose} className="px-3 py-1.5 text-sm text-gray-600 hover:text-gray-800">Cancel</button>
          {source && (
            <button onClick={save} disabled={!canSave || saving} className="px-3 py-1.5 text-sm rounded-md bg-primary text-white disabled:opacity-50 inline-flex items-center gap-1.5">
              {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}{saving ? 'Adding…' : 'Add'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
