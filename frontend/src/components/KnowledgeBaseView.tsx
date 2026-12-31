import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useQuery } from '@tanstack/react-query';
import { AlertCircle, ExternalLink, Loader2, List, Map as MapIcon, Maximize2, RefreshCw, Search, X } from 'lucide-react';
import { assetsApi, knowledgeApi, resultsApi, type KnowledgeAnswer, type KnowledgePassage } from '@/services/api';
import { openExternalUrl } from '@/services/tauri';
import { fitPlaces, namesThatFit } from '@/lib/graphPicture';
import { cleanedInRun } from '@/lib/knowledgeCleaning';
import { docCentres, docsFromRun, docsFromStore, markWords } from '@/lib/knowledgePreview';
import { friendlyError } from '@/lib/friendlyError';
import { ASSETS_RAN_EVENT } from '@/lib/runResult';

const DOT = '#257de0';
const short = (s: string) => (s.length > 30 ? `${s.slice(0, 29)}…` : s);
const plural = (n: number, one: string) => `${n.toLocaleString()} ${one}${n === 1 ? '' : 's'}`;

function problemOf(a?: KnowledgeAnswer | null): string | null {
  if (a?.status === 'busy') return 'A run is using it right now. Try again when the run finishes.';
  if (a?.status === 'error') { const f = friendlyError(a.error || ''); return [f.summary, f.hint].filter(Boolean).join(' '); }
  return null;
}

/** A passage, to read: the start of it, and all of it when clicked. */
function Reading({ passage: p, rank, question = '' }: { passage: KnowledgePassage; rank?: number; question?: string }) {
  const [all, setAll] = useState(false);
  return (
    <li className="px-3 py-2.5">
      <div className="mb-1 flex items-center gap-2 text-[11px] text-gray-500">
        {rank !== undefined && <span className="font-semibold text-gray-800" title={p.score !== undefined ? `How close: ${p.score.toFixed(2)} of 1` : undefined}>{rank}</span>}
        <span className="min-w-0 truncate" title={p.source}>{p.title}</span>
        {p.left_out && <span className="flex-shrink-0 rounded-full bg-amber-50 px-2 text-amber-800" title="Agents don’t get it, because it keeps being rated badly.">Left out</span>}
        {p.url && <button onClick={() => openExternalUrl(p.url!)} title="Open the document" aria-label="Open the document" className="text-primary"><ExternalLink className="h-3 w-3" /></button>}
      </div>
      <button onClick={() => { if (!window.getSelection()?.toString()) setAll((v) => !v); }} aria-expanded={all}
        className="block w-full select-text text-left text-xs leading-relaxed text-gray-900">
        <span className={all ? 'block whitespace-pre-wrap break-words' : 'line-clamp-4 break-words'}>
        {markWords(all ? p.text.replace(/\s*\n\s*\n\s*/g, '\n\n').trim() : p.text.replace(/\s+/g, ' ').trim(), question).map((t, i) => (t.hit ? <mark key={i} className="rounded-sm bg-yellow-100 text-inherit">{t.text}</mark> : t.text))}
        </span>
      </button>
    </li>
  );
}

