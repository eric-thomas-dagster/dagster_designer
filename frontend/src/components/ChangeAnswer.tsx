import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { isOlder } from '@/lib/agentLookups';
import { useProjectStore } from '@/hooks/useProject';
import { stepsOf } from '@/lib/agentFlow';
import { isKept, keepTold, type Told } from '@/lib/agentTry';
import { CHANGE_SINCE, followsInstructions } from '@/lib/changeAnswer';
import { friendlyError } from '@/lib/friendlyError';
import { extractMaterializeErrorMessage } from '@/lib/materializeError';
import { useLibraryVersion, useUpgradeLibrary } from '@/lib/libraryVersion';
import { INPUT_TAG } from '@/lib/agentTriggers';
import { agentsApi, projectsApi, type AgentLastRun } from '@/services/api';
import { madeBy } from './AgentRun';

type Settings = Record<string, any>;

/** Tells an agent what to change in what it made in a run, now or in every run from now on. */
export function ChangeAnswer({ projectId, component, attributes, step, last, onKeep }: {
  projectId: string;
  component: string;
  attributes: Settings;
  step: string;
  last: AgentLastRun;
  /** Opens the agent with these settings, to look at and save. */
  onKeep: (attributes: Settings) => void;
}) {
  const [words, setWords] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<Told | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const loadProject = useProjectStore((s) => s.loadProject);
  const refresh = useQueryClient();
  const { data: version } = useLibraryVersion(projectId);
  const update = useUpgradeLibrary(projectId);
  const op = stepsOf(attributes).find((s) => s.id === step)?.op;
  if (!followsInstructions(op) || last.steps[step]?.state !== 'done') return null;
  const newEnough = (v?: string | null) => !!v && !isOlder(v, CHANGE_SINCE);
  const can = newEnough(version?.installed) && !attributes.per_step_ops;
  const keep = (told: Told) => onKeep({ ...attributes, steps: keepTold(stepsOf(attributes), told) });
  const send = async () => {
    const told = { step, words: words.trim() };
    if (!told.words || busy) return;
    setBusy(true); setProblem(null); setDone(null);
    try {
      const { config } = await agentsApi.change(projectId, component, step, told.words);
      const r = await projectsApi.materialize(projectId, madeBy(attributes), config, last.input ? { [attributes.run_input_tag || INPUT_TAG]: last.input } : undefined, last.partition ?? undefined);
      if (!r.success) throw new Error(extractMaterializeErrorMessage(r.stdout, r.stderr) || r.message);
      setDone(told); setWords('');
      void refresh.invalidateQueries({ queryKey: ['agent-last-run', projectId] });
      void refresh.invalidateQueries({ queryKey: ['agent-history', projectId] });
      void loadProject(projectId, { silent: true });
    } catch (e: any) {
      const f = friendlyError(e?.response?.data?.detail ?? e?.message ?? String(e));
      setProblem([f.summary, f.hint].filter(Boolean).join(' '));
    } finally { setBusy(false); }
  };
  return (
    <form aria-label="Change this answer" className="mt-3" onSubmit={(e) => { e.preventDefault(); void send(); }}>
      <label className="text-sm font-medium text-gray-900" htmlFor="change-answer">Something not right?</label>
      <textarea id="change-answer" rows={2} value={words} disabled={busy} onChange={(e) => setWords(e.target.value)} placeholder="Say what to change. For example: the demo is on Friday, and leave out the pricing part"
        className="mt-1 w-full rounded-md border border-gray-300 bg-white px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-gray-50" />
      <div className="mt-1.5 flex flex-wrap items-center gap-2">
        {can && <button type="submit" disabled={!words.trim() || busy} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground hover:bg-accent disabled:opacity-50">{busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />} {busy ? 'Changing it…' : 'Change it now'}</button>}
        <button type="button" disabled={!words.trim() || busy} onClick={() => keep({ step, words: words.trim() })} className="rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50">Do this every time</button>
        <span className="text-xs text-gray-500">{can ? `It changes what it already made, without starting over.${stepsOf(attributes).slice(-1)[0]?.id === step ? '' : ' The steps after it run again.'}` : 'This goes into its instructions, for the next runs.'}</span>
      </div>
      {!can && !attributes.per_step_ops && version?.upgrade_available && newEnough(version.latest) && (
        <p className="mt-1.5 text-xs text-gray-600">
          Changing what it already made needs a newer version of the component library.{' '}
          {update.isPending ? <span role="status">Updating it. This takes about a minute…</span> : <button type="button" onClick={() => update.mutate(undefined)} className="text-primary underline">Update it</button>}
        </p>
      )}
      {done && (
        <p role="status" className="mt-2 flex flex-wrap items-center gap-2 rounded bg-emerald-50 px-2.5 py-1.5 text-sm text-gray-800">
          <span className="min-w-0 flex-1 break-words">Changed: {done.words}</span>
          {!isKept(stepsOf(attributes), done) && <button type="button" onClick={() => keep(done)} className="shrink-0 text-primary hover:underline">Do this every time</button>}
        </p>
      )}
      {problem && <p role="alert" className="mt-2 text-sm text-red-700">It couldn’t be changed. {problem}</p>}
    </form>
  );
}
