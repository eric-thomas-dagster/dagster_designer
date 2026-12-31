import { useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, X } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { readable, stepsOf } from '@/lib/agentFlow';
import { money, totalsOf, type AgentRun } from '@/lib/agentHistory';
import { outOf, ratedIn } from '@/lib/agentReceipts';
import { changedLines } from '@/lib/agentTries';
import { differences, goingBack, goneSince, versionsOf, type Version } from '@/lib/agentVersions';
import { ago } from '@/lib/catalog';
import { changeStep } from '@/lib/changeStep';
import { friendlyError } from '@/lib/friendlyError';
import { agentsApi, type AgentRating, type AgentVersions as Kept } from '@/services/api';
import type { ComponentInstance } from '@/types';
import { notify } from './Notifications';
import { useRatings } from './RateAnswer';

const FEW = 3;
const LINK = 'text-xs font-medium text-primary hover:underline disabled:opacity-50';
const when = (at: number) => new Date(at * 1000).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
const said = (e: unknown) => friendlyError((e as any)?.response?.data?.detail ?? (e as Error)?.message ?? String(e)).summary;

function howItDid(runs: AgentRun[], ratings: Record<string, AgentRating> | undefined) {
  const t = totalsOf(runs), rated = ratedIn(runs, ratings);
  if (!t.runs) return <>No runs that we know of</>;
  return <>{[`${t.runs} run${t.runs === 1 ? '' : 's'}`, rated.of > 0 && `${outOf(rated)} rated good`, t.usualCost !== null && `usually ${money(t.usualCost)}${t.costKnown ? '' : ' or more'}`].filter(Boolean).join(' · ')}{t.failed > 0 && <span className="text-red-700"> · {t.failed} failed</span>}</>;
}

/** What was changed about an agent and when, how it did after that, and the way back to an earlier version.
 *  Without `agent` it runs on Dagster+: then its runs tell when it changed, and its repository isn't read. */
