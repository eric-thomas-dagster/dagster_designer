/**
 * One click to plan with the Claude Code already installed on this computer, instead of adding an API key.
 *
 * Shown in the "needs an API key" banners when Claude Code is installed but the "Use Claude Code" setting is off. Without
 * it, someone who already has Claude Code was only offered "Add API key…", and the toggle that would have worked sat
 * unnoticed in Settings.
 */
import { useState } from 'react';
import { Loader2, Terminal } from 'lucide-react';
import { aiApi, type AiProvidersStatus } from '@/services/api';
import { notify } from './Notifications';
import { notifyAiProvidersChanged } from './SettingsDialog';

export function UseClaudeCodeButton({ onEnabled }: { onEnabled: (next: AiProvidersStatus) => void }) {
  const [busy, setBusy] = useState(false);
  const turnOn = async () => {
    setBusy(true);
    try {
      await aiApi.setClaudeCode(true);
      // Re-read with a fresh sign-in check, so the banner switches straight to "sign in" if Claude Code is signed out.
      const next = await aiApi.providers(true);
      onEnabled(next);
      notifyAiProvidersChanged();
      if (next.claude_code_signed_in === false) {
        notify.warning('Claude Code is on. Sign in to it to start planning.');
      } else {
        notify.success('Claude Code is on. Describe what you want to build.');
      }
    } catch (e: any) {
      notify.error(e?.response?.data?.detail || 'Could not turn on Claude Code.');
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      onClick={turnOn}
      disabled={busy}
      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-primary text-primary-foreground rounded-md hover:bg-accent disabled:opacity-60"
    >
      {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Terminal className="w-3.5 h-3.5" />}
      Use Claude Code
    </button>
  );
}
