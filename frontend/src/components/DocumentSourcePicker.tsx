import { useMemo, useState } from 'react';
import { ArrowLeft, BookOpen, FileSpreadsheet, FileText, FolderOpen, Github, Globe, HardDrive, Layers, Loader2, Table2, type LucideIcon } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { isDbtBackedType } from '@/lib/dbtUpstream';
import { addStep, ADDING_HINT } from '@/lib/addStep';
import { connectionsIn, fits } from '@/lib/connectionChoices';
import { buildSource, buildsFromText, DOCUMENT_SOURCES, initialValues, sourceProblem, takenNames, visibleFields, type DocumentSource } from '@/lib/documentSources';
import { notify } from './Notifications';

const INPUT = 'w-full mt-1 px-2.5 py-1.5 text-sm font-normal border border-gray-300 rounded-md bg-white focus:outline-none focus:ring-2 focus:ring-blue-500';
const ICONS: Record<string, LucideIcon> = {
  website: Globe, github: Github, folder: FolderOpen, notion: FileText, confluence: BookOpen, google_drive: HardDrive, csv: FileSpreadsheet,
};

/** "Where is your text?": a table the project already has, or a new source that's added on the spot. */
export function DocumentSourcePicker({ onPick, knowledgeBases }: {
  onPick: (assetKey: string) => void;
  /** Knowledge bases that can be read too, listed first. */
  knowledgeBases?: string[];
}) {
  const { currentProject, loadProject } = useProjectStore();
  const [adding, setAdding] = useState<DocumentSource | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);

  const tables = useMemo(() => (currentProject?.graph.nodes || [])
    .filter((n) => !isDbtBackedType((n.data as any)?.component_type) && String((n.data as any)?.io_output_type || '').toLowerCase().includes('dataframe'))
    // What these return is passages and numbers, not the text to start from.
    .filter((n) => !buildsFromText((n.data as any)?.component_type))
    .map((n) => ({ key: String((n.data as any)?.asset_key || n.id), description: String((n.data as any)?.description || '') })), [currentProject]);

  const problem = adding ? sourceProblem(adding, values) : null;

  const add = async () => {
    if (!currentProject || !adding || problem || saving) return;
    setSaving(true);
    try {
      const config = buildSource(adding, values, takenNames(currentProject));
      const saved = await addStep(currentProject.id, adding.componentId, config);
      if (!saved.assets_regenerated) {
        notify.error(`It wasn't added, because Dagster couldn't load it:\n\n${saved.regenerate_error || 'Unknown error'}`);
        return;
      }
      await loadProject(currentProject.id);
      if (saved.dependency_warning) notify.problem(saved.dependency_warning, { title: 'Added, but not ready to run' });
      onPick(config.asset_name);
    } catch (e: any) {
      notify.error(`Couldn't add it: ${e?.message ?? e}`);
    } finally {
      setSaving(false);
    }
  };

  if (adding) {
    return (
      <div className="overflow-y-auto px-6 py-4 bg-gray-50 space-y-3">
        <button onClick={() => setAdding(null)} disabled={saving} className="inline-flex items-center gap-1 text-xs text-gray-600 hover:text-gray-900 disabled:opacity-50">
          <ArrowLeft className="w-3.5 h-3.5" /> All sources
        </button>
        <h3 className="text-sm font-semibold text-gray-900">{adding.label}</h3>
        {visibleFields(adding, values).map((f) => {
          const connections = f.connection
            ? connectionsIn(currentProject?.components || [], f.connection).filter((c) => fits(c, f.connection!)) : [];
          if (f.connection && connections.length === 0) return null;
          const set = (value: string) => setValues((v) => ({ ...v, [f.key]: value }));
          const options = f.options ?? (f.connection
            ? [{ value: '', label: 'None, use a login here' }, ...connections.map((c) => ({ value: c.key, label: c.key }))] : undefined);
          return (
            <label key={f.key} className="block text-xs font-medium text-gray-700">
              {f.label}{f.optional && !f.connection && <span className="font-normal text-gray-400"> (optional)</span>}
              {options
                ? <select value={values[f.key] ?? ''} onChange={(e) => set(e.target.value)} disabled={saving} className={INPUT}>{options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}</select>
                : <input value={values[f.key] ?? ''} placeholder={f.placeholder} onChange={(e) => set(e.target.value)} disabled={saving} className={INPUT} />}
              {f.help && <span className="block text-[11px] font-normal text-gray-500 mt-0.5">{f.help}</span>}
            </label>
          );
        })}
        <div className="flex items-center justify-end gap-3 pt-1">
          <span className="text-xs text-gray-500 mr-auto">{saving ? ADDING_HINT : problem}</span>
          <button onClick={add} disabled={!!problem || saving} className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded-md bg-primary text-primary-foreground hover:bg-accent disabled:opacity-50 whitespace-nowrap">
            {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}{saving ? 'Adding…' : 'Use this source'}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="overflow-y-auto px-6 py-4 bg-gray-50 space-y-4">
      {!!knowledgeBases?.length && (
        <div className="space-y-1.5">
          <h3 className="text-sm font-semibold text-gray-900">Use a knowledge base you already have</h3>
          {knowledgeBases.map((k) => (
            <button key={k} onClick={() => onPick(k)} className="w-full flex items-start gap-2.5 px-3 py-2 text-left bg-white border border-gray-200 rounded-md hover:border-primary">
              <Layers className="w-4 h-4 mt-0.5 text-primary flex-shrink-0" />
              <span className="min-w-0"><span className="block text-sm font-medium text-gray-900 truncate">{k}</span><span className="block text-xs text-gray-500">Reads the same passages. Nothing is fetched again</span></span>
            </button>
          ))}
        </div>
      )}
      <h3 className="text-sm font-semibold text-gray-900">{knowledgeBases?.length ? 'Or start from new text' : 'Where is your text?'}</h3>
      <div className="grid grid-cols-2 gap-2">
        {DOCUMENT_SOURCES.map((s) => {
          const Icon = ICONS[s.id] ?? FileText;
          return (
            <button key={s.id} onClick={() => { setValues(initialValues(s)); setAdding(s); }}
              className="flex items-start gap-2.5 p-3 text-left bg-white border border-gray-200 rounded-md hover:border-primary">
              <Icon className="w-4 h-4 mt-0.5 text-primary flex-shrink-0" />
              <span><span className="block text-sm font-medium text-gray-900">{s.label}</span><span className="block text-xs text-gray-500">{s.hint}</span></span>
            </button>
          );
        })}
      </div>
      {tables.length > 0 && (
        <div className="space-y-1.5">
          <h4 className="text-xs font-medium text-gray-600">Or use a table already in this project</h4>
          {tables.map((t) => (
            <button key={t.key} onClick={() => onPick(t.key)} className="w-full flex items-start gap-2.5 px-3 py-2 text-left bg-white border border-gray-200 rounded-md hover:border-primary">
              <Table2 className="w-4 h-4 mt-0.5 text-gray-400 flex-shrink-0" />
              <span className="min-w-0"><span className="block text-sm font-medium text-gray-900 truncate">{t.key}</span>
                {t.description && <span className="block text-xs text-gray-500 truncate">{t.description}</span>}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
