import { useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Bot, CheckCircle2, ChevronRight, Loader2, Plus, X } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { ADDING_HINT, addStep } from '@/lib/addStep';
import { libraryProblem } from '@/lib/agentLookups';
import { both, canBeRead, READS_TABLES, readersIn, sameTable, tableDocs, tableKey, TABLES_TOOL, tablesTool, toolOf, withSaved, type AgentTable, type Reader } from '@/lib/agentTables';
import { connectionsIn, fits } from '@/lib/connectionChoices';
import { friendlyError } from '@/lib/friendlyError';
import { asWritten, metricOf, numberFrom, numberProblem, type KeyNumber } from '@/lib/keyNumbers';
import { useUpgradeLibrary } from '@/lib/libraryVersion';
import { tableId } from '@/lib/watchDatabase';
import { extractComponentId } from '@/lib/componentId';
import { connectionsApi, watchApi } from '@/services/api';
import { BackButton } from './BackButton';
import { KeyNumbers } from './KeyNumbers';
import { GITHUB, isRepo, NotesPlaceFields, type Keep } from './NotesPlaceFields';
import { confirmDialog, notify } from './Notifications';
import { PickTables } from './WatchDatabaseDialog';

type Page = 'tables' | 'columns' | 'agents';
const TITLES: Record<Page, string> = { tables: 'What may agents read?', columns: 'What should they know?', agents: 'Which agent may use it?' };
const MOST = 100;
const MAIN = 'flex items-center gap-1.5 rounded-md bg-primary px-4 py-1.5 text-primary-foreground hover:opacity-90 disabled:opacity-50';

const words = (e: any): string => {
  const d = e?.response?.data?.detail;
  if (typeof d === 'string') return d;
  const f = friendlyError(e?.message ?? String(e));
  return [f.summary, f.hint].filter(Boolean).join(' ');
};

