import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2, Play } from 'lucide-react';
import { readable } from '@/lib/agentFlow';
import { outcomeOf } from '@/lib/agentTry';
import { friendlyError } from '@/lib/friendlyError';
import { differing } from '@/lib/whatIf';
import { agentsApi, type AgentTry } from '@/services/api';
import { Answer } from './AgentTry';

/** A changed agent run in its own copy on Dagster+: what it says there, next to what the live one said. */
export function CopyCompare({ projectId, draftId }: { projectId: string; draftId: string }) {
  const [problem, setProblem] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const { data, refetch } = useQuery({ queryKey: ['copy-compare', projectId, draftId], queryFn: () => agentsApi.comparison(projectId, draftId), refetchInterval: (q) => (q.state.data?.state === 'running' ? 4000 : false) });
  const start = async () => {
    setProblem(null);
    try { await agentsApi.compareInCopy(projectId, draftId); } catch (e: any) { setProblem(e?.response?.data?.detail || friendlyError(e?.message ?? String(e)).summary); }
    void refetch();
  };
  const running = data?.state === 'running';
  const both = data?.state === 'done' ? differing(data.steps ?? [], data.live ?? null, data.copy ?? null) : null;
  const shown = both && (all ? both.all : both.changed);
  return (
    <div className="mt-2 text-xs">
      <button type="button" disabled={running} onClick={() => void start()} className="inline-flex items-center gap-1.5 rounded-md border border-violet-300 bg-violet-50 px-2.5 py-1 text-xs text-violet-800 hover:bg-violet-100 disabled:opacity-60">
        {running ? <Loader2 className="h-3 w-3 animate-spin" /> : <Play className="h-3 w-3" />} {running ? 'Running in the copy…' : data?.state === 'done' ? 'Run it again and compare' : 'Run it in the copy and compare'}
      </button>
      <p className="mt-1 text-gray-600">The whole agent runs, with its real tools: if it sends something, it is really sent. It costs about as much as one run.</p>
      {(problem || data?.state === 'failed') && <p role="alert" className="mt-1 whitespace-pre-wrap break-words text-red-700">{problem ?? data?.error} {data?.open && <a href={data.open} target="_blank" rel="noreferrer" className="text-primary underline">See the run</a>}</p>}
      {shown && (
        <div className="mt-2 space-y-3">
          {!shown.length && <p className="text-gray-700">{both.all.length ? 'Every step gave the same answer.' : 'Neither has answers to compare.'}</p>}
          {shown.map((id) => (
            <section key={id} aria-label={readable(id)}>
              <h4 className="mb-1 text-sm font-medium text-gray-900">{readable(id)}</h4>
              <div className="grid grid-cols-2 gap-2">
                <Side title="Live now" step={data!.live?.steps[id]} />
                <Side title="With your change" step={data!.copy?.steps[id]} mark />
              </div>
            </section>
          ))}
          {both.changed.length !== both.all.length && <button type="button" onClick={() => setAll(!all)} className="text-primary hover:underline">{all ? 'Only what is different' : 'Show every step'}</button>}
        </div>
      )}
    </div>
  );
}

const Side = ({ title, step, mark }: { title: string; step?: AgentTry['steps'][string]; mark?: boolean }) => (
  <div className={`min-w-0 rounded-md border p-2 text-sm ${mark ? 'border-violet-300' : 'border-gray-200'}`}>
    <p className="text-xs text-gray-500"><b className="font-medium text-gray-900">{title}</b>{step && ` · ${outcomeOf(step)}`}</p>
    {step?.text ? <Answer text={step.text} cut={step.cut} /> : <p className="mt-1 text-xs text-gray-500">{step ? '' : 'It didn’t get to this step.'}</p>}
  </div>
);
