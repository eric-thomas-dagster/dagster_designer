import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, Circle, Info, Loader2 } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import type { Step } from '@/lib/agentFlow';
import { ENVIRONMENT_SINCE } from '@/lib/agentEnvironment';
import { libraryProblem, prefixOf, withLookup } from '@/lib/agentLookups';
import { lookerOf, withLooker } from '@/lib/doneBy';
import { useUpgradeLibrary } from '@/lib/libraryVersion';
import { leftToSet, programsOf, type Left } from '@/lib/taskSetup';
import { PULLS_SINCE } from '@/lib/workPlace';
import { claudeTasksApi, connectionsApi } from '@/services/api';
import { AccountsField } from './AccountsField';
import { useAgentTools } from './AgentTools';
import { accountIn, useClaudeAccounts } from './ClaudeAccountPicker';
import { WorkPlace } from './WorkPlace';
import { KeyFromPlus } from './KeyFromPlus';

type Settings = Record<string, any>;
const ICON = { done: <Check className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" aria-label="Done" />, todo: <Circle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" aria-label="To do" />, know: <Info className="mt-0.5 h-4 w-4 shrink-0 text-gray-500" aria-label="Good to know" /> };
type AccountBy = Extract<NonNullable<Left['by']>, { kind: 'account' }>;
const LINK = 'text-primary hover:underline';

/** Everything a brought-over task needs here, with what sets it up next to it. */
export function TaskSetup({ step, set }: { step: Step; set: (change: Settings) => void }) {
  const project = useProjectStore((s) => s.currentProject);
  const id = project?.id ?? '', live = !!project?.is_dagster_plus;
  const claude = step.op === 'claude_code';
  const account = accountIn(useClaudeAccounts().data, step.claude_account_folder);
  const { data: connectors, isLoading: asking } = useQuery({ queryKey: ['claude-connectors', account?.id ?? ''], queryFn: () => claudeTasksApi.connectors(account?.id), enabled: claude && (!step.claude_account_folder || !!account?.signed_in), staleTime: 10 * 60_000, retry: false });
  const { data: tools } = useAgentTools(project);
  const { data: keys } = useQuery({ queryKey: ['saved-keys', id], queryFn: () => connectionsApi.keys(id), enabled: !!id });
  const programs = programsOf(step);
  const { data: found } = useQuery({ queryKey: ['programs-here', programs.join()], queryFn: () => claudeTasksApi.programs(programs), enabled: programs.length > 0 && !live, retry: 1 });
  const since = step.repository_pull_requests ? PULLS_SINCE : ENVIRONMENT_SINCE;
  const { data: old, refetch } = useQuery({ queryKey: ['library-problem', id, since], queryFn: () => libraryProblem(id, since), enabled: !!id, staleTime: 60_000 });
  const update = useUpgradeLibrary(id);
  const [open, setOpen] = useState<string | null>(null);

  const [skipped, setSkipped] = useState<string[]>([]);
  const all = leftToSet(step, { connectors, servers: tools?.servers, keys: keys?.keys, found, live });
  const list = all.filter((l) => l.state !== 'todo' || !skipped.includes(l.id));
  if (!all.length && !old) return null;
  const todo = list.filter((l) => l.state === 'todo').length + (old ? 1 : 0);
  const accounts = (by: AccountBy, names: string[]) => {
    const mine = (tools?.servers ?? []).filter((s) => (s.sign_in?.form ?? s.form) === by.form).map((s) => s.name);
    let ours = lookerOf(step);
    for (const n of new Set([...mine, ...names])) if (names.includes(n) !== by.chosen.includes(n)) ours = { ...ours, ...withLookup(ours, n, names.includes(n), prefixOf(project?.components ?? [], { server_resource_key: n })) };
    set(withLooker(step, ours));
  };

  return (
    <section aria-label="What it needs" className="rounded-lg border border-gray-200 bg-gray-50 px-4 py-3">
      <h4 className="flex items-center gap-2 text-sm font-semibold text-gray-900">What it needs here {asking && <Loader2 className="h-3.5 w-3.5 animate-spin text-gray-400" aria-label="Asking Claude what is connected to it" />}
        <span role="status" className={`ml-auto text-xs font-normal ${todo ? 'text-amber-800' : 'text-emerald-700'}`}>{todo ? `${todo} to do` : 'All set'}</span></h4>
      <ul className="mt-2 divide-y divide-gray-200 text-sm text-gray-700">
        {old && (
          <li className="flex items-start gap-2 py-2">{ICON.todo}
            <span><span className="font-medium text-gray-900">Component library.</span> {old.message}{' '}
              {old.canUpdate && (update.isPending ? <span role="status">Updating it. This takes about a minute…</span> : <button type="button" onClick={() => update.mutate(undefined, { onSuccess: () => void refetch() })} className={LINK}>Update it</button>)}
              {update.isError && <span role="alert" className="block text-red-700">It couldn’t be updated: {(update.error as Error).message}</span>}
            </span>
          </li>
        )}
        {list.map((l) => (
          <li key={l.id} className="flex items-start gap-2 py-2">{ICON[l.state]}
            <div className="min-w-0 flex-1">
              <span className="break-words font-medium text-gray-900">{l.label}.</span> {l.text}{' '}
              {l.by?.kind === 'link' && <a href={l.by.url} target="_blank" rel="noreferrer" className={LINK}>{l.by.words}</a>}
              {l.by?.kind === 'change' && <button type="button" onClick={() => set((l.by as { change: Settings }).change)} className={LINK}>{l.by.words}</button>}
              {l.state === 'done' && (l.by?.kind === 'place' || l.by?.kind === 'account') && <button type="button" aria-expanded={open === l.id} onClick={() => setOpen(open === l.id ? null : l.id)} className={LINK}>{open === l.id ? 'Close' : 'Change'}</button>}
              {l.by?.kind === 'account' && (l.state === 'todo' || open === l.id) && <div className="mt-1"><AccountsField signIn={l.by.form} service={l.by.service} changes={l.by.changes} value={l.by.chosen} onChange={(names) => accounts(l.by as AccountBy, names)} />{l.state === 'todo' && <button type="button" onClick={() => setSkipped([...skipped, l.id])} className="mt-1 text-xs text-gray-600 hover:underline">It doesn’t need this</button>}</div>}
              {l.by?.kind === 'place' && (l.state === 'todo' || open === l.id) && <div className="mt-1.5 bg-white"><WorkPlace step={step} set={set} changes /></div>}
              {l.by?.kind === 'key' && l.state === 'todo' && <KeyBox projectId={id} name={l.by.name} live={live} onDrop={() => set({ env_vars: (step.env_vars ?? []).filter((n: string) => n !== (l.by as { name: string }).name) })} />}
            </div>
          </li>
        ))}
      </ul>
      {skipped.length > 0 && <button type="button" onClick={() => setSkipped([])} className="mt-1 text-xs text-primary hover:underline">Show what you left out</button>}
      <p className="mt-2 text-xs text-gray-500">Read from its instructions. A key or website that only a script or Claude’s own settings mention isn’t listed: add it under Environment.</p>
    </section>
  );
}

