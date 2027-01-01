import { useEffect, useRef, useState } from 'react';
import { X, ArrowRightLeft, CalendarClock, CheckCircle, AlertCircle, Loader, FolderOpen, FileUp } from 'lucide-react';
import { API_BASE } from '@/services/api';
import { pickDirectory, pickFile } from '@/services/tauri';
import { useProjectStore } from '@/hooks/useProject';
import { BackButton } from './BackButton';
import { SimpleMarkdown } from './SimpleMarkdown';
import { bringTask, expectTask } from '@/lib/agentLink';
import type { From } from '@/lib/claudeTask';
import { examplePath } from '@/lib/platform';
import { CLAUDES } from '@/lib/claudeModels';
import { useEscape } from '@/hooks/useEscape';

// File > Import from...: another orchestration or ETL tool's export becomes a Dagster project. The backend has the person's
// Claude Code follow the matching migrating-*-to-dagster-slim skill; this dialog streams what it is doing. A scheduled task from
// an AI app goes to the Agents page's own dialog instead.

interface SourceInfo {
  id: string;
  label: string;
  skill: string;
  input_kind: 'folder' | 'file' | 'either';
  extensions: string[];
  expects: string;
}

interface ProjectOption {
  id: string;
  name: string;
  is_dagster_plus?: boolean;
}

interface Props {
  isOpen: boolean;
  onClose: () => void;
  /** Called once the project is ready; `target` says whether it is new or an existing one that was added to. */
  onImported: (projectId: string, target: 'new' | 'existing') => void;
  projects: ProjectOption[];
  currentProjectId?: string | null;
}

const TASKS: { from: From; label: string }[] = [
  { from: 'claude', label: 'Claude scheduled tasks' },
  { from: 'chatgpt', label: 'ChatGPT scheduled tasks' },
  { from: 'gemini', label: 'Gemini scheduled actions' },
  { from: 'vibe', label: 'Mistral Vibe scheduled tasks' },
];

/** Which Claude converts it. The first is what it starts with; each says what you get for the time. */
const SPEED: Record<string, string> = { 'claude-sonnet-5-6': 'faster', 'claude-opus-5-6': 'slower, for big or tricky exports' };
const CONVERTERS = Object.keys(SPEED).flatMap((id) => CLAUDES.filter(([c]) => c === id));
const LAST_MODEL = 'dd-import-model';

type Step = 'source' | 'input' | 'target' | 'running' | 'done';

function describeTool(name: string, input: any): string {
  const file = (input?.file_path || input?.path || '').toString().split(/[\\/]/).slice(-2).join('/');
  switch (name) {
    case 'Read': return `Reading ${file}`;
    case 'Edit': case 'MultiEdit': return `Editing ${file}`;
    case 'Write': return `Writing ${file}`;
    case 'Glob': case 'Grep': return 'Searching the export…';
    case 'Bash': return `Running ${(input?.command || '').toString().slice(0, 90)}`;
    case 'Skill': return 'Reading the instructions…';
    default: return `${name}…`;
  }
}

