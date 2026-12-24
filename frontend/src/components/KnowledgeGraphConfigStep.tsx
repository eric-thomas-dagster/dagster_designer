import { useMemo, useState } from 'react';
import { X, Loader2, Share2 } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { notify } from './Notifications';
import { ANSWER_PROVIDERS } from '@/lib/ragQuery';
import { connectionsIn, fits } from '@/lib/connectionChoices';
import { addStep, ADDING_HINT } from '@/lib/addStep';
import { buildKnowledgeGraphConfig, graphFile, GRAPH_CONNECTION_TYPES } from '@/lib/knowledgeGraph';
import { knownColumns } from '@/lib/documentSources';
import { DocumentSourcePicker } from './DocumentSourcePicker';
import { TextSamplePreviewPanel } from './TextSamplePreviewPanel';

const INPUT = 'w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-500';

/** Guided settings for knowledge_graph_builder: which text, which model reads it, and where the graph goes. The rest
 *  (chunk sizes, merging similar names, schemas) keeps its defaults and stays in the step's own settings. */
export function KnowledgeGraphConfigStep({ onDone, onClose }: { onDone: () => void; onClose: () => void }) {
  const { currentProject, loadProject } = useProjectStore();
  const databases = useMemo(
    () => connectionsIn(currentProject?.components || [], GRAPH_CONNECTION_TYPES).filter((c) => fits(c, GRAPH_CONNECTION_TYPES)), [currentProject]);

  const [source, setSource] = useState('');
  const [columns, setColumns] = useState<string[]>([]);
  const [idColumn, setIdColumn] = useState('');
  const [textColumn, setTextColumn] = useState('');
  const [typedName, setTypedName] = useState<string | null>(null);
  const [entityTypes, setEntityTypes] = useState('');
  const [provider, setProvider] = useState('openai');
  const [model, setModel] = useState(ANSWER_PROVIDERS.openai.model);
  const [apiKeyEnvVar, setApiKeyEnvVar] = useState(ANSWER_PROVIDERS.openai.apiKeyEnvVar);
  const [graphConnection, setGraphConnection] = useState('');
  const [saving, setSaving] = useState(false);

  const assetName = (typedName ?? (source ? `${source.split('/').pop()}_graph` : '')).trim();
  const canSave = !!(source && assetName && idColumn.trim() && textColumn.trim() && model.trim() && apiKeyEnvVar.trim());

  const pickSource = (key: string) => {
    const node = useProjectStore.getState().currentProject?.graph.nodes.find((n) => ((n.data as any)?.asset_key || n.id) === key);
    const known = knownColumns((node?.data as any)?.component_type);
    setSource(key); setColumns(known); setIdColumn(known[0] ?? ''); setTextColumn(known[1] ?? '');
  };
  const onColumns = (cols: string[]) => {
    setColumns(cols);
    setIdColumn((c) => c || cols.find((x) => /^id$|_id$/i.test(x)) || cols[0]);
    setTextColumn((c) => c || cols.find((x) => /text|body|content|description|notes?$/i.test(x)) || cols[cols.length - 1]);
  };
  const pickProvider = (p: string) => { setProvider(p); setModel(ANSWER_PROVIDERS[p].model); setApiKeyEnvVar(ANSWER_PROVIDERS[p].apiKeyEnvVar); };

  const save = async () => {
    if (!currentProject || !canSave || saving) return;
    setSaving(true);
    try {
      const body = await addStep(currentProject.id, 'knowledge_graph_builder', buildKnowledgeGraphConfig({
        assetName, upstreamAssetKey: source, idColumn: idColumn.trim(), textColumn: textColumn.trim(), provider,
        model: model.trim(), apiKeyEnvVar: apiKeyEnvVar.trim(), entityTypes, graphConnection,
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

        {!source ? <DocumentSourcePicker onPick={pickSource} /> : (
          <div className="flex-1 min-h-0 grid grid-cols-1 sm:grid-cols-2">
            <div className="overflow-y-auto px-6 py-4 space-y-4">
              <p className="text-sm text-gray-500">An AI model reads your text and records who and what it mentions, and how they’re connected.</p>
              <p className="text-xs text-gray-600">Reading from <span className="font-mono text-gray-900">{source}</span>. <button onClick={() => pickSource('')} className="text-primary hover:underline">Change</button></p>
              {source && (
                <div className="grid grid-cols-2 gap-3">
                  {column('Text column', textColumn, setTextColumn, 'What the model reads.')}
                  {column('ID column', idColumn, setIdColumn, 'Tells you which row a fact came from.')}
                </div>
              )}
              <label className="block text-xs font-medium text-gray-700">What to look for (optional)
                <input value={entityTypes} onChange={(e) => setEntityTypes(e.target.value)} placeholder="person, company, product" className={`${INPUT} mt-1`} />
                <span className="block text-[10px] font-normal text-gray-400 mt-0.5">Separate with commas. Leave empty to find anything.</span>
              </label>
              <div className="grid grid-cols-3 gap-3">
                <label className="block text-xs font-medium text-gray-700">AI provider
                  <select value={provider} onChange={(e) => pickProvider(e.target.value)} className={`${INPUT} mt-1`}>
                    {Object.entries(ANSWER_PROVIDERS).map(([id, p]) => <option key={id} value={id}>{p.label}</option>)}
                  </select>
                </label>
                <label className="block text-xs font-medium text-gray-700">Model
                  <input value={model} onChange={(e) => setModel(e.target.value)} className={`${INPUT} mt-1 font-mono`} />
                </label>
                <label className="block text-xs font-medium text-gray-700">API key variable
                  <input value={apiKeyEnvVar} onChange={(e) => setApiKeyEnvVar(e.target.value)} className={`${INPUT} mt-1 font-mono`} />
                </label>
              </div>
              <label className="block text-xs font-medium text-gray-700">Save the graph in
                <select value={graphConnection} onChange={(e) => setGraphConnection(e.target.value)} className={`${INPUT} mt-1`}>
                  <option value="">A file in this project</option>
                  {databases.map((c) => <option key={c.key} value={c.key}>{c.key}</option>)}
                </select>
                <span className="block text-[10px] font-normal text-gray-400 mt-0.5">
                  {graphConnection ? 'Uses this connection’s address and login.' : `${assetName ? graphFile(assetName) + '. ' : ''}For Neo4j, FalkorDB or Postgres, add it under Connections first.`}
                </span>
              </label>
              <label className="block text-xs font-medium text-gray-700">Name
                <input value={typedName ?? assetName} onChange={(e) => setTypedName(e.target.value)} className={`${INPUT} mt-1 font-mono`} />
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
