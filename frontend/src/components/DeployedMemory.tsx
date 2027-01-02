import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Brain, Loader2 } from 'lucide-react';
import { readable } from '@/lib/agentFlow';
import { friendlyError } from '@/lib/friendlyError';
import { openDrafts } from '@/lib/livePlace';
import { agentsApi, type DeployedAgent } from '@/services/api';
import { INPUT_CLASS } from './AgentFields';
import { ableTo, usingIt, withMemory, withoutMemory } from './AgentMemory';
import { useSettings } from './DeployedParts';

const BUTTON = 'inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-50';

/** Whether a live agent remembers the people it talks to. Turning it on or off is a change to its repository, so it becomes a draft. */
export function DeployedMemory({ projectId, agent }: { projectId: string; agent: DeployedAgent }) {
  const { data: settings } = useSettings(projectId, agent);
  const able = settings ? ableTo(settings) : [];
  const { data: memory } = useQuery({ queryKey: ['deployed-memory', projectId, agent.code_location], queryFn: () => agentsApi.deployedMemory(projectId, agent.code_location), enabled: able.length > 0, staleTime: 5 * 60_000, retry: false });
  const [picked, setPicked] = useState('');
  const [where, setWhere] = useState<string | null>(null);
  const keep = useMutation({
    mutationFn: ({ steps, to = '' }: { steps: unknown[]; to?: string }) => agentsApi.draftDeployedMemory(projectId, { code_location: agent.code_location, agent: agent.name, steps, storage_uri: to }),
    onSuccess: () => { setWhere(null); openDrafts(); },
  });
  if (!settings || !memory || !able.length) return null;
  const using = usingIt(settings, memory.server);
  const step = able.find((s) => s.id === picked) ?? able[able.length - 1];
  const turnOn = (to?: string) => keep.mutate({ steps: withMemory(settings, step.id, memory.server), to });
  const busy = keep.isPending;
  return (
    <section aria-label="Memory" className="flex gap-3 rounded-lg border border-gray-200 bg-white p-4">
      <Brain className="mt-0.5 h-4 w-4 flex-shrink-0 text-violet-600" aria-hidden />
      <div className="min-w-0 flex-1 text-sm">
        <h3 className="font-semibold text-gray-900">Memory</h3>
        <p className="text-xs text-gray-500">What people tell it, such as their name or what they prefer, for next time. Each person in Slack or Teams has their own.</p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          {using.length > 0 ? <>
            <span>It remembers people, in {using.map((s) => `“${readable(s.id)}”`).join(', ')}.{memory.where && ` Kept in ${memory.where}.`}</span>
            <button type="button" disabled={busy} onClick={() => keep.mutate({ steps: withoutMemory(settings, memory.server) })} className={BUTTON}>{busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Draft it without memory</button>
          </> : where === null ? <>
            <span>It starts afresh every time.</span>
            {able.length > 1 && <select aria-label="Which step remembers" value={step.id} onChange={(e) => setPicked(e.target.value)} className={`${INPUT_CLASS} !w-auto`}>{able.map((s) => <option key={s.id} value={s.id}>{readable(s.id)}</option>)}</select>}
            <button type="button" disabled={busy} onClick={() => (memory.where === null ? setWhere('') : turnOn())} className={BUTTON}>{busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Let it remember people</button>
          </> : (
            <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); turnOn(where.trim()); }}>
              <input aria-label="Where to keep it" autoFocus value={where} onChange={(e) => setWhere(e.target.value)} placeholder="s3://my-bucket/agent_memory" className={`${INPUT_CLASS} !w-80`} />
              <button type="submit" disabled={busy || !where.trim()} className={BUTTON}>{busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Save as a draft</button>
              <button type="button" disabled={busy} onClick={() => { setWhere(null); keep.reset(); }} className="text-sm text-gray-600 hover:underline">Cancel</button>
              <span className="basis-full text-xs text-gray-500">Amazon S3 (s3://), Google Cloud Storage (gs://) or Azure (az://), where this project on Dagster+ may write. Its agents share it.</span>
            </form>
          )}
        </div>
        {keep.error && <p role="alert" className="mt-2 text-red-700">{friendlyError((keep.error as any)?.response?.data?.detail ?? (keep.error as Error).message).summary}</p>}
      </div>
    </section>
  );
}
