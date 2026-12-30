/**
 * One click to use an AI program already on this computer (Claude Code, Codex or Mistral Vibe) instead of adding an API key.
 *
 * Shown wherever AI is off. Without it, someone who already has one was only offered "Add API key…", and the switch that would have
 * worked sat unnoticed in Settings. When one is chosen and only its sign-in is missing, that is offered instead.
 */
import { useState } from 'react';
import { Loader2, Terminal } from 'lucide-react';
import { aiApi, type AiProvidersStatus } from '@/services/api';
import { programsOf, signedOutProgram, type Program } from '@/lib/aiPrograms';
import { notify } from './Notifications';
import { ProgramSignInButton } from './ProgramSignInButton';
import { notifyAiProvidersChanged } from './SettingsDialog';

export function AiProgramButtons({ ai, onChange }: { ai: AiProvidersStatus; onChange: (next: AiProvidersStatus) => void }) {
  const [busy, setBusy] = useState<Program['id'] | null>(null);
  const out = signedOutProgram(ai);
  const turnOn = async (p: Program) => {
    setBusy(p.id);
    try {
      await aiApi.setProgram(p.id);
      // Re-read with a fresh sign-in check, so the banner switches straight to "sign in" if it is signed out.
      const next = await aiApi.providers(true);
      onChange(next);
      notifyAiProvidersChanged();
      if (signedOutProgram(next)) notify.warning(`${p.name} is on. Sign in to it to start planning.`);
      else notify.success(`${p.name} is on. Describe what you want to build.`);
    } catch (e) {
      notify.problem(e, { title: `${p.name} couldn’t be turned on` });
    } finally {
      setBusy(null);
    }
  };
  const others = programsOf(ai).filter((p) => p.found && p.id !== out?.id);
  return (
    <>
      {out && <ProgramSignInButton program={out.id} onSignedIn={onChange} />}
      {others.map((p) => (
        <button
          key={p.id}
          type="button"
          onClick={() => void turnOn(p)}
          disabled={!!busy}
          className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium disabled:opacity-60 ${out || p !== others[0] ? 'border border-gray-300 text-gray-700 hover:bg-gray-50' : 'bg-primary text-primary-foreground hover:bg-accent'}`}
        >
          {busy === p.id ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Terminal className="w-3.5 h-3.5" />}
          Use {p.name}
        </button>
      ))}
    </>
  );
}
