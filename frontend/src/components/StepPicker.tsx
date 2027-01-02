import { useMemo, useState } from 'react';
import { Search } from 'lucide-react';
import { SANDBOX_LOCATION, type PickableAsset } from '@/lib/quickSchedule';

const LIST_LIMIT = 200;
export const pickId = (a: PickableAsset) => `${a.location}::${a.key}`;

/** Steps to tick, by group, with a whole group in one go. */
export function StepPicker({ assets, picked, onChange, height = 'h-56', label = 'Search the steps' }: {
  assets: PickableAsset[]; picked: Set<string>; onChange: (next: Set<string>) => void; height?: string; label?: string;
}) {
  const [query, setQuery] = useState('');
  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const matches = q ? assets.filter((a) => [a.key, a.group, a.location].some((t) => t.toLowerCase().includes(q))) : assets;
    const out = new Map<string, PickableAsset[]>();
    for (const a of matches.slice(0, LIST_LIMIT)) {
      const g = `${a.group || 'default'}\u0000${a.location}`;
      out.set(g, [...(out.get(g) ?? []), a]);
    }
    return { entries: [...out.entries()], total: matches.length };
  }, [assets, query]);
  const set = (list: PickableAsset[], on: boolean) => {
    const next = new Set(picked);
    for (const a of list) on ? next.add(pickId(a)) : next.delete(pickId(a));
    onChange(next);
  };
  return (
    <div>
      <div className="relative mb-2">
        <Search className="absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-gray-400" aria-hidden />
        <input value={query} onChange={(e) => setQuery(e.target.value)} aria-label={label} placeholder={`Search ${assets.length} by name or group`}
          className="w-full rounded-md border border-gray-300 py-2 pl-8 pr-3 text-sm focus:outline-none focus:ring-2 focus:ring-primary/40" />
      </div>
      <div className={`${height} overflow-auto rounded-md border border-gray-200`}>
        {!groups.entries.length && <div className="p-3 text-xs text-gray-500">{assets.length ? `Nothing matches "${query}".` : 'Nothing here to run yet.'}</div>}
        {groups.entries.map(([g, list]) => {
          const [group, location] = g.split('\u0000');
          const all = list.every((a) => picked.has(pickId(a)));
          return (
            <div key={g} className="border-b border-gray-100 last:border-0">
              <label className="sticky top-0 flex cursor-pointer items-center gap-2 bg-gray-50 px-3 py-1.5 text-xs font-medium text-gray-700">
                <input type="checkbox" checked={all} onChange={() => set(list, !all)} />
                <span>{group}</span>
                <span className="font-normal text-gray-500">{location && `${location === SANDBOX_LOCATION ? 'your sandbox' : location} · `}{list.length}</span>
                <span className="ml-auto font-normal text-primary">{all ? 'Clear group' : 'Whole group'}</span>
              </label>
              {list.map((a) => (
                <label key={pickId(a)} className="flex cursor-pointer items-center gap-2 px-3 py-1 pl-8 text-sm text-gray-800 hover:bg-gray-50">
                  <input type="checkbox" checked={picked.has(pickId(a))} onChange={(e) => set([a], e.target.checked)} />
                  {/* The group is right above it. */}
                  <span className="truncate" title={a.key}>{a.key.startsWith(`${group}/`) ? a.key.slice(group.length + 1) : a.key}</span>
                </label>
              ))}
            </div>
          );
        })}
        {groups.total > LIST_LIMIT && <div className="p-2 text-center text-xs text-gray-500">Showing the first {LIST_LIMIT} of {groups.total}. Search to narrow it down.</div>}
      </div>
    </div>
  );
}
