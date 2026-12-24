import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRight, Maximize2, Search, X } from 'lucide-react';
import { fitPlaces, kindColors, namesThatFit, OTHER_COLOR, placeNodes, typeLabel, type GraphPicture } from '@/lib/graphPicture';

const short = (s: string) => (s.length > 26 ? `${s.slice(0, 25)}…` : s);

/** A built knowledge graph, drawn: entities as dots, what links them as lines, and the same as a list beside it. */
export function GraphPictureView({ picture, title, onClose }: { picture: GraphPicture; title: string; onClose?: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const [picked, setPicked] = useState<string | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [big, setBig] = useState(false);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const watch = new ResizeObserver(([e]) => setSize({ w: e.contentRect.width, h: e.contentRect.height }));
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  useEffect(() => { setPicked(null); setHovered(null); }, [picture]);
  useEffect(() => {
    if (!onClose) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const spots = useMemo(() => placeNodes(picture.nodes, picture.links), [picture]);
  const places = useMemo(() => fitPlaces(spots, size.w, size.h), [spots, size]);
  const colors = useMemo(() => kindColors(picture.nodes), [picture]);
  const byId = useMemo(() => new Map(picture.nodes.map((n) => [n.id, n])), [picture]);
  const colorOf = (type: string | null) => (type && colors.get(type)) || OTHER_COLOR;
  const most = Math.max(1, ...picture.nodes.map((n) => n.links));
  const small = size.h < 320;
  const radius = (links: number) => (small ? 4 + 4 * Math.sqrt(links / most) : 5 + 7 * Math.sqrt(links / most));

  const at = (id: string) => places.get(id)!;
  const fits = useMemo(
    () => namesThatFit(picture.nodes.map((n) => { const p = at(n.id); return { id: n.id, x: p.x, y: p.y + radius(n.links), width: short(n.name).length * 6 }; })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [picture, size]);

  const focus = hovered ?? picked;
  const near = useMemo(() => {
    if (!focus) return null;
    return new Set([focus, ...picture.links.flatMap((l) => (l.source === focus ? [l.target] : l.target === focus ? [l.source] : []))]);
  }, [focus, picture]);
  const pickedNode = picked ? byId.get(picked) : undefined;
  const pickedLinks = picked ? picture.links.filter((l) => l.source === picked || l.target === picked) : [];
  const wanted = search.trim().toLowerCase();
  const listed = picture.nodes.filter((n) => !wanted || n.name.toLowerCase().includes(wanted));
  const hasOther = picture.nodes.some((n) => !n.type || !colors.has(n.type));

  const name = (id: string) => (
    <button onClick={() => setPicked(id)} className="font-medium text-gray-900 hover:underline text-left break-words">{byId.get(id)?.name ?? id}</button>
  );

  return (
    <div className="h-full flex min-h-0 bg-white">
      <div className="flex-1 min-w-0 flex flex-col">
        <div className="flex-shrink-0 flex flex-wrap items-center gap-x-3 gap-y-0.5 px-3 pt-2 text-[11px] text-gray-600">
          <span>
            {picture.totalNodes > picture.nodes.length
              ? `The ${picture.nodes.length} best connected of ${picture.totalNodes.toLocaleString()} things found`
              : `${picture.nodes.length.toLocaleString()} things found`}, {picture.totalLinks.toLocaleString()} links
          </span>
          {[...colors].map(([kind, color]) => (
            <span key={kind} className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-full" style={{ background: color }} />{typeLabel(kind)}</span>
          ))}
          {hasOther && colors.size > 0 && <span className="inline-flex items-center gap-1"><span className="w-2 h-2 rounded-full" style={{ background: OTHER_COLOR }} />Other</span>}
        </div>
        <div ref={box} className="flex-1 min-h-0 relative overflow-hidden">
          {size.w > 0 && (
            <svg width={size.w} height={size.h} className="absolute inset-0" role="img" aria-label={`Picture of ${title}`} onClick={() => setPicked(null)}>
              <defs>
                <marker id="graph-arrow" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" markerUnits="userSpaceOnUse" orient="auto-start-reverse"><path d="M0 0L8 4L0 8z" fill="#9ca3af" /></marker>
              </defs>
              {picture.links.map((l, i) => {
                if (l.source === l.target) return null;
                const a = at(l.source);
                const b = at(l.target);
                const d = Math.hypot(b.x - a.x, b.y - a.y) || 1;
                const stop = radius(byId.get(l.target)!.links) + 3;
                const on = !!focus && (l.source === focus || l.target === focus);
                return (
                  <g key={i} opacity={!focus || on ? 1 : 0.15}>
                    <line x1={a.x} y1={a.y} x2={b.x - ((b.x - a.x) / d) * stop} y2={b.y - ((b.y - a.y) / d) * stop}
                      stroke={on ? '#6b7280' : '#d1d5db'} strokeWidth={Math.min(1 + Math.log2(l.weight), 4)} markerEnd="url(#graph-arrow)" />
                    {on && near!.size <= 9 && d > 60 && (
                      <text x={(a.x + b.x) / 2} y={(a.y + b.y) / 2 - 3} textAnchor="middle" fontSize={10} fill="#4b5563" stroke="#fff" strokeWidth={3} paintOrder="stroke">{l.relation}</text>
                    )}
                  </g>
                );
              })}
              {picture.nodes.map((n) => {
                const p = at(n.id);
                const r = radius(n.links);
                const faded = !!near && !near.has(n.id);
                return (
                  <g key={n.id} opacity={faded ? 0.2 : 1} className="cursor-pointer" onMouseEnter={() => setHovered(n.id)} onMouseLeave={() => setHovered(null)}
                    onClick={(e) => { e.stopPropagation(); setPicked(n.id); }}>
                    <title>{`${n.name}${n.type ? ` (${typeLabel(n.type)})` : ''}`}</title>
                    <circle cx={p.x} cy={p.y} r={r + 6} fill="transparent" />
                    <circle cx={p.x} cy={p.y} r={r} fill={colorOf(n.type)} stroke={picked === n.id ? '#111827' : '#fff'} strokeWidth={2} />
                    {(near ? near.has(n.id) : fits.has(n.id)) && (
                      <text x={p.x} y={p.y + r + 11} textAnchor="middle" fontSize={11} fill="#1f2937" stroke="#fff" strokeWidth={3} paintOrder="stroke">{short(n.name)}</text>
                    )}
                  </g>
                );
              })}
            </svg>
          )}
        </div>
      </div>

      <div className="w-60 flex-shrink-0 border-l border-gray-200 flex flex-col min-h-0 text-xs">
        <div className="flex-shrink-0 flex items-center gap-1 px-2 py-1.5 border-b border-gray-100">
          <Search className="w-3 h-3 text-gray-400 flex-shrink-0" />
          <input value={search} onChange={(e) => { setSearch(e.target.value); setPicked(null); }} placeholder="Find something" aria-label="Find something in the graph"
            className="flex-1 min-w-0 text-xs bg-transparent focus:outline-none" />
          {onClose
            ? <button onClick={onClose} title="Close" aria-label="Close" className="p-1 text-gray-400 hover:text-gray-600"><X className="w-4 h-4" /></button>
            : <button onClick={() => setBig(true)} title="Show it bigger" aria-label="Show it bigger" className="p-1 text-gray-400 hover:text-gray-600"><Maximize2 className="w-3.5 h-3.5" /></button>}
        </div>
        <div className="flex-1 overflow-auto min-h-0 p-2">
          {pickedNode ? (
            <div className="space-y-1.5">
              <button onClick={() => setPicked(null)} className="text-primary hover:underline">All</button>
              <div>
                <div className="text-sm font-semibold text-gray-900 break-words">{pickedNode.name}</div>
                <div className="text-gray-500">{pickedNode.type ? typeLabel(pickedNode.type) : 'No kind given'}{pickedNode.mentions > 0 && `, mentioned ${pickedNode.mentions} ${pickedNode.mentions === 1 ? 'time' : 'times'}`}</div>
              </div>
              {pickedLinks.length === 0 && <div className="text-gray-500">Not linked to anything in this picture.</div>}
              {pickedLinks.map((l, i) => (
                <div key={i} className="border-t border-gray-100 pt-1.5 text-gray-600">
                  {name(l.source)} <span>{l.relation || 'is linked to'}</span> <ArrowRight className="inline w-3 h-3 text-gray-400" /> {name(l.target)}
                </div>
              ))}
            </div>
          ) : (
            <>
              {listed.map((n) => (
                <button key={n.id} onClick={() => setPicked(n.id)} onMouseEnter={() => setHovered(n.id)} onMouseLeave={() => setHovered(null)}
                  className="w-full flex items-center gap-1.5 px-1 py-0.5 text-left rounded hover:bg-gray-50">
                  <span className="w-2 h-2 rounded-full flex-shrink-0" style={{ background: colorOf(n.type) }} />
                  <span className="flex-1 truncate text-gray-800">{n.name}</span>
                  <span className="text-gray-400">{n.links} {n.links === 1 ? 'link' : 'links'}</span>
                </button>
              ))}
              {listed.length === 0 && <div className="text-gray-500">Not in this picture.</div>}
            </>
          )}
        </div>
      </div>

      {big && createPortal(
        <div className="fixed inset-0 z-50 bg-black/50 p-6" onClick={() => setBig(false)}>
          <div role="dialog" aria-label={title} className="h-full bg-white rounded-lg shadow-xl overflow-hidden" onClick={(e) => e.stopPropagation()}>
            <GraphPictureView picture={picture} title={title} onClose={() => setBig(false)} />
          </div>
        </div>, document.body)}
    </div>
  );
}
