import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, ExternalLink, Loader2, LogIn } from 'lucide-react';
import { aiApi, type AiProgram, type AiProvidersStatus } from '@/services/api';
import { notify } from './Notifications';
import { programState, PLAN_OF } from '@/lib/aiPrograms';

const LONGEST = 5 * 60_000;

/** Codex or Mistral Vibe in Claude Code's place. Turning one on turns the others off: Designer uses one at a time. */
export function OtherProgramsSettings({ status, onChange }: { status: AiProvidersStatus | null; onChange: (next: AiProvidersStatus) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  const programs = status?.other_programs ?? [];
  if (!programs.length) return null;

  const toggle = async (p: AiProgram) => {
    setBusy(p.id);
    try {
      onChange(await aiApi.setProgram(p.on ? null : p.id));
      notify.success(p.on ? `${p.name} turned off.` : `Designer now uses ${p.name}.`);
    } catch (e) {
      notify.problem(e, { title: `${p.name} couldn’t be changed` });
    } finally {
      setBusy(null);
    }
  };

  const signIn = async (p: AiProgram) => {
    setBusy(p.id);
    try {
      onChange(await aiApi.signInToProgram(p.id));
      const end = Date.now() + LONGEST;
      while (here.current && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 2500));
        const next = await aiApi.providers(true).catch(() => null);
        if (!here.current) return;
        if (next?.other_programs?.find((o) => o.id === p.id)?.signed_in) {
          onChange(next);
          notify.success(`Signed in. Designer now uses ${p.name}.`);
          return;
        }
      }
      if (here.current) notify.warning('The sign-in wasn’t finished. Try again when you’re ready.');
    } catch (e) {
      notify.problem(e, { title: 'The sign-in page couldn’t be opened' });
    } finally {
      if (here.current) setBusy(null);
    }
  };

  return (
    <div className="mb-5 rounded-lg border border-gray-200 p-4">
      <h3 className="text-sm font-semibold text-gray-900">Or use Codex or Mistral Vibe, with no API key either</h3>
      <p className="mt-1 text-xs text-gray-500">
        Designer uses one of the three at a time. For now these two answer questions, explain runs and fill in forms. Planning a pipeline and fixing files still need Claude Code or a key.
      </p>
      <ul className="mt-3 divide-y divide-gray-100">
        {programs.map((p) => {
          const state = programState(p);
          return (
            <li key={p.id} className="flex items-center justify-between gap-3 py-2">
              <div className="min-w-0">
                <div className="text-sm font-medium text-gray-900">{p.name} <span className="font-normal text-gray-500">· {PLAN_OF[p.id]}</span></div>
                <p className={`mt-0.5 flex items-center gap-1 text-xs ${state.ready ? 'text-emerald-700' : 'text-gray-600'}`}>
                  {state.ready && <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />} <span>{state.text}</span>
                </p>
              </div>
              {!p.found ? (
                <a href={p.get} target="_blank" rel="noopener noreferrer" className="inline-flex shrink-0 items-center gap-1 text-xs text-primary underline">Get {p.name} <ExternalLink className="h-3 w-3" /></a>
              ) : p.id === 'codex' && p.signed_in === false ? (
                <button type="button" onClick={() => void signIn(p)} disabled={!!busy} className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-accent disabled:opacity-60">
                  {busy === p.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <LogIn className="h-3.5 w-3.5" />} {busy === p.id ? 'Finish in your browser…' : 'Sign in with ChatGPT'}
                </button>
              ) : (
                <button type="button" role="switch" aria-checked={p.on} aria-label={`Use ${p.name}`} disabled={!!busy} onClick={() => void toggle(p)}
                  className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${p.on ? 'bg-violet-600' : 'bg-gray-300 dark:bg-white/20'}`}>
                  <span className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${p.on ? 'translate-x-4' : 'translate-x-0.5'}`} />
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}
