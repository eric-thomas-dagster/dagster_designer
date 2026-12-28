import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertCircle, CheckCircle2, Copy, Loader2, Pencil, Plug, Trash2 } from 'lucide-react';
import { connectionsApi, projectsApi, type Connection } from '@/services/api';
import { useProjectStore } from '@/hooks/useProject';
import { connectTitle } from '@/lib/connectionTypes';
import type { ComponentInstance } from '@/types';
import { isOlder } from '@/lib/agentLookups';
import type { AgentStarter } from '@/lib/agentStarters';
import { agentWith, READS_TABLES, readsTables } from '@/lib/agentTables';
import { useLibraryVersion } from '@/lib/libraryVersion';
import { AgentPipelineBuilder } from './AgentPipelineBuilder';
import { AgentTablesDialog } from './AgentTablesDialog';
import { AgentToolsSection, ServerToolList } from './AgentTools';
import { ConnectionForm } from './ConnectionForm';
import { WatchDatabaseDialog } from './WatchDatabaseDialog';
import { ConnectionTypePicker } from './ConnectionTypePicker';
import { StepsForConnection } from './StepsForConnection';
import { confirmDialog, notify } from './Notifications';

const words = (e: any, fallback: string) => e?.response?.data?.detail || e?.message || fallback;

