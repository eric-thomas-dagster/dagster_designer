import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, Loader2, Pencil, Plus, Trash2, Wrench, X } from 'lucide-react';
import { readable } from '@/lib/agentFlow';
import { useLiveAgent } from '@/lib/liveAgent';
import { connectionsApi, agentToolsApi, projectsApi, type OfferedServer, type ToolServer } from '@/services/api';
import { useProjectStore } from '@/hooks/useProject';
import { readsTables, TABLES_TOOL } from '@/lib/agentTables';
import { componentVersionNote, useLibraryVersion } from '@/lib/libraryVersion';
import type { ComponentInstance, Project } from '@/types';
import { AgentDatabase } from './AgentDatabase';
import { ConnectionForm } from './ConnectionForm';
import { confirmDialog, notify } from './Notifications';
import { UseOnDagsterPlus } from './UseOnDagsterPlus';
import { WebServiceTools } from './WebServiceTools';

const words = (e: any, fallback: string) => e?.response?.data?.detail || e?.message || fallback;

/** The MCP servers a project has registered, and the ones it could add. For an agent on Dagster+: the ones its code location has. */
export function useAgentTools(project: Project | null) {
  const live = useLiveAgent();
  return useQuery({
    queryKey: ['agent-tools', project?.id, project?.updated_at, ...(live ? [live] : [])],
    queryFn: async (): ReturnType<typeof agentToolsApi.list> => {
      if (!live) return agentToolsApi.list(project!.id);
      const { connections } = await connectionsApi.live(project!.id);
      return { offered: [], servers: connections.filter((c) => c.for_agents && c.code_location === live).map((c) => ({
        step: c.name, name: c.name, service: c.service || readable(c.name), about: c.about, form: null, used_by: c.steps, missing: [], on_dagster_plus: null, sign_in: null, renewer: null,
      })) };
    },
    enabled: !!project,
    staleTime: 60_000,
    placeholderData: (previous) => previous,
  });
}

const POPULAR = [TABLES_TOOL, 'web_service', 'github_server', 'tavily_tool_server', 'notion_sign_in', 'google_calendar_sign_in', 'gmail_sign_in', 'google_drive_sign_in', 'higgsfield_sign_in', 'playwright_mcp_server', 'supabase_mcp_server', 'sentry_mcp_server', 'atlassian_mcp_server', 'other_sign_in', 'web_server', 'program_server'];

/** What the project has of a service already: another account of it can be added next to it. */
const haveOf = (servers: ToolServer[] | undefined, o: OfferedServer) => (servers ?? []).filter((s) => (s.form ?? s.sign_in?.form) === o.id && !GENERAL.includes(o.id)).map((s) => s.name);
const GENERAL = ['web_server', 'web_service', 'program_server', 'other_sign_in', TABLES_TOOL];

