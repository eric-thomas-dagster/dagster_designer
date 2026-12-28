import { useEffect, useRef, useState } from 'react';
import { Loader2, LogIn } from 'lucide-react';
import { aiApi, type AiProvidersStatus } from '@/services/api';
import { notify } from './Notifications';
import { notifyAiProvidersChanged } from './SettingsDialog';

const LONGEST = 5 * 60_000;

/** Opens Claude's own sign-in page in the browser and waits until it's done. The sign-in stays with Claude Code. */
export function ClaudeSignInButton({ onSignedIn }: { onSignedIn: (next: AiProvidersStatus) => void }) {
  const [waiting, setWaiting] = useState(false);
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);

  const signIn = async () => {
    setWaiting(true);
    try {
      await aiApi.signInToClaude();
      const end = Date.now() + LONGEST;
      while (here.current && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 2500));
        const next = await aiApi.providers(true).catch(() => null);
        if (!here.current) return;
        if (next?.claude_code_signed_in) {
          onSignedIn(next);
          notifyAiProvidersChanged();
          notify.success('Signed in. Designer now uses your Claude plan.');
          return;
        }
      }
      if (here.current) notify.warning('The sign-in wasn’t finished. Try again when you’re ready.');
    } catch (e) {
      notify.problem(e, { title: 'The sign-in page couldn’t be opened' });
    } finally {
      if (here.current) setWaiting(false);
    }
  };
  return (
    <button type="button" onClick={() => void signIn()} disabled={waiting} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-accent disabled:opacity-60">
      {waiting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <LogIn className="h-3.5 w-3.5" />} {waiting ? 'Finish in your browser…' : 'Sign in with Claude'}
    </button>
  );
}
