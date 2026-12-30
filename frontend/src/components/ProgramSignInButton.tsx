import { useEffect, useRef, useState } from 'react';
import { Loader2, LogIn } from 'lucide-react';
import { aiApi, type AiProvidersStatus } from '@/services/api';
import { PLAN_OF, TERMINAL_SIGN_IN, THEN_TYPE, programsOf, type Program } from '@/lib/aiPrograms';
import { notify } from './Notifications';
import { notifyAiProvidersChanged } from './SettingsDialog';

const LONGEST = 5 * 60_000;
const ACCOUNT: Partial<Record<Program['id'], string>> = { claude: 'Claude', codex: 'ChatGPT', agy: 'Google' };

/** Opens the program's own sign-in page in the browser and waits until it's done. The sign-in stays with the program. */
export function ProgramSignInButton({ program, onSignedIn }: { program: Program['id']; onSignedIn: (next: AiProvidersStatus) => void }) {
  const [waiting, setWaiting] = useState(false);
  const here = useRef(true);
  useEffect(() => { here.current = true; return () => { here.current = false; }; }, []);
  const command = TERMINAL_SIGN_IN[program];
  if (command) return <span className="text-xs text-gray-600">{program === 'opencode' ? 'To connect a provider' : 'To sign in'}, run <code className="select-all rounded bg-gray-100 px-1 py-0.5">{command}</code> in a terminal{THEN_TYPE[program] && <>, type <code className="select-all rounded bg-gray-100 px-1 py-0.5">{THEN_TYPE[program]}</code></>}, then come back.</span>;

  const signIn = async () => {
    setWaiting(true);
    try {
      await (program === 'claude' ? aiApi.signInToClaude() : aiApi.signInToProgram(program));
      const end = Date.now() + LONGEST;
      while (here.current && Date.now() < end) {
        await new Promise((r) => setTimeout(r, 2500));
        const next = await aiApi.providers(true).catch(() => null);
        if (!here.current) return;
        if (next && programsOf(next).find((p) => p.id === program)?.signedIn) {
          onSignedIn(next);
          notifyAiProvidersChanged();
          notify.success(`Signed in. Designer now uses ${PLAN_OF[program]}.`);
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
    <button type="button" onClick={() => void signIn()} disabled={waiting} className="inline-flex shrink-0 items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-accent disabled:opacity-60">
      {waiting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <LogIn className="h-3.5 w-3.5" />} {waiting ? 'Finish in your browser…' : `Sign in with ${ACCOUNT[program]}`}
    </button>
  );
}
