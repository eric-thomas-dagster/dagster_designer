import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Github, Loader2, Terminal } from 'lucide-react';
import { promotionApi, type GitHubSignInStatus } from '@/services/api';

/**
 * "Sign in with GitHub" without pasting a token. Shows, in order of preference:
 *   - the signed-in account, with Sign out
 *   - Sign in with GitHub (device flow: a code to enter at github.com/login/device, opened in the browser)
 *   - Use my GitHub CLI sign-in (when `gh` is installed)
 *   - Paste a token instead (fallback; the caller owns that field via onPasteToken)
 */
interface Props {
  /** Fired after a successful sign-in (or sign-out) so the caller can refresh its state. */
  onChange?: (status: GitHubSignInStatus) => void;
  /** Fired whenever it's known who is signed in, also at first. */
  onStatus?: (status: GitHubSignInStatus) => void;
  /** Render the caller's own paste-a-token field when the user picks that fallback. */
  renderPasteField?: () => React.ReactNode;
  compact?: boolean;
}

const SOURCE_LABEL: Record<string, string> = {
  github_app: 'signed in with GitHub',
  oauth_app: 'signed in with GitHub',
  gh_cli: 'using your GitHub CLI sign-in',
  pasted: 'using a pasted token',
};

export function GitHubSignIn({ onChange, onStatus, renderPasteField, compact }: Props) {
  const [status, setStatus] = useState<GitHubSignInStatus | null>(null);
  const [flow, setFlow] = useState<{ flowId: string; code: string; uri: string } | null>(null);
  const [busy, setBusy] = useState<'device' | 'cli' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [showPaste, setShowPaste] = useState(false);
  /** Where to let Designer open repositories, when it may not open any yet. */
  const [allowAt, setAllowAt] = useState<string | null>(null);
  const timer = useRef<number | null>(null);
  const alive = useRef(true);

  const load = () => promotionApi.githubStatus().then((s) => { if (alive.current) { setStatus(s); onStatus?.(s); } return s; });

  useEffect(() => {
    alive.current = true;
    load().catch(() => setStatus(null));
    return () => { alive.current = false; if (timer.current) window.clearTimeout(timer.current); };
  }, []);

  const signedInWithApp = !!status?.signed_in && status.source === 'github_app';
  useEffect(() => {
    if (!signedInWithApp) { setAllowAt(null); return; }
    const look = () => { promotionApi.githubAllowed().then((a) => { if (alive.current) setAllowAt(a.missing ? a.url : null); }).catch(() => {}); };
    look();
    // Back from GitHub, where they just allowed it.
    window.addEventListener('focus', look);
    return () => window.removeEventListener('focus', look);
  }, [signedInWithApp]);

  const finish = async () => {
    setFlow(null); setBusy(null);
    const s = await load();
    onChange?.(s);
  };

  const poll = (flowId: string, interval: number) => {
    timer.current = window.setTimeout(async () => {
      if (!alive.current) return;
      try {
        const r = await promotionApi.githubDevicePoll(flowId);
        if (!alive.current || timer.current === null) return;
        if (r.status === 'pending') return poll(flowId, r.interval ?? interval);
        if (r.status === 'done') return finish();
        setFlow(null); setBusy(null); setError(r.message || 'Sign-in did not finish.');
      } catch (e: any) {
        setFlow(null); setBusy(null); setError(e?.response?.data?.detail || e?.message || String(e));
      }
    }, Math.max(1, interval) * 1000);
  };

  const startDevice = async () => {
    setBusy('device'); setError(null); setCopied(false);
    // Open the tab inside the click so the browser doesn't block it as a pop-up; point it at GitHub once the code is in.
    const tab = window.open('about:blank', '_blank');
    try {
      const r = await promotionApi.githubDeviceStart();
      setFlow({ flowId: r.flow_id, code: r.user_code, uri: r.verification_uri });
      try { await navigator.clipboard.writeText(r.user_code); setCopied(true); } catch { /* copy button below */ }
      if (tab) tab.location.href = r.verification_uri; else window.open(r.verification_uri, '_blank');
      poll(r.flow_id, r.interval);
    } catch (e: any) {
      tab?.close();
      setBusy(null);
      setError(e?.response?.data?.detail || e?.message || String(e));
    }
  };

  const useCli = async () => {
    setBusy('cli'); setError(null);
    try { await promotionApi.githubUseCli(); await finish(); }
    catch (e: any) { setBusy(null); setError(e?.response?.data?.detail || e?.message || String(e)); }
  };

  // Stop waiting (e.g. the browser that opened wasn't signed in to GitHub). The code just expires on GitHub's side.
  const cancel = () => {
    if (timer.current) window.clearTimeout(timer.current);
    timer.current = null;
    setFlow(null); setBusy(null); setError(null);
  };

  const signOut = async () => {
    await promotionApi.githubSignOut();
    const s = await load();
    onChange?.(s);
  };

  if (!status) return <div className="text-xs text-gray-500 flex items-center gap-1.5"><Loader2 className="w-3 h-3 animate-spin" /> Checking GitHub sign-in…</div>;

  if (status.signed_in && !flow) {
    return (
      <div className="space-y-2">
      <div className="flex items-center gap-2 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-900">
        <Check className="w-4 h-4 flex-shrink-0" />
        <span className="flex-1">
          {status.login ? <>GitHub: <strong>{status.login}</strong>, </> : 'GitHub: '}
          {SOURCE_LABEL[status.source] ?? 'connected'}
        </span>
        <button type="button" onClick={signOut} className="text-xs underline text-emerald-800 hover:text-emerald-950">Sign out</button>
      </div>
      {allowAt && (
        <div role="status" className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          One more step: Designer can’t open any of your repositories yet. <a href={allowAt} target="_blank" rel="noreferrer" className="font-medium underline">Choose which ones on GitHub</a>, then come back here.
        </div>
      )}
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {flow ? (
        <div className="rounded-md border border-primary/30 bg-primary/5 p-3 text-sm">
          <p className="text-gray-800">
            Enter this code on the GitHub page that just opened{copied ? ' (it\'s on your clipboard)' : ''}, then click <strong>Authorize</strong>:
          </p>
          <div className="mt-2 flex items-center gap-2">
            <code className="text-xl font-semibold tracking-widest text-gray-900 bg-white border border-gray-200 rounded px-3 py-1">{flow.code}</code>
            <button
              type="button"
              onClick={async () => { try { await navigator.clipboard.writeText(flow.code); setCopied(true); } catch { /* ignore */ } }}
              className="inline-flex items-center gap-1 px-2 py-1 text-xs border border-gray-300 rounded hover:bg-white"
            >
              <Copy className="w-3 h-3" /> {copied ? 'Copied' : 'Copy'}
            </button>
            <a href={flow.uri} target="_blank" rel="noreferrer" className="text-xs text-primary underline">Open GitHub again</a>
          </div>
          <p className="mt-2 text-xs text-gray-600">
            Not signed in to GitHub in that browser? Open <a href={flow.uri} target="_blank" rel="noreferrer" className="text-primary underline">github.com/login/device</a> in any browser where you are, and enter the same code.
          </p>
          <div className="mt-2 flex items-center justify-between">
            <span className="text-xs text-gray-600 flex items-center gap-1.5"><Loader2 className="w-3 h-3 animate-spin" /> Waiting for GitHub…</span>
            <button type="button" onClick={cancel} className="px-2 py-1 text-xs text-gray-700 border border-gray-300 rounded hover:bg-white">Cancel</button>
          </div>
        </div>
      ) : (
        <div className={`flex flex-wrap items-center gap-2 ${compact ? '' : 'py-0.5'}`}>
          {status.device_flow_available && (
            <button
              type="button"
              onClick={startDevice}
              disabled={!!busy}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium text-white bg-gray-900 rounded-md hover:bg-black disabled:opacity-50"
            >
              {busy === 'device' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Github className="w-4 h-4" />} Sign in with GitHub
            </button>
          )}
          {status.gh_cli_available && (
            <button
              type="button"
              onClick={useCli}
              disabled={!!busy}
              title="Use the account the GitHub CLI (gh) is signed in as on this computer"
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm text-gray-800 border border-gray-300 rounded-md hover:bg-gray-50 disabled:opacity-50"
            >
              {busy === 'cli' ? <Loader2 className="w-4 h-4 animate-spin" /> : <Terminal className="w-4 h-4" />} Use my GitHub CLI sign-in
            </button>
          )}
          {renderPasteField && !showPaste && (
            <button type="button" onClick={() => setShowPaste(true)} className="text-xs text-gray-600 underline hover:text-gray-900">
              {status.device_flow_available || status.gh_cli_available ? 'or paste a token' : 'Paste a GitHub token'}
            </button>
          )}
        </div>
      )}
      {error && <div className="rounded-md border border-red-200 bg-red-50 p-2 text-xs text-red-700">{error}</div>}
      {renderPasteField && showPaste && !flow && renderPasteField()}
    </div>
  );
}