/** Pick a server to register, then fill in its short form. */
export function AddAgentTools({ project, offered, servers, start, onClose, onAdded, onTables }: {
  project: Project;
  offered: OfferedServer[];
  /** The ones the project has. */
  servers?: ToolServer[];
  /** Straight to this one, by its id. */
  start?: string;
  onClose: () => void;
  onAdded: (name: string) => void;
  /** Go on with the tables of this connection elsewhere, instead of here. */
  onTables?: (connection: string) => void;
}) {
  const [byHand, setByHand] = useState(false);
  const [search, setSearch] = useState('');
  const [all, setAll] = useState(false);
  const [picked, setPicked] = useState<OfferedServer | null>(() => offered.find((o) => o.id === start) ?? null);
  const { data: version } = useLibraryVersion(project.id);
  const q = search.trim().toLowerCase();
  const place = (o: OfferedServer) => (POPULAR.includes(o.id) ? POPULAR.indexOf(o.id) : POPULAR.length);
  const found = offered
    .filter((o) => !q || `${o.name} ${o.summary} ${o.id.replace(/_/g, ' ')}`.toLowerCase().includes(q))
    .sort((a, b) => place(a) - place(b) || a.name.localeCompare(b.name));
  // The ones most people want, and those they have. Searching looks through all of them.
  const shown = q || all ? found : found.filter((o) => POPULAR.includes(o.id) || haveOf(servers, o).length > 0);
  if (picked?.id === TABLES_TOOL && !byHand) {
    return <AgentDatabase projectId={project.id} onBack={() => (start ? onClose() : setPicked(null))} onByHand={() => setByHand(true)} onTables={onTables} onAdded={onAdded} />;
  }
  if (picked?.id === 'web_service') return <WebServiceTools projectId={project.id} onClose={() => setPicked(null)} onSaved={onAdded} />;
  if (picked) {
    return <ConnectionForm projectId={project.id} componentId={picked.id} title={byHand ? 'Set up a database by hand' : `Connect ${picked.name.replace(/^A(nother)? /, (m) => m.toLowerCase())}`} onClose={() => { if (byHand) setByHand(false); else setPicked(null); }} onSaved={onAdded} />;
  }
  return (
    <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50 p-4" onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } }}>
      <div role="dialog" aria-modal="true" aria-label="Add tools for agents" className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-lg bg-white shadow-xl">
        <div className="flex items-center justify-between border-b border-gray-200 px-5 py-3">
          <h2 className="text-base font-semibold text-gray-900">Add tools for agents</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100"><X className="h-4 w-4" /></button>
        </div>
        <div className="overflow-y-auto px-5 py-4">
          <input autoFocus type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder={`Search all ${offered.length}`} aria-label="Search tools" className="w-full rounded-md border border-gray-300 px-3 py-2 text-sm" />
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            {shown.map((o) => (
              <button key={o.id} type="button" onClick={() => setPicked(o)} className="rounded-lg border border-gray-200 px-3 py-2.5 text-left hover:border-primary/50 hover:bg-primary/5">
                <span className="flex items-baseline gap-2 text-sm font-medium text-gray-900">
                  {o.name}
                  {componentVersionNote(version, o.id)?.kind === 'unreleased' && <span className="text-xs font-normal text-gray-500">Next update</span>}
                </span>
                <span className="mt-0.5 block text-xs text-gray-600">{o.summary}</span>
                {haveOf(servers, o).length > 0 && <span className="mt-1 block text-xs text-violet-700">You have {haveOf(servers, o).join(', ')}. Choose it again to add another account.</span>}
              </button>
            ))}
          </div>
          {shown.length < found.length && <button type="button" onClick={() => setAll(true)} className="mt-3 text-sm text-primary hover:underline">Show {found.length - shown.length} more</button>}
          {shown.length === 0 && <p className="mt-3 text-sm text-gray-500">Nothing matches that. Anything else with an MCP server can be added by its web address, sign-in page or command.</p>}
        </div>
      </div>
    </div>
  );
}

/** What a server offers, asked of the server itself. `render` draws the list. */
export function ServerToolList({ projectId, server, children }: {
  projectId: string;
  server: Pick<ToolServer, 'step' | 'missing'>;
  children?: (tools: NonNullable<Awaited<ReturnType<typeof agentToolsApi.tools>>['tools']>) => React.ReactNode;
}) {
  const client = useQueryClient();
  const key = ['server-tools', projectId, server.step, server.missing.join()];
  const { data, isFetching, error } = useQuery({
    queryKey: key,
    queryFn: () => agentToolsApi.tools(projectId, server.step),
    staleTime: 10 * 60_000,
    retry: false,
    refetchOnWindowFocus: false,
  });
  const again = () => client.fetchQuery({ queryKey: key, queryFn: () => agentToolsApi.tools(projectId, server.step, true), staleTime: 0, retry: false }).catch(() => undefined);
  const problem = data?.error ?? (error ? words(error, 'It could not be asked.') : null);
  if (isFetching) return <p role="status" className="flex items-center gap-1.5 text-xs text-gray-500"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Asking it what it can do. The first time can take a minute.</p>;
  if (problem) {
    return (
      <p role="alert" className="flex items-start gap-1.5 text-xs text-red-700">
        <AlertCircle className="h-3.5 w-3.5 shrink-0" />
        <span className="min-w-0 break-words">{problem} <button type="button" onClick={again} className="underline">Try again</button></span>
      </p>
    );
  }
  const tools = data?.tools ?? [];
  if (children) return <>{children(tools)}</>;
  return (
    <div className="text-xs text-gray-700">
      <p className="text-green-700">It works. It offers {tools.length} {tools.length === 1 ? 'tool' : 'tools'}.</p>
      <ul className="mt-2 max-h-56 space-y-1.5 overflow-y-auto">
        {tools.map((t) => (
          <li key={t.name}><span className="font-medium text-gray-900">{t.name}</span> <span className="text-gray-600">{t.description.split('\n')[0].slice(0, 160)}</span></li>
        ))}
      </ul>
    </div>
  );
}

