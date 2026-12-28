import { useEffect, useRef, useState } from 'react';
import { FileEdit, Loader2, Wrench } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { friendlyError } from '@/lib/friendlyError';
import { runsApi } from '@/services/api';
import { AiFixPanel } from './AiFixPanel';
import { ChangedLines } from './ChangedLines';
import { notify } from './Notifications';

const said = (e: any): string => (typeof e?.response?.data?.detail === 'string' ? e.response.data.detail : friendlyError(e?.message ?? String(e)).summary);

/** A way to fix a run that failed: a draft for its repository on Dagster+, or Claude Code in the project's own folder. */
export function RunFix({ projectId, runId, live, name, said: explained, signIn }: { projectId: string; runId: string; live: boolean; name: string; said: string; signIn: boolean }) {
  const [plan, setPlan] = useState<Awaited<ReturnType<typeof runsApi.planFix>> | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [here, setHere] = useState(false);
  const shown = useRef<HTMLDivElement | null>(null);
  useEffect(() => { if (plan || problem || here) shown.current?.scrollIntoView?.({ block: 'nearest' }); }, [plan, problem, here]);

  const act = async (what: string, run: () => Promise<void>) => {
    setBusy(what); setProblem(null);
    try { await run(); } catch (e) { setProblem(said(e)); } finally { setBusy(null); }
  };
  const look = () => (live ? act('Working out a fix…', async () => setPlan(await runsApi.planFix(projectId, runId, explained))) : setHere(true));
  const draft = () => act('Saving the draft…', async () => {
    await runsApi.draftFix(projectId, runId, plan!.id, `Fix ${name}`);
    setPlan(null);
    notify.success('Saved as a draft.');
    window.dispatchEvent(new CustomEvent('designer:open-drafts'));
  });

  if (here) return <div ref={shown} className="max-w-4xl"><AiFixPanel projectId={projectId} errorText={`A run of ${name} failed.\n\n${explained}`} onKept={() => void useProjectStore.getState().loadProject(projectId, { silent: true })} /></div>;
  if (live && signIn) return null;  // The note above says what is needed first.
  return (
    <div ref={shown} className="max-w-4xl space-y-2">
      {plan && (
        <div className="rounded-lg border border-gray-200 bg-white px-4 py-3 text-sm text-gray-800">
          {plan.why && <p className="mb-2">{plan.why}</p>}
          <ChangedLines plan={plan} />
          <p className="mt-2 text-xs text-gray-600">AI wrote this, so read it first. As a draft nothing is sent until you open its pull request, and nothing live changes until you merge that.</p>
        </div>
      )}
      {problem && <p role="alert" className="text-sm text-gray-800">{problem}</p>}
      {busy ? <p role="status" className="flex items-center gap-2 text-sm text-gray-600"><Loader2 className="h-4 w-4 animate-spin" aria-hidden /> {busy}</p> : (
        <div className="flex gap-2">
          {plan && <button type="button" onClick={() => void draft()} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-white hover:opacity-90"><FileEdit className="h-4 w-4" aria-hidden /> Save as a draft</button>}
          <button type="button" onClick={() => void look()} className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50"><Wrench className="h-4 w-4" aria-hidden /> {plan || problem ? 'Try another fix' : live ? 'Draft a fix' : 'Fix it'}</button>
        </div>
      )}
    </div>
  );
}
