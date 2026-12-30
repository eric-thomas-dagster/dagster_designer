import { saveStep } from '@/lib/stepEdits';
import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { isDbtBackedType } from '@/lib/dbtUpstream';
import {
  X, ArrowRight, Loader2, FileText, ScanText, Receipt, FileSearch, Layers, Terminal,
} from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { BackButton } from './BackButton';
import { notify } from './Notifications';
import { API_BASE, systemTools } from '@/services/api';
import { plainName } from '@/lib/componentGroups';
import { PathPickerButton } from './PathPickerButton';
import { installViaCli } from '../lib/installViaCli';
import { CloseOnEsc } from './CloseOnEsc';

// Same lenient substring check as ComponentConfigModal's isDataFrameType --
// community components phrase x-dagster-io.outputs.type by hand (not a
// strict enum), so an exact "dataframe" match silently under-matches.
function isDataFrameType(t: unknown): boolean {
  return typeof t === 'string' && t.toLowerCase().includes('dataframe');
}

// Auto-derive a file_lister asset name from a raw path/glob -- only
// needed as a fallback for the extractor ids that still require a real
// upstream_asset_key (everything except structured_document_extractor,
// which reads a path directly and doesn't need a named asset at all).
// Takes the last non-glob path segment, strips a file extension if the
// path pointed at one file rather than a directory, and dedupes against
// names already in use.
function deriveSourceName(path: string, existingNames: Set<string>): string {
  const cleaned = path.replace(/[*?[\]{}].*$/, '').replace(/\/+$/, '');
  const segments = cleaned.split(/[\\/]/).filter(Boolean);
  let base = (segments[segments.length - 1] || 'documents').replace(/\.[^./]+$/, '');
  base = base.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'documents';
  if (!/^[a-z]/.test(base)) base = `source_${base}`;
  if (!existingNames.has(base)) return base;
  let n = 2;
  while (existingNames.has(`${base}_${n}`)) n += 1;
  return `${base}_${n}`;
}

// The 24 real "extraction"/"ocr"/"document" tagged components in the
// manifest's "ai" category (verified against the live manifest, not
// guessed) grouped by what they're actually for. Each one already
// requires `upstream_asset_key` + a file-path column (per their real
// schemas) -- ComponentConfigModal's own column picker handles the
// specific column field once opened, so this wizard only needs to seed
// upstream_asset_key, not guess every extractor's exact field name.
//
// "Structured business documents" installs ONE component
// (structured_document_extractor) for every option in that group, not a
// different component per option -- confirmed by diffing the source
// directly: invoice_extractor/receipt_extractor/bank_statement_extractor/
// etc. were the SAME component with a different default `output_fields`
// value. structured_document_extractor consolidates them with a
// `document_type` field that picks the same preset; `documentType` below
// is seeded as that field's initial value.
interface ExtractorOption {
  id: string;
  label: string;
  documentType?: string;
}
interface ExtractorGroup {
  label: string;
  icon: any;
  options: ExtractorOption[];
}
const EXTRACTOR_GROUPS: ExtractorGroup[] = [
  {
    label: 'All the text',
    icon: ScanText,
    options: [
      { id: 'ocr_extractor', label: 'Text from scans and photos, on this computer (Tesseract)' },
      { id: 'document_text_extractor', label: 'Text from PDFs and Word files' },
      { id: 'document_ai_extractor', label: 'Forms and tables, with Google Document AI' },
      { id: 'vision_api_asset', label: 'Text and objects in pictures, with Google Vision' },
    ],
  },
  {
    label: 'The details of one kind of document',
    icon: Receipt,
    options: [
      { id: 'structured_document_extractor', documentType: 'invoice', label: 'Invoice' },
      { id: 'structured_document_extractor', documentType: 'receipt', label: 'Receipt' },
      { id: 'structured_document_extractor', documentType: 'bank_statement', label: 'Bank statement' },
      { id: 'structured_document_extractor', documentType: 'expense_report', label: 'Expense report' },
      { id: 'structured_document_extractor', documentType: 'purchase_order', label: 'Purchase order' },
      { id: 'structured_document_extractor', documentType: 'shipping_label', label: 'Shipping label' },
      { id: 'structured_document_extractor', documentType: 'contract', label: 'Contract' },
      { id: 'structured_document_extractor', documentType: 'legal_document', label: 'Legal document' },
      { id: 'structured_document_extractor', documentType: 'insurance_claim', label: 'Insurance claim' },
      { id: 'structured_document_extractor', documentType: 'medical_record', label: 'Medical record' },
      { id: 'structured_document_extractor', documentType: 'resume', label: 'Resume' },
      { id: 'structured_document_extractor', documentType: 'job_posting', label: 'Job posting' },
      { id: 'structured_document_extractor', documentType: 'scientific_paper', label: 'Scientific paper' },
      { id: 'structured_document_extractor', documentType: 'custom', label: 'Something else: you name the details' },
    ],
  },
  {
    label: 'The document in parts',
    icon: Layers,
    options: [
      { id: 'document_layout_analyzer', label: 'Its blocks of text, tables and figures' },
      { id: 'document_chunker', label: 'Short pieces, ready for a knowledge base' },
      { id: 'document_summarizer', label: 'A summary' },
    ],
  },
  {
    label: 'Other ways to get details',
    icon: FileSearch,
    options: [
      { id: 'instructor_extractor', label: 'Fields you describe, checked as they are read (Instructor)' },
      { id: 'litellm_structured_output', label: 'Fields you describe, with any AI model' },
      { id: 'image_llm_extractor', label: 'Details an AI sees in a picture' },
      { id: 'entity_extractor', label: 'People, companies and places' },
    ],
  },
];