/** One saved account or database: whether its keys are filled in, whether it works, and who uses it. */
function ConnectionCard({ projectId, connection, onEdit, onChanged, onUse, onWatch, onAgent }: {
  projectId: string;
  connection: Connection;
  onEdit: () => void;
  onChanged: () => void;
  onUse?: () => void;
  onWatch?: () => void;
  onAgent?: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<'test' | 'remove' | string | null>(null);
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const missing = connection.keys.filter((k) => !k.filled_in);

  const saveKey = async (name: string) => {
    setBusy(name);
    try {
      await connectionsApi.saveKey(projectId, connection.step, name, values[name]);
      setValues(({ [name]: _saved, ...rest }) => rest);
      setResult(null);
      onChanged();
    } catch (e) {
      notify.error(words(e, 'The key could not be saved.'));
    } finally {
      setBusy(null);
    }
  };
  const test = async () => {
    setBusy('test');
    setResult(null);
    try {
      setResult(await connectionsApi.test(projectId, connection.step));
    } catch (e) {
      setResult({ ok: false, message: words(e, 'It could not be tried.') });
    } finally {
      setBusy(null);
    }
  };
  const remove = async () => {
    if (!(await confirmDialog(`Remove the ${connection.service} connection "${connection.connection}"? Its saved keys stay in the project.`, { confirmLabel: 'Remove', destructive: true }))) return;
    setBusy('remove');
    try {
      await projectsApi.deleteComponentInstance(projectId, connection.step);
      await useProjectStore.getState().loadProject(projectId);
      onChanged();
    } catch (e) {
      notify.error(words(e, 'It could not be removed.'));
    } finally {
      setBusy(null);
    }
  };

  return (
    <li className="rounded-lg border border-gray-200 bg-white p-4">
      <div className="flex items-start gap-3">
        <Plug className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
        <div className="min-w-0 flex-1">
          <div className="text-sm font-semibold text-gray-900">{connection.service}</div>
          <div className="truncate text-xs text-gray-500">{connection.connection}</div>
          <p className="mt-1 text-xs text-gray-600">
            {connection.used_by.length ? `Used by ${connection.used_by.join(', ')}` : 'Not used by any step yet'}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {onWatch && (
            <button type="button" onClick={onWatch} title="Check its tables, even ones nothing in this project makes" className="rounded-md border border-gray-300 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50">Watch its tables</button>
          )}
          {onUse && (
            <button type="button" onClick={onUse} className="rounded-md border border-gray-300 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50">Use in a step</button>
          )}
          {onAgent && (
            <button type="button" onClick={onAgent} title="Let an agent read tables you choose" className="rounded-md border border-gray-300 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50">Use in an agent</button>
          )}
          {connection.can_test && missing.length === 0 && (
            <button type="button" onClick={test} disabled={!!busy} className="rounded-md border border-gray-300 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-50">
              {busy === 'test' ? 'Testing…' : 'Test'}
            </button>
          )}
          <button type="button" onClick={onEdit} aria-label={`Edit ${connection.connection}`} title="Edit" className="rounded p-1.5 text-gray-500 hover:bg-gray-100">
            <Pencil className="h-3.5 w-3.5" />
          </button>
          {connection.used_by.length === 0 && (
            <button type="button" onClick={remove} disabled={!!busy} aria-label={`Remove ${connection.connection}`} title="Remove" className="rounded p-1.5 text-gray-500 hover:bg-gray-100 disabled:opacity-50">
              {busy === 'remove' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
            </button>
          )}
        </div>
      </div>

      {missing.map((k) => (
        <form key={k.name} onSubmit={(e) => { e.preventDefault(); if (values[k.name]?.trim()) saveKey(k.name); }} className="mt-3 flex items-end gap-2">
          <label className="min-w-0 flex-1 text-xs text-amber-700">
            {k.name} is still empty
            <input
              type="password"
              autoComplete="off"
              value={values[k.name] ?? ''}
              onChange={(e) => setValues((v) => ({ ...v, [k.name]: e.target.value }))}
              className="mt-1 w-full rounded-md border border-gray-300 px-2.5 py-1.5 text-sm text-gray-900"
            />
          </label>
          <button type="submit" disabled={!values[k.name]?.trim() || !!busy} className="rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground hover:opacity-90 disabled:opacity-50">
            {busy === k.name ? 'Saving…' : 'Save'}
          </button>
        </form>
      ))}

      {result && (
        <p role="status" className={`mt-3 flex items-start gap-1.5 text-xs ${result.ok ? 'text-green-700' : 'text-red-700'}`}>
          {result.ok ? <CheckCircle2 className="h-3.5 w-3.5 shrink-0" /> : <AlertCircle className="h-3.5 w-3.5 shrink-0" />}
          <span className="min-w-0 break-words">{result.message}</span>
        </p>
      )}
    </li>
  );
}

/** Databases whose tables can be checked through the connection (the backend's WATCHABLE). */
const WATCHABLE = /(Postgres|Snowflake|DuckDB)ResourceComponent$/;

/** Connections: set an account or database up once, then pick it in any step that needs it. */
export function ConnectionsPanel({ onEdit, onAddStep }: {
  /** Open the general settings form, for a connection written by hand. */
  onEdit: (component: ComponentInstance) => void;
  /** Open the form of a new step, with the connection filled in. */
  onAddStep?: (componentType: string, category: string, attributes: Record<string, unknown>) => void;
}) {
  const { currentProject, loadProject } = useProjectStore();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState<{ componentId: string; title: string; step?: string; service?: string } | null>(null);
  const [using, setUsing] = useState<Connection | null>(null);
  const [watching, setWatching] = useState<string | null>(null);
  /** The connection whose tables an agent is being given. */
  const [reading, setReading] = useState<string | null>(null);
  const [newAgent, setNewAgent] = useState<AgentStarter | null>(null);
  /** The agent tool in another project whose tools are being shown. */
  const [asked, setAsked] = useState<string | null>(null);
  const [copying, setCopying] = useState<string | null>(null);
  const projectId = currentProject?.id ?? '';
  const version = currentProject?.updated_at;
  const { data: library } = useLibraryVersion(projectId);
  const agentsCanRead = [library?.installed, library?.latest].some((v) => !!v && !isOlder(v, READS_TABLES));

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['connections', projectId, version],
    queryFn: () => connectionsApi.list(projectId),
    enabled: !!projectId,
    placeholderData: (previous) => previous,
  });
  const { data: elsewhere } = useQuery({
    queryKey: ['connections-elsewhere', projectId, version],
    queryFn: () => connectionsApi.elsewhere(projectId),
    enabled: !!projectId,
    placeholderData: (previous) => previous,
  });
  if (!currentProject) return null;

  const copy = async (from: string, step: string) => {
    setCopying(`${from}/${step}`);
    try {
      await connectionsApi.copy(projectId, from, step);
      await loadProject(projectId);
      await queryClient.invalidateQueries({ queryKey: ['connections', projectId] });
      await queryClient.invalidateQueries({ queryKey: ['connections-elsewhere', projectId] });
    } catch (e) {
      notify.error(words(e, 'The connection could not be copied.'));
    } finally {
      setCopying(null);
    }
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto max-w-3xl space-y-8 p-6">
        <section>
          <h2 className="text-base font-semibold text-gray-900">Connections</h2>
          <p className="mt-1 text-sm text-gray-600">Set up an account or database once, then pick it in any step that needs it.</p>
          {isError ? (
            <p className="mt-4 text-sm text-gray-600">
              Your connections couldn't be loaded. <button type="button" onClick={() => refetch()} className="text-primary underline">Try again</button>
            </p>
          ) : isLoading ? (
            <p className="mt-4 text-sm text-gray-500">Loading…</p>
          ) : data?.connections.length ? (
            <ul className="mt-4 space-y-3">
              {data.connections.map((c) => (
                <ConnectionCard
                  key={c.step}
                  projectId={projectId}
                  connection={c}
                  onChanged={() => refetch()}
                  onWatch={WATCHABLE.test(c.component_type) && c.keys.every((k) => k.filled_in) ? () => setWatching(c.connection) : undefined}
                  onAgent={agentsCanRead && WATCHABLE.test(c.component_type) && c.keys.every((k) => k.filled_in) ? () => setReading(c.connection) : undefined}
                  onUse={onAddStep && (() => setUsing(c))}
                  onEdit={() => {
                    if (c.catalog_id) return setOpen({ componentId: c.catalog_id, title: `${c.service} connection`, step: c.step });
                    const found = currentProject.components.find((x) => x.id === c.step); if (found) onEdit(found);
                  }}
                />
              ))}
            </ul>
          ) : (
            <p className="mt-4 rounded-lg border border-dashed border-gray-300 p-4 text-sm text-gray-500">No connections in this project yet. Add one below.</p>
          )}
        </section>

        {!!elsewhere?.connections.length && (
          <section>
            <h3 className="text-sm font-semibold text-gray-900">From your other projects</h3>
            <p className="mt-1 text-xs text-gray-500">Copies one into this project, with its saved keys.</p>
            {[elsewhere.connections.filter((c) => !c.for_agents), elsewhere.connections.filter((c) => c.for_agents)].map((list, tools) => list.length > 0 && (
              <div key={tools} className="mt-3">
                {!!tools && <h4 className="mb-1.5 text-xs font-medium text-gray-700">Tools for agents</h4>}
                <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200 bg-white" aria-label={tools ? 'Tools for agents in your other projects' : 'Connections in your other projects'}>
                  {list.map((c) => {
                    const id = `${c.project_id}/${c.step}`;
                    const same = c.service.toLowerCase() === c.connection.replace(/[_-]/g, ' ').toLowerCase();
                    return (
                      <li key={id} className="px-4 py-2.5">
                        <div className="flex items-center gap-3">
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-sm text-gray-900">{c.service} <span className="text-gray-500">{same ? '' : `${c.connection}, `}in {c.project}</span></div>
                            {c.about && <div className="truncate text-xs text-gray-600" title={c.about}>{c.about}</div>}
                          </div>
                          {c.for_agents && (
                            <button type="button" onClick={() => setAsked(asked === id ? null : id)} aria-expanded={asked === id} className="shrink-0 rounded-md border border-gray-300 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50">What it can do</button>
                          )}
                          <button type="button" onClick={() => copy(c.project_id, c.step)} disabled={!!copying} className="flex shrink-0 items-center gap-1.5 rounded-md border border-gray-300 px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-50">
                            {copying === id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Copy className="h-3.5 w-3.5" />} Use here
                          </button>
                        </div>
                        {asked === id && <div className="mt-2"><ServerToolList projectId={c.project_id} server={{ step: c.step, missing: [] }} /></div>}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </section>
        )}

        <section>
          <h3 className="text-sm font-semibold text-gray-900">Add a connection</h3>
          <div className="mt-3"><ConnectionTypePicker onPick={(c) => setOpen({ componentId: c.id, title: connectTitle(c.name), service: c.service })} /></div>
        </section>

        <AgentToolsSection project={currentProject} onEdit={(c) => (readsTables(c.attributes) ? setReading(c.attributes!.sql_resource_key) : onEdit(c))} />
      </div>
      {watching && <WatchDatabaseDialog projectId={projectId} connection={watching} onClose={() => setWatching(null)} />}
      {reading && <AgentTablesDialog projectId={projectId} connection={reading} onClose={() => setReading(null)} onNewAgent={(tool) => { setReading(null); setNewAgent(agentWith(tool)); }} />}
      {newAgent && <AgentPipelineBuilder startWith={newAgent} onClose={() => setNewAgent(null)} onAdded={() => window.dispatchEvent(new CustomEvent('designer:open-tab', { detail: 'agents' }))} />}
      {using && onAddStep && (
        <StepsForConnection projectId={projectId} connection={using} onClose={() => setUsing(null)} onPicked={(...step) => { setUsing(null); onAddStep(...step); }} />
      )}
      {open && (
        <ConnectionForm
          projectId={projectId}
          {...open}
          onClose={() => setOpen(null)}
          onSaved={() => { setOpen(null); refetch(); }}
        />
      )}
    </div>
  );
}
