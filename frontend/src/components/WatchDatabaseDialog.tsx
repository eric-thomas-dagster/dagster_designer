import { useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, BellRing, CheckCircle2, ChevronRight, Database, Eye, Loader2, Plus, Search, X } from 'lucide-react';
import { useProjectStore } from '@/hooks/useProject';
import { connectTitle } from '@/lib/connectionTypes';
import { buildCron, describeWhen, isValidCron, whenOf, type When } from '@/lib/quickSchedule';
import { bySchema, checkCount, inBatches, isUsed, resultsInWords, rowsInWords, tableId, withAdded, withCheck } from '@/lib/watchDatabase';
import { pipelinesApi, projectsApi, watchApi, type LookedAt, type WatchCheck, type WatchedDatabase, type WatchTable } from '@/services/api';
import { AddCheck, OwnTime } from './AddCheck';
import { ConnectionForm } from './ConnectionForm';
import { ConnectionTypePicker } from './ConnectionTypePicker';
import { LocalAlertForm } from './LocalAlertForm';
import { confirmDialog, notify } from './Notifications';
import { WhenPicker } from './WhenPicker';

const DATABASES = ['snowflake_resource', 'postgres_resource', 'duckdb_resource'];
const MOST = 200;
type Page = 'database' | 'tables' | 'checks' | 'when' | 'done';
const TITLES: Record<Page, string> = {
  database: 'Which database?', tables: 'Which tables matter?', checks: 'What should be true?', when: 'How often?', done: 'Being watched',
};

const words = (e: any, otherwise: string): string => {
  const d = e?.response?.data?.detail;
  return typeof d === 'string' ? d : otherwise;
};