export function DocumentExtractionWizard({
  onClose,
  onOpenComponentConfig,
}: {
  onClose: () => void;
  onOpenComponentConfig: (componentType: string, initialAttributes?: Record<string, any>, sourcePath?: string) => void;
}) {
  const { currentProject, loadProject } = useProjectStore();
  const [step, setStep] = useState<1 | 2>(1);
  const [selectedSource, setSelectedSource] = useState<string | null>(null);
  // The raw fsspec path/glob behind selectedSource -- carried alongside the
  // asset key (not looked up again downstream) so the config step can show
  // a real document preview via GET /assets/{project}/sample-files before
  // the source asset has ever been materialized. Existing sources resolve
  // it from the matching component's own `path` attribute; a freshly-added
  // source already has it in hand from the "connect a new source" form.
  const [selectedSourcePath, setSelectedSourcePath] = useState<string | null>(null);
  const [showNewSourceForm, setShowNewSourceForm] = useState(false);
  const [newSourcePath, setNewSourcePath] = useState('');
  const [newSourceDownload, setNewSourceDownload] = useState(true);

  const existingSources = useMemo(() => {
    if (!currentProject) return [];
    return currentProject.graph.nodes
      .filter((n) => {
        if (!(n.type === 'asset' || (n.data as any)?.asset_key)) return false;
        const ioOutputType = (n.data as any)?.io_output_type;
        // Missing metadata means "unknown", not "definitely not a
        // dataframe" -- same fix already shipped for ClassificationWizard/
        // SingleComponentWizard's identical filter.
        if (isDbtBackedType((n.data as any)?.component_type)) return false; // dbt tables aren't DataFrames
        return !ioOutputType || isDataFrameType(ioOutputType);
      })
      .map((n) => {
        const assetKey = (n.data as any)?.asset_key || n.id;
        // Resolve the raw path from the underlying component instance, if
        // it has one (file_lister and similar source components) -- not
        // every source shape will (e.g. a dbt model), so this can be null.
        const comp = currentProject.components.find((c) => (c.attributes?.asset_name || c.id) === assetKey);
        return {
          assetKey,
          label: (n.data as any)?.label || assetKey,
          componentType: (n.data as any)?.component_type,
          path: (comp?.attributes?.path as string | undefined) || undefined,
        };
      });
  }, [currentProject]);

  // No install call here anymore -- just capturing the raw path. Whether a
  // real file_lister asset needs to exist for it (and what name it gets)
  // is decided in pickExtractor once we know which extractor is chosen:
  // structured_document_extractor reads a path directly and needs neither;
  // everything else still requires a real upstream_asset_key, so THAT path
  // lazily installs file_lister with an auto-derived name.
  const confirmNewSourcePath = () => {
    if (!newSourcePath.trim()) return;
    setSelectedSource(null);
    setSelectedSourcePath(newSourcePath.trim());
    setShowNewSourceForm(false);
    setStep(2);
  };

  const [installingExtractorId, setInstallingExtractorId] = useState<string | null>(null);
  // Set when install-via-cli reports missing_system_deps (a binary like
  // tesseract/ffmpeg that pip/uv can never install) -- holds what to do
  // once the user confirms or skips, since the component itself is
  // already installed either way at this point.
  const [pendingSystemDeps, setPendingSystemDeps] = useState<{
    formulas: string[];
    componentType: string;
    initialAttributes?: Record<string, any>;
  } | null>(null);
  const [installingBrewDeps, setInstallingBrewDeps] = useState(false);

  const finishPick = (componentType: string, initialAttributes?: Record<string, any>) => {
    onOpenComponentConfig(componentType, initialAttributes, selectedSourcePath || undefined);
    onClose();
  };

  const pickExtractor = async (opt: ExtractorOption) => {
    const optKey = `${opt.id}:${opt.documentType ?? ''}`;
    if (!currentProject || (!selectedSource && !selectedSourcePath) || installingExtractorId) return;
    setInstallingExtractorId(optKey);
    try {
      // structured_document_extractor reads a path directly (no separate
      // file_lister asset needed); every other extractor id still requires
      // a real upstream_asset_key, so lazily install file_lister here --
      // only now that we know it's actually needed -- with a name derived
      // from the path instead of asking the user to make one up.
      let upstreamAssetKey = selectedSource;
      if (opt.id !== 'structured_document_extractor' && !upstreamAssetKey) {
        const existingNames = new Set(
          currentProject.components.map((c) => (c.attributes?.asset_name as string) || c.id),
        );
        const derivedName = deriveSourceName(selectedSourcePath!, existingNames);
        // install-via-cli only drops file_lister's template code + a demo
        // stub defs.yaml on disk -- it never touches project.components
        // (the separate list the config step's own preview reads from),
        // so calling it WITH attributes directly left project.components
        // stale no matter how many times loadProject/regenerateAssets ran
        // afterward -- confirmed live by inspecting the project's
        // persisted JSON directly. /templates/configure/{id} is the one
        // path that both writes the real defs.yaml AND syncs
        // project.components -- the same mechanism every other save in
        // this app already uses.
        const listerInstallRes = await installViaCli('file_lister', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ project_id: currentProject.id, config: {}, template_only: true }),
        });
        const listerInstallBody = await listerInstallRes.json().catch(() => ({} as any));
        if (!listerInstallRes.ok) throw new Error(listerInstallBody.detail || 'Failed to add source');

        const listerConfigRes = await saveStep(`${API_BASE}/templates/configure/file_lister`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            project_id: currentProject.id,
            config: { name: derivedName, asset_name: derivedName, path: selectedSourcePath, download: newSourceDownload },
          }),
        });
        const listerConfigBody = await listerConfigRes.json().catch(() => ({} as any));
        if (!listerConfigRes.ok) throw new Error(listerConfigBody.detail || 'Failed to configure source');

        upstreamAssetKey = derivedName;
        setSelectedSource(derivedName);
        await loadProject(currentProject.id);
      }

      const res = await installViaCli(opt.id, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_id: currentProject.id, config: {}, template_only: true }),
      });
      const body = await res.json().catch(() => ({} as any));
      if (!res.ok) throw new Error(body.detail || 'Install failed');
      const initialAttributes = {
        ...(upstreamAssetKey ? { upstream_asset_key: upstreamAssetKey } : { path: selectedSourcePath }),
        ...(opt.documentType ? { document_type: opt.documentType } : {}),
      };
      const missing: string[] = body.missing_system_deps || [];
      if (missing.length > 0) {
        // Component is already installed at this point (pip deps and
        // all) -- this is purely "it also needs a system binary to
        // actually run", confirmed before Designer shells out to brew.
        setPendingSystemDeps({ formulas: missing, componentType: body.component_type, initialAttributes });
      } else {
        finishPick(body.component_type, initialAttributes);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      notify.error(`Failed to add extractor: ${msg}`);
    } finally {
      setInstallingExtractorId(null);
    }
  };

  const { data: how } = useQuery({ queryKey: ['system-tools', pendingSystemDeps?.formulas], enabled: !!pendingSystemDeps, queryFn: () => systemTools(pendingSystemDeps!.formulas) });
  const names = how?.tools.map((t) => t.name).join(' and ') || pendingSystemDeps?.formulas.join(' and ') || '';

  const confirmInstallBrewDeps = async () => {
    if (!pendingSystemDeps) return;
    setInstallingBrewDeps(true);
    try {
      const res = await fetch(`${API_BASE}/templates/install-system-deps`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ formulas: pendingSystemDeps.formulas }),
      });
      const body = await res.json().catch(() => ({} as any));
      if (!res.ok) throw new Error(body.detail || 'It could not be installed.');
      notify.success(`${names} is installed. If Dagster is running for this project, restart it so it finds it.`);
      finishPick(pendingSystemDeps.componentType, pendingSystemDeps.initialAttributes);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      notify.problem(msg, { title: `${names} wasn’t installed` });
    } finally {
      setInstallingBrewDeps(false);
    }
  };

  const skipBrewDeps = () => {
    if (!pendingSystemDeps) return;
    finishPick(pendingSystemDeps.componentType, pendingSystemDeps.initialAttributes);
  };

  if (pendingSystemDeps) {
    return (
      <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
        <div className="bg-white rounded-lg shadow-xl w-full max-w-md flex flex-col">
          <div className="flex items-center gap-2 px-6 py-4 border-b border-gray-200">
            <Terminal className="w-5 h-5 text-primary" />
            <h2 className="text-lg font-semibold">One more program is needed</h2>
          </div>
          <div className="space-y-3 px-6 py-4 text-sm text-gray-700">
            <p>The step is added. To run on this computer it also needs {how ? how.tools.map((t) => `${t.name}${t.about && `, ${t.about}`}`).join('; and ') : names}.</p>
            {how && !how.can_install && <><p>To get it, run this in a terminal:</p>{how.commands.map((c) => <code key={c} className="block rounded bg-gray-100 px-2 py-1.5 text-xs">{c}</code>)}</>}
            {how?.can_install && how.asks && <p>Windows may ask you to allow it.</p>}
            <p className="text-gray-500">When you publish this project to Dagster+, it is put in there too.</p>
          </div>
          <div className="flex justify-end gap-2 px-6 py-4 border-t border-gray-200">
            <button
              onClick={skipBrewDeps}
              disabled={installingBrewDeps}
              className="px-3 py-1.5 text-sm text-gray-600 hover:bg-gray-100 rounded-md disabled:opacity-50"
            >
              {how && !how.can_install ? 'Continue' : 'Skip for now'}
            </button>
            {how?.can_install && (<button
              onClick={confirmInstallBrewDeps}
              disabled={installingBrewDeps}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-primary text-primary-foreground rounded-md hover:bg-accent disabled:opacity-50"
            >
              {installingBrewDeps ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Terminal className="w-3.5 h-3.5" />}
              {installingBrewDeps ? 'Installing… this can take a few minutes' : `Install ${names}`}
            </button>)}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50">
      <CloseOnEsc onClose={onClose} />
      <div className="bg-white rounded-lg shadow-xl w-full max-w-2xl max-h-[85vh] flex flex-col">
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200">
          <div className="flex items-center gap-2">
            <FileText className="w-5 h-5 text-primary" />
            <h2 className="text-lg font-semibold">
              {step === 1 ? 'Read documents: where are they?' : 'What do you want out of them?'}
            </h2>
          </div>
          <button onClick={onClose} aria-label="Close">
            <X className="w-5 h-5 text-gray-400 hover:text-gray-600" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-4 space-y-4">
          {step === 1 ? (
            <>
              <p className="text-sm text-gray-500">
                Pick the step that lists your files, or choose a new folder.
              </p>

              {existingSources.length > 0 && (
                <div className="space-y-1.5">
                  <h3 className="text-sm font-medium text-gray-900">Already in this project</h3>
                  {existingSources.map((s) => (
                    <button
                      key={s.assetKey}
                      onClick={() => { setSelectedSource(s.assetKey); setSelectedSourcePath(s.path || null); setStep(2); }}
                      className="w-full flex items-center justify-between px-3 py-2 text-left border border-gray-200 rounded-md hover:border-blue-300 hover:bg-blue-50/40"
                    >
                      <div className="min-w-0 flex-1">
                        <div className="text-sm font-medium text-gray-900 truncate">{s.label}</div>
                        {s.componentType && <div className="text-xs text-gray-500 truncate" title={s.componentType}>{plainName(s.componentType)}</div>}
                      </div>
                      <ArrowRight className="w-4 h-4 text-gray-300 flex-shrink-0 ml-2" />
                    </button>
                  ))}
                </div>
              )}

              <div className="space-y-1.5">
                <h3 className="text-sm font-medium text-gray-900">Somewhere else</h3>
                {!showNewSourceForm ? (
                  <button
                    onClick={() => setShowNewSourceForm(true)}
                    className="w-full flex items-center gap-2 px-3 py-2.5 text-left bg-gradient-to-br from-violet-50 to-blue-50 border border-violet-200 rounded-md hover:border-violet-400"
                  >
                    <FileSearch className="w-4 h-4 text-violet-600" />
                    <div>
                      <div className="text-sm font-medium text-gray-900">Choose a folder</div>
                      <div className="text-xs text-gray-500">On this computer, or in Amazon S3, Google Cloud or Azure storage</div>
                    </div>
                  </button>
                ) : (
                  <div className="border border-gray-200 rounded-md p-3 space-y-2.5">
                    <div>
                      <label className="block text-xs font-medium text-gray-700 mb-1">Which files</label>
                      <div className="flex gap-1.5">
                        <input
                          type="text"
                          value={newSourcePath}
                          onChange={(e) => setNewSourcePath(e.target.value)}
                          placeholder="s3://my-bucket/invoices/**/*.pdf"
                          className="w-full px-2.5 py-1.5 text-sm border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 font-mono"
                        />
                        <PathPickerButton mode="directory" title="Choose a folder" value={newSourcePath} onPicked={setNewSourcePath} />
                      </div>
                      <p className="text-[11px] text-gray-400 mt-0.5">
                        A folder on this computer, or an address that starts with s3://, gs:// or abfss://. End it with *.pdf for only PDFs.
                      </p>
                    </div>
                    <label className="flex items-center gap-1.5 text-xs text-gray-600">
                      <input
                        type="checkbox"
                        checked={newSourceDownload}
                        onChange={(e) => setNewSourceDownload(e.target.checked)}
                      />
                      Copy the files to this computer first (most ways of reading them need that)
                    </label>
                    <div className="flex justify-end gap-2 pt-1">
                      <button
                        onClick={() => setShowNewSourceForm(false)}
                        className="px-3 py-1.5 text-xs text-gray-600 hover:bg-gray-100 rounded-md"
                      >
                        Cancel
                      </button>
                      <button
                        onClick={confirmNewSourcePath}
                        disabled={!newSourcePath.trim()}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-primary text-primary-foreground rounded-md hover:bg-accent disabled:opacity-50"
                      >
                        <ArrowRight className="w-3.5 h-3.5" />
                        Use these files
                      </button>
                    </div>
                  </div>
                )}
              </div>
            </>
          ) : (
            <>
              <BackButton onClick={() => setStep(1)} />
              <p className="text-sm text-gray-500">
                From <span className="font-medium text-gray-700">{selectedSource || selectedSourcePath}</span>. Next you choose the details.
              </p>
              <div className="space-y-4">
                {EXTRACTOR_GROUPS.map((group) => {
                  const Icon = group.icon;
                  return (
                    <div key={group.label}>
                      <h3 className="flex items-center gap-1.5 text-sm font-medium text-gray-900 mb-1.5">
                        <Icon className="w-3.5 h-3.5" /> {group.label}
                      </h3>
                      <div className="grid grid-cols-2 gap-1.5">
                        {group.options.map((opt) => {
                          const optKey = `${opt.id}:${opt.documentType ?? opt.label}`;
                          return (
                            <button
                              key={optKey}
                              onClick={() => pickExtractor(opt)}
                              disabled={!!installingExtractorId}
                              className="flex items-center justify-between px-2.5 py-2 text-left text-sm border border-gray-200 rounded-md hover:border-blue-300 hover:bg-blue-50/40 disabled:opacity-50 disabled:cursor-progress"
                            >
                              <span className="text-gray-800">{opt.label}</span>
                              {installingExtractorId === optKey && <Loader2 className="w-3.5 h-3.5 animate-spin text-gray-400" />}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
