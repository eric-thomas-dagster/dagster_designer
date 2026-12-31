import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, BookOpen, Loader2, Plus, Search } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { readable, stepsOf } from '@/lib/agentFlow';
import { learns, lookupsIn, outdated, saveTool, startLearning, toolFor, usesTool, type Lookup } from '@/lib/agentLookups';
import { ago } from '@/lib/catalog';
import { extractMaterializeErrorMessage } from '@/lib/materializeError';
import { friendlyError } from '@/lib/friendlyError';
import { checksIn, saveChecks } from '@/lib/knowledgeChecks';
import { agentsApi, knowledgeApi, projectsApi, type KnowledgeAsks, type KnowledgeUse } from '@/services/api';
import { lazyComponent } from '@/lib/lazyComponent';
import { Passages } from './AgentReceipt';
import { BestFirst } from './BestFirst';
import { KnowledgeBaseDialog } from './KnowledgeBaseView';
import { KnowledgeChecks } from './KnowledgeChecks';
import { UseOutside } from './UseOutside';

const AddKnowledge = lazyComponent(() => import('./AddKnowledge'), 'AddKnowledge');
interface Agent { name: string; attributes: Record<string, any> }
type Step = Parameters<typeof lookupsIn>[0][number];
const BUTTON = 'inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-gray-300 bg-white px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50';
const times = (n: number) => (n === 1 ? 'once' : n === 2 ? 'twice' : `${n.toLocaleString()} times`);

/** The names of the agents with a step that may look things up in it. */
export function whoUses(agents: Agent[], components: Step[], lookup: Lookup): string[] {
  const tool = toolFor(components, lookup)?.mcp_server_resource_key as string | undefined;
  // A step that repeats another has its tools on that one.
  return agents.filter((a) => stepsOf(a.attributes).some((s) => usesTool(s, tool) || (s.step && usesTool(s.step, tool)))).map((a) => a.name);
}

const rated = (good: number, all: number) =>
  !all ? '' : all === 1 ? `. The answer you rated ${good ? 'was' : 'wasn’t'} good` : good === all ? `. All ${all} answers you rated were good` : good ? `. ${good} of the ${all} answers you rated ${good === 1 ? 'was' : 'were'} good` : `. None of the ${all} answers you rated were good`;

/** How it is used, in a sentence. */
export function usage(use: KnowledgeUse | undefined, days: number): string {
  if (!use?.receipts) return `Nothing was looked up in it in the last ${days} days`;
  const last = use.last_retrieved_at ? `, last ${ago(new Date(use.last_retrieved_at).getTime() / 1000)}` : '';
  return `Looked up ${times(use.receipts)} in the last ${days} days${last}${rated(use.good_receipts, use.rated_receipts)}`;
}

/** What the agents in this project can look things up in, who does, and which passages lead them wrong. */
export function WhatAgentsKnow({ agents, days, onOpen, onChange }: { agents: Agent[]; days: number; onOpen: (asset: string) => void; onChange?: (component: Step) => void }) {
  const project = useProjectStore((s) => s.currentProject);
  const [adding, setAdding] = useState(false);
  const components = project?.components ?? [];
  const lookups = lookupsIn(components);
  const { data } = useQuery({ queryKey: ['knowledge-base-health', project?.id, days], queryFn: () => knowledgeApi.use(project!.id, days), enabled: !!project && lookups.length > 0, staleTime: 15_000, retry: false });
  if (!project || (!lookups.length && !agents.length)) return null;
  return (
    <section aria-label="What your agents know">
      <div className="mb-2 flex flex-wrap items-end justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold text-gray-900">What your agents know</h3>
          <p className="text-xs text-gray-500">{lookups.length ? 'Your own documents and data, which agents look things up in before they answer.' : 'Agents only know what their AI model knows. Give them your own documents, and they look things up before they answer.'}</p>
        </div>
        <button type="button" onClick={() => setAdding(true)} className={BUTTON}><Plus className="h-3.5 w-3.5" /> Add knowledge</button>
      </div>
      {adding && <AddKnowledge onClose={() => setAdding(false)} />}
      {data?.status === 'unsupported_backend' && <p className="mb-2 text-xs text-gray-500">{data.detail}</p>}
      {lookups.length > 0 && <ul className="space-y-3">{lookups.map((l) => (
        <Knowledge key={l.kind + l.assetName} projectId={project.id} lookup={l} components={components} who={whoUses(agents, components, l)} use={data?.knowledge_bases.find((k) => k.asset_key === l.assetName)} known={data?.status !== 'unsupported_backend' && !!data} days={days} onOpen={onOpen} onChange={onChange}
          built={project.graph?.nodes.find((n) => (n.data as any).asset_key === l.assetName)?.data as any} />
      ))}</ul>}
    </section>
  );
}