/** A knowledge base, to look into: ask it something and see which passages come back, or browse what's in it. */
export function KnowledgeBaseView({ projectId, assetKey, empty, onClose }: {
  projectId: string;
  assetKey: string;
  /** Shown when it was never built. */
  empty?: React.ReactNode;
  onClose?: () => void;
}) {
  const [typed, setTyped] = useState('');
  const [asked, setAsked] = useState('');
  const [doc, setDoc] = useState<string | null>(null);
  const [picked, setPicked] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [big, setBig] = useState(false);
  const [map, setMap] = useState(false);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [box, setBox] = useState<HTMLDivElement | null>(null);
  const warmed = useRef(false);

  // What the last run recorded is there at once; what's in the store follows.
  const run = useQuery({
    queryKey: ['knowledge-run', projectId, assetKey],
    queryFn: async () => {
      const { events } = await assetsApi.getAssetEvents(projectId, assetKey, 1).catch(() => ({ events: [] }));
      const metadata = events.find((e) => e.kind === 'materialization')?.metadata
        ?? (await resultsApi.asset(projectId, assetKey, 1).catch(() => null))?.last_run?.metadata;
      const docs = docsFromRun(metadata);
      return docs && { ...docs, cleaned: cleanedInRun(metadata) };
    },
    staleTime: 10_000,
  });
  const live = useQuery({
    queryKey: ['knowledge-live', projectId, assetKey],
    queryFn: () => knowledgeApi.read(projectId, assetKey, 'passages'),
    staleTime: 60_000, retry: false,
  });
  const found = useQuery({
    queryKey: ['knowledge-search', projectId, assetKey, asked],
    queryFn: () => knowledgeApi.read(projectId, assetKey, 'search', asked),
    enabled: !!asked, staleTime: 60_000, retry: false,
  });
  const { refetch: reread } = live;
  const { refetch: rerun } = run;
  useEffect(() => {
    const onRan = (e: Event) => {
      const keys: string[] = (e as CustomEvent).detail?.assetKeys ?? [];
      if (keys.length === 0 || keys.includes(assetKey)) { void reread(); void rerun(); }
    };
    window.addEventListener(ASSETS_RAN_EVENT, onRan);
    return () => window.removeEventListener(ASSETS_RAN_EVENT, onRan);
  }, [assetKey, reread, rerun]);
  useEffect(() => { setTyped(''); setAsked(''); setDoc(null); setPicked(null); warmed.current = false; }, [assetKey]);
  const hasMap = !!live.data?.passages?.length;
  useEffect(() => {
    if (!box) return;
    const watch = new ResizeObserver(([e]) => setSize({ w: e.contentRect.width, h: e.contentRect.height }));
    watch.observe(box);
    return () => watch.disconnect();
  }, [box]);
  useEffect(() => {
    if (!onClose) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const passages = useMemo(() => live.data?.passages ?? [], [live.data]);
  const matches = asked ? found.data?.passages : undefined;
  const byId = useMemo(() => new Map([...passages, ...(matches ?? [])].map((p) => [p.id, p])), [passages, matches]);
  const places = useMemo(() => fitPlaces(new Map(passages.map((p) => [p.id, { x: p.x ?? 0.5, y: p.y ?? 0.5 }])), size.w, size.h, 11), [passages, size]);
  const centres = useMemo(() => docCentres(passages, places), [passages, places]);
  const named = useMemo(() => namesThatFit(centres.map((c) => ({ id: c.source, x: c.x, y: c.y, width: short(c.title).length * 6 }))), [centres]);
  const docs = passages.length ? docsFromStore(passages) : run.data?.docs ?? [];
  const totalPassages = live.data?.total || run.data?.totalPassages || passages.length;
  const problem = problemOf(asked && found.data ? found.data : live.data) ?? (live.error || (asked && found.error) ? 'Could not reach it. Try again.' : null);

  if (run.isLoading || (live.isLoading && !run.data)) {
    return <div className="flex items-center justify-center py-8 text-gray-500 text-xs gap-2"><Loader2 className="w-4 h-4 animate-spin" />Opening the knowledge base…</div>;
  }
  if (docs.length === 0 && !problem) return <>{empty}</>;

  const one = picked ? byId.get(picked) : undefined;
  const lit = new Set(one ? [one.id, ...(one.similar ?? [])] : matches ? matches.map((m) => m.id) : hovered ? [hovered] : doc ? passages.filter((p) => p.source === doc).map((p) => p.id) : []);
  const inDoc = doc ? passages.filter((p) => p.source === doc) : [];

  const row = (p: KnowledgePassage, rank?: number) => (
    <button key={p.id} onClick={() => setPicked(p.id)} onMouseEnter={() => setHovered(p.id)} onMouseLeave={() => setHovered(null)}
      className="w-full text-left rounded px-1.5 py-1 hover:bg-gray-50 border-b border-gray-100">
      <span className="flex items-center gap-1.5 text-gray-500">
        {rank !== undefined && <span className="font-medium text-gray-700">{rank}</span>}
        <span className="truncate flex-1">{p.title}</span>
        {p.score !== undefined && (
          <span className="w-12 h-1.5 rounded-full bg-gray-100 flex-shrink-0 overflow-hidden" title={`How close: ${p.score.toFixed(2)} of 1`}>
            <span className="block h-full rounded-full" style={{ width: `${Math.max(0, Math.min(1, p.score)) * 100}%`, background: DOT }} />
          </span>
        )}
      </span>
      <span className="line-clamp-2 text-gray-800">{p.text}</span>
    </button>
  );

  return (
    <div className="h-full flex min-h-0 bg-white">
      <div className="flex-1 min-w-0 flex flex-col">
        <form className="flex-shrink-0 flex items-center gap-1.5 mx-3 mt-2 px-2 border border-gray-300 rounded-md focus-within:ring-2 focus-within:ring-blue-500"
          onSubmit={(e) => { e.preventDefault(); setPicked(null); setDoc(null); if (typed.trim() === asked) void found.refetch(); else setAsked(typed.trim()); }}>
          <Search className="w-3.5 h-3.5 text-gray-400 flex-shrink-0" />
          <input value={typed} onChange={(e) => { setTyped(e.target.value); if (!e.target.value.trim()) setAsked(''); }}
            onFocus={() => { if (!warmed.current && passages.length) { warmed.current = true; void knowledgeApi.read(projectId, assetKey, 'warm').catch(() => undefined); } }}
            placeholder="Ask it something, to see what it finds" aria-label="Ask the knowledge base" className="flex-1 min-w-0 py-1.5 text-xs bg-transparent focus:outline-none" />
          {found.isFetching ? <Loader2 className="w-3.5 h-3.5 animate-spin text-gray-400" /> : (
            <button type="submit" disabled={!typed.trim()} className="text-xs font-medium text-primary disabled:text-gray-300">Find</button>
          )}
        </form>
        <div className="flex-shrink-0 px-3 pt-1 text-[11px] text-gray-500">
          {plural(passages.length ? docs.length : run.data?.totalDocs ?? docs.length, 'document')}, {plural(totalPassages, 'passage')}.
          {passages.length > 0 && passages.length < totalPassages && ` ${passages.length.toLocaleString()} of them are shown here.`}
          {!map && !!run.data?.cleaned.length && ` Last build: ${run.data.cleaned.join(', ')}.`}
          {map && passages.length > 1 && ' Each dot is a passage. The closer two are, the more alike they are.'}
          {hasMap && (
            <button onClick={() => setMap((v) => !v)} className="ml-2 inline-flex items-center gap-1 text-primary hover:underline">
              {map ? <><List className="h-3 w-3" />Read them</> : <><MapIcon className="h-3 w-3" />Show a map</>}
            </button>
          )}
        </div>
        {problem && (
          <div className="flex-shrink-0 mx-3 mt-1 flex items-center gap-1.5 text-xs text-amber-800 bg-amber-50 border border-amber-200 rounded px-2 py-1">
            <AlertCircle className="w-3.5 h-3.5 flex-shrink-0" /><span className="flex-1">{problem}</span>
            <button onClick={() => void (asked ? found.refetch() : live.refetch())} className="inline-flex items-center gap-1 font-medium"><RefreshCw className="w-3 h-3" />Try again</button>
          </div>
        )}
        {!map ? (
          <div className="mt-1 min-h-0 flex-1 overflow-auto border-t border-gray-100">
            {asked ? (
              matches ? (matches.length ? <ol className="divide-y divide-gray-100">{matches.map((p, i) => <Reading key={p.id} passage={p} rank={i + 1} question={asked} />)}</ol>
                : <div className="p-3 text-xs text-gray-600">Nothing came back.</div>)
                : found.isFetching && <div className="p-3 text-xs text-gray-600">Looking… The first question takes longer, while the search model loads.</div>
            ) : passages.length ? (
              <ul className="divide-y divide-gray-100">{(doc ? inDoc : docs.map((d) => passages.find((p) => p.source === d.source)!)).map((p) => <Reading key={p.id} passage={p} />)}</ul>
            ) : live.isFetching && (
              <div className="flex items-center justify-center gap-2 py-8 text-xs text-gray-500"><Loader2 className="h-4 w-4 animate-spin" />Getting the passages…</div>
            )}
          </div>
        ) : hasMap ? (
          <div ref={setBox} className="flex-1 min-h-0 relative overflow-hidden">
            <svg width={size.w} height={size.h} className="absolute inset-0" role="img" aria-label={`Map of ${assetKey}`} onClick={() => { setPicked(null); setDoc(null); }}>
              {passages.map((p) => {
                const at = places.get(p.id)!;
                const on = lit.has(p.id);
                return (
                  <g key={p.id} className="cursor-pointer" opacity={lit.size === 0 || on ? 1 : 0.2}
                    onMouseEnter={() => setHovered(p.id)} onMouseLeave={() => setHovered(null)} onClick={(e) => { e.stopPropagation(); setPicked(p.id); }}>
                    <title>{`${p.title}\n${p.text.slice(0, 200)}`}</title>
                    <circle cx={at.x} cy={at.y} r={9} fill="transparent" />
                    <circle cx={at.x} cy={at.y} r={on ? 6 : 4.5} fill={DOT} stroke={picked === p.id ? '#111827' : '#fff'} strokeWidth={picked === p.id ? 2 : 1} />
                  </g>
                );
              })}
              {lit.size === 0 && centres.filter((c) => named.has(c.source)).map((c) => (
                <text key={c.source} x={c.x} y={c.y - 8} textAnchor="middle" fontSize={11} fill="#1f2937" stroke="#fff" strokeWidth={3} paintOrder="stroke" className="pointer-events-none">{short(c.title)}</text>
              ))}
              {matches && !one && matches.map((m, i) => places.has(m.id) && (
                <text key={m.id} x={places.get(m.id)!.x} y={places.get(m.id)!.y - 9} textAnchor="middle" fontSize={11} fontWeight={600} fill="#1f2937" stroke="#fff" strokeWidth={3} paintOrder="stroke" className="pointer-events-none">{i + 1}</text>
              ))}
            </svg>
          </div>
        ) : live.isFetching && (
          <div className="flex-1 flex items-center justify-center gap-2 text-xs text-gray-500"><Loader2 className="w-4 h-4 animate-spin" />Drawing the map…</div>
        )}
      </div>

      <div className="w-72 flex-shrink-0 border-l border-gray-200 flex flex-col min-h-0 text-xs">
        <div className="flex-shrink-0 flex items-center gap-2 px-2 py-1.5 border-b border-gray-100">
          <span className="flex-1 font-medium text-gray-700 truncate">
            {!map ? 'Documents' : one ? 'Passage' : asked ? 'Closest first' : doc ? docs.find((d) => d.source === doc)?.title ?? doc : 'Documents'}
          </span>
          {(doc || asked || (map && one)) && (
            <button onClick={() => { if (map && one) setPicked(null); else if (asked) { setAsked(''); setTyped(''); } else setDoc(null); }} className="text-primary hover:underline">{map ? 'Back' : 'Show all'}</button>
          )}
          {onClose
            ? <button onClick={onClose} title="Close" aria-label="Close" className="p-1 text-gray-400 hover:text-gray-600"><X className="w-4 h-4" /></button>
            : <button onClick={() => setBig(true)} title="Show it bigger" aria-label="Show it bigger" className="p-1 text-gray-400 hover:text-gray-600"><Maximize2 className="w-3.5 h-3.5" /></button>}
        </div>
        <div className="flex-1 overflow-auto min-h-0 p-1.5">
          {map && one ? (
            <div className="p-1 space-y-2">
              <div className="flex items-start gap-1 text-gray-500">
                <span className="flex-1 break-words">{one.title}</span>
                {one.url && <button onClick={() => openExternalUrl(one.url!)} title="Open the document" aria-label="Open the document" className="text-primary"><ExternalLink className="w-3.5 h-3.5" /></button>}
              </div>
              <div className="whitespace-pre-wrap break-words text-gray-900">{one.text}</div>
              {!!one.similar?.length && (
                <div>
                  <div className="font-medium text-gray-700 border-t border-gray-100 pt-2">Most like it</div>
                  {one.similar.map((id) => byId.get(id)).filter((p): p is KnowledgePassage => !!p).map((p) => row(p))}
                </div>
              )}
            </div>
          ) : map && asked ? (
            matches ? (matches.length ? matches.map((p, i) => row(byId.get(p.id)?.similar ? { ...byId.get(p.id)!, score: p.score } : p, i + 1)) : <div className="p-1 text-gray-500">Nothing came back.</div>)
              : found.isFetching && <div className="p-1 text-gray-500">Looking… The first question takes longer, while the search model loads.</div>
          ) : map && doc ? (
            inDoc.map((p) => row(p))
          ) : (
            docs.map((d) => (
              <button key={d.source} onClick={() => { if (!passages.length) return; setDoc(!map && !asked && doc === d.source ? null : d.source); setAsked(''); setTyped(''); }} disabled={!passages.length} aria-pressed={doc === d.source}
                className={`w-full flex items-center gap-1.5 px-1.5 py-1 text-left rounded enabled:hover:bg-gray-50 ${doc === d.source ? 'bg-blue-50' : ''}`} title={d.source}>
                <span className="flex-1 truncate text-gray-800">{d.title}</span>
                <span className={d.problem ? 'text-amber-700' : 'text-gray-400'}>{d.problem ? short(d.problem) : plural(d.passages, 'passage')}</span>
              </button>
            ))
          )}
        </div>
      </div>

      {big && <KnowledgeBaseDialog projectId={projectId} assetKey={assetKey} onClose={() => setBig(false)} />}
    </div>
  );
}

/** The same, large, over whatever is on screen. */
export function KnowledgeBaseDialog({ projectId, assetKey, onClose }: { projectId: string; assetKey: string; onClose: () => void }) {
  return createPortal(
    <div className="fixed inset-0 z-50 bg-black/50 p-6" onClick={onClose}>
      <div role="dialog" aria-label={assetKey} className="h-full bg-white rounded-lg shadow-xl overflow-hidden" onClick={(e) => e.stopPropagation()}>
        <KnowledgeBaseView projectId={projectId} assetKey={assetKey} onClose={onClose} />
      </div>
    </div>, document.body);
}
