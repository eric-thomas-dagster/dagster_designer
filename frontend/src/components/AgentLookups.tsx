import { useContext, useState } from 'react';
import { Loader2, Plus } from 'lucide-react';
import { useLiveAgent } from '@/lib/liveAgent';
import { NewOnPlus } from '@/lib/livePlace';
import { useProjectStore } from '@/hooks/useProject';
import { ADDING_HINT } from '@/lib/addStep';
import { FILES, FILES_LIBRARY, libraryProblem, limitOf, lookupsIn, prefixOf, RUNS, runsOf, saveTool, toolFor, toolSettings, usesTool, withLimit, withLookup, type Lookup } from '@/lib/agentLookups';
import { readable } from '@/lib/agentFlow';
import { friendlyError } from '@/lib/friendlyError';
import { useUpgradeLibrary } from '@/lib/libraryVersion';
import { TABLES_TOOL } from '@/lib/agentTables';
import type { ToolServer } from '@/services/api';
import { readsSlack } from '@/lib/agentSlack';
import { AddAgentTools, ServerToolList, useAgentTools } from './AgentTools';
import { confirmDialog } from './Notifications';

/** Sets up the search tool of a knowledge base or graph the first time an agent uses it, asking first when the project's library has to be updated. */
export function useLookupTool() {
  const project = useProjectStore((s) => s.currentProject);
  const loadProject = useProjectStore((s) => s.loadProject);
  const update = useUpgradeLibrary(project?.id);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  /** Calls `use` with the tool's name once it's there. */
  const setUp = async (lookup: Lookup, use: (tool: string) => void) => {
    if (!project) return;
    setProblem(null);
    if (toolFor(project.components, lookup) && lookup.kind !== 'files') return use(toolSettings(project.components, lookup).mcp_server_resource_key);
    setBusy(lookup.assetName);
    try {
      const old = await libraryProblem(project.id, lookup.kind === 'files' ? FILES_LIBRARY : undefined);
      if (old) {
        if (!old.canUpdate) throw new Error(old.message);
        if (!(await confirmDialog(`${old.message}\n\nUpdate it now? Your other steps keep working.`, { title: 'Library update needed' }))) return;
        await update.mutateAsync();
      }
      if (toolFor(project.components, lookup)) return use(toolSettings(project.components, lookup).mcp_server_resource_key);
      use(await saveTool(project.id, project.components, lookup));
      await loadProject(project.id);
    } catch (e: any) {
      const f = friendlyError(e?.message ?? String(e));
      setProblem([f.summary, f.hint].filter(Boolean).join(' '));
    } finally {
      setBusy(null);
    }
  };
  return { busy, problem, setProblem, setUp };
}