/** Watch tables nothing in the project makes: pick a database, tick tables, keep or drop the suggested checks, choose when. */
export function WatchDatabaseDialog({ projectId, connection, onClose, onSaved }: {
  projectId: string;
  /** Start with this one's tables. */
  connection?: string;
  onClose: () => void;
  onSaved?: () => void;
}) {
  const loadProject = useProjectStore((s) => s.loadProject);
  const [page, setPage] = useState<Page>(connection ? 'tables' : 'database');
  const [picked, setPicked] = useState<string | null>(connection ?? null);
  const [adding, setAdding] = useState<{ id: string; name: string } | null>(null);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [looked, setLooked] = useState<LookedAt[]>([]);
  const [looking, setLooking] = useState<{ done: number; of: number } | null>(null);
  const [when, setWhen] = useState<When>({ cadence: 'daily', time: '07:00', weekday: 1, cron: '0 7 * * *' });
  const [timezone, setTimezone] = useState(() => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [saved, setSaved] = useState<{ checks: string[]; jobs: string[]; tables: number } | null>(null);
  const open = useRef(true);
  useEffect(() => { open.current = true; return () => { open.current = false; }; }, []);

  const { data: known, refetch, isLoading } = useQuery({ queryKey: ['watch', projectId], queryFn: () => watchApi.databases(projectId), staleTime: 0 });
  const databases = known?.databases ?? [];
  const current = databases.find((d) => d.connection === picked);
  const { data: found, error, isFetching, refetch: lookAgain } = useQuery({
    queryKey: ['watch-tables', projectId, picked],
    queryFn: () => watchApi.tables(projectId, picked!),
    enabled: !!picked && page !== 'done',
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  // What is watched already starts ticked, with the time it is checked at now.
  const started = useRef<string | null>(null);
  useEffect(() => {
    if (!current || started.current === current.connection) return;
    started.current = current.connection;
    setTicked(new Set(current.tables.map(tableId)));
    setLooked([]);
    if (current.cron) setWhen(whenOf(current.cron));
    if (current.timezone) setTimezone(current.timezone);
  }, [current]);

  // A table that was watched and is gone from the database can still be let go of.
  const tables = useMemo<WatchTable[]>(() => {
    const there = found?.tables ?? [];
    const ids = new Set(there.map(tableId));
    return found ? [...there, ...(current?.tables ?? []).filter((t) => !ids.has(tableId(t))).map((t) => ({ ...t, rows: null }))] : [];
  }, [found, current]);
  const chosen = tables.filter((t) => ticked.has(tableId(t)));
  const count = checkCount(looked);

  const pick = (name: string) => { setPicked(name); setProblem(null); setPage('tables'); };

  const look = async () => {
    const have = new Map(looked.map((t) => [tableId(t), t]));
    const missing = chosen.filter((t) => !have.has(tableId(t)));
    setProblem(null);
    if (missing.length) {
      setLooking({ done: 0, of: missing.length });
      try {
        for (const some of inBatches(missing)) {
          const r = await watchApi.look(projectId, picked!, some);
          if (!open.current) return;
          for (const t of r.tables) have.set(tableId(t), t);
          setLooking((l) => l && { ...l, done: l.done + some.length });
        }
      } catch (e) {
        setProblem(words(e, 'The tables couldn’t be looked at.'));
        return;
      } finally {
        setLooking(null);
      }
    }
    setLooked(chosen.map((t) => have.get(tableId(t))!).filter(Boolean));
    setPage('checks');
  };

  const save = async (what: LookedAt[]) => {
    setSaving(true);
    setProblem(null);
    const views = new Map(tables.map((t) => [tableId(t), t.view]));
    try {
      const r = await watchApi.save(projectId, {
        connection: picked!, cron: buildCron(when), timezone,
        tables: what.map((t) => ({ schema: t.schema, name: t.name, view: views.get(tableId(t)) ?? false, checks: t.checks })),
      });
      await loadProject(projectId);
      void refetch();
      onSaved?.();
      if (!what.length) {
        notify.success(`${picked} isn’t being watched any more.`);
        onClose();
        return;
      }
      setSaved(r);
      setPage('done');
    } catch (e) {
      setProblem(words(e, 'It couldn’t be saved.'));
    } finally {
      setSaving(false);
    }
  };

  const stop = async () => {
    if (await confirmDialog(`Its checks and schedule are removed from this project. The database itself isn’t touched.`, { title: `Stop watching ${picked}?`, confirmLabel: 'Stop watching', destructive: true })) void save([]);
  };

  const busy = saving || !!looking;
  const cronOk = isValidCron(buildCron(when)) && looked.every((t) => t.checks.every((c) => !isUsed(c) || !c.cron || isValidCron(c.cron)));
  return (
    <>
      {/* Not modal while a connection is being set up: that form lies over this one and needs the mouse and the keyboard. */}
      <Dialog.Root open modal={!adding} onOpenChange={(o) => { if (!o && !busy && !adding) onClose(); }}>
        <Dialog.Portal>
          <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50" />
          <Dialog.Content
            aria-describedby={undefined}
            onInteractOutside={(e) => e.preventDefault()}
            className="fixed left-1/2 top-1/2 z-50 flex max-h-[88vh] w-[min(46rem,94vw)] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg bg-white shadow-xl"
          >
            <div className="flex items-center justify-between border-b border-gray-200 px-5 py-3">
              <div className="min-w-0">
                <Dialog.Title className="text-base font-semibold text-gray-900">{TITLES[page]}</Dialog.Title>
                <p className="truncate text-xs text-gray-500">Watch a database{picked && page !== 'database' ? `: ${picked}` : ''}</p>
              </div>
              <button type="button" onClick={onClose} disabled={busy} aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100 disabled:opacity-50"><X className="h-4 w-4" /></button>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4 text-sm text-gray-900">
              {page === 'database' && <PickDatabase loading={isLoading} databases={databases} onPick={pick} onAdd={setAdding} />}
              {page === 'tables' && (
                error ? (
                  <p role="alert" className="break-words text-red-700">{words(error, 'The database couldn’t be read.')} <button type="button" onClick={() => lookAgain()} className="text-primary underline">Try again</button></p>
                ) : isFetching && !found ? (
                  <p className="flex items-center gap-2 text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> Looking for tables…</p>
                ) : (
                  <PickTables tables={tables} ticked={ticked} setTicked={setTicked} veryLarge={found?.very_large ?? Infinity} />
                )
              )}
              {page === 'checks' && <PickChecks projectId={projectId} connection={picked!} tables={looked} onChange={(id, check, patch) => setLooked((t) => withCheck(t, id, check, patch))} onAdd={(id, check) => setLooked((t) => withAdded(t, id, check))} />}
              {page === 'when' && (
                <div>
                  <p className="mb-3 text-gray-600">{count} {count === 1 ? 'check' : 'checks'} on {looked.length} {looked.length === 1 ? 'table' : 'tables'}.</p>
                  <WhenPicker when={when} setWhen={setWhen} timezone={timezone} setTimezone={setTimezone} />
                  <OtherTimes tables={looked} when={when} timezone={timezone} onChange={(id, check, cron) => setLooked((t) => withCheck(t, id, check, { cron }))} />
                  {(when.cadence === 'hourly' || looked.some((t) => t.checks.some((c) => isUsed(c) && c.cron && whenOf(c.cron).cadence === 'hourly'))) && <p className="mt-3 text-xs text-amber-700">Each check is a query. On a database that bills for use, like Snowflake, once a day costs far less.</p>}
                  <p className="mt-4 rounded-md bg-gray-50 px-3 py-2.5 text-xs text-gray-600">
                    Checks run while this project’s Dagster is running on this computer. To have them run around the clock, publish the project to Dagster+.
                  </p>
                </div>
              )}
              {page === 'done' && saved && <Done projectId={projectId} saved={saved} onChecked={onSaved} />}
              {problem && <p role="alert" className="mt-3 break-words text-red-700">{problem}</p>}
            </div>

            {page !== 'database' && <div className="flex items-center gap-2 border-t border-gray-200 px-5 py-3 text-sm">
              {page === 'tables' && !!current?.tables.length && (
                <button type="button" onClick={stop} disabled={busy} className="text-sm text-gray-500 hover:text-red-700 disabled:opacity-50">Stop watching</button>
              )}
              {page === 'checks' && !count && <span className="text-xs text-gray-500">Without checks the tables are only listed, so steps can build on them.</span>}
              <div className="ml-auto flex items-center gap-2">
                {looking && <span role="status" className="text-xs text-gray-500">Looked at {looking.done} of {looking.of}</span>}
                {saving && <span role="status" className="text-xs text-gray-500">Saving and checking that the project still loads…</span>}
                {page !== 'done' && (
                  <button type="button" disabled={busy} onClick={() => { setProblem(null); setPage(page === 'tables' ? 'database' : page === 'checks' ? 'tables' : 'checks'); }} className="rounded-md px-3 py-1.5 text-gray-700 hover:bg-gray-100 disabled:opacity-50">Back</button>
                )}
                {page === 'tables' && (
                  <Next busy={!!looking} disabled={busy || !chosen.length || chosen.length > MOST} onClick={look}>
                    {looking ? 'Looking…' : chosen.length > MOST ? `Pick up to ${MOST}` : chosen.length ? `Look at ${chosen.length} ${chosen.length === 1 ? 'table' : 'tables'}` : 'Pick a table'}
                  </Next>
                )}
                {page === 'checks' && (count
                  ? <Next disabled={busy} onClick={() => setPage('when')}>Next</Next>
                  : <Next busy={saving} disabled={busy} onClick={() => save(looked)}>Just list them</Next>)}
                {page === 'when' && <Next busy={saving} disabled={busy || !cronOk} onClick={() => save(looked)}>Start watching</Next>}
                {page === 'done' && <Next disabled={false} onClick={onClose}>Done</Next>}
              </div>
            </div>}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>
      {adding && (
        <ConnectionForm
          projectId={projectId} componentId={adding.id} title={connectTitle(adding.name)}
          onClose={() => setAdding(null)}
          onSaved={async (name) => { setAdding(null); await refetch(); pick(name); }}
        />
      )}
    </>
  );
}

function Next({ busy, disabled, onClick, children }: { busy?: boolean; disabled: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} className="flex items-center gap-1.5 rounded-md bg-primary px-4 py-1.5 text-primary-foreground hover:opacity-90 disabled:opacity-50">
      {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{children}
    </button>
  );
}

function PickDatabase({ loading, databases, onPick, onAdd }: {
  loading: boolean; databases: WatchedDatabase[]; onPick: (connection: string) => void; onAdd: (type: { id: string; name: string }) => void;
}) {
  if (loading) return <p className="flex items-center gap-2 text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> Loading…</p>;
  return (
    <div className="space-y-5">
      <p className="text-gray-600">Get told when data you rely on goes wrong, even if nothing in this project makes it. Designer only reads the database.</p>
      {databases.length > 0 && (
        <ul className="space-y-2">
          {databases.map((d) => (
            <li key={d.connection}>
              <button type="button" onClick={() => onPick(d.connection)} className="flex w-full items-center gap-3 rounded-lg border border-gray-200 px-4 py-3 text-left hover:border-primary/50 hover:bg-primary/5">
                <Database className="h-4 w-4 shrink-0 text-primary" />
                <span className="min-w-0 flex-1"><span className="block truncate font-medium">{d.connection}</span><span className="text-xs text-gray-500">{d.service}</span></span>
                {d.tables.length > 0 && <span className="flex shrink-0 items-center gap-1 text-xs text-gray-600"><Eye className="h-3.5 w-3.5" /> Watching {d.tables.length} {d.tables.length === 1 ? 'table' : 'tables'}</span>}
                <ChevronRight className="h-4 w-4 shrink-0 text-gray-400" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <div>
        <h3 className="mb-2 flex items-center gap-1.5 font-medium">{databases.length ? <><Plus className="h-4 w-4" /> Connect another one</> : 'Connect a database'}</h3>
        <ConnectionTypePicker only={DATABASES} onPick={onAdd} />
      </div>
    </div>
  );
}

const SHOWN = 300;
export function PickTables({ tables, ticked, setTicked, veryLarge = Infinity }: {
  tables: WatchTable[]; ticked: Set<string>; setTicked: (next: Set<string>) => void; veryLarge?: number;
}) {
  const [search, setSearch] = useState('');
  const groups = useMemo(() => bySchema(tables, search), [tables, search]);
  if (!tables.length) return <p className="text-gray-600">There are no tables or views here that this connection may read.</p>;
  const set = (some: WatchTable[], on: boolean) => {
    const next = new Set(ticked);
    for (const t of some) if (on) next.add(tableId(t)); else next.delete(tableId(t));
    setTicked(next);
  };
  let left = SHOWN;
  return (
    <div>
      <div className="relative">
        <Search className="absolute left-2.5 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400" />
        <input type="search" autoFocus value={search} onChange={(e) => setSearch(e.target.value)} placeholder={`Search ${tables.length} tables and views`} aria-label="Search tables" className="w-full rounded-md border border-gray-300 py-2 pl-8 pr-3" />
      </div>
      {!groups.length && <p className="mt-4 text-gray-600">Nothing is called that.</p>}
      {groups.map(([schema, all]) => {
        const some = all.slice(0, Math.max(left, 0));
        left -= all.length;
        if (!some.length) return null;
        const every = all.every((t) => ticked.has(tableId(t)));
        return (
          <section key={schema} className="mt-4">
            <div className="flex items-center justify-between">
              <h3 className="font-medium">{schema || 'Tables'} <span className="font-normal text-gray-500">{all.length}</span></h3>
              <button type="button" onClick={() => set(all, !every)} className="text-xs text-primary hover:underline">{every ? 'Clear' : 'Pick all'}</button>
            </div>
            <ul className="mt-1 divide-y divide-gray-100 rounded-md border border-gray-200">
              {some.map((t) => (
                <li key={tableId(t)}>
                  <label className="flex cursor-pointer items-center gap-2.5 px-3 py-2 hover:bg-gray-50">
                    <input type="checkbox" checked={ticked.has(tableId(t))} onChange={(e) => set([t], e.target.checked)} />
                    <span className="min-w-0 flex-1 truncate">{t.name}{t.view && <span className="ml-1.5 text-xs text-gray-500">view</span>}</span>
                    {(t.rows ?? 0) > veryLarge && <span className="flex shrink-0 items-center gap-1 text-xs text-amber-700" title="Checks that read every row start switched off."><AlertTriangle className="h-3.5 w-3.5" /> Very large</span>}
                    <span className="shrink-0 text-xs text-gray-500">{rowsInWords(t.rows)}</span>
                  </label>
                </li>
              ))}
            </ul>
          </section>
        );
      })}
      {left < 0 && <p className="mt-3 text-xs text-gray-500">Only the first {SHOWN} are shown. Search to find the others.</p>}
    </div>
  );
}

/** Checks that shouldn't wait for the rest: a whole table's, or just one. */
function OtherTimes({ tables, when, timezone, onChange }: {
  tables: LookedAt[]; when: When; timezone: string; onChange: (table: string, check: string, cron: string | undefined) => void;
}) {
  const used = tables.map((t) => ({ t, checks: t.checks.filter(isUsed) })).filter((x) => x.checks.length);
  const [open, setOpen] = useState(() => used.some((x) => x.checks.some((c) => c.cron)));
  const [each, setEach] = useState<Set<string>>(() => new Set(used.filter((x) => new Set(x.checks.map((c) => c.cron)).size > 1).map((x) => tableId(x.t))));
  const rest = `With the rest: ${describeWhen(when).replace(/^Runs /, '')}`;
  return (
    <div className="mt-4 border-t border-gray-100 pt-3">
      <button type="button" aria-expanded={open} onClick={() => setOpen((o) => !o)} className="flex items-center gap-1 text-gray-700 hover:text-gray-900">
        <ChevronRight className={`h-4 w-4 transition-transform ${open ? 'rotate-90' : ''}`} /> Check some at another time
      </button>
      {open && (
        <ul className="mt-2 divide-y divide-gray-100 rounded-md border border-gray-200">
          {used.map(({ t, checks }) => {
            const id = tableId(t);
            return (
              <li key={id} aria-label={t.name} className="px-3 py-2.5">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="truncate font-medium">{t.name}</span>
                  {checks.length > 1 && (
                    <button
                      type="button" className="shrink-0 text-xs text-primary hover:underline"
                      onClick={() => {
                        const next = new Set(each);
                        if (each.has(id)) { next.delete(id); checks.forEach((c) => onChange(id, c.id, checks[0].cron)); } else next.add(id);
                        setEach(next);
                      }}
                    >{each.has(id) ? 'One time for all of them' : 'Choose for each check'}</button>
                  )}
                </div>
                {each.has(id)
                  ? checks.map((c) => (
                    <div key={c.id} className="mt-2.5">
                      <p className="mb-1 break-words text-gray-700">{c.kind === 'rows' ? `Has at least ${c.min_rows} ${c.min_rows === 1 ? 'row' : 'rows'}` : c.kind === 'blank' ? `Never blank: ${c.columns?.filter((x) => x.on).map((x) => x.name).join(', ')}` : c.text}</p>
                      <OwnTime label={`When: ${c.text}`} rest={rest} start={when} timezone={timezone} cron={c.cron} onChange={(cron) => onChange(id, c.id, cron)} />
                    </div>
                  ))
                  : <div className="mt-1.5"><OwnTime label={`When: ${t.name}`} rest={rest} start={when} timezone={timezone} cron={checks[0].cron} onChange={(cron) => checks.forEach((c) => onChange(id, c.id, cron))} /></div>}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function PickChecks({ projectId, connection, tables, onChange, onAdd }: {
  projectId: string; connection: string; tables: LookedAt[];
  onChange: (table: string, check: string, patch: Partial<WatchCheck>) => void; onAdd: (table: string, check: WatchCheck) => void;
}) {
  const [adding, setAdding] = useState<string | null>(null);
  return (
    <div className="space-y-4">
      <p className="text-gray-600">Suggested from what the data looks like today. Keep the ones that should always be true.</p>
      {tables.map((t) => {
        const id = tableId(t);
        return (
          <section key={id} aria-label={t.name} className="rounded-lg border border-gray-200">
            <h3 className="flex items-baseline justify-between gap-3 border-b border-gray-100 px-4 py-2 font-medium">
              <span className="truncate">{t.name}</span>
              <span className="shrink-0 text-xs font-normal text-gray-500">{t.error ? '' : rowsInWords(t.rows) || `${rowsInWords(t.looked_at)} looked at`}</span>
            </h3>
            {t.error && <p className="break-words px-4 py-2.5 text-xs text-amber-700">This table couldn’t be read: {t.error}</p>}
            <ul className="divide-y divide-gray-50">
              {t.checks.map((c) => <Check key={c.id} check={c} onChange={(patch) => onChange(id, c.id, patch)} />)}
            </ul>
            {!t.error && (adding === id
              ? <div className="border-t border-gray-100 bg-gray-50 px-4 py-3"><AddCheck projectId={projectId} connection={connection} table={t} onCancel={() => setAdding(null)} onAdd={(c) => { onAdd(id, c); setAdding(null); }} /></div>
              : <button type="button" onClick={() => setAdding(id)} className="flex items-center gap-1.5 border-t border-gray-100 px-4 py-2 text-primary hover:underline"><Plus className="h-4 w-4" /> Add another check</button>)}
          </section>
        );
      })}
    </div>
  );
}

function Check({ check: c, onChange }: { check: WatchCheck; onChange: (patch: Partial<WatchCheck>) => void }) {
  const [all, setAll] = useState(false);
  const columns = c.columns ?? [];
  const label = c.kind === 'blank' ? 'Never blank' : c.text;
  return (
    <li className="flex items-start gap-2.5 px-4 py-2.5">
      <input type="checkbox" className="mt-0.5" aria-label={label} checked={c.on} onChange={(e) => onChange({ on: e.target.checked })} />
      <div className={`min-w-0 flex-1 ${c.on ? '' : 'text-gray-500'}`}>
        {c.kind === 'rows' ? (
          <span className="flex flex-wrap items-center gap-1.5">
            Has at least
            <input type="number" min={1} value={c.min_rows || ''} aria-label="Fewest rows" onChange={(e) => onChange({ min_rows: Math.max(0, Math.floor(Number(e.target.value) || 0)) })} className="w-28 rounded-md border border-gray-300 px-2 py-0.5" />
            {c.min_rows === 1 ? 'row' : 'rows'}
          </span>
        ) : c.kind === 'blank' ? (
          <div>
            Never blank:
            <div className="mt-1.5 flex flex-wrap gap-1.5">
              {columns.filter((x) => all || x.on || columns.length <= 6).map((x) => (
                <button
                  key={x.name} type="button" aria-pressed={x.on}
                  onClick={() => { const next = columns.map((y) => (y.name === x.name ? { ...y, on: !y.on } : y)); onChange({ columns: next, on: next.some((y) => y.on) }); }}
                  className={`rounded-full border px-2.5 py-0.5 text-xs ${x.on ? 'border-primary/40 bg-primary/10 text-gray-900' : 'border-gray-300 text-gray-500 hover:bg-gray-50'}`}
                >{x.name}</button>
              ))}
              {!all && columns.length > 6 && columns.some((x) => !x.on) && <button type="button" onClick={() => setAll(true)} className="text-xs text-primary hover:underline">More columns</button>}
            </div>
          </div>
        ) : <span className="break-words">{c.text}</span>}
        {c.note && <p className="mt-0.5 text-xs text-gray-500">{c.note}</p>}
      </div>
    </li>
  );
}

const GIVE_UP = 5 * 60_000;
function Done({ projectId, saved, onChecked }: { projectId: string; saved: { checks: string[]; jobs: string[]; tables: number }; onChecked?: () => void }) {
  const [state, setState] = useState<'idle' | 'running' | 'done' | 'late'>('idle');
  const [result, setResult] = useState<ReturnType<typeof resultsInWords> | null>(null);
  const [telling, setTelling] = useState(false);
  const [told, setTold] = useState(false);
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  const taken = (useProjectStore.getState().currentProject?.components ?? []).filter((c) => c.component_type.endsWith('FailureAlertSensorComponent')).map((c) => String(c.attributes?.sensor_name ?? c.id));

  const check = async () => {
    setState('running');
    setResult(null);
    const since = Date.now() - 1000;
    try {
      // One program for each schedule: starting one for each check takes longer than the check itself.
      for (const job of saved.jobs) await pipelinesApi.launch(projectId, job, { execution: { config: { in_process: {} } } });
      while (here.current && Date.now() - since < GIVE_UP) {
        await new Promise((r) => setTimeout(r, 3000));
        const r = resultsInWords((await projectsApi.listMonitors(projectId)).monitors, saved.checks, since);
        if (!here.current) return;
        setResult(r);
        if (r.done >= saved.checks.length) { setState('done'); onChecked?.(); return; }
      }
      setState('late');
    } catch (e) {
      setState('idle');
      notify.problem(e, { title: 'The checks couldn’t be started' });
    }
  };

  if (!saved.jobs.length) return <p className="text-gray-700">{saved.tables} {saved.tables === 1 ? 'table is' : 'tables are'} listed in this project now. Steps can build on them, and they appear on the map once one does.</p>;
  return (
    <div className="space-y-5">
      <p className="flex items-start gap-2"><CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-green-600" /> {saved.checks.length} {saved.checks.length === 1 ? 'check is' : 'checks are'} set up on {saved.tables} {saved.tables === 1 ? 'table' : 'tables'}. You’ll find them under Monitors.</p>
      <div>
        <button type="button" onClick={check} disabled={state === 'running'} className="flex items-center gap-1.5 rounded-md border border-gray-300 px-3 py-1.5 hover:bg-gray-50 disabled:opacity-60">
          {state === 'running' && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{state === 'running' ? 'Checking…' : state === 'done' ? 'Check again' : 'Check now'}
        </button>
        {(result || state === 'late') && (
          <p role="status" className={`mt-2 ${state === 'done' ? (result?.failed.length || result?.broken.length ? 'text-red-700' : 'text-green-700') : 'text-gray-600'}`}>
            {state === 'late' ? 'This is taking long. Runs shows how far it is.' : result?.words}
          </p>
        )}
        {state === 'done' && result && [...result.failed, ...result.broken].length > 0 && (
          <ul className="mt-1 list-disc pl-5 text-gray-700">{[...result.failed, ...result.broken].map((x) => <li key={x} className="break-words">{x}</li>)}</ul>
        )}
      </div>
      {told ? <p className="flex items-center gap-2 text-green-700"><BellRing className="h-4 w-4" /> You’ll get a message when one of them fails.</p>
        : telling ? <LocalAlertForm checks={saved.checks} taken={taken} onDone={(added) => { setTelling(false); setTold(!!added); }} />
        : <button type="button" onClick={() => setTelling(true)} className="flex items-center gap-1.5 rounded-md border border-gray-300 px-3 py-1.5 hover:bg-gray-50"><BellRing className="h-4 w-4" /> Tell me when one fails</button>}
    </div>
  );
}
