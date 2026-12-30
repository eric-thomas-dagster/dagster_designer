import { useEffect, useState } from 'react';
import { CheckCircle2, ExternalLink } from 'lucide-react';
import { aiApi, type AiProvidersStatus } from '@/services/api';
import { ClaudeSignInButton } from './ClaudeSignInButton';
import { notify } from './Notifications';
import { PLAN_OF } from '@/lib/aiPrograms';
import { askToInstallSkill, fetchSkillStatus, type SkillStatus } from '@/lib/expertSkill';

const ON_WINDOWS = typeof navigator !== 'undefined' && /Win/i.test(navigator.platform);
const INSTALL_COMMAND = ON_WINDOWS ? 'irm https://claude.ai/install.ps1 | iex' : 'curl -fsSL https://claude.ai/install.sh | bash';

/**
 * "Use Claude Code instead of an API key". Genie plans much better with it because it works inside the project folder:
 * it reads the real assets and columns, looks components up with the CLI for Eric's component library, and says what it assumed.
 */
export function ClaudeCodeSettings({
  status,
  onChange,
  onConnect,
}: {
  status: AiProvidersStatus | null;
  onChange: (next: AiProvidersStatus) => void;
  /** Goes to where Claude Code is connected to Designer. */
  onConnect: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const installed = status?.claude_code_installed ?? false;
  const enabled = status?.claude_code_enabled ?? false;
  const signedOut = status?.claude_code_signed_in === false;
  const [skills, setSkills] = useState<SkillStatus | null>(null);
  const [skillBusy, setSkillBusy] = useState(false);
  useEffect(() => {
    if (installed) fetchSkillStatus().then(setSkills);
  }, [installed]);
  const installSkills = async () => {
    setSkillBusy(true);
    try { await askToInstallSkill(true); setSkills(await fetchSkillStatus()); } finally { setSkillBusy(false); }
  };

  const toggle = async () => {
    setSaving(true);
    try {
      onChange(await aiApi.setClaudeCode(!enabled));
      notify.success(enabled ? 'Claude Code turned off.' : 'Designer now uses your Claude plan.');
      window.dispatchEvent(new Event('dagster-ai-providers-changed'));
    } catch (e: any) {
      notify.error(e?.response?.data?.detail || 'Could not change the Claude Code setting.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <li className="py-2">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-medium text-gray-900">Claude Code <span className="font-normal text-gray-500">· {PLAN_OF.claude}</span></div>
          <p className={`mt-0.5 flex items-center gap-1 text-xs ${installed && !signedOut ? 'text-emerald-700' : 'text-gray-600'}`}>
            {installed && !signedOut && <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />}
            <span>{!installed ? 'Not on this computer.' : signedOut ? 'Found, not signed in yet.' : enabled ? 'Signed in and on.' : 'Found. Switch it on to use it.'}</span>
          </p>
        </div>
        {installed && signedOut ? <ClaudeSignInButton onSignedIn={onChange} /> : installed && (
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label="Use Claude Code"
            disabled={saving}
            onClick={toggle}
            className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${enabled ? 'bg-violet-600' : 'bg-gray-300 dark:bg-white/20'}`}
          >
            <span className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${enabled ? 'translate-x-4' : 'translate-x-0.5'}`} />
          </button>
        )}
      </div>
      <details className="mt-1">
        <summary className="cursor-pointer text-xs text-gray-600">{installed ? 'More about Claude Code' : 'How to install it'}</summary>
        {installed && (
          <p className="mt-2 text-xs text-gray-600">
            It counts toward your Claude plan’s usage. If an API key is saved too, Designer uses that when your plan’s limit is reached.{' '}
            <button type="button" onClick={onConnect} className="text-primary underline">Use Designer from Claude Code instead</button>
          </p>
        )}
        {installed && skills && (
          <div className="mt-3 flex items-center justify-between gap-3 rounded border border-violet-200 bg-white/70 px-3 py-2 text-xs text-gray-700 dark:border-violet-400/30 dark:bg-black/20">
            {skills.expert && skills.community ? (
              <span className="inline-flex items-center gap-1 text-emerald-700"><CheckCircle2 className="h-3.5 w-3.5" /> Claude Code knows today’s Dagster and Eric’s component library (skills dagster-expert and dagster-community-components).</span>
            ) : (
              <>
                <span>
                  <strong>Optional: teach Claude Code about Dagster.</strong> Adds instructions it reads when it works on Dagster (the{' '}
                  {[!skills.expert && 'dagster-expert', !skills.community && 'dagster-community-components'].filter(Boolean).join(' and ')}{' '}
                  {!skills.expert && !skills.community ? 'skills' : 'skill'}). You'll be asked first.
                </span>
                <button type="button" disabled={skillBusy} onClick={installSkills} className="shrink-0 rounded border border-violet-400 px-2 py-1 font-medium text-violet-700 hover:bg-violet-50 disabled:opacity-50">
                  {skillBusy ? 'Installing…' : 'Install…'}
                </button>
              </>
            )}
          </div>
        )}

        {!installed && (
          <div className="mt-2 text-xs text-gray-600">
            <p>Run this in {ON_WINDOWS ? 'PowerShell' : 'a terminal'}, then reopen Settings:</p>
            <code className="mt-1 block rounded bg-white px-2 py-1.5 font-mono text-[11px] text-gray-800 select-all dark:bg-black/30 dark:text-gray-200">{INSTALL_COMMAND}</code>
            <a href="https://claude.com/claude-code" target="_blank" rel="noopener noreferrer" className="mt-1 inline-flex items-center gap-1 text-violet-700 hover:underline dark:text-violet-300">
              About Claude Code <ExternalLink className="h-3 w-3" />
            </a>
          </div>
        )}
      </details>
    </li>
  );
}
