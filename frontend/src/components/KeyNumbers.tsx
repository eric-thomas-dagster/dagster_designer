import { Plus, Trash2 } from 'lucide-react';
import { columnsFor, HOWS, isNumber, ISES, nameOf, tablesFor, type How, type Is, type KeyNumber } from '@/lib/keyNumbers';
import type { AgentTable } from '@/lib/agentTables';

const INPUT = 'rounded-md border border-gray-300 bg-white px-2 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500';

/** Says how a number such as revenue is worked out, so an agent works it out the same way every time. */
export function KeyNumbers({ tables, numbers, onChange }: { tables: AgentTable[]; numbers: KeyNumber[]; onChange: (next: KeyNumber[]) => void }) {
  const from = tablesFor(tables);
  const change = (i: number, patch: Partial<KeyNumber>) => onChange(numbers.map((n, j) => (j === i ? { ...n, ...patch } : n)));
  const add = () => {
    const numeric = columnsFor(from[0]).find((c) => isNumber(c.type) && !/(^|_)id$/i.test(c.name));
    onChange([...numbers, { name: '', table: nameOf(from[0]), ...(numeric ? { how: 'sum', column: numeric.name } : { how: 'count' }) }]);
  };
  if (!from.length && !numbers.length) return null;
  return (
    <section aria-label="Key numbers" className="mt-6">
      <h3 className="font-medium">Key numbers <span className="font-normal text-gray-500">(optional)</span></h3>
      <p className="mb-2 text-gray-600">Say how a number like revenue is worked out, so it means the same in every answer.</p>
      <ul className="space-y-3">
        {numbers.map((n, i) => {
          const columns = columnsFor(from.find((t) => nameOf(t) === n.table));
          const picked = n.how === 'sum' || n.how === 'avg' ? columns.filter((c) => isNumber(c.type)) : columns;
          const called = n.name.trim() || `number ${i + 1}`;
          return (
            <li key={i} className="rounded-md border border-gray-200 px-3 py-2.5">
              <div className="flex items-center gap-2">
                <input value={n.name} onChange={(e) => change(i, { name: e.target.value })} aria-label={`Name of ${called}`} placeholder="What do you call it? For example: Revenue" className={`${INPUT} min-w-0 flex-1 font-medium`} />
                <button type="button" onClick={() => onChange(numbers.filter((_, j) => j !== i))} aria-label={`Remove ${called}`} className="rounded p-1 text-gray-400 hover:bg-gray-100 hover:text-red-600"><Trash2 className="h-4 w-4" /></button>
              </div>
              {n.byHand ? (
                <p className="mt-2 break-words text-xs text-gray-600">{n.byHand.description || 'Written by hand.'} <code className="block text-gray-500">{n.byHand.sql ?? n.byHand.expression}</code></p>
              ) : (
                <>
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <select aria-label={`How ${called} is worked out`} value={n.how} onChange={(e) => change(i, { how: e.target.value as How })} className={INPUT}>
                      {(Object.keys(HOWS) as How[]).map((h) => <option key={h} value={h}>{HOWS[h]}</option>)}
                    </select>
                    {n.how === 'own' ? <input value={n.formula ?? ''} onChange={(e) => change(i, { formula: e.target.value })} aria-label={`Formula of ${called}`} placeholder="SUM(price * quantity)" className={`${INPUT} min-w-0 flex-1 font-mono text-xs`} />
                      : n.how !== 'count' && <Pick label={`Column of ${called}`} value={n.column} options={picked.map((c) => c.name)} onChange={(column) => change(i, { column })} />}
                    <span className="text-gray-600">{n.how === 'own' || n.how === 'count' ? 'of' : 'in'}</span>
                    <Pick label={`Table of ${called}`} value={n.table} options={from.map(nameOf)} onChange={(table) => change(i, { table, column: undefined, where: undefined })} />
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-gray-600">
                    <label className="flex items-center gap-2"><input type="checkbox" checked={!!n.where} disabled={!columns.length} onChange={(e) => change(i, { where: e.target.checked ? { column: '', is: '=', value: '' } : undefined })} /> Only some rows{n.where ? ', where' : ''}</label>
                    {n.where && (
                      <>
                        <Pick label={`Which column decides for ${called}`} value={n.where.column} options={columns.map((c) => c.name)} onChange={(column) => change(i, { where: { ...n.where!, column } })} />
                        <select aria-label={`How it compares for ${called}`} value={n.where.is} onChange={(e) => change(i, { where: { ...n.where!, is: e.target.value as Is } })} className={INPUT}>
                          {(Object.keys(ISES) as Is[]).map((is) => <option key={is} value={is}>{ISES[is]}</option>)}
                        </select>
                        <input value={n.where.value} onChange={(e) => change(i, { where: { ...n.where!, value: e.target.value } })} aria-label={`Value for ${called}`} placeholder="paid" className={`${INPUT} w-32`} />
                      </>
                    )}
                  </div>
                </>
              )}
            </li>
          );
        })}
      </ul>
      {from.length > 0 && <button type="button" onClick={add} className="mt-2 flex items-center gap-1 text-primary hover:underline"><Plus className="h-3.5 w-3.5" /> Add a number</button>}
    </section>
  );
}

function Pick({ label, value, options, onChange }: { label: string; value?: string; options: string[]; onChange: (value: string) => void }) {
  return (
    <select aria-label={label} value={value && options.includes(value) ? value : ''} onChange={(e) => onChange(e.target.value)} className={`${INPUT} max-w-[14rem]`}>
      <option value="" disabled>Pick one</option>
      {options.map((o) => <option key={o}>{o}</option>)}
    </select>
  );
}
