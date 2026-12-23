import { useEffect, useMemo, useRef, useState } from 'react';
import { Plus, Search } from 'lucide-react';
import { searchCatalog, type CatalogEntry } from '@/lib/recipeCatalog';

/**
 * "Add a step": one searchable, grouped list of every step instead of a long accordion. Rendered inline (not in a
 * portal) so it stays inside the Transform dialog's focus and click handling.
 */
export function AddStepPicker({ onPick }: { onPick: (entry: CatalogEntry) => void }) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const groups = useMemo(() => searchCatalog(query), [query]);
  const flat = useMemo(() => groups.flatMap((g) => g.entries), [groups]);

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => inputRef.current?.focus());
    const onDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);
  useEffect(() => setActive(0), [query]);

  const pick = (entry: CatalogEntry) => {
    setOpen(false);
    setQuery('');
    onPick(entry);
  };

  return (
    <div ref={rootRef} className="relative mb-3">
      <button
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-center gap-1.5 px-3 py-2 rounded-lg bg-primary text-white text-sm font-medium hover:bg-primary/90"
        aria-expanded={open}
      >
        <Plus className="w-4 h-4" /> Add a step
      </button>
      {open && (
        <div className="absolute left-0 right-0 top-full mt-1 z-30 bg-white border border-gray-200 rounded-lg shadow-xl flex flex-col max-h-[60vh]">
          <div className="flex items-center gap-2 px-3 py-2 border-b border-gray-100">
            <Search className="w-4 h-4 text-gray-400" />
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') { e.preventDefault(); setActive((i) => Math.min(i + 1, flat.length - 1)); }
                else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((i) => Math.max(i - 1, 0)); }
                else if (e.key === 'Enter' && flat[active]) { e.preventDefault(); pick(flat[active]); }
                else if (e.key === 'Escape') { e.stopPropagation(); setOpen(false); }
              }}
              placeholder="Search steps, e.g. date, dedupe, rank"
              className="flex-1 text-sm outline-none"
            />
          </div>
          <div className="overflow-y-auto py-1">
            {flat.length === 0 && <div className="px-3 py-4 text-xs text-gray-500 text-center">No step matches "{query}".</div>}
            {groups.map((g) => (
              <div key={g.title} className="py-1">
                <div className="px-3 pt-1 pb-0.5 text-[10px] font-semibold uppercase tracking-wide text-gray-400">{g.title}</div>
                {g.entries.map((entry) => {
                  const idx = flat.indexOf(entry);
                  return (
                    <button
                      key={entry.section}
                      onClick={() => pick(entry)}
                      onMouseEnter={() => setActive(idx)}
                      className={`w-full text-left px-3 py-1.5 ${idx === active ? 'bg-primary/10' : 'hover:bg-gray-50'}`}
                    >
                      <div className="text-sm text-gray-900">{entry.label}</div>
                      <div className="text-[11px] text-gray-500 leading-tight">{entry.description}</div>
                    </button>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
