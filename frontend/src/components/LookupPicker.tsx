import { useEffect, useRef, useState } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import { ChevronDown, Loader2, Lock, X } from 'lucide-react';
import { connectionsApi, type LookupValue } from '@/services/api';
import type { Lookup } from '@/lib/serviceLookups';

const PLURALS: Record<string, string> = { person: 'people', repository: 'repositories' };

/** Pick from what's really in the connected account, by name. What isn't in the list can still be typed. */
export function LookupPicker({ projectId, lookup, value, onChange, label, read = (t) => [t.trim()], placeholder }: {
  projectId: string;
  lookup: Lookup;
  value: string[];
  onChange: (next: string[]) => void;
  label: string;
  /** What typed or pasted text means, such as a link to a channel. */
  read?: (text: string) => string[];
  placeholder?: string;
}) {
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [at, setAt] = useState(0);
  const [asked, setAsked] = useState('');
  const plural = PLURALS[lookup.noun] ?? `${lookup.noun}s`;
  const box = useRef<HTMLDivElement>(null);
  const { what, connection, inside, keep, many, noun } = lookup;
  const all = useQuery({
    queryKey: ['lookup', projectId, what, connection, inside ?? '', ''],
    queryFn: () => connectionsApi.values(projectId, { what, connection, inside }),
    staleTime: 5 * 60_000, retry: false, refetchOnWindowFocus: false,
  });
  // A long list comes in part; then the rest is searched for there.
  const partial = !!all.data && all.data.found > all.data.values.length;
  useEffect(() => { const t = setTimeout(() => setAsked(text.trim()), 300); return () => clearTimeout(t); }, [text]);
  const searched = useQuery({
    queryKey: ['lookup', projectId, what, connection, inside ?? '', asked],
    queryFn: () => connectionsApi.values(projectId, { what, connection, inside, search: asked }),
    enabled: partial && !!asked, staleTime: 5 * 60_000, retry: false, refetchOnWindowFocus: false,
  });
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener('pointerdown', away, true);
    return () => window.removeEventListener('pointerdown', away, true);
  }, [open]);

  // Something picked from further down a long list is asked for by its id, so it still shows by name.
  const here = [...(all.data?.values ?? []), ...(searched.data?.values ?? [])];
  const far = useQueries({
    queries: (partial && keep === 'id' ? value.filter((k) => !all.data!.values.some((v) => v.id === k)) : []).map((id) => ({
      queryKey: ['lookup', projectId, what, connection, inside ?? '', id],
      queryFn: () => connectionsApi.values(projectId, { what, connection, inside, search: id }),
      staleTime: 5 * 60_000, retry: false, refetchOnWindowFocus: false,
    })),
  });
  const known = [...here, ...far.flatMap((q) => q.data?.values ?? [])];
  const kept = (v: LookupValue) => String(keep === 'id' ? v.id ?? v.name : v.name);
  const find = (k: string) => known.find((v) => kept(v) === k || v.id === k || v.name === k);
  const words = text.trim().toLowerCase().replace(/^#/, '');
  const seen = new Set<string>();
  const shown = here.filter((v) => { const k = kept(v); if (seen.has(k) || value.includes(k)) return false; seen.add(k); return v.name.toLowerCase().includes(words); }).slice(0, 50);
  const take = (next: string[]) => { onChange(many ? [...new Set([...value, ...next])] : next.slice(-1)); setText(''); setAt(0); setOpen(many); };
  const typed = () => { const next = read(text).filter(Boolean).map((t) => { const v = find(t) ?? known.find((k) => k.name.replace(/^#/, '') === t.replace(/^#/, '')); return v ? kept(v) : t; }); if (next.length) take(next); };
  const outside = value.map(find).filter((v) => v?.app_is_a_member === false);
  const failed = all.data?.error || (all.error ? `The ${plural} couldn't be listed.` : null);

  return (
    <div ref={box} className="relative mt-1 font-normal">
      <div className="flex min-h-[34px] flex-wrap items-center gap-1 rounded-md border border-gray-300 bg-white px-1.5 py-1 focus-within:ring-2 focus-within:ring-blue-500">
        {value.map((k) => (
          <span key={k} className="inline-flex max-w-full items-center gap-1 rounded bg-violet-50 px-1.5 py-0.5 text-xs text-violet-900">
            <span className="truncate" title={k}>{find(k)?.name ?? k}</span>
            <button type="button" aria-label={`Remove ${find(k)?.name ?? k}`} onClick={() => onChange(value.filter((v) => v !== k))} className="rounded hover:bg-violet-100"><X className="h-3 w-3" /></button>
          </span>
        ))}
        <input
          role="combobox" aria-expanded={open} aria-label={label} value={text}
          placeholder={value.length ? (many ? 'Add another…' : '') : placeholder ?? `Pick a ${noun}…`}
          onFocus={() => setOpen(true)} onClick={() => setOpen(true)}
          onChange={(e) => { setText(e.target.value); setOpen(true); setAt(0); }}
          onBlur={() => { if (text.trim() && !shown.length) typed(); }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setOpen(true); setAt((i) => Math.min(i + 1, shown.length - 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setAt((i) => Math.max(i - 1, 0)); }
            else if (e.key === 'Enter') { e.preventDefault(); if (open && shown[at]) take([kept(shown[at])]); else typed(); }
            else if (e.key === ',' && many) { e.preventDefault(); typed(); }
            else if (e.key === 'Escape' && open) { e.stopPropagation(); e.nativeEvent.stopImmediatePropagation(); setOpen(false); }
            else if (e.key === 'Backspace' && !text && value.length) onChange(value.slice(0, -1));
          }}
          className="min-w-[80px] flex-1 bg-transparent px-1 text-sm text-gray-900 outline-none"
        />
        {all.isFetching || searched.isFetching ? <Loader2 className="h-3.5 w-3.5 flex-shrink-0 animate-spin text-gray-400" /> : <ChevronDown className="h-3.5 w-3.5 flex-shrink-0 text-gray-400" />}
      </div>
      {open && (shown.length > 0 || words || (all.data && !failed)) && (
        <ul role="listbox" aria-label={plural} className="absolute z-20 mt-1 max-h-56 w-full overflow-y-auto rounded-md border border-gray-200 bg-white py-1 shadow-lg">
          {shown.map((v, i) => (
            <li key={kept(v)} role="option" aria-selected={i === at} onPointerDown={(e) => { e.preventDefault(); take([kept(v)]); }} onPointerEnter={() => setAt(i)}
              className={`flex cursor-pointer items-center gap-1.5 px-2.5 py-1 text-sm ${i === at ? 'bg-violet-50 text-violet-900' : 'text-gray-800'}`}>
              {v.private && <Lock aria-label="Private" className="h-3 w-3 flex-shrink-0 text-gray-400" />}
              <span className="truncate">{v.name}</span>
              {v.app_is_a_member === false && <span className="ml-auto flex-shrink-0 text-[11px] text-gray-500">not invited yet</span>}
            </li>
          ))}
          {!shown.length && (words
            ? <li role="option" aria-selected onPointerDown={(e) => { e.preventDefault(); typed(); }} className="cursor-pointer px-2.5 py-1 text-sm text-gray-700">Use “{text.trim()}”</li>
            : <li className="px-2.5 py-1 text-xs text-gray-500">{value.length ? 'No others.' : `This connection can't see any ${plural}.`}</li>)}
        </ul>
      )}
      {failed && <span role="status" className="mt-0.5 block text-[11px] text-amber-700">{failed} You can still type it.</span>}
      {outside.length > 0 && <span role="status" className="mt-0.5 block text-[11px] text-amber-700">Your app isn't in {outside.map((v) => v!.name).join(', ')} yet. In Slack, type /invite and its name there.</span>}
    </div>
  );
}