function KeyBox({ projectId, name, live, onDrop }: { projectId: string; name: string; live: boolean; onDrop: () => void }) {
  const refresh = useQueryClient();
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const save = async () => {
    if (!value.trim() || saving) return;
    setSaving(true); setProblem(null);
    try {
      await connectionsApi.keepKey(projectId, { name, value });
      setValue('');
      await refresh.invalidateQueries({ queryKey: ['saved-keys', projectId] });
    } catch (e: any) { setProblem(e?.response?.data?.detail || 'The key could not be saved.'); } finally { setSaving(false); }
  };
  return (
    <div className="mt-1.5">
      <div className="flex flex-wrap items-center gap-2">
        {!live && <input type="password" autoComplete="off" aria-label={`Value of ${name}`} value={value} onChange={(e) => setValue(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void save(); } }} className="min-w-0 flex-1 rounded-md border border-gray-300 bg-white px-2 py-1 text-sm" />}
        {!live && <button type="button" onClick={() => void save()} disabled={!value.trim() || saving} className="rounded-md bg-primary px-3 py-1 text-sm text-primary-foreground hover:bg-accent disabled:opacity-50">{saving ? 'Saving…' : 'Save'}</button>}
        <button type="button" onClick={onDrop} className="text-xs text-gray-600 hover:underline">It doesn’t need this</button>
      </div>
      {!live && !value && <KeyFromPlus projectId={projectId} names={[name]} />}
      {problem && <p role="alert" className="mt-1 text-xs text-red-700">{problem}</p>}
    </div>
  );
}
