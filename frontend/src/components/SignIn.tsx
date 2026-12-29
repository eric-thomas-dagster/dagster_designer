import { useEffect, useRef, useState } from 'react';
import { AlertCircle, CheckCircle2, Loader2, LogIn } from 'lucide-react';
import { connectionsApi, type GoogleClient, type SignInStatus } from '@/services/api';

const words = (e: any, fallback: string) => e?.response?.data?.detail || e?.message || fallback;

/** Signs in to a service in the browser, for servers that take a login instead of a key. */
export function SignIn({ projectId, form, url, before, forDagsterPlus, google, onChange }: {
  projectId: string;
  form: string;
  /** The server's address, when the person fills it in. */
  url?: string;
  /** There is a sign-in from earlier. */
  before: boolean;
  /** The sign-in will be kept on Dagster+, not on this computer. */
  forDagsterPlus?: boolean;
  google?: GoogleClient;
  /** The finished sign-in and what the service offers, or null while there is none. */
  onChange: (id: string | null, tools?: string[]) => void;
}) {
  const [id, setId] = useState<string | null>(null);
  const [status, setStatus] = useState<SignInStatus | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const report = useRef(onChange);
  report.current = onChange;
  const busy = !!id && !problem && (!status || status.state === 'preparing' || status.state === 'waiting');

  useEffect(() => {
    if (!busy || !id) return;
    let over = false;
    const timer = setInterval(async () => {
      try {
        const now = await connectionsApi.signInStatus(id);
        if (over) return;
        setStatus(now);
        if (now.state === 'done') report.current(id, now.tools);
        if (now.state === 'error') setProblem(now.error || 'The sign-in did not work.');
      } catch (e: any) {
        if (!over && e?.response) setProblem(words(e, 'The sign-in stopped.'));
      }
    }, 1000);
    return () => { over = true; clearInterval(timer); };
  }, [busy, id]);
  // Closing the form gives up on a sign-in that is still open.
  const open = useRef<string | null>(null);
  open.current = busy ? id : null;
  useEffect(() => () => { report.current(null); if (open.current) connectionsApi.cancelSignIn(open.current).catch(() => undefined); }, []);

  const start = async () => {
    setProblem(null);
    setStatus(null);
    onChange(null);
    try {
      setId((await connectionsApi.signIn(projectId, form, url, forDagsterPlus, google)).id);
    } catch (e) {
      setProblem(words(e, 'The sign-in could not be started.'));
    }
  };
  const done = status?.state === 'done';

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        <button type="button" onClick={start} disabled={busy || url === ''} className="flex items-center gap-1.5 rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-800 hover:bg-gray-50 disabled:opacity-50">
          {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <LogIn className="h-4 w-4" />} {done || before ? 'Sign in again' : 'Sign in'}
        </button>
        {(done || (before && !busy)) && (
          <span role="status" className="flex items-center gap-1.5 text-sm text-green-700">
            <CheckCircle2 className="h-4 w-4 shrink-0" /> Signed in{done && status!.tools.length > 0 && `. It offers ${status!.tools.length} ${status!.tools.length === 1 ? 'tool' : 'tools'}.`}
          </span>
        )}
      </div>
      {busy && (
        <p role="status" className="text-xs text-gray-600">
          {status?.signed ? 'You’re signed in. Asking it what it can do. This can take a minute…' : status?.link
            ? <>Finish signing in in your browser, then come back here. With several accounts or workspaces, check there that it’s the right one. <a href={status.link} target="_blank" rel="noreferrer" className="text-primary underline">Open the page again</a></>
            : 'Getting ready. The first time can take a minute.'}
        </p>
      )}
      {problem && <p role="alert" className="flex items-start gap-1.5 text-sm text-red-700"><AlertCircle className="mt-0.5 h-4 w-4 shrink-0" /><span className="min-w-0 break-words">{problem}</span></p>}
    </div>
  );
}