export function MigrationImportModal({ isOpen, onClose, onImported, projects, currentProjectId }: Props) {
  const [sources, setSources] = useState<SourceInfo[] | null>(null);
  const [canUse, setCanUse] = useState<boolean | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  const [who, setWho] = useState('Claude Code');
  const [picksModel, setPicksModel] = useState(false);
  const [step, setStep] = useState<Step>('source');
  const [sourceId, setSourceId] = useState('');
  const [task, setTask] = useState<From | null>(null);
  const [opening, setOpening] = useState(false);
  const [inputPath, setInputPath] = useState('');
  const [target, setTarget] = useState<'new' | 'existing'>('new');
  const [projectName, setProjectName] = useState('');
  const [projectId, setProjectId] = useState('');
  const [extra, setExtra] = useState('');
  const [model, setModel] = useState(() => CONVERTERS.find(([id]) => id === localStorage.getItem(LAST_MODEL))?.[0] ?? CONVERTERS[0][0]);
  const [stages, setStages] = useState<string[]>([]);
  const [activity, setActivity] = useState<string[]>([]);
  const [summary, setSummary] = useState('');
  const [cost, setCost] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [unfinished, setUnfinished] = useState<string | null>(null); // why the work broke off, when a project was made all the same
  const abortRef = useRef<AbortController | null>(null);

  const localProjects = projects.filter((p) => !p.is_dagster_plus);
  const source = sources?.find((s) => s.id === sourceId);

  useEffect(() => {
    if (!isOpen) return;
    fetch(`${API_BASE}/migration-import/sources`).then((r) => (r.ok ? r.json() : [])).then(setSources).catch(() => setSources([]));
    fetch(`${API_BASE}/migration-import/status`).then((r) => r.json()).then((s) => {
      setCanUse(!!s.can_run);
      setWho(s.program ?? 'Claude Code');
      setPicksModel(!!s.picks_model);
      setReason(s.reason ?? null);
    }).catch(() => setCanUse(null));
  }, [isOpen]);

  useEffect(() => {
    if (!projectId && currentProjectId && localProjects.some((p) => p.id === currentProjectId)) setProjectId(currentProjectId);
  }, [currentProjectId, localProjects, projectId]);

  const reset = () => {
    setStep('source'); setSourceId(''); setTask(null); setOpening(false); setInputPath(''); setTarget('new'); setProjectName(''); setExtra('');
    setStages([]); setActivity([]); setSummary(''); setCost(null); setError(null);
  };

  const handleClose = () => {
    if (step === 'running' || opening) return;
    reset();
    onClose();
  };
  useEscape(handleClose, isOpen);

  const pickTask = (from: From) => {
    setTask(from); setSourceId(''); setError(null);
    setTarget(localProjects.some((p) => p.id === currentProjectId) ? 'existing' : 'new');
    setProjectName((n) => n || 'My scheduled tasks');
    setStep('target');
  };
  /** Opens the project, or makes it, and goes on in "Bring over a scheduled task" on its Agents page. */
  const bring = async () => {
    if (!task) return;
    setOpening(true); setError(null);
    try {
      const { createProject, loadProject } = useProjectStore.getState();
      expectTask(task);
      if (target === 'new') await createProject(projectName.trim());
      else if (projectId !== currentProjectId) await loadProject(projectId, { open: true });
      reset(); onClose(); bringTask(task);
    } catch (e: any) { expectTask(null); setError(e?.message || String(e)); setOpening(false); }
  };

  const browse = async (kind: 'folder' | 'file') => {
    if (!source) return;
    const picked = kind === 'folder'
      ? await pickDirectory(`Select the ${source.label} export folder`)
      : await pickFile({
          title: `Select the ${source.label} export`,
          filters: source.extensions.length ? [{ name: source.label, extensions: source.extensions }] : undefined,
        });
    if (picked) setInputPath(picked);
  };

  const run = async () => {
    setStep('running'); setStages([]); setActivity([]); setSummary(''); setCost(null); setError(null);
    const controller = new AbortController();
    abortRef.current = controller;
    let imported: { id: string; target: 'new' | 'existing' } | null = null;
    let fatal: string | null = null;
    let finalText = '';
    try {
      const r = await fetch(`${API_BASE}/migration-import/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          source: sourceId,
          input_path: inputPath.trim(),
          target,
          project_name: target === 'new' ? projectName.trim() : '',
          project_id: target === 'existing' ? projectId : null,
          extra_instructions: extra,
          model: picksModel ? model : null,
        }),
        signal: controller.signal,
      });
      if (!r.ok || !r.body) {
        const body = await r.json().catch(() => ({}));
        throw new Error(body.detail || `Request failed (${r.status})`);
      }
      const reader = r.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.trim()) continue;
          let evt: any;
          try { evt = JSON.parse(line); } catch { continue; }
          if (evt.type === 'designer' && evt.event === 'stage') {
            setStages((s) => [...s, evt.message]);
          } else if (evt.type === 'designer' && evt.event === 'imported') {
            imported = { id: evt.project_id, target: evt.target };
          } else if (evt.type === 'designer' && evt.event === 'finished') {
            if (evt.timed_out) fatal = `${who} took too long and was stopped.`;
            else if (evt.returncode && !finalText) fatal = evt.stderr || `${who} exited with code ${evt.returncode}.`;
          } else if (evt.type === 'designer_error') {
            fatal = evt.detail || 'The import failed.';
          } else if (evt.type === 'assistant') {
            for (const b of evt.message?.content ?? []) {
              if (b.type === 'tool_use') setActivity((a) => [...a.slice(-7), describeTool(b.name, b.input)]);
              else if (b.type === 'text' && b.text) { finalText = b.text; setSummary(b.text); }
            }
          } else if (evt.type === 'result') {
            if (evt.result) { finalText = evt.result; setSummary(evt.result); }
            if (typeof evt.total_cost_usd === 'number') setCost(evt.total_cost_usd);
            if (evt.is_error && !fatal) fatal = evt.result || `${who} reported an error.`;
          }
        }
      }
    } catch (e: any) {
      fatal = e?.name === 'AbortError' ? 'Stopped.' : (e?.message || String(e));
    }
    if (fatal && !imported) setError(fatal);
    setUnfinished(imported ? fatal : null);
    setStep('done');
    if (imported) onImported(imported.id, imported.target);
  };

  if (!isOpen) return null;

  const canNextInput = !!inputPath.trim();
  const canRun = target === 'new' ? !!projectName.trim() : !!projectId;
  const steps: { key: Step; label: string }[] = task ? [{ key: 'source', label: 'Source' }, { key: 'target', label: 'Project' }] : [
    { key: 'source', label: 'Source tool' }, { key: 'input', label: 'Export' }, { key: 'target', label: 'Project' }, { key: 'running', label: 'Import' },
  ];
  const order: Step[] = ['source', 'input', 'target', 'running', 'done'];

  return (
    <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
      <div className="bg-white rounded-lg shadow-xl max-w-2xl w-full max-h-[90vh] overflow-hidden flex flex-col">
        <div className="flex items-center justify-between p-6 border-b">
          <div className="flex items-center gap-2">
            <ArrowRightLeft className="w-5 h-5 text-blue-600" />
            <h2 className="text-xl font-semibold">Import from another tool</h2>
          </div>
          <button onClick={handleClose} className="text-gray-400 hover:text-gray-600 disabled:opacity-40" disabled={step === 'running'}>
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="flex items-center justify-center gap-2 p-4 bg-gray-50 border-b">
          {steps.map((s, i) => {
            const here = order.indexOf(step), mine = order.indexOf(s.key);
            const cls = mine === here ? 'text-blue-600 font-medium' : mine < here ? 'text-green-600' : 'text-gray-400';
            return (
              <div key={s.key} className="flex items-center gap-2">
                {i > 0 && <div className="w-8 h-px bg-gray-300" />}
                <div className={`flex items-center gap-1 ${cls}`}>
                  {mine < here ? <CheckCircle className="w-4 h-4" /> : <div className="w-4 h-4 rounded-full border-2 border-current" />}
                  <span className="text-sm">{s.label}</span>
                </div>
              </div>
            );
          })}
        </div>

        <div className="flex-1 overflow-y-auto p-6">
          {canUse === false && !task && (
            <div className="mb-4 p-3 bg-amber-50 border border-amber-200 rounded-md text-sm text-amber-800 flex gap-2">
              <AlertCircle className="w-4 h-4 mt-0.5 flex-shrink-0" />
              <span>{reason}</span>
            </div>
          )}

          {step === 'source' && (
            <div className="space-y-3">
              <p className="text-sm text-gray-600">
                Pick the tool you are moving off. {who} reads its export and rewrites each job as Dagster code, using the
                instructions for that tool from Eric's component library. The result opens here.
              </p>
              <h3 className="text-sm font-semibold text-gray-900">Data and scheduling tools</h3>
              <div className="grid grid-cols-2 gap-2">
                {!sources && <p role="status" className="col-span-2 flex items-center gap-2 text-sm text-gray-500"><Loader className="h-4 w-4 animate-spin" />Loading the list…</p>}
                {sources?.length === 0 && <p role="alert" className="col-span-2 text-sm text-red-700">The list couldn’t be loaded. Close this and open it again.</p>}
                {sources?.map((s) => (
                  <button
                    key={s.id}
                    onClick={() => { setSourceId(s.id); setTask(null); setInputPath(''); }}
                    className={`text-left px-3 py-2 border rounded-md text-sm ${sourceId === s.id ? 'border-blue-500 bg-blue-50' : 'border-gray-200 hover:bg-gray-50'}`}
                  >
                    <div className="font-medium text-gray-900">{s.label}</div>
                  </button>
                ))}
              </div>
              {source && <p className="text-xs text-gray-600 bg-gray-50 p-2 rounded"><span className="font-medium">It needs:</span> {source.expects}</p>}
              <h3 className="pt-2 text-sm font-semibold text-gray-900">Scheduled tasks from an AI app</h3>
              <div className="grid grid-cols-2 gap-2">
                {TASKS.map((t) => (
                  <button key={t.from} type="button" onClick={() => pickTask(t.from)}
                    className="flex items-center gap-1.5 rounded-md border border-gray-200 px-3 py-2 text-left text-sm font-medium text-gray-900 hover:bg-gray-50">
                    <CalendarClock className="h-4 w-4 flex-shrink-0 text-violet-600" /> {t.label}
                  </button>
                ))}
              </div>
              <p className="text-xs text-gray-500">Each one becomes an agent in a project here.</p>
            </div>
          )}

          {step === 'input' && source && (
            <div className="space-y-3">
              <p className="text-sm text-gray-600">{source.expects}</p>
              <label className="block text-sm font-medium text-gray-700">Export {source.input_kind === 'folder' ? 'folder' : source.input_kind === 'file' ? 'file' : 'file or folder'}</label>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={inputPath}
                  onChange={(e) => setInputPath(e.target.value)}
                  className="flex-1 px-3 py-2 border border-gray-300 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                  placeholder={examplePath(source.input_kind === 'file' ? 'exports/package.ispac' : 'exports/my-export')}
                />
                {source.input_kind !== 'file' && (
                  <button onClick={() => browse('folder')} className="px-3 py-2 border border-gray-300 rounded-md text-sm hover:bg-gray-50 flex items-center gap-1">
                    <FolderOpen className="w-4 h-4" />Folder
                  </button>
                )}
                {source.input_kind !== 'folder' && (
                  <button onClick={() => browse('file')} className="px-3 py-2 border border-gray-300 rounded-md text-sm hover:bg-gray-50 flex items-center gap-1">
                    <FileUp className="w-4 h-4" />File
                  </button>
                )}
              </div>
              <p className="text-xs text-gray-500">Designer copies it to a scratch folder first; your original export is never changed.</p>
            </div>
          )}

          {step === 'target' && (source || task) && (
            <div className="space-y-4">
              <div className="space-y-2">
                <label className="flex items-center gap-2 text-sm">
                  <input type="radio" checked={target === 'new'} onChange={() => setTarget('new')} />
                  Create a new project
                </label>
                {target === 'new' && (
                  <input
                    type="text"
                    value={projectName}
                    onChange={(e) => setProjectName(e.target.value)}
                    className="w-full ml-6 max-w-md px-3 py-2 border border-gray-300 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                    placeholder="e.g. Sales ETL"
                  />
                )}
                <label className={`flex items-center gap-2 text-sm ${localProjects.length ? '' : 'text-gray-400'}`}>
                  <input type="radio" checked={target === 'existing'} disabled={!localProjects.length} onChange={() => setTarget('existing')} />
                  Add to an existing project
                </label>
                {target === 'existing' && (
                  <select
                    value={projectId}
                    onChange={(e) => setProjectId(e.target.value)}
                    className="ml-6 max-w-md w-full px-3 py-2 border border-gray-300 rounded-md text-sm"
                  >
                    <option value="">Choose a project…</option>
                    {localProjects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                )}
              </div>
              {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
              {source && <div>
                <label className="block text-sm font-medium text-gray-700 mb-1">Extra instructions (optional)</label>
                <textarea
                  value={extra}
                  onChange={(e) => setExtra(e.target.value)}
                  rows={3}
                  className="w-full px-3 py-2 border border-gray-300 rounded-md text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
                  placeholder={source.id === 'controlm' ? 'e.g. The Control-M server runs in America/New_York.'
                    : source.id === 'dbt_cloud' ? `e.g. 101=${examplePath('code/analytics-dbt')}`
                    : 'e.g. Only convert the finance pipelines.'}
                />
              </div>}
              {source && picksModel && (
                <label className="block text-sm font-medium text-gray-700">Which Claude converts it
                  <select value={model} onChange={(e) => { setModel(e.target.value); localStorage.setItem(LAST_MODEL, e.target.value); }}
                    className="mt-1 block w-full max-w-md rounded-md border border-gray-300 px-3 py-2 text-sm font-normal">
                    {CONVERTERS.map(([id, name]) => <option key={id} value={id}>{name} ({SPEED[id]})</option>)}
                  </select>
                </label>
              )}
              {source && <p className="text-xs text-gray-500">
                {who} follows the <code>{source.skill}</code> skill: it lists every job, rewrites each one, and checks the result.
                It can take a while and uses your {who} plan, up to {who === 'Claude Code' ? '$10 of usage and ' : ''}45 minutes, so start a big export with a few
                jobs. It works from the copied export only and never connects to {source.label}.
              </p>}
            </div>
          )}

          {(step === 'running' || step === 'done') && (
            <div className="space-y-3">
              <ul className="space-y-1 text-sm">
                {stages.map((s, i) => (
                  <li key={i} className="flex items-center gap-2 text-gray-700">
                    {step === 'running' && i === stages.length - 1 ? <Loader className="w-4 h-4 animate-spin text-blue-600" /> : <CheckCircle className="w-4 h-4 text-green-600" />}
                    {s}
                  </li>
                ))}
                {step === 'running' && stages.length === 0 && (
                  <li className="flex items-center gap-2 text-gray-700"><Loader className="w-4 h-4 animate-spin text-blue-600" />Starting…</li>
                )}
              </ul>
              {activity.length > 0 && (
                <div className="text-xs font-mono bg-gray-900 text-gray-200 rounded p-2 space-y-0.5">
                  {activity.map((a, i) => <div key={i} className="truncate">{a}</div>)}
                </div>
              )}
              {summary && (
                <div className="text-sm text-gray-800 bg-gray-50 border rounded p-3 max-h-64 overflow-y-auto"><SimpleMarkdown text={summary} large /></div>
              )}
              {cost !== null && <p className="text-xs text-gray-500">{who} usage: ${cost.toFixed(2)}</p>}
              {error && (
                <div className="p-3 bg-red-50 border border-red-200 rounded-md text-sm text-red-800 flex gap-2">
                  <AlertCircle className="w-4 h-4 mt-0.5 flex-shrink-0" /><span className="whitespace-pre-wrap">{error}</span>
                </div>
              )}
              {step === 'done' && unfinished && (
                <div role="alert" className="flex gap-2 rounded-md border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
                  <AlertCircle className="mt-0.5 h-4 w-4 flex-shrink-0" />
                  <span className="whitespace-pre-wrap">The project is there, but it isn't finished, so parts may be missing or unchecked. Look through it before you use it, or delete it and import again.{'\n'}Why it stopped: {unfinished}</span>
                </div>
              )}
              {step === 'done' && !error && !unfinished && (
                <p className="text-sm text-green-700 flex items-center gap-2"><CheckCircle className="w-4 h-4" />Imported. Opening it in the graph…</p>
              )}
            </div>
          )}
        </div>

        <div className="flex justify-between gap-2 p-4 border-t bg-gray-50">
          <div>
            {(step === 'input' || step === 'target') && (
              <BackButton inFooter onClick={() => setStep(step === 'target' && !task ? 'input' : 'source')} />
            )}
          </div>
          <div className="flex gap-2">
            {step === 'running' && (
              <button onClick={() => abortRef.current?.abort()} className="px-4 py-2 text-sm text-gray-700 border border-gray-300 rounded-md hover:bg-gray-100">Stop</button>
            )}
            {step === 'source' && (
              <button disabled={!source} onClick={() => setStep('input')} className="px-4 py-2 text-sm text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50">Next</button>
            )}
            {step === 'input' && (
              <button disabled={!canNextInput} onClick={() => setStep('target')} className="px-4 py-2 text-sm text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50">Next</button>
            )}
            {step === 'target' && task && (
              <button disabled={!canRun || opening} onClick={() => void bring()} className="inline-flex items-center gap-1.5 px-4 py-2 text-sm text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50">
                {opening && <Loader className="h-4 w-4 animate-spin" />}{opening && target === 'new' ? 'Making the project…' : 'Continue'}
              </button>
            )}
            {step === 'target' && !task && (
              <button disabled={!canRun || canUse === false} onClick={run} className="px-4 py-2 text-sm text-white bg-blue-600 rounded-md hover:bg-blue-700 disabled:opacity-50">
                Import
              </button>
            )}
            {step === 'done' && (
              <>
                {error && <BackButton inFooter onClick={() => setStep('target')} />}
                <button onClick={handleClose} className="px-4 py-2 text-sm text-white bg-blue-600 rounded-md hover:bg-blue-700">Close</button>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