function Knowledge({ projectId, lookup, components, who, use, known, days, built, onOpen, onChange }: {
  projectId: string; lookup: Lookup; components: Step[]; who: string[]; use?: KnowledgeUse; known: boolean; days: number; built?: { last_run_status?: string | null }; onOpen: (asset: string) => void; onChange?: (component: Step) => void;
}) {
  const loadProject = useProjectStore((s) => s.loadProject);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [looking, setLooking] = useState(false);
  const [outside, setOutside] = useState(false);
  const made = components.find((c) => (c.attributes?.asset_name || c.id) === lookup.assetName);
  const [asked, setAsked] = useState('');
  const searchable = lookup.kind === 'knowledge';
  const { data: inside, isLoading } = useQuery({ queryKey: ['knowledge-passages', projectId, lookup.assetName], queryFn: () => knowledgeApi.read(projectId, lookup.assetName, 'passages'), enabled: searchable, staleTime: 60_000, retry: false });
  const found = useQuery({ queryKey: ['knowledge-search', projectId, lookup.assetName, asked], queryFn: () => knowledgeApi.read(projectId, lookup.assetName, 'search', asked), enabled: !!asked, staleTime: 60_000, retry: false });
  const { data: checks } = useQuery({ queryKey: ['knowledge-checks', projectId, undefined, lookup.assetName], queryFn: () => agentsApi.knowledgeChecks(projectId, lookup.assetName), enabled: searchable, staleTime: 15_000, retry: false });
  const last = checks?.runs[0];
  const passages = inside?.passages ?? [];
  const total = inside?.total ?? passages.length;
  const documents = new Set(passages.map((p) => p.source || p.title)).size;
  const empty = inside?.status === 'empty' || (!searchable && built && !built.last_run_status);
  const old = who.length > 0 && outdated(components, lookup);
  const canLearn = searchable && who.length > 0 && !learns(components, lookup.assetName);
  const fix = async () => {
    setBusy(true);
    setProblem(null);
    try {
      if (old) {
        await saveTool(projectId, components, lookup);
        await loadProject(projectId, { silent: true });
      }
      if (canLearn) {
        await startLearning(projectId, useProjectStore.getState().currentProject?.components ?? components, lookup.assetName);
        await loadProject(projectId, { silent: true });
      }
    } catch (e) { setProblem(friendlyError((e as any)?.response?.data?.detail ?? (e as Error)?.message ?? String(e)).summary); } finally { setBusy(false); }
  };
  const wrong = use?.failing_chunks ?? [];
  const out = passages.filter((p) => p.left_out).length;
  const closest = found.data?.passages ?? [];
  return (
    <li className="rounded-lg border border-gray-200 bg-white p-4 text-sm text-gray-800">
      <div className="flex flex-wrap items-start gap-2">
        <BookOpen className="mt-0.5 h-4 w-4 flex-shrink-0 text-violet-600" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="font-medium text-gray-900">{readable(lookup.assetName)}{' '}
            <span className="text-xs font-normal text-gray-500">{lookup.kind === 'graph' ? 'Who and what is connected' : isLoading ? 'Reading it…' : empty ? '' : total ? `${total.toLocaleString()} ${total === 1 ? 'passage' : 'passages'}${total === passages.length && documents > 1 && documents < total ? ` from ${documents} documents` : ''}` : ''}</span></p>
          {empty
            ? <p className="text-gray-600">There is nothing in it yet. Run it once, and agents can use it.</p>
            : <p className="text-gray-600">{who.length ? `Used by ${who.join(', ')}` : <>No agent uses it yet. Open an agent, and tick it under “What can it look things up in, or use?”</>}{searchable && known && (who.length > 0 || use) && !old ? `. ${usage(use, days)}` : ''}.</p>}
        </div>
        {!empty && <button type="button" onClick={() => setOutside(true)} className={BUTTON}>Use in other apps</button>}
        {outside && <UseOutside projectId={projectId} lookup={lookup} onClose={() => setOutside(false)} />}
        {onChange && made && <button type="button" onClick={() => onChange(made)} className={BUTTON}>Change</button>}
        <button type="button" onClick={() => (searchable && passages.length ? setLooking(true) : onOpen(lookup.assetName))} className={BUTTON}>See what’s in it</button>
        {looking && <KnowledgeBaseDialog projectId={projectId} assetKey={lookup.assetName} onClose={() => setLooking(false)} />}
      </div>
      {(old || canLearn) && <p className="mt-3 flex flex-wrap items-center gap-2 rounded-md bg-gray-50 px-3 py-2 text-gray-700"><span className="mr-auto">{old ? 'It doesn’t keep track yet of what gets used, or whether it helped.' : 'Your ratings don’t change it yet. It can leave out passages that keep being rated badly, each time it runs. Nothing is deleted.'}</span>
        <button type="button" onClick={() => void fix()} disabled={busy} className={BUTTON}>{busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />} {old ? 'Keep track' : 'Learn from ratings'}</button></p>}
      {problem && <p role="alert" className="mt-2 text-red-700">{problem}</p>}
      {(wrong.length > 0 || out > 0 || (searchable && !empty && passages.length > 0)) && (
        <details className="mt-2">
          <summary className="cursor-pointer select-none text-gray-700 hover:text-gray-900">Try it, and see how well it works
            {last && !last.passed && <span className="ml-2 rounded-full bg-red-50 px-2 py-0.5 text-xs font-medium text-red-800">Doesn’t find enough</span>}
            {wrong.length > 0 && <span className="ml-2 rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-900">{wrong.length === 1 ? 'One passage' : `${wrong.length} passages`} to look at</span>}
          </summary>
      {wrong.length > 0 && (
        <div className="mt-3">
          <p className="mb-1.5 flex items-start gap-1.5 font-medium text-amber-900"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 flex-shrink-0" aria-hidden />{wrong.length === 1 ? 'This keeps leading to answers that weren’t good. Is it still right?' : 'These keep leading to answers that weren’t good. Are they still right?'}</p>
          <Passages projectId={projectId} knowledge={lookup.assetName} ids={wrong.map((w) => w.chunk_id)} say={(id) => { const w = wrong.find((x) => x.chunk_id === id); return w && <span className="flex-shrink-0 text-amber-800">used {times(w.retrievals)}</span>; }} />
          {!canLearn && searchable && (!passages.length || wrong.some((w) => passages.some((p) => p.id === w.chunk_id && !p.left_out))) && <p className="mt-1.5 text-gray-600">Agents no longer get what was used at least 5 times and keeps being rated badly, from the next time you run it.</p>}
        </div>
      )}
      {out > 0 && <p className="mt-2 text-gray-600">{out === 1 ? 'One passage is left out: agents don’t get it, because it keeps being rated badly.' : `${out} passages are left out: agents don’t get them, because they keep being rated badly.`} Correct the document and run it again, or wait: old ratings stop counting.</p>}
      {searchable && !empty && passages.length > 0 && who.length > 0 && <BestFirst projectId={projectId} lookup={lookup} components={components} onSaved={() => { if (asked) void found.refetch(); }} />}
      {searchable && !empty && passages.length > 0 && (
        <form className="mt-3 flex gap-2" onSubmit={(e) => { e.preventDefault(); setAsked(text.trim()); }}>
          <input value={text} onChange={(e) => { setText(e.target.value); if (!e.target.value.trim()) setAsked(''); }} aria-label={`Ask ${readable(lookup.assetName)}`} placeholder="Ask something, to see what an agent would find" className="min-w-0 flex-1 rounded-md border border-gray-300 px-3 py-1.5 text-sm" />
          <button type="submit" disabled={!text.trim() || found.isFetching} className={BUTTON}>{found.isFetching ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />} Look</button>
        </form>
      )}
      {asked && found.isFetching && <p role="status" className="mt-2 text-xs text-gray-500">Looking. The first time takes a moment.</p>}
      {asked && !found.isFetching && (found.error || (found.data && found.data.status !== 'ok')) && <p role="alert" className="mt-2 text-red-700">{found.data?.status === 'busy' ? 'A run is using it right now. Try again when the run finishes.' : friendlyError((found.error as Error)?.message ?? found.data?.error ?? '').summary}</p>}
      {asked && !found.isFetching && found.data?.status === 'ok' && (closest.length
        ? <ol className="mt-2 divide-y divide-gray-100 rounded-md border border-gray-200">{closest.slice(0, 5).map((p) => <li key={p.id} className="px-3 py-2 text-xs"><p className="truncate text-gray-500">{p.title}</p><p className="line-clamp-3 break-words text-gray-900">{p.text}</p></li>)}</ol>
        : <p className="mt-2 text-gray-600">Nothing in it is close to that.</p>)}
      {searchable && !empty && passages.length > 0 && (
        <KnowledgeChecks projectId={projectId} asset={lookup.assetName} asks={checksIn(components, lookup.assetName)?.attributes as KnowledgeAsks | undefined}
          onSave={async (asks) => { await saveChecks(projectId, components, lookup.assetName, asks); await loadProject(projectId, { silent: true }); }}
          onRun={async (checks) => {
            const r = await projectsApi.materialize(projectId, [checks]);
            if (!r.success) throw new Error(extractMaterializeErrorMessage(r.stdout, r.stderr) || r.message);
          }} />
      )}
        </details>
      )}
    </li>
  );
}
