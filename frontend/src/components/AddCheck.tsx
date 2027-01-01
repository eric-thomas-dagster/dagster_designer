import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Loader2 } from 'lucide-react';
import { buildCron, isValidCron, whenOf, type When } from '@/lib/quickSchedule';
import { columnsFor, kindsFor, tableId } from '@/lib/watchDatabase';
import { connectionsApi, watchApi, type LookedAt, type WatchCheck } from '@/services/api';
import { WhenPicker } from './WhenPicker';

const FIELD = 'rounded-md border border-gray-300 bg-white px-2 py-1.5';
const LOOKS = [['email', 'an email address'], ['web', 'a web address'], ['phone', 'a phone number'], ['digits', 'only digits']];

/** With the others, or at a time of its own (a cron expression). */
export function OwnTime({ label, rest, own = 'At its own time', start, timezone, cron, onChange }: {
  label: string; rest: string; own?: string; start: When; timezone: string; cron: string | undefined; onChange: (cron: string | undefined) => void;
}) {
  const [when, setWhen] = useState<When>(() => (cron ? whenOf(cron) : start));
  return (
    <div>
      <select aria-label={label} value={cron === undefined ? 'rest' : 'own'} onChange={(e) => onChange(e.target.value === 'own' ? buildCron(when) : undefined)} className={`${FIELD} max-w-full`}>
        <option value="rest">{rest}</option>
        <option value="own">{own}</option>
      </select>
      {cron !== undefined && <div className="mt-2"><WhenPicker when={when} setWhen={(next) => { const w = next(when); setWhen(w); onChange(buildCron(w)); }} timezone={timezone} /></div>}
    </div>
  );
}

function Pick({ label, value, onChange, options, none = 'Pick a column' }: { label: string; value: string; onChange: (v: string) => void; options: string[]; none?: string }) {
  return (
    <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} className={`${FIELD} max-w-[16rem]`}>
      <option value="">{none}</option>
      {options.map((o) => <option key={o} value={o}>{o}</option>)}
    </select>
  );
}

