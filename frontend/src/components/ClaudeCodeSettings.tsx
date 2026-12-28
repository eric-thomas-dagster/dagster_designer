import { useEffect, useState } from 'react';
import { CheckCircle2, ExternalLink, Terminal } from 'lucide-react';
import { aiApi, type AiProvidersStatus } from '@/services/api';
import { ClaudeSignInButton } from './ClaudeSignInButton';
import { notify } from './Notifications';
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
    <div className="mb-5 rounded-lg border border-violet-200 bg-violet-50/60 p-4 dark:border-violet-400/30 dark:bg-violet-500/10">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-center gap-2 text-sm font-semibold text-gray-900">
          <Terminal className="h-4 w-4 text-violet-600 dark:text-violet-300" /> Use my Claude plan — no API key needed
        </div>
        {installed && (
          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label="Use Claude Code for planning"
            disabled={saving}
            onClick={toggle}
            className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${enabled ? 'bg-violet-600' : 'bg-gray-300 dark:bg-white/20'}`}
          >
            <span className={`inline-block h-4 w-4 transform rounded-full bg-white transition-transform ${enabled ? 'translate-x-4' : 'translate-x-0.5'}`} />
          </button>
        )}
      </div>

      <p className="mt-2 text-sm text-gray-700">
        Sign in once with your Claude account and Designer uses it for all its AI: planning, explaining a run that failed, fixing it, and
        answering questions. It works inside your project, so it knows your real tables and columns.
      </p>
      <p className="mt-1.5 text-xs text-gray-500">
        It counts toward your Claude plan’s usage, and takes a little longer than a key. If you also saved an API key, that is used when your plan’s limit is reached.
      </p>

      {installed ? (
        <p className="mt-2 inline-flex items-center gap-1 text-xs text-emerald-700">
          <CheckCircle2 className="h-3.5 w-3.5" /> Claude Code found{status?.claude_code_version ? ` (${status.claude_code_version.split(' ')[0]})` : ''}
          {signedOut ? ' — not signed in yet.' : enabled ? ' — signed in and on.' : ' — switch it on to use it.'}
        </p>
      ) : null}
      {installed && signedOut && <div className="mt-2"><ClaudeSignInButton onSignedIn={onChange} /></div>}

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

      {installed && (
        <p className="mt-3 text-xs text-gray-600">
          Want to build here from Claude Code itself?{' '}
          <button type="button" onClick={onConnect} className="text-primary underline">Connect it to Designer</button>
        </p>
      )}

      {!installed && (
        <div className="mt-2 text-xs text-gray-600">
          <p>Claude Code isn't installed on this computer. To install it, run this in {ON_WINDOWS ? 'PowerShell' : 'a terminal'}, then reopen Settings:</p>
          <code className="mt-1 block rounded bg-white px-2 py-1.5 font-mono text-[11px] text-gray-800 select-all dark:bg-black/30 dark:text-gray-200">{INSTALL_COMMAND}</code>
          <a href="https://claude.com/claude-code" target="_blank" rel="noopener noreferrer" className="mt-1 inline-flex items-center gap-1 text-violet-700 hover:underline dark:text-violet-300">
            About Claude Code <ExternalLink className="h-3 w-3" />
          </a>
        </div>
      )}
    </div>
  );
}
