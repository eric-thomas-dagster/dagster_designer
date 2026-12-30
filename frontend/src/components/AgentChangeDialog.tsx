import { useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { FileEdit, FlaskConical, Loader2, X } from 'lucide-react';
import type { AgentChange, Way } from '@/lib/agentHistory';
import { useProjectStore } from '@/hooks/useProject';
import { friendlyError } from '@/lib/friendlyError';
import { addToSandbox } from '@/lib/livePipeline';
import { agentsApi } from '@/services/api';
import { notify } from './Notifications';
import { openSettings } from './SettingsDialog';
import { ChangedLines } from './ChangedLines';

const said = (e: unknown) => (e as { response?: { data?: { detail?: string } } })?.response?.data?.detail || friendlyError((e as Error)?.message ?? String(e)).summary;

/** Another version of a live agent: pick what to change, see the lines, then make it a draft or try it in the sandbox. */
export function AgentChangeDialog({ projectId, location, agent, name, ways, better = false, title, onClose }: { projectId: string; location: string; agent: string; name: string; ways: Way[]; /** Picked already, to work better instead of cheaper. */ better?: boolean; title?: string; onClose: () => void }) {
  const offered = ways.filter((w): w is Way & { change: AgentChange } => !!w.change);
  const [picked, setPicked] = useState<number[]>(better ? offered.map((_, i) => i) : [0]);
  const [busy, setBusy] = useState<string | null>(null);
  const changes = offered.filter((_, i) => picked.includes(i)).map((w) => w.change);
  const { data: plan, error, isFetching, refetch } = useQuery({
    queryKey: ['agent-change', projectId, location, agent, changes], queryFn: () => agentsApi.planChange(projectId, { code_location: location, agent, changes }), enabled: changes.length > 0, retry: false, staleTime: 60_000,
  });
  const problem = error ? said(error) : null;
  const unread = problem ? (/sign in to github first/i.test(problem) ? 'It copies the agent’s settings from its repository. Sign in to GitHub first, so they can be read.' : 'The agent’s settings couldn’t be read from its repository, so there is nothing to copy yet.') : undefined;
  const why = unread || plan?.sandbox.problem || (!changes.length ? 'Pick a change first.' : undefined);
  const act = async (what: string, run: () => Promise<void>) => {
    setBusy(what);
    try { await run(); onClose(); } catch (e) { notify.error(said(e)); } finally { setBusy(null); }
  };
  const draft = () => act('Saving the draft…', async () => {
    await agentsApi.draftChange(projectId, { code_location: location, agent, changes, title: title ?? (better ? `Better instructions for ${name}` : `Make ${name} cheaper`) });
    window.dispatchEvent(new CustomEvent('designer:open-drafts'));
  });
  const sandbox = () => act('Copying it to the sandbox…', async () => {
    await addToSandbox(projectId, plan!.sandbox.pieces!, setBusy);
    void useProjectStore.getState().loadProject(projectId);
    notify.success(`${name} is in the sandbox. Run it there and compare its answer with the live one.`);
  });
  const ready = !!plan && !isFetching && !busy;
  return (
    <Dialog.Root open onOpenChange={(o) => { if (!o && !busy) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/40" />
        <Dialog.Content aria-describedby={undefined} className="fixed left-1/2 top-1/2 z-50 flex max-h-[85vh] w-[680px] max-w-[95vw] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg bg-white shadow-xl">
          <div className="flex items-center justify-between border-b border-gray-200 px-5 py-3">
            <Dialog.Title className="text-base font-semibold text-gray-900">{title ?? (better ? `Better instructions for ${name}` : `A cheaper version of ${name}`)}</Dialog.Title>
            <Dialog.Close aria-label="Close" disabled={!!busy} className="rounded p-1 text-gray-500 hover:bg-gray-100"><X className="h-4 w-4" /></Dialog.Close>
          </div>
          <div className="space-y-4 overflow-y-auto px-5 py-4 text-sm text-gray-800">
            <fieldset disabled={!!busy} className="space-y-2">
              <legend className="mb-1 font-medium text-gray-900">What to change</legend>
              {offered.map((w, i) => (
                <label key={w.text} className="flex items-start gap-2"><input type="checkbox" className="mt-0.5" checked={picked.includes(i)} onChange={() => setPicked(picked.includes(i) ? picked.filter((x) => x !== i) : [...picked, i])} /><span>{w.does}<span className="block text-xs text-gray-500">{w.why}</span></span></label>
              ))}
            </fieldset>
            <div>
              <h3 className="mb-1 font-medium text-gray-900">The lines that change</h3>
              {isFetching && <p role="status" className="flex items-center gap-2 text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> Reading its file on GitHub…</p>}
              {problem && !isFetching && <p role="alert" className="text-red-700">{problem.replace(" (Settings, GitHub)", "")} {/sign in to github/i.test(problem) && <button type="button" onClick={() => openSettings('github')} className="text-primary underline">Sign in</button>} <button type="button" onClick={() => void refetch()} className="text-primary underline">Try again</button></p>}
              {!changes.length && <p className="text-gray-500">Pick at least one change.</p>}
              {plan && !isFetching && changes.length > 0 && (
                <>
                  <ChangedLines plan={plan} />
                </>
              )}
            </div>
            <div className="space-y-2 text-xs text-gray-600">
              <p><b className="text-gray-900">As a draft:</b> nothing is sent until you open its pull request. Dagster+ then makes a copy to try it in, if the repository builds one for pull requests. The live agent only changes when you merge.</p>
              <p><b className="text-gray-900">In the sandbox:</b> {plan?.sandbox.problem ?? unread ?? 'the agent and everything it reads run on this computer, with the keys saved here.'}</p>
              <p>A test run uses the AI service for real, so it costs about as much as one run.</p>
            </div>
          </div>
          <div className="flex items-center justify-end gap-2 border-t border-gray-200 px-5 py-3">
            {busy && <span role="status" className="mr-auto flex items-center gap-2 text-xs text-gray-600"><Loader2 className="h-3.5 w-3.5 animate-spin" /> {busy}</span>}
            <button type="button" title={why} disabled={!ready || !plan?.sandbox.pieces || !changes.length} onClick={() => void sandbox()} className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50"><FlaskConical className="h-4 w-4" /> Try it in the sandbox</button>
            <button type="button" disabled={!ready || !changes.length} onClick={() => void draft()} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50"><FileEdit className="h-4 w-4" /> Save as a draft</button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