/** One more check on a watched table, in plain words. It is tried on the database before it is handed over. */
export function AddCheck({ projectId, connection, table, extra, cron, addLabel = 'Add', onAdd, onCancel }: {
  projectId: string; connection: string; table: LookedAt;
  /** Shown above the buttons, such as when it runs. */
  extra?: React.ReactNode;
  cron?: string;
  addLabel?: string;
  onAdd: (check: WatchCheck) => void | Promise<void>;
  onCancel: () => void;
}) {
  const columns = table.columns ?? [];
  const [kind, setKind] = useState('');
  const [asked, setAsked] = useState<Record<string, any>>({});
  const [other, setOther] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  const set = (patch: Record<string, unknown>) => { setProblem(null); setAsked((a) => ({ ...a, ...patch })); };
  const text = (name: string) => String(asked[name] ?? '');

  const { data: found } = useQuery({
    queryKey: ['watch-tables', projectId, connection], queryFn: () => watchApi.tables(projectId, connection),
    enabled: kind === 'found', retry: false, staleTime: 60_000, refetchOnWindowFocus: false,
  });
  const others = found?.tables ?? [];
  const there = others.find((t) => tableId(t) === other);
  const { data: theirs } = useQuery({
    queryKey: ['watch-columns', projectId, connection, other], enabled: !!there, retry: false, staleTime: 60_000,
    queryFn: () => connectionsApi.values(projectId, { what: 'columns', connection, inside: [there!.schema, there!.name].filter(Boolean).join('.') }),
  });

  const names = columnsFor(kind, columns).map((c) => c.name);
  const times = columnsFor('order', columns).map((c) => c.name);
  const numbers = columnsFor('between', columns).map((c) => c.name);
  const column = <Pick label="Column" value={text('column')} onChange={(v) => set({ column: v })} options={names} />;
  const number = (name: string, label: string, width = 'w-24') => <input type="text" inputMode="decimal" aria-label={label} value={text(name)} onChange={(e) => set({ [name]: e.target.value })} className={`${FIELD} ${width}`} />;

  const add = async () => {
    setBusy(true);
    setProblem(null);
    try {
      const check = {
        kind, ...asked,
        ...(kind === 'values' ? { values: text('values').split('\n') } : {}),
        ...(kind === 'columns' ? { columns: columns.map((c) => c.name) } : {}),
        ...(kind === 'found' ? { other: { schema: there?.schema ?? '', name: there?.name ?? '', column: text('other_column') } } : {}),
      };
      const r = await watchApi.tryCheck(projectId, { connection, schema_name: table.schema, name: table.name, check, taken: table.checks.map((c) => c.id) });
      if (here.current) await onAdd({ ...r.check, ...(cron ? { cron } : {}) });
    } catch (e: any) {
      const said = e?.response?.data?.detail;
      if (here.current) setProblem(typeof said === 'string' ? said : 'The check couldn’t be tried.');
    } finally {
      if (here.current) setBusy(false);
    }
  };

  return (
    <div className="space-y-3 text-sm text-gray-900">
      <label className="block">
        <span className="mb-1 block font-medium">What should be true?</span>
        <select
          autoFocus aria-label="What should be true?" value={kind} className={`${FIELD} w-full`}
          onChange={(e) => { setKind(e.target.value); setOther(''); setProblem(null); setAsked(e.target.value === 'usual' ? { time: table.time ?? times[0] ?? '', percent: '50' } : e.target.value === 'filled' ? { percent: '5' } : e.target.value === 'looks' ? { looks: 'email' } : {}); }}
        >
          <option value="">Choose…</option>
          {kindsFor(columns).map((k) => <option key={k.id} value={k.id}>{k.label}</option>)}
        </select>
        {kind && <span className="mt-1 block text-xs text-gray-500">{kindsFor(columns).find((k) => k.id === kind)?.hint}</span>}
      </label>

      <div className="flex flex-wrap items-center gap-2 empty:hidden">
        {kind === 'between' && <>{column} is between {number('low', 'Lowest')} and {number('high', 'Highest')}<span className="w-full text-xs text-gray-500">Leave one empty for no limit on that side.</span></>}
        {kind === 'filled' && <>{column} is blank in at most {number('percent', 'Most percent blank', 'w-16')} % of the rows</>}
        {kind === 'unique' && <>No two rows have the same {column}</>}
        {kind === 'looks' && <>{column} is always <select aria-label="What it looks like" value={text('looks')} onChange={(e) => set({ looks: e.target.value })} className={FIELD}>{LOOKS.map(([id, l]) => <option key={id} value={id}>{l}</option>)}</select></>}
        {kind === 'order' && <><Pick label="Earlier date" value={text('column')} onChange={(v) => set({ column: v })} options={times} /> is never after <Pick label="Later date" value={text('second')} onChange={(v) => set({ second: v })} options={times} /></>}
        {kind === 'values' && (
          <div className="w-full space-y-2">
            <div className="flex items-center gap-2">{column} is always one of</div>
            <textarea aria-label="Values, one on each line" rows={3} value={text('values')} onChange={(e) => set({ values: e.target.value })} placeholder="One on each line" className={`${FIELD} w-full`} />
          </div>
        )}
        {kind === 'found' && (
          <>{column} is always in
            <select aria-label="Other table" value={other} onChange={(e) => { setOther(e.target.value); set({ other_column: '' }); }} className={`${FIELD} max-w-[16rem]`}>
              <option value="">{found ? 'Pick a table' : 'Looking for tables…'}</option>
              {others.map((t) => <option key={tableId(t)} value={tableId(t)}>{t.schema && t.schema !== table.schema ? `${t.schema}.` : ''}{t.name}</option>)}
            </select>
            {there && <Pick label="Column in the other table" value={text('other_column')} onChange={(v) => set({ other_column: v })} options={(theirs?.values ?? []).map((v) => v.name)} none={theirs ? 'Pick a column' : 'Looking…'} />}
          </>
        )}
        {kind === 'usual' && (
          <>
            <Pick label="What to compare" value={text('column')} onChange={(v) => set({ column: v })} options={numbers} none="The number of new rows" />
            in a week stays within {number('percent', 'Percent', 'w-16')} % of usual, by {<Pick label="Date column" value={text('time')} onChange={(v) => set({ time: v })} options={times} />}
            <span className="w-full text-xs text-gray-500">Picking a number column compares its total. Usual is the average of the four weeks before, so it starts to count once the table has that much history.</span>
          </>
        )}
        {kind === 'sql' && (
          <div className="w-full space-y-2">
            <input aria-label="What should be true, in a few words" value={text('text')} onChange={(e) => set({ text: e.target.value })} placeholder="In a few words, like: every refund has an order" className={`${FIELD} w-full`} />
            <textarea aria-label="Query that finds wrong rows" rows={4} spellCheck={false} value={text('sql')} onChange={(e) => set({ sql: e.target.value })} placeholder={`SELECT * FROM ${[table.schema, table.name].filter(Boolean).join('.')} WHERE …`} className={`${FIELD} w-full font-mono text-xs`} />
            <p className="text-xs text-gray-500">The check passes when the query finds no rows.</p>
          </div>
        )}
      </div>
      {extra}
      {problem && <p role="alert" className="break-words text-red-700">{problem}</p>}
      <div className="flex items-center justify-end gap-2">
        {busy && <span role="status" className="mr-auto text-xs text-gray-500">Trying it on your data…</span>}
        <button type="button" onClick={onCancel} disabled={busy} className="rounded-md px-3 py-1.5 text-gray-700 hover:bg-gray-100 disabled:opacity-50">Cancel</button>
        <button type="button" onClick={add} disabled={busy || !kind || (cron !== undefined && !isValidCron(cron))} className="flex items-center gap-1.5 rounded-md bg-primary px-4 py-1.5 text-primary-foreground hover:opacity-90 disabled:opacity-50">
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{addLabel}
        </button>
      </div>
    </div>
  );
}
