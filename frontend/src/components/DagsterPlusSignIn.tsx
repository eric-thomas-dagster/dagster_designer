import { useCallback, useEffect, useRef, useState } from 'react';
import { Cloud, Loader2, LogOut, CheckCircle2, ExternalLink, Terminal } from 'lucide-react';
import { dagsterPlusAuthApi, type DagsterPlusSession } from '@/services/api';
import { isTauri, openExternalUrl, secretSet, secretDelete } from '@/services/tauri';
import { signInWithBrowser, signInWithDgCli, signOut, SignInCancelled, type SignInDeps } from '@/lib/dagsterPlusSignIn';
import { notify } from './Notifications';

const CHANGED_EVENT = 'dagster-plus-session-changed';

const signInDeps: Omit<SignInDeps, 'onUrl'> = {
  start: dagsterPlusAuthApi.start,
  status: dagsterPlusAuthApi.status,
  finish: dagsterPlusAuthApi.finish,
  persist: dagsterPlusAuthApi.persist,
  cancel: dagsterPlusAuthApi.cancel,
  openUrl: openExternalUrl,
  secretSet,
};

/** Asked once for every part of the page that wants it at the same moment. */
const asking = new Map<boolean, Promise<DagsterPlusSession>>();
function askSession(check: boolean) {
  let asked = asking.get(check);
  if (!asked) {
    asked = dagsterPlusAuthApi.session(check);
    asking.set(check, asked);
    const done = () => { if (asking.get(check) === asked) asking.delete(check); };
    asked.then(done, done);
  }
  return asked;
}

/** The signed-in Dagster+ account, kept current across every place that shows it. */
export function useDagsterPlusSession(check = false) {
  const [session, setSession] = useState<DagsterPlusSession | null>(null);
  const refresh = useCallback(() => {
    askSession(check).then(setSession).catch(() => setSession({ signed_in: false }));
  }, [check]);
  useEffect(() => {
    refresh();
    window.addEventListener(CHANGED_EVENT, refresh);
    return () => window.removeEventListener(CHANGED_EVENT, refresh);
  }, [refresh]);
  return { session, refresh };
}

function announce() {
  asking.clear();
  window.dispatchEvent(new Event(CHANGED_EVENT));
}

/**
 * "Sign in to Dagster+" -- opens the system browser and waits for Dagster+ to hand back the org and a user token.
 * Shows who is signed in, with Sign out. `compact` is the one-line version for dialogs.
 */