/** The knowledge bases and graphs an agent may look things up in. Ticking one sets up its search tool. */
export function AgentLookups({ attributes, onChange, title = 'What can it look things up in, or use?' }: {
  attributes: Record<string, any>;
  title?: string;
  onChange: (changed: Record<string, any>) => void;
}) {
  const project = useProjectStore((s) => s.currentProject);
  const { busy, problem, setProblem, setUp } = useLookupTool();
  /** With what: the list, or the tables of a database straight away. */
  const [adding, setAdding] = useState<'any' | 'tables' | null>(null);
  const { data: registered, isError, refetch } = useAgentTools(project);
  const live = useLiveAgent();
  const isNew = useContext(NewOnPlus);
  if (!project) return null;
  // For a new one on Dagster+ these go in the same pull request, so there is nothing to set up yet.
  const lookups = live ? (isNew ? [RUNS, FILES].filter((l) => !registered?.servers.some((s) => s.name === toolSettings([], l).mcp_server_resource_key)) : []) : [...lookupsIn(project.components), runsOf(project), FILES];

  const toggle = (lookup: Lookup, on: boolean) => {
    if (on && live) return onChange(withLookup(attributes, toolSettings([], lookup).mcp_server_resource_key, true));
    if (on) return void setUp(lookup, (tool) => onChange(withLookup(attributes, tool, true)));
    setProblem(null);
    onChange(withLookup(attributes, toolSettings(project.components, lookup).mcp_server_resource_key, false));
  };

  return (
    <fieldset disabled={!!busy} className="min-w-0">
      <legend className="text-sm font-medium text-gray-700 mb-1">{title}</legend>
      <div className="space-y-1">
          {lookups.map((l) => (
            <div key={`${l.kind}:${l.assetName}`}>
              <label className="flex items-center gap-2 text-sm text-gray-800">
                {busy === l.assetName ? <Loader2 className="w-3.5 h-3.5 animate-spin text-gray-400" /> : (
                  <input type="checkbox" checked={usesTool(attributes, toolSettings(project.components, l).mcp_server_resource_key)} onChange={(e) => toggle(l, e.target.checked)} />
                )}
                <span className="flex-1 truncate" title={l.assetName}>{readable(l.assetName)}</span>
                <span className="text-xs text-gray-500">{{ graph: 'Knowledge graph', knowledge: 'Knowledge base', runs: 'What ran, what failed', files: 'Charts, PDF, Word, Excel, PowerPoint' }[l.kind]}</span>
              </label>
              {l.kind === 'files' && usesTool(attributes, toolSettings(project.components, l).mcp_server_resource_key) && <p className="ml-6 text-xs text-gray-600">What it makes is posted with its answer in Slack or Teams. A Slack app needs the permission <code>files:write</code> for it.</p>}
            </div>
          ))}
        {registered?.servers.filter((s) => !readsSlack(project.components, s.name)).map((s) => {
          const prefix = prefixOf(project.components, { server_resource_key: s.name });
          const on = usesTool(attributes, s.name);
          return (
            <div key={s.step}>
              <label className="flex items-center gap-2 text-sm text-gray-800">
                <input type="checkbox" checked={on} onChange={(e) => onChange(withLookup(attributes, s.name, e.target.checked, prefix))} />
                <span className="flex-1 truncate" title={s.name}>{readable(s.name)}</span>
                <span className="text-xs text-gray-500">{s.service.toLowerCase() === s.name.replace(/[_-]/g, ' ').toLowerCase() ? s.about : s.service}</span>
              </label>
              {on && live && limitOf(attributes, prefix) && <p className="mb-1 ml-6 text-xs text-gray-600">It may use only {limitOf(attributes, prefix)!.join(', ')}.</p>}
              {on && !live && <Limit projectId={project.id} server={s} chosen={limitOf(attributes, prefix)} onChange={(tools) => onChange(withLimit(project.components, attributes, prefix, tools))} />}
            </div>
          );
        })}
      </div>
      {live && !registered && (isError ? <p className="text-xs text-gray-600">Its tools couldn’t be read from Dagster+. The ones it has stay as they are. <button type="button" onClick={() => void refetch()} className="text-primary underline">Try again</button></p> : <p role="status" className="text-xs text-gray-500">Asking Dagster+ which tools there are…</p>)}
      {live && registered?.servers.length === 0 && <p className="text-xs text-gray-500">{live} has no tools for agents yet. Add one under Connections.</p>}
      {registered && !live && (
        <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1">
          {([['tables', 'Add tables from a database'], ['any', 'Add other tools']] as const).map(([what, label]) => (
            <button key={what} type="button" onClick={() => setAdding(what)} className="inline-flex items-center gap-1 text-xs text-primary hover:underline"><Plus className="h-3 w-3" /> {label}</button>
          ))}
        </div>
      )}
      {adding && registered && (
        <AddAgentTools project={project} offered={registered.offered} servers={registered.servers} start={adding === 'tables' ? TABLES_TOOL : undefined} onClose={() => setAdding(null)} onAdded={(name) => { setAdding(null); onChange(withLookup(attributes, name, true)); }} />
      )}
      {!live && lookupsIn(project.components).length === 0 && <p className="mt-1 text-xs text-gray-500">Knowledge bases and graphs you make under Templates show up here too.</p>}
      {busy && <p className="mt-1 text-xs text-gray-500">{ADDING_HINT}</p>}
      {problem && <p role="alert" className="mt-1 text-xs text-red-700 whitespace-pre-wrap break-words">{problem}</p>}
    </fieldset>
  );
}

/** Which of a server's tools the agent may use: all of them, or only the ticked ones. */
function Limit({ projectId, server, chosen, onChange }: {
  projectId: string;
  server: ToolServer;
  /** Null when it may use them all. */
  chosen: string[] | null;
  onChange: (tools: string[] | null) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="ml-6 mb-1 text-xs text-gray-600">
      It may use {chosen ? `${chosen.length} of its tools` : 'all of its tools'}.{' '}
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="text-primary hover:underline">{open ? 'Done' : 'Choose'}</button>
      {open && (
        <div className="mt-1.5 rounded border border-gray-200 p-2">
          <ServerToolList projectId={projectId} server={server}>
            {(tools) => {
              const all = tools.map((t) => t.name);
              const reading = tools.filter((t) => t.read_only).map((t) => t.name);
              const now = chosen ?? all;
              const set = (next: string[]) => onChange(next.length === all.length ? null : next);
              return (
                <>
                  <div className="mb-1.5 flex gap-3">
                    <button type="button" onClick={() => onChange(null)} className="text-primary hover:underline">All</button>
                    {reading.length > 0 && reading.length < all.length && <button type="button" onClick={() => set(reading)} className="text-primary hover:underline">Only the ones that just read</button>}
                  </div>
                  <ul className="max-h-56 space-y-1 overflow-y-auto">
                    {tools.map((t) => {
                      const on = now.includes(t.name);
                      return (
                        <li key={t.name}>
                          <label className="flex items-start gap-2" title={t.description}>
                            {/* With none left, untick the server itself. */}
                            <input type="checkbox" className="mt-0.5" checked={on} disabled={on && now.length === 1} onChange={(e) => set(e.target.checked ? [...now, t.name] : now.filter((n) => n !== t.name))} />
                            <span className="min-w-0"><span className="text-gray-900">{t.name}</span> {t.description.split('\n')[0].slice(0, 90)}</span>
                          </label>
                        </li>
                      );
                    })}
                  </ul>
                </>
              );
            }}
          </ServerToolList>
        </div>
      )}
    </div>
  );
}