/** Lets agents read chosen tables of a saved connection: tick tables, say what is in them, leave columns out, pick the agents. */
export function AgentTablesDialog({ projectId, connection, onClose, onNewAgent, onSaved }: {
  projectId: string;
  connection: string;
  onClose: () => void;
  /** Start an agent that has the tool with this name. */
  onNewAgent?: (tool: string) => void;
  /** Opened from an agent, which takes the tool itself: there is no need to ask which one. */
  onSaved?: (tool: string) => void;
}) {
  const components = useProjectStore((s) => s.currentProject?.components) ?? [];
  const loadProject = useProjectStore((s) => s.loadProject);
  const update = useUpgradeLibrary(projectId);
  const had = toolOf(components, connection);
  const own: Record<string, any> = had?.attributes ?? {};
  const [keep, setKeep] = useState<Keep>(() => {
    const github = connectionsIn(components as any[], GITHUB).filter((c) => fits(c, GITHUB));
    const its = github.find((c) => (components.find((x) => x.attributes?.resource_key === c.key)?.attributes?.token_env_var ?? 'GITHUB_TOKEN') === own.context_github_token_env_var) ?? (github.length === 1 ? github[0] : undefined);
    return { where: own.context_repo ? 'github' : 'project', connection: its?.key ?? '', repo: own.context_repo ?? '', folder: own.context_path ?? 'context' };
  });
  const [asPull, setAsPull] = useState(false);
  const [pull, setPull] = useState<string | null>(null);
  const sent = useRef('');
  const [page, setPage] = useState<Page>('tables');
  const [ticked, setTicked] = useState<Set<string> | null>(null);
  const [tables, setTables] = useState<AgentTable[]>([]);
  const [numbers, setNumbers] = useState<KeyNumber[]>(() => (own.metrics ?? []).map(numberFrom));
  // Where the key numbers on screen were read from.
  const [read, setRead] = useState(own.context_repo ? '' : 'project');
  const [tool, setTool] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const open = useRef(true);
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);

  const { data: found, error, isFetching, refetch } = useQuery({
    queryKey: ['watch-tables', projectId, connection],
    queryFn: () => watchApi.tables(projectId, connection),
    enabled: page === 'tables', retry: false, staleTime: 60_000, refetchOnWindowFocus: false,
  });
  const client = useQueryClient();
  const github = keep.where === 'github';
  const branch = keep.repo === own.context_repo ? own.context_ref ?? '' : '';
  const notesKey = ['table-notes', projectId, keep.connection, keep.repo, keep.folder];
  // Read afresh each time this opens: somebody may have changed it on GitHub.
  const kept = useQuery({
    queryKey: notesKey, queryFn: () => connectionsApi.tableNotes(projectId, { connection: keep.connection, repository: keep.repo, branch, folder: keep.folder }),
    enabled: !!keep.connection && isRepo(keep.repo), retry: false, staleTime: Infinity, gcTime: 0, refetchOnWindowFocus: false,
  });
  const notes = kept.data;
  const ready = !github || !!notes;
  const saved: Record<string, any>[] = github ? both(notes?.tables ?? [], own.tables ?? [], (a, b) => sameTable(a.table, b.table)) : own.tables ?? notes?.tables ?? [];
  const there = (found?.tables ?? []).filter(canBeRead);
  const known = (tables: Record<string, any>[]) => { const keys = new Set(tables.map((t) => tableKey(t?.table))); return there.filter((t) => keys.has(tableKey(t.schema ? `${t.schema}.${t.name}` : t.name))); };
  const picked = ticked ?? new Set(known(saved).map(tableId));
  // A repository picked after ticking brings its own tables along.
  const version = github ? notes?.version : undefined;
  useEffect(() => { if (version && notes) setTicked((t) => t && new Set([...t, ...known(notes.tables).map(tableId)])); }, [version]); // eslint-disable-line react-hooks/exhaustive-deps
  const chosen = there.filter((t) => picked.has(tableId(t)));

  const run = async (what: string, work: () => Promise<void>) => {
    setBusy(what);
    setProblem(null);
    try {
      await work();
    } catch (e) {
      if (open.current) setProblem(words(e));
    } finally {
      if (open.current) setBusy(null);
    }
  };

  const look = () => run('Reading the names of the columns…', async () => {
    const r = await watchApi.columns(projectId, connection, chosen);
    // What was typed since is kept when going back and forth.
    const typed = new Map(tables.map((t) => [tableId(t), t]));
    const source = github ? `${keep.repo}/${keep.folder}` : 'project';
    const now = withSaved(r.tables, saved);
    setTables(now.map((t) => { const was = typed.get(tableId(t)); return !was ? t : source === read ? was : { ...t, about: was.about || t.about }; }));
    if (source !== read) {
      const named = (a: { name?: string }, b: { name?: string }) => String(a.name).trim().toLowerCase() === String(b.name).trim().toLowerCase();
      const theirs = asWritten(github ? both(notes?.metrics ?? [], own.metrics ?? [], named) : own.metrics ?? notes?.metrics ?? [], now);
      setNumbers((all) => [...theirs, ...all.filter((n) => !theirs.some((t) => named(t, n)))]);
      setRead(source);
    }
    setPage('columns');
  });

  const save = () => run(had ? 'Saving…' : ADDING_HINT, async () => {
    const old = await libraryProblem(projectId, READS_TABLES);
    if (old) {
      if (!old.canUpdate) throw new Error(old.message);
      if (!(await confirmDialog(`${old.message}\n\nUpdate it now? Your other steps keep working.`, { title: 'Library update needed', confirmLabel: 'Update' }))) return;
      await update.mutateAsync();
    }
    let link = pull;
    if (github && notes) {
      const body = { tables: tableDocs(tables, saved), metrics: numbers.map((n) => metricOf(n, tables)), gone: known(notes.tables).filter((t) => !picked.has(tableId(t))).map((t) => (t.schema ? `${t.schema}.${t.name}` : t.name)) };
      // Tried again after the step below failed: it is there already.
      if (sent.current !== JSON.stringify(body)) {
        const r = await connectionsApi.saveTableNotes(projectId, { connection: keep.connection, repository: keep.repo, branch: notes.branch, folder: notes.folder, ...body, version: notes.version, pull_request: asPull });
        sent.current = JSON.stringify(body);
        client.setQueryData(notesKey, { ...notes, version: r.version });
        setPull(link = r.pull_request ?? null);
      }
    }
    const settings = tablesTool(components, connection, tables, numbers, { saved, ...(github && notes ? { place: { repo: keep.repo, branch: notes.branch, folder: notes.folder, tokenEnv: notes.token_env_var } } : {}) });
    const r = await addStep(projectId, TABLES_TOOL, settings, !!had);
    if (!r.assets_regenerated) throw new Error(r.regenerate_error || "Dagster couldn't load it.");
    if (r.dependency_warning) throw new Error(r.dependency_warning);
    await loadProject(projectId);
    if (onSaved) {
      if (link) notify.info('What agents should know is in a pull request. They follow it once it is merged.', { durationMs: 15_000, action: { label: 'Open it', onClick: () => window.open(link, '_blank', 'noopener') } });
      return onSaved(settings.mcp_server_resource_key);
    }
    setTool(settings.mcp_server_resource_key);
    setPage('agents');
  });

  const give = (reader: Reader, on: boolean) => run('Saving…', async () => {
    const r = await addStep(projectId, extractComponentId(reader.step.component_type), { ...reader.change(on), name: reader.step.id }, true);
    if (!r.assets_regenerated) throw new Error(r.regenerate_error || "Dagster couldn't load it.");
    await loadProject(projectId);
  });

  const change = (id: string, patch: (t: AgentTable) => AgentTable) => setTables((all) => all.map((t) => (tableId(t) === id ? patch(t) : t)));
  const nothingLeft = tables.find((t) => !t.columns.some((c) => c.shown));
  const unfinished = numbers.map((n) => numberProblem(n, tables, numbers)).find(Boolean);
  const readers = page === 'agents' ? readersIn(components, tool) : [];

  return (
    <Dialog.Root open onOpenChange={(o) => { if (!o && !busy) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-[60] bg-black/50" />
        <Dialog.Content aria-describedby={undefined} onInteractOutside={(e) => e.preventDefault()} className="fixed left-1/2 top-1/2 z-[60] flex max-h-[88vh] w-[min(46rem,94vw)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg bg-white shadow-xl">
          <div className="flex items-center justify-between border-b border-gray-200 px-5 py-3">
            <div className="min-w-0">
              <Dialog.Title className="text-base font-semibold text-gray-900">{TITLES[page]}</Dialog.Title>
              <p className="truncate text-xs text-gray-500">Use {connection} in an agent</p>
            </div>
            <button type="button" onClick={onClose} disabled={!!busy} aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100 disabled:opacity-50"><X className="h-4 w-4" /></button>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 text-sm text-gray-900">
            {page === 'tables' && (error ? (
              <p role="alert" className="break-words text-red-700">{words(error)} <button type="button" onClick={() => refetch()} className="text-primary underline">Try again</button></p>
            ) : isFetching && !found ? (
              <p className="flex items-center gap-2 text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> Looking for tables…</p>
            ) : (
              <>
                <p className="mb-3 text-gray-600">An agent can ask questions of the tables you tick, and of no others. It can’t change anything.</p>
                <PickTables tables={there} ticked={picked} setTicked={setTicked} />
                <NotesPlaceFields projectId={projectId} value={keep} onChange={(patch) => setKeep((k) => ({ ...k, ...patch, ...(patch.connection !== undefined && patch.connection !== k.connection ? { repo: '' } : {}) }))}
                  notes={notes} looking={kept.isFetching} error={kept.error ? words(kept.error) : null} onRetry={() => kept.refetch()} />
              </>
            ))}
            {page === 'columns' && (
              <>
                <p className="mb-3 text-gray-600">Say what is in each table, so the agent picks the right one. Untick a column to keep it from the agent.</p>
                <ul className="space-y-3">{tables.map((t) => <TableCard key={tableId(t)} table={t} open={tables.length <= 2} onChange={(patch) => change(tableId(t), patch)} />)}</ul>
                <KeyNumbers tables={tables} numbers={numbers} onChange={setNumbers} />
                <div className="mt-6 border-t border-gray-200 pt-3 text-gray-600">
                  {github ? <>This is kept in {keep.repo}{keep.folder && `, in the folder ${keep.folder}`}. An agent reads it from there each time.
                    <label className="mt-1.5 flex items-center gap-2 text-gray-900"><input type="checkbox" checked={asPull} onChange={(e) => setAsPull(e.target.checked)} /> Send changes as a pull request, so somebody can check them first</label></>
                    : <>This is kept in this project. <button type="button" disabled={!!busy} onClick={() => { setKeep((k) => ({ ...k, where: 'github' })); setPage('tables'); }} className="text-primary hover:underline">Keep it in GitHub instead</button></>}
                </div>
              </>
            )}
            {page === 'agents' && (
              <>
                <p className="mb-4 flex items-start gap-2"><CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-green-600" /> {github ? <span>What agents should know is {pull ? <>in <a href={pull} target="_blank" rel="noreferrer" className="text-primary underline">a pull request</a>. They follow it once it is merged.</> : <>saved in {keep.repo}.</>} </span> : `Saved in this project as ${tool}. `}{readers.length ? 'An agent uses it once you tick it here.' : 'There is no agent here yet that looks things up.'}</p>
                {readers.length > 0 && (
                  <ul className="mb-4 divide-y divide-gray-100 rounded-md border border-gray-200">
                    {readers.map((r) => (
                      <li key={r.id}>
                        <label className="flex cursor-pointer items-center gap-2.5 px-3 py-2 hover:bg-gray-50">
                          <input type="checkbox" checked={r.on} disabled={!!busy} onChange={(e) => give(r, e.target.checked)} />
                          <Bot className="h-4 w-4 shrink-0 text-violet-600" /><span className="truncate">{r.label}</span>
                        </label>
                      </li>
                    ))}
                  </ul>
                )}
                {onNewAgent && <button type="button" disabled={!!busy} onClick={() => onNewAgent(tool)} className="flex items-center gap-1.5 rounded-md border border-gray-300 px-3 py-1.5 hover:bg-gray-50 disabled:opacity-50"><Plus className="h-4 w-4" /> Make a new agent that uses it</button>}
              </>
            )}
            {problem && <p role="alert" className="mt-3 whitespace-pre-wrap break-words text-red-700">{problem}</p>}
          </div>

          <div className="flex items-center justify-end gap-2 border-t border-gray-200 px-5 py-3 text-sm">
            {busy ? <span role="status" className="mr-auto text-xs text-gray-500">{busy}</span> : page === 'columns' && (nothingLeft || unfinished) && <span className="mr-auto text-xs text-amber-700">{nothingLeft ? `${nothingLeft.name} has no column left to read.` : unfinished}</span>}
            {page === 'columns' && <BackButton inFooter disabled={!!busy} onClick={() => { setProblem(null); setPage('tables'); }} />}
            {page === 'tables' && <button type="button" disabled={!!busy || !chosen.length || chosen.length > MOST || !ready || kept.isFetching} onClick={look} className={MAIN}>{busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{chosen.length > MOST ? `Pick up to ${MOST}` : !chosen.length ? 'Pick a table' : ready ? 'Next' : 'Pick a repository'}</button>}
            {page === 'columns' && <button type="button" disabled={!!busy || !!nothingLeft || !!unfinished} onClick={save} className={MAIN}>{busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{!github ? 'Save' : asPull ? 'Send pull request' : 'Save to GitHub'}</button>}
            {page === 'agents' && <button type="button" disabled={!!busy} onClick={onClose} className={MAIN}>Done</button>}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function TableCard({ table, open: first, onChange }: { table: AgentTable; open: boolean; onChange: (patch: (t: AgentTable) => AgentTable) => void }) {
  const [open, setOpen] = useState(first);
  const left = table.columns.filter((c) => !c.shown);
  return (
    <li className="rounded-md border border-gray-200 px-3 py-2.5">
      <div className="font-medium">{table.name} {table.schema && <span className="font-normal text-gray-500">in {table.schema}</span>}</div>
      <input value={table.about} onChange={(e) => onChange((t) => ({ ...t, about: e.target.value }))} aria-label={`What is in ${table.name}`} placeholder="What is in it? For example: one row for each order, amounts in euros" className="mt-1.5 w-full rounded-md border border-gray-300 px-2.5 py-1.5" />
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="mt-2 flex items-center gap-1 text-xs text-gray-600 hover:text-gray-900">
        <ChevronRight className={`h-3.5 w-3.5 transition-transform ${open ? 'rotate-90' : ''}`} /> {table.columns.length} columns{left.length > 0 && `, not ${left.slice(0, 3).map((c) => c.name).join(', ')}${left.length > 3 ? ` and ${left.length - 3} more` : ''}`}
      </button>
      {open && (
        <ul className="mt-1.5 grid max-h-52 grid-cols-2 gap-x-4 gap-y-1 overflow-y-auto sm:grid-cols-3">
          {table.columns.map((c) => (
            <li key={c.name}>
              <label className="flex items-center gap-2 text-xs" title={`${c.name} (${c.type})`}>
                <input type="checkbox" checked={c.shown} onChange={(e) => onChange((t) => ({ ...t, columns: t.columns.map((x) => (x.name === c.name ? { ...x, shown: e.target.checked } : x)) }))} />
                <span className="truncate">{c.name}</span>
              </label>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}