/** The Connections page's list of what agents can use besides the project's own data. */
export function AgentToolsSection({ project, onEdit, onTables }: { project: Project; onEdit: (component: ComponentInstance) => void; onTables: (connection: string) => void }) {
  const { data, isError, refetch } = useAgentTools(project);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<ToolServer | null>(null);
  const [publishing, setPublishing] = useState<ToolServer | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);

  const remove = async (server: ToolServer) => {
    if (!(await confirmDialog(`Remove "${server.name}"? Its saved keys stay in the project.`, { confirmLabel: 'Remove', destructive: true }))) return;
    setRemoving(server.step);
    try {
      if (server.renewer) await projectsApi.deleteComponentInstance(project.id, server.renewer);
      await projectsApi.deleteComponentInstance(project.id, server.step);
      await useProjectStore.getState().loadProject(project.id);
    } catch (e) {
      notify.error(words(e, 'It could not be removed.'));
    } finally {
      setRemoving(null);
    }
  };

  return (
    <section>
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold text-gray-900">Tools for agents</h3>
        <button type="button" disabled={!data} onClick={() => setAdding(true)} className="flex items-center gap-1 rounded-md border border-gray-300 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-50">
          <Plus className="h-3.5 w-3.5" /> Add tools
        </button>
      </div>
      <p className="mt-1 text-sm text-gray-600">An agent is a step where AI works out what to do. Tools let it do more than read your data, such as search the web or look at your GitHub issues.</p>
      {data?.servers.length === 0 && (
        <p className="mt-3 rounded-lg border border-dashed border-gray-300 p-4 text-sm text-gray-500">No tools in this project yet. Add one here, then open an agent and tick it under "What can it look things up in, or use?". You only need these if you use agents.</p>
      )}
      {isError && <p className="mt-3 text-sm text-gray-600">These couldn't be loaded. <button type="button" onClick={() => refetch()} className="text-primary underline">Try again</button></p>}
      {!!data?.servers.length && (
        <ul className="mt-3 divide-y divide-gray-100 rounded-lg border border-gray-200 bg-white">
          {data.servers.map((s) => (
            <li key={s.step} className="px-4 py-3">
              <div className="flex items-center gap-3">
                <Wrench className="h-4 w-4 shrink-0 text-primary" />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-sm text-gray-900">{s.service} {s.service.toLowerCase() !== s.name.replace(/[_-]/g, ' ').toLowerCase() && <span className="text-gray-500">{s.name}</span>}</div>
                  {s.about && <div className="truncate text-xs text-gray-600" title={s.about}>{s.about}</div>}
                  <div className="text-xs text-gray-600">{s.used_by.length ? `Used by ${s.used_by.join(', ')}` : 'No agent uses it yet. Open an agent and tick it to use it.'}</div>
                  {s.on_dagster_plus && (
                    <div className="text-xs text-gray-600">
                      {s.on_dagster_plus === 'kept' ? 'Has its own sign-in on Dagster+. ' : 'Signed in on this computer only. '}
                      {s.on_dagster_plus === 'next_update'
                        ? 'The next update of the component library lets a project on Dagster+ use it too.'
                        : <button type="button" onClick={() => setPublishing(s)} className="text-primary underline">{s.on_dagster_plus === 'kept' ? 'Sign in again there' : 'Use it on Dagster+'}</button>}
                    </div>
                  )}
                </div>
                <button type="button" onClick={() => setOpen(open === s.step ? null : s.step)} aria-expanded={open === s.step} className="rounded-md border border-gray-300 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50">
                  What it can do
                </button>
                <button
                  type="button"
                  onClick={() => { const c = project.components.find((x) => x.id === s.step); if (s.form && !readsTables(c?.attributes)) setEditing(s); else if (c) onEdit(c); }}
                  aria-label={`Edit ${s.name}`} title="Edit" className="rounded p-1.5 text-gray-500 hover:bg-gray-100"
                ><Pencil className="h-3.5 w-3.5" /></button>
                {s.used_by.length === 0 && (
                  <button type="button" disabled={!!removing} onClick={() => remove(s)} aria-label={`Remove ${s.name}`} title="Remove" className="rounded p-1.5 text-gray-500 hover:bg-gray-100 disabled:opacity-50">
                    {removing === s.step ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                  </button>
                )}
              </div>
              {open === s.step && <div className="mt-3 pl-7"><ServerToolList projectId={project.id} server={s} /></div>}
            </li>
          ))}
        </ul>
      )}
      {publishing?.sign_in && <UseOnDagsterPlus project={project} server={publishing} onClose={() => setPublishing(null)} />}
      {adding && data && <AddAgentTools project={project} offered={data.offered} servers={data.servers} onClose={() => setAdding(false)} onTables={(c) => { setAdding(false); onTables(c); }} onAdded={(name) => { setAdding(false); setOpen(null); notify.success(`${name} is ready. Tick it in the agents that may use it.`); }} />}
      {editing?.form === 'web_service' && <WebServiceTools projectId={project.id} step={editing.step} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); setOpen(null); }} />}
      {editing?.form && editing.form !== 'web_service' && <ConnectionForm projectId={project.id} componentId={editing.form} title={editing.service} step={editing.step} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); setOpen(null); }} />}
    </section>
  );
}
