/**
 * Which AI Designer uses. There can be many ways (programs on this computer, keys, local models), so only one is ever shown, the best one
 * here, and the others are in the menu behind "Change". A new way becomes a line in that menu, never another button.
 */
import { useState, type ReactNode } from 'react';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import { Check, ChevronDown, Loader2, Terminal } from 'lucide-react';
import { aiApi, type AiProvidersStatus } from '@/services/api';
import { bestProgram, programsOf, signedOutProgram, type Program } from '@/lib/aiPrograms';
import { notify } from './Notifications';
import { ProgramSignInButton } from './ProgramSignInButton';
import { notifyAiProvidersChanged, openSettings } from './SettingsDialog';

/** Turns the program on and gives the new state, with a fresh sign-in check, so a missing sign-in shows at once. */
export async function turnOnProgram(p: Program): Promise<AiProvidersStatus> {
  await aiApi.setProgram(p.id);
  const next = await aiApi.providers(true);
  notifyAiProvidersChanged();
  return next;
}

interface Props { ai: AiProvidersStatus; onChange: (next: AiProvidersStatus) => void }

function useTurnOn(onChange: Props['onChange']) {
  const [busy, setBusy] = useState(false);
  const turnOn = async (p: Program) => {
    setBusy(true);
    try {
      const next = await turnOnProgram(p);
      onChange(next);
      if (signedOutProgram(next)) notify.warning(`${p.name} is on. ${signedOutProgram(next)?.onlyFree ? 'Connect a provider' : 'Sign in'} to it to start planning.`);
      else notify.success(`${p.name} is on. Describe what you want to build.`);
    } catch (e) {
      notify.problem(e, { title: `${p.name} couldn’t be turned on` });
    } finally {
      setBusy(false);
    }
  };
  return { busy, turnOn };
}

const ITEM = 'flex cursor-pointer select-none items-center gap-2 rounded px-2 py-1.5 text-xs text-gray-700 outline-none data-[highlighted]:bg-gray-100';

function OtherWays({ ai, current, onPick, children }: { ai: AiProvidersStatus; current?: Program['id']; onPick: (p: Program) => void; children: ReactNode }) {
  return (
    <DropdownMenu.Root>
      <DropdownMenu.Trigger asChild>{children}</DropdownMenu.Trigger>
      <DropdownMenu.Portal>
        <DropdownMenu.Content align="end" sideOffset={4} className="z-[80] min-w-[220px] rounded-md border border-gray-200 bg-white p-1 shadow-lg">
          <DropdownMenu.Label className="px-2 py-1 text-[11px] text-gray-500">AI on this computer</DropdownMenu.Label>
          {programsOf(ai).filter((p) => p.found).map((p) => (
            <DropdownMenu.Item key={p.id} className={ITEM} onSelect={() => { if (p.id !== current || !p.on) onPick(p); }}>
              <Check className={`h-3.5 w-3.5 ${p.id === current ? '' : 'invisible'}`} /> {p.name}
              {p.signedIn === false && <span className="ml-auto pl-3 text-gray-500">Not signed in</span>}
            </DropdownMenu.Item>
          ))}
          <DropdownMenu.Separator className="my-1 h-px bg-gray-200" />
          <DropdownMenu.Item className={ITEM} onSelect={() => openSettings()}>
            <span className="w-3.5" /> A key, a local model or another program…
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu.Portal>
    </DropdownMenu.Root>
  );
}

/** Which AI a key or a local server in Settings gives. */
export function fromSettings(ai: AiProvidersStatus): string {
  if (ai.local_available && (ai.local_prefer || !(ai.anthropic_available || ai.openai_available))) return `Uses ${ai.local_model || 'the local model'} from your settings`;
  if (ai.anthropic_available || ai.openai_available) return `Uses ${ai.anthropic_available ? 'Claude' : 'OpenAI'} with the key in your settings`;
  return 'Uses the AI from your settings';
}

/** "Uses Claude Code on this computer · Change", under a box where the person can already type. */
export function WhichAi({ ai, onChange }: Props) {
  const { busy, turnOn } = useTurnOn(onChange);
  const on = programsOf(ai).find((p) => p.found && p.on);
  const uses = on ?? (ai.any_available ? undefined : bestProgram(ai));
  return (
    <span className="inline-flex items-center gap-1">
      {busy && <Loader2 className="h-3 w-3 animate-spin" />}
      {uses ? `Uses ${uses.name} on this computer` : fromSettings(ai)} ·
      <OtherWays ai={ai} current={uses?.id} onPick={(p) => void turnOn(p)}>
        <button type="button" disabled={busy} className="inline-flex items-center gap-0.5 rounded font-medium text-indigo-700 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-400">
          Change <ChevronDown className="h-3 w-3" />
        </button>
      </OtherWays>
    </span>
  );
}

/** Where AI is off: one click for the best program here (or its sign-in, when only that is missing), the rest in a menu. */
export function AiProgramButtons({ ai, onChange }: Props) {
  const { busy, turnOn } = useTurnOn(onChange);
  const out = signedOutProgram(ai);
  const best = out ?? bestProgram(ai);
  if (!best) return (
    <button type="button" onClick={() => openSettings()} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-accent">Set up AI…</button>
  );
  return (
    <>
      {out ? <ProgramSignInButton program={out.id} onSignedIn={onChange} /> : (
        <button
          type="button"
          onClick={() => void turnOn(best)}
          disabled={busy}
          className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-accent disabled:opacity-60"
        >
          {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Terminal className="w-3.5 h-3.5" />}
          Use {best.name}
        </button>
      )}
      <OtherWays ai={ai} current={best.id} onPick={(p) => void turnOn(p)}>
        <button type="button" disabled={busy} className="inline-flex items-center gap-1 rounded-md border border-gray-300 px-3 py-1.5 text-xs font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-60">
          Something else <ChevronDown className="h-3 w-3" />
        </button>
      </OtherWays>
    </>
  );
}
