import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, BookOpen, Loader2, ThumbsDown, ThumbsUp } from 'lucide-react';
import { readable } from '@/lib/agentFlow';
import { ago } from '@/lib/catalog';
import { friendlyError } from '@/lib/friendlyError';
import { agentsApi, automationsApi, type DeployedKnowledge as Known } from '@/services/api';
import { AskDeployedKnowledge } from './AskDeployedKnowledge';
import { KnowledgeChecks } from './KnowledgeChecks';

const said = (e: any): string => e?.response?.data?.detail ?? friendlyError(e?.message ?? String(e)).summary;
const BUTTON = 'inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-50';
const times = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n.toLocaleString()} times`);

/** How it is used and what people thought, in a sentence or two. */
export function useOf(k: Known, days: number): string {
  if (!k.counted) return 'Nothing is counted yet. It shows up here within about a minute of being looked up.';
  if (!k.lookups && !k.ratings) return `Nothing was looked up in it in the last ${days} days.`;
  const when = k.all ? 'so far' : k.since ? `since ${new Date(k.since * 1000).toLocaleDateString([], { dateStyle: 'medium' })}` : `in the last ${days} days`;
  const looked = k.lookups ? `Looked up ${times(k.lookups)} ${when}${k.last ? `, last ${ago(k.last)}` : ''}.` : `Nothing was looked up in it ${when}.`;
  const good = k.recent?.filter((r) => r.good).length ?? 0, all = k.recent?.length ?? 0;
  if (!all) return k.ratings ? `${looked} Its answers were rated ${times(k.ratings)}.` : `${looked} Nobody rated an answer yet.`;
  return `${looked} ${all === 1 ? `The last rating was ${good ? 'good' : 'bad'}` : `Of the last ${all} ratings, ${good === all ? 'all were' : good ? `${good} ${good === 1 ? 'was' : 'were'}` : 'none were'} good`}.`;
}

/** The knowledge bases of a deployment, as its receipt store tells it on their own assets: every lookup and rating, wherever it came from. */
export function DeployedKnowledge({ projectId, days }: { projectId: string; days: number }) {
  const { data, error } = useQuery({ queryKey: ['deployed-knowledge', projectId, days], queryFn: () => agentsApi.deployedKnowledge(projectId, days), staleTime: 15_000, refetchInterval: 60_000, retry: false });
  if (error) return <p role="alert" className="text-sm text-red-700">What your agents know couldn’t be read. {said(error)}</p>;
  if (!data?.knowledge.length) return null;
  return (
    <section aria-label="What your agents know">
      <h3 className="text-sm font-semibold text-gray-900">What your agents know</h3>
      <p className="mb-2 text-xs text-gray-500">The knowledge bases in this deployment, with every lookup and rating its receipt store has, also those from Slack or a website.</p>
      {[...new Set(data.knowledge.map((k) => k.code_location))].map((l) => !data.sensors[l]?.on && <Count key={l} projectId={projectId} location={l} sensor={data.sensors[l]?.name} />)}
      <ul className="space-y-3">{data.knowledge.map((k) => {
        const counts = data.sensors[k.code_location]?.on || k.lookups > 0 || k.ratings > 0;
        return (
          <li key={`${k.code_location}/${k.asset}`} className="rounded-lg border border-gray-200 bg-white p-4 text-sm text-gray-800">
            <div className="flex items-start gap-2">
              <BookOpen className="mt-0.5 h-4 w-4 flex-shrink-0 text-violet-600" aria-hidden />
              <div className="min-w-0 flex-1">
                <p className="font-medium text-gray-900">{readable(k.asset)} <span className="text-xs font-normal text-gray-500">{k.passages ? `${k.passages.toLocaleString()} ${k.passages === 1 ? 'passage' : 'passages'}, ` : ''}in {k.code_location}</span></p>
                {!k.built ? <p className="text-gray-600">There is nothing in it yet. Run it once, and agents can use it.</p> : counts && <p className="text-gray-600">{useOf(k, days)}</p>}
              </div>
            </div>
            {k.built && k.learns && k.left_out > 0 && <p className="mt-1 pl-6 text-gray-600">{k.left_out === 1 ? 'One passage is' : `${k.left_out} passages are`} left out, because {k.left_out === 1 ? 'it keeps' : 'they keep'} being rated badly.</p>}
            {k.built && !k.learns && k.ratings > 0 && <Learn projectId={projectId} of={k} />}
            {!!k.recent?.length && (
              <ol aria-label="Last ratings, newest first" className="mt-2 flex flex-wrap gap-1 pl-6">{k.recent.map((r, i) => {
                const says = `${r.good ? 'Good' : 'Bad'}, ${new Date(r.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`;
                return <li key={i} title={says} aria-label={says} className={`rounded p-1 ${r.good ? 'bg-green-50 text-green-700' : 'bg-red-50 text-red-700'}`}>{r.good ? <ThumbsUp className="h-3 w-3" aria-hidden /> : <ThumbsDown className="h-3 w-3" aria-hidden />}</li>;
              })}</ol>
            )}
            {k.wrong.length > 0 && (
              <div className="mt-3">
                <p className="mb-1.5 flex items-start gap-1.5 font-medium text-amber-900"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" aria-hidden />{k.wrong.length === 1 ? 'This passage keeps leading to answers that weren’t good. Is it still right?' : 'These passages keep leading to answers that weren’t good. Are they still right?'}</p>
                <ul className="divide-y divide-gray-100 rounded-md border border-gray-200 text-xs">{k.wrong.map((w) => (
                  <li key={w.passage} className="flex gap-3 px-3 py-2"><span className="line-clamp-3 min-w-0 flex-1 break-words text-gray-900">{w.says || w.passage}</span><span className="flex-shrink-0 text-amber-800">rated {times(w.rated)}</span></li>
                ))}</ul>
              </div>
            )}
            {k.built && <AskDeployedKnowledge projectId={projectId} asset={k.asset} location={k.code_location} canAsk={k.can_ask} />}
            {k.built && <KnowledgeChecks projectId={projectId} asset={k.asset} location={k.code_location} saves="Draft this change" load={() => agentsApi.deployedKnowledgeAsks(projectId, k.code_location, k.asset)}
              onSave={async (asks) => { await agentsApi.draftKnowledgeChecks(projectId, k.code_location, k.asset, asks); window.dispatchEvent(new CustomEvent('designer:open-drafts')); }}
              onRun={() => agentsApi.runKnowledgeChecks(projectId, k.code_location, k.asset)} />}
          </li>
        );
      })}</ul>
    </section>
  );
}

/** Ratings only change a knowledge base that is told to read them. */
function Learn({ projectId, of }: { projectId: string; of: Known }) {
  const draft = useMutation({ mutationFn: () => agentsApi.setUpReceipts(projectId, of.code_location, undefined, of.asset), onSuccess: () => { window.dispatchEvent(new CustomEvent('designer:open-drafts')); } });
  return (
    <div className="mt-2 rounded-md bg-gray-50 px-3 py-2 text-gray-700">
      <div className="flex flex-wrap items-center gap-2">
        <p className="mr-auto">Its ratings don’t change it yet. It can leave out passages that keep being rated badly, each time it runs. Nothing is deleted.</p>
        <button type="button" disabled={draft.isPending} onClick={() => draft.mutate()} className={BUTTON}>{draft.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />} Draft this change</button>
      </div>
      {draft.error && <p role="alert" className="mt-1 text-xs text-red-700">{said(draft.error)}</p>}
    </div>
  );
}

/** Nothing is counted while the store's sensor is off, or isn't there. */
function Count({ projectId, location, sensor }: { projectId: string; location: string; sensor?: string }) {
  const client = useQueryClient();
  const act = useMutation<unknown>({
    mutationFn: () => (sensor ? automationsApi.turn(projectId, { kind: 'sensor', name: sensor, code_location: location }, true) : agentsApi.setUpReceipts(projectId, location)),
    onSuccess: () => { if (sensor) void client.invalidateQueries({ queryKey: ['deployed-knowledge', projectId] }); else window.dispatchEvent(new CustomEvent('designer:open-drafts')); },
  });
  return (
    <div className="mb-3 rounded-lg border border-gray-200 bg-white px-4 py-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <p className="mr-auto text-gray-700">{sensor ? `Counting is off in ${location}. Turn it on to see lookups and ratings here within about a minute. It starts no runs.` : `Nothing in ${location} counts lookups and ratings yet. Its receipt store can, without starting any runs.`}</p>
        <button type="button" disabled={act.isPending} onClick={() => act.mutate()} className={BUTTON}>{act.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />} {sensor ? 'Turn it on' : 'Draft this change'}</button>
      </div>
      {act.error && <p role="alert" className="mt-1 text-xs text-red-700">{said(act.error)}</p>}
    </div>
  );
}