export function AgentVersions({ projectId, name, agent, asset, runs: known }: { projectId: string; name: string; agent?: ComponentInstance; /** What its ratings are kept under. */ asset: string; /** Missing while they aren't known. */ runs?: AgentRun[] }) {
  const cache = useQueryClient();
  const runs = known ?? [];
  const key = ['agent-versions', projectId, agent?.id];
  const { data, error, isLoading } = useQuery({ queryKey: key, queryFn: () => agentsApi.versions(projectId, agent!.id), enabled: !!agent, retry: false });
  // A change that was just saved is in its file, wherever on the page it was made.
  const seen = useRef(agent);
  useEffect(() => { if (seen.current !== agent) { seen.current = agent; void cache.invalidateQueries({ queryKey: ['agent-versions', projectId, agent?.id] }); } }, [agent, cache, projectId]);
  const ratings = useRatings(projectId)?.[asset];
  const [all, setAll] = useState(false);
  const [back, setBack] = useState<Version | null>(null);
  const keep = useMutation({ mutationFn: () => agentsApi.keepVersion(projectId, agent!.id), onSuccess: (now) => cache.setQueryData(key, now) });
  const versions = versionsOf(data, runs);
  if (isLoading || (!agent && versions.length < 2)) return null;
  // Going back to a kept one leaves nothing to keep.
  const have = !!data && (data.kept || data.versions.some((v) => !differences(v.settings, data.now.settings).length));
  // Each change Designer makes is kept by itself, unless something about the project is in the way.
  const byItself = !!data?.can_keep && !data.not_by_itself;
  const keepIt = data && !have && data.can_keep && !byItself && <button type="button" disabled={keep.isPending} title="In this project’s git repository, on this computer. Nothing is sent anywhere" onClick={() => keep.mutate()} className={LINK}>{keep.isPending ? 'Keeping it…' : 'Keep this version'}</button>;
  return (
    <section aria-label="Its history" className="rounded-lg border border-gray-200 bg-white p-4 text-sm">
      <h3 className="font-semibold text-gray-900">Its history</h3>
      {error && <p role="alert" className="mt-1 text-xs text-red-700">Its earlier versions couldn’t be read. {said(error)}</p>}
      {versions.length < 2 ? !error && <p className="mt-1 text-xs text-gray-500">{known && 'It hasn’t changed yet, as far as we know. '}{byItself ? 'Designer keeps each change it makes, so you can always go back.' : have && 'This version is kept, so you can come back to it after a change.'}{keepIt && <>Keep it as it is now, and you can come back to it after a change. {keepIt}</>}</p> : (
        <>
          <p className="text-xs text-gray-500">What was changed, and how it did after that.{byItself && ' Each change is kept in this project’s git repository, on this computer.'}{!agent && ' This comes from its runs. What it said before is in its GitHub repository.'}</p>
          <ol className="mt-2 divide-y divide-gray-100">
            {(all ? versions : versions.slice(0, FEW)).map((v) => (
              <li key={v.id} className="flex items-start gap-3 py-2.5">
                <div className="min-w-0 flex-1">
                  <p className="text-gray-900"><span title={when(v.at)}>{ago(v.at)}</span>{v.now && <span className="ml-2 rounded-full bg-emerald-50 px-2 py-0.5 text-xs text-emerald-800">Now</span>}{v.note && <span className="ml-2 text-gray-600">“{v.note}”</span>}</p>
                  {v.changes?.length ? <ul className="text-gray-700">{v.changes.map((c) => <li key={c}>{c}</li>)}</ul>
                    : <p className="text-gray-500">{!v.settings ? 'Its instructions were different. What they said wasn’t kept' : v.changes ? 'Nothing that changes what it does' : v === versions[versions.length - 1] ? 'The oldest one we know of' : 'What it was before this wasn’t kept'}</p>}
                  <p className="mt-0.5 text-xs text-gray-500">{howItDid(v.runs, ratings)}</p>
                  {v.now && keepIt && <p className="mt-1 text-xs text-gray-500">This one isn’t kept yet. Keep it, and you can come back to it later. {keepIt}</p>}
                </div>
                {data && v.settings && !v.now && differences(v.settings, data.now.settings).length > 0 && <button type="button" onClick={() => setBack(v)} aria-label={`Go back to the version of ${when(v.at)}`} className="whitespace-nowrap rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50">Go back to this one</button>}
              </li>
            ))}
          </ol>
          {versions.length > FEW && <button type="button" onClick={() => setAll(!all)} className="mt-1 text-xs text-primary hover:underline">{all ? 'Show fewer' : `Show all ${versions.length}`}</button>}
        </>
      )}
      {data?.can_keep && data.not_by_itself && <p className="mt-1 text-xs text-gray-500">{data.not_by_itself} So Designer doesn’t keep its changes by itself.</p>}
      {data && !data.kept && !data.can_keep && <p className="mt-1 text-xs text-gray-500">Earlier versions are kept with git, and this project isn’t in a git repository. So you can see when it changed, but not go back.</p>}
      {keep.error && <p role="alert" className="mt-1 text-xs text-red-700">{said(keep.error)}</p>}
      {back && data && <GoBack projectId={projectId} name={name} agent={agent!} to={back} kept={data} onKept={(now) => cache.setQueryData(key, now)} onClose={() => setBack(null)} />}
    </section>
  );
}