export function DagsterPlusSignIn({ compact = false, onSignedIn, region: regionProp }: {
  compact?: boolean;
  onSignedIn?: (s: { organization: string; region: string }) => void;
  /** Pass the region the surrounding form already asks for: the sign-in then uses it and shows no region toggle of its own. */
  region?: 'us' | 'eu';
}) {
  const { session } = useDagsterPlusSession(!compact);
  const [ownRegion, setRegion] = useState<'us' | 'eu'>('us');
  const region = regionProp ?? ownRegion;
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  const cancelled = useRef(false);
  useEffect(() => () => { cancelled.current = true; }, []);
  // `dg plus login` already signed in on this computer? Offer it as a one-click sign-in.
  const [dgCli, setDgCli] = useState<{ organization: string; region: string } | null>(null);
  useEffect(() => {
    if (session && !session.signed_in) {
      dagsterPlusAuthApi.cli()
        .then((c) => setDgCli(c.available && c.organization ? { organization: c.organization, region: c.region || 'us' } : null))
        .catch(() => setDgCli(null));
    }
  }, [session?.signed_in]);

  const useDg = async () => {
    setBusy(true);
    try {
      const r = await signInWithDgCli({ useCli: dagsterPlusAuthApi.useCli, persist: dagsterPlusAuthApi.persist, secretSet });
      notify.success(`Signed in to Dagster+ as ${r.organization}, using dg's sign-in${r.keychain ? ' — token saved in your keychain' : ''}.`);
      announce();
      onSignedIn?.({ organization: r.organization, region: r.region });
    } catch (e: any) {
      notify.error(e?.response?.data?.detail || e?.message || 'Sign-in failed.');
    } finally {
      setBusy(false);
    }
  };

  const start = async () => {
    cancelled.current = false;
    setBusy(true);
    setUrl(null);
    try {
      const r = await signInWithBrowser(region, { ...signInDeps, onUrl: setUrl }, () => cancelled.current);
      notify.success(`Signed in to Dagster+ as ${r.organization}${r.keychain ? ' — token saved in your keychain' : ''}.`);
      announce();
      onSignedIn?.({ organization: r.organization, region: r.region });
    } catch (e: any) {
      if (!(e instanceof SignInCancelled)) notify.error(e?.response?.data?.detail || e?.message || 'Sign-in failed.');
    } finally {
      setBusy(false);
      setUrl(null);
    }
  };

  const doSignOut = async () => {
    try {
      await signOut({ logout: dagsterPlusAuthApi.logout, secretDelete });
      notify.success('Signed out of Dagster+.');
    } catch (e: any) {
      notify.error(e?.response?.data?.detail || 'Sign-out failed.');
    } finally {
      announce();
    }
  };

  if (session?.signed_in && !busy) {
    return (
      <div className={`flex items-center justify-between gap-3 rounded border border-emerald-200 bg-emerald-50 ${compact ? 'px-3 py-2' : 'p-3'}`}>
        <div className="flex items-start gap-2 min-w-0 text-sm text-emerald-900">
          <CheckCircle2 className="w-4 h-4 mt-0.5 flex-shrink-0" />
          <div className="min-w-0">
            <div>
              Signed in to <span className="font-mono font-semibold">{session.organization}</span>
              {session.region === 'eu' && <span className="ml-1 text-xs uppercase text-emerald-700">(EU)</span>}
            </div>
            {!compact && session.deployments && session.deployments.length > 0 && (
              <div className="text-xs text-emerald-800/80 truncate">Deployments: {session.deployments.join(', ')}</div>
            )}
            {!compact && session.error && (
              <div className="text-xs text-rose-700">The token didn't work just now: {session.error}. Sign in again.</div>
            )}
          </div>
        </div>
        <button
          type="button"
          onClick={doSignOut}
          className="inline-flex items-center gap-1 px-2.5 py-1 text-xs text-gray-700 border border-gray-300 bg-white rounded hover:bg-gray-50 flex-shrink-0"
        >
          <LogOut className="w-3.5 h-3.5" /> Sign out
        </button>
      </div>
    );
  }

  return (
    <div className={compact ? 'space-y-1.5' : 'space-y-2'}>
      <div className="flex items-center gap-2 flex-wrap">
        <button
          type="button"
          onClick={busy ? () => { cancelled.current = true; } : start}
          className={`inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium rounded ${
            busy ? 'text-gray-700 border border-gray-300 bg-white hover:bg-gray-50' : 'text-white bg-gradient-to-br from-blue-500 to-cyan-500 hover:from-blue-600 hover:to-cyan-600'
          }`}
        >
          {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Cloud className="w-4 h-4" />}
          {busy ? 'Waiting for the browser… (Cancel)' : 'Sign in to Dagster+'}
        </button>
        {regionProp === undefined && <div className="inline-flex rounded border border-gray-300 overflow-hidden text-xs" title="Where your org is hosted (…eu.dagster.cloud → EU)">
          {(['us', 'eu'] as const).map((r) => (
            <button
              key={r}
              type="button"
              disabled={busy}
              onClick={() => setRegion(r)}
              className={`px-2 py-1 font-medium ${region === r ? 'bg-blue-600 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}
            >
              {r.toUpperCase()}
            </button>
          ))}
        </div>}
        {dgCli && !busy && (
          <button
            type="button"
            onClick={useDg}
            title="Use the account `dg plus login` signed in on this computer"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm text-gray-800 border border-gray-300 bg-white rounded hover:bg-gray-50"
          >
            <Terminal className="w-4 h-4" /> Use my dg sign-in: <span className="font-mono">{dgCli.organization}</span>
          </button>
        )}
      </div>
      {busy && url && (
        <p className="text-xs text-gray-500">
          Finish signing in in your browser. No window?{' '}
          <button type="button" onClick={() => openExternalUrl(url)} className="text-blue-600 hover:underline inline-flex items-center gap-0.5">
            Open the Dagster+ sign-in page <ExternalLink className="w-3 h-3" />
          </button>
        </p>
      )}
      {!compact && !busy && (
        <p className="text-xs text-gray-500">
          Opens Dagster+ in your browser — the same sign-in as <span className="font-mono">dg plus login</span>.{' '}
          {isTauri
            ? 'The token is kept in your operating system’s keychain.'
            : 'The token is saved in the Designer backend’s .env. The browser must run on the same machine as the backend.'}
        </p>
      )}
    </div>
  );
}
