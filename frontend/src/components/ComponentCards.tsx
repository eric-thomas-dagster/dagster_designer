import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Bot, ChartColumn, DatabaseZap, Loader2, Package, Plug, Search, Send, ShieldCheck, Users, Wand2, X, Zap, type LucideIcon } from 'lucide-react';
import { findComponents, groupOf, groupsOf, isCommon, OWN, cardText, type Pickable } from '@/lib/componentGroups';
import { ComponentIcon } from './ComponentIcon';

export interface PickableCard extends Pickable { id: string; icon?: string | null }

const PAGE = 48;

const LOOKS: Record<string, [LucideIcon, string]> = {
  [OWN]: [Users, 'bg-indigo-50 text-indigo-600'],
  'Bring in data': [DatabaseZap, 'bg-sky-50 text-sky-600'],
  'Clean and reshape': [Wand2, 'bg-emerald-50 text-emerald-600'],
  'AI and agents': [Bot, 'bg-violet-50 text-violet-600'],
  Analyze: [ChartColumn, 'bg-amber-50 text-amber-600'],
  'Check data': [ShieldCheck, 'bg-teal-50 text-teal-600'],
  'Send data out': [Send, 'bg-rose-50 text-rose-600'],
  'Run and react': [Zap, 'bg-orange-50 text-orange-600'],
  'Connections and storage': [Plug, 'bg-slate-100 text-slate-600'],
};

export function GroupIcon({ group, children }: { group: string; children?: ReactNode }) {
  const [Icon, colors] = LOOKS[group] ?? [Package, 'bg-gray-50 text-gray-600'];
  return <span className={`flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-md ${colors}`}>{children ?? <Icon className="h-4 w-4" aria-hidden />}</span>;
}

/** The logo of the app it works with, otherwise the picture of its kind, which needs no internet. */
export function CardIcon({ card, busy }: { card: PickableCard; busy?: boolean }) {
  return (
    <GroupIcon group={groupOf(card)}>
      {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : /^(si|favicon):/.test(card.icon ?? '') ? <ComponentIcon icon={card.icon} title={card.name} size={18} /> : undefined}
    </GroupIcon>
  );
}

/** Everything that can be added, as cards. One click picks. */
export function ComponentCards<T extends PickableCard>({ all, only, onClearOnly, onPick, busyId }: {
  all: T[];
  /** What the list was narrowed to before it opened, e.g. "schedules". */
  only?: string | null;
  onClearOnly?: () => void;
  onPick: (picked: T) => void;
  busyId?: string | null;
}) {
  const [query, setQuery] = useState('');
  const [group, setGroup] = useState<string | null>(null);
  const [shown, setShown] = useState(PAGE);
  const [whole, setWhole] = useState(false);
  const [wide, setWide] = useState(false);
  const close = useMemo(() => findComponents(all, query), [all, query]);
  const loose = useMemo(() => (query.trim() ? findComponents(all, query, true) : close), [all, query, close]);
  const found = wide ? loose : close;
  const groups = useMemo(() => groupsOf(found), [found]);
  const here = group && groups.some((g) => g.title === group) ? group : null;
  const every = useMemo(() => (here ? found.filter((c) => groupOf(c) === here) : found), [found, here]);
  // The common ones on their own until they search or ask for all. Neither fits a list that was narrowed down already.
  const few = useMemo(() => every.filter(isCommon), [every]);
  const cards = whole || query.trim() || only || !few.length ? every : few;
  useEffect(() => { setShown(PAGE); setWhole(false); }, [query, here, all]);
  const tab = (on: boolean) => `flex w-full items-center justify-between gap-2 rounded-md px-2.5 py-1.5 text-left text-xs ${on ? 'bg-primary/10 font-medium text-primary' : 'text-gray-700 hover:bg-gray-100'}`;

  return (
    <div>
      <div className="flex items-center gap-2 rounded-md border border-gray-300 px-3 focus-within:ring-2 focus-within:ring-blue-500">
        <Search className="h-4 w-4 flex-shrink-0 text-gray-400" aria-hidden />
        <input value={query} onChange={(e) => { setQuery(e.target.value); setWide(false); }} aria-label="Search what to add"
          placeholder="What do you want to do? Try “Slack”, “remove duplicates” or “agent”" className="min-w-0 flex-1 py-2 text-sm outline-none" />
        {only && (
          <button type="button" onClick={onClearOnly} title="Show everything" className="inline-flex items-center gap-1 rounded-full bg-gray-100 px-2 py-0.5 text-xs text-gray-700 hover:bg-gray-200">
            Only {only} <X className="h-3 w-3" />
          </button>
        )}
      </div>
      <div className="mt-3 flex h-[44vh] min-h-64 gap-4">
        <div className="w-48 flex-shrink-0 space-y-0.5 overflow-y-auto" role="group" aria-label="Kinds">
          <button type="button" aria-pressed={!here} onClick={() => setGroup(null)} className={tab(!here)}>Everything <span className="font-normal text-gray-500">{found.length.toLocaleString()}</span></button>
          {groups.map((g) => (
            <button key={g.title} type="button" aria-pressed={here === g.title} onClick={() => setGroup(g.title)} className={tab(here === g.title)}>
              {g.title} <span className="font-normal text-gray-500">{g.count.toLocaleString()}</span>
            </button>
          ))}
        </div>
        <div className="min-w-0 flex-1 overflow-y-auto pr-1">
          {!cards.length && <p className="py-8 text-center text-sm text-gray-500">Nothing matches “{query}”. Try another word.</p>}
          <div className="grid gap-2 sm:grid-cols-2">
            {cards.slice(0, shown).map((c) => (
              <button key={c.id} type="button" disabled={!!busyId} onClick={() => onPick(c)}
                className="flex items-start gap-3 rounded-lg border border-gray-200 bg-white p-3 text-left hover:border-violet-300 hover:shadow-sm disabled:opacity-60">
                <CardIcon card={c} busy={busyId === c.id} />
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium text-gray-900">{c.name}</span>
                  <span className="mt-0.5 line-clamp-2 text-xs text-gray-500">{cardText(c)}</span>
                </span>
              </button>
            ))}
          </div>
          {cards.length > shown && (
            <button type="button" onClick={() => setShown((n) => n + PAGE)} className="mt-3 w-full rounded-md border border-gray-200 py-2 text-xs text-gray-700 hover:bg-gray-50">Show more</button>
          )}
          {!here && cards.length <= shown && loose.length > found.length && (
            <button type="button" onClick={() => setWide(true)} className="mt-3 w-full rounded-md border border-gray-200 py-2 text-xs text-gray-700 hover:bg-gray-50">Show {loose.length - found.length} more that only mention it</button>
          )}
          {cards.length < every.length && cards.length <= shown && (
            <button type="button" onClick={() => setWhole(true)} className="mt-3 w-full rounded-md border border-gray-200 py-2 text-xs text-gray-700 hover:bg-gray-50">These are the common ones. Show all {every.length.toLocaleString()}</button>
          )}
        </div>
      </div>
    </div>
  );
}
