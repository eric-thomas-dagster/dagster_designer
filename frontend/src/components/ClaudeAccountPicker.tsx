import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Loader2, LogIn, Trash2 } from 'lucide-react';
import { claudeTasksApi, type ClaudeAccount } from '@/services/api';
import { confirmDialog, notify } from './Notifications';

const KEY = ['claude-accounts'];
const INPUT = 'w-full rounded-md border border-gray-300 bg-white px-2.5 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500';
const LONGEST = 5 * 60_000;

/** The further Claude accounts of this computer. `waitingFor`: look again until that one is signed in. */
export const useClaudeAccounts = (waitingFor?: string | null) => useQuery({
  queryKey: KEY, queryFn: claudeTasksApi.accounts, staleTime: 60_000, retry: 1,
  refetchInterval: (q) => (waitingFor && !q.state.data?.find((a) => a.id === waitingFor)?.signed_in ? 3000 : false),
});
export const accountIn = (accounts: ClaudeAccount[] | undefined, folder?: string | null) => (folder ? accounts?.find((a) => a.folder === folder) : undefined);

/** Which Claude account does the work: the computer's own (no folder), or another one, which can be added here. */
export function ClaudeAccountPicker({ folder, onChange, label = 'Claude account', extra }: {
  folder?: string | null; onChange: (folder: string | undefined) => void; label?: string;
  /** Another way to sign in, next to the accounts. */
  extra?: { label: string; chosen: boolean; onChoose: () => void };
}) {
  const client = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [waiting, setWaiting] = useState<string | null>(null);
  const { data: accounts } = useClaudeAccounts(waiting);
  const account = accountIn(accounts, folder);

  useEffect(() => {
    if (!waiting) return;
    const late = setTimeout(() => { setWaiting(null); notify.warning('The sign-in wasn’t finished. Try again when you’re ready.'); }, LONGEST);
    return () => clearTimeout(late);
  }, [waiting]);
  const done = waiting ? accounts?.find((a) => a.id === waiting && a.signed_in) : undefined;
  useEffect(() => {
    if (!done) return;
    setWaiting(null);
    notify.success(`${done.name} is signed in${done.email ? ` as ${done.email}` : ''}.`);
  }, [done]);

  const signIn = async (id: string) => {
    setWaiting(id);
    try { await claudeTasksApi.signInAccount(id); } catch (e) { setWaiting(null); notify.problem(e, { title: 'The sign-in page couldn’t be opened' }); }
  };
  const add = async () => {
    try {
      const { accounts: now, id } = await claudeTasksApi.addAccount(name);
      client.setQueryData(KEY, now);
      setAdding(false); setName('');
      onChange(now.find((a) => a.id === id)?.folder);
      await signIn(id);
    } catch (e) { notify.problem(e, { title: 'The account wasn’t added' }); }
  };
  const remove = async (a: ClaudeAccount) => {
    if (!(await confirmDialog('This signs the account out on this computer. Steps that use it stop working until you pick another account. Your Claude account itself stays as it is.', { title: `Remove ${a.name}?`, confirmLabel: 'Remove', destructive: true }))) return;
    try { client.setQueryData(KEY, await claudeTasksApi.removeAccount(a.id)); onChange(undefined); } catch (e) { notify.problem(e, { title: 'The account wasn’t removed' }); }
  };

  return (
    <div className="space-y-1.5">
      <label className="block text-sm font-medium text-gray-700">{label}
        <select value={adding ? 'add' : extra?.chosen ? 'extra' : folder ?? ''} className={`${INPUT} mt-1 font-normal`} onChange={(e) => {
          const v = e.target.value;
          setAdding(v === 'add');
          if (v === 'extra') extra?.onChoose(); else if (v !== 'add') onChange(v || undefined);
        }}>
          <option value="">The one this computer is signed in to</option>
          {accounts?.map((a) => <option key={a.id} value={a.folder}>{a.name}{a.email ? ` (${a.email})` : ''}</option>)}
          {folder && accounts && !account && <option value={folder}>Not on this computer: {folder.split('/').pop()}</option>}
          <option value="add">Add another account…</option>
          {extra && <option value="extra">{extra.label}</option>}
        </select>
      </label>
      {adding && (
        <form className="space-y-1.5 rounded border border-gray-200 bg-gray-50 p-2.5" onSubmit={(e) => { e.preventDefault(); void add(); }}>
          <div className="flex gap-1.5">
            <input autoFocus aria-label="Name for this account" value={name} onChange={(e) => setName(e.target.value)} placeholder="Work" className={INPUT} />
            <button type="submit" disabled={!name.trim()} className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-accent disabled:opacity-60"><LogIn className="h-3.5 w-3.5" /> Sign in</button>
          </div>
          <p className="text-xs text-gray-600">Claude opens in your browser. Check there that it shows the account you mean: it may start with the one you used last.</p>
        </form>
      )}
      {!adding && !extra?.chosen && account && (
        <div className="flex items-center gap-2 text-xs text-gray-600">
          {waiting === account.id ? <span className="flex items-center gap-1.5"><Loader2 className="h-3 w-3 animate-spin" /> Finish in your browser…</span>
            : account.signed_in === false ? <><span className="text-amber-700">Not signed in.</span> <button type="button" onClick={() => void signIn(account.id)} className="text-primary hover:underline">Sign in</button></>
              : <span>With the calendar, email and files connected to that account.</span>}
          <button type="button" onClick={() => void remove(account)} aria-label={`Remove ${account.name}`} title="Remove this account from this computer" className="ml-auto rounded p-1 text-gray-400 hover:bg-gray-100"><Trash2 className="h-3.5 w-3.5" /></button>
        </div>
      )}
      {folder && accounts && !account && !adding && <p role="alert" className="text-xs text-amber-700">This account isn’t on this computer. Pick another, or add it again with the same name.</p>}
    </div>
  );
}