/** What going back changes, before it does. */
function GoBack({ projectId, name, agent, to, kept, onKept, onClose }: { projectId: string; name: string; agent: ComponentInstance; to: Version; kept: Kept; onKept: (now: Kept) => void; onClose: () => void }) {
  const then = to.settings!, now = kept.now.settings;
  const components = useProjectStore((s) => s.currentProject?.components) ?? [];
  const gone = goneSince(then, now, kept.known, components);
  const words = stepsOf(then).filter((s) => s.system_prompt && s.system_prompt !== stepsOf(now).find((n) => n.id === s.id)?.system_prompt);
  const canKeep = !!kept.not_by_itself && !kept.kept && !kept.versions.some((v) => !differences(v.settings, now).length) && kept.can_keep;
  const [keeping, setKeeping] = useState(canKeep);
  const go = useMutation({ mutationFn: async () => { if (keeping) onKept(await agentsApi.keepVersion(projectId, agent.id)); }, onSuccess: () => {
    const { attributes, remove } = goingBack(then, now);
    void changeStep(projectId, agent.id, attributes, remove).saved.then((ok) => {
      if (!ok) return; // it has said why
      const undo = goingBack(now, then);
      notify.success(`${name} is back to how it was on ${when(to.at)}.`, { durationMs: 12_000, action: { label: 'Undo', onClick: () => void changeStep(projectId, agent.id, undo.attributes, undo.remove) } });
    });
    onClose();
  } });
  return (
    <Dialog.Root open onOpenChange={(o) => { if (!o && !go.isPending) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/40" />
        <Dialog.Content aria-describedby={undefined} className="fixed left-1/2 top-1/2 z-50 flex max-h-[85vh] w-[560px] max-w-[95vw] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg bg-white shadow-xl">
          <div className="flex items-center justify-between border-b border-gray-200 px-5 py-3">
            <Dialog.Title className="text-base font-semibold text-gray-900">Go back to {when(to.at)}?</Dialog.Title>
            <Dialog.Close aria-label="Close" disabled={go.isPending} className="rounded p-1 text-gray-500 hover:bg-gray-100"><X className="h-4 w-4" /></Dialog.Close>
          </div>
          <div className="space-y-3 overflow-y-auto px-5 py-4 text-sm text-gray-800">
            <div>
              <h3 className="font-medium text-gray-900">What will be different from now</h3>
              <ul className="ml-4 list-disc">{differences(then, now).map((d) => <li key={d}>{d}</li>)}</ul>
            </div>
            {words.map((s) => { const { gone: back, added: away } = changedLines(s.system_prompt, stepsOf(now).find((n) => n.id === s.id)?.system_prompt); return (
              <ul key={s.id} aria-label={`Changed lines of ${readable(s.id)}`} className="max-h-48 space-y-1 overflow-auto text-xs">
                {away.map((l) => <li key={`- ${l}`} className="rounded bg-red-50 px-2 py-1 text-red-900"><span className="sr-only">Goes: </span><del>{l}</del></li>)}
                {back.map((l) => <li key={`+ ${l}`} className="rounded bg-emerald-50 px-2 py-1 text-emerald-900"><span className="sr-only">Comes back: </span>{l}</li>)}
              </ul>); })}
            {words.length > 0 && <details><summary className="cursor-pointer text-primary hover:underline">Read all of the instructions it goes back to</summary>{words.map((s) => <div key={s.id} className="mt-2"><h4 className="text-xs font-medium text-gray-900">{readable(s.id)}</h4><p className="max-h-48 overflow-auto whitespace-pre-wrap rounded border border-gray-200 bg-gray-50 px-3 py-2 text-xs">{s.system_prompt}</p></div>)}</details>}
            {gone.length > 0 && <p role="alert" className="rounded border border-amber-200 bg-amber-50 px-3 py-2 text-amber-900">It used {gone.join(', ')} then, and {gone.length === 1 ? 'that isn’t' : 'those aren’t'} in this project any more. Add {gone.length === 1 ? 'it' : 'them'} again first, or the agent may not work.</p>}
            {then.asset_name_prefix !== now.asset_name_prefix && <p>It keeps the name it has now.</p>}
            {canKeep && <label className="flex items-start gap-2"><input type="checkbox" className="mt-1" checked={keeping} disabled={go.isPending} onChange={(e) => setKeeping(e.target.checked)} /><span>Keep how it is now too, so you can come back to it<span className="block text-xs text-gray-500">In this project’s git repository, on this computer.</span></span></label>}
            {go.error && <p role="alert" className="text-red-700">Nothing was changed. {said(go.error)}</p>}
          </div>
          <div className="flex justify-end gap-2 border-t border-gray-200 px-5 py-3">
            <button type="button" disabled={go.isPending} onClick={onClose} className="rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50">Cancel</button>
            <button type="button" disabled={go.isPending} onClick={() => go.mutate()} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50">{go.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Go back</button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
