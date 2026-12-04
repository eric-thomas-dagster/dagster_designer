// The two Dagster skills for the user's Claude Code: dagster-expert (a plugin from github.com/dagster-io/skills) and
// dagster-community-components (a skill folder that lives next to the components CLI). Both change the user's own Claude Code
// setup (files under ~/.claude), so they are only installed after the user says yes, in one dialog that names what's missing.
// A "no" is remembered so no panel keeps asking; Settings always offers it again.

import api, { API_BASE, aiFixApi } from '@/services/api';
import { confirmDialog, notify } from '@/components/Notifications';

const DECLINED_KEY = 'designer:skill-declined';

export interface SkillStatus {
  expert: boolean;
  community: boolean;
}

export const skillDeclined = (): boolean => {
  try { return localStorage.getItem(DECLINED_KEY) === '1'; } catch { return false; }
};
const setDeclined = (v: boolean) => {
  try { v ? localStorage.setItem(DECLINED_KEY, '1') : localStorage.removeItem(DECLINED_KEY); } catch { /* optional */ }
};

export async function fetchSkillStatus(): Promise<SkillStatus | null> {
  try {
    const d = await (await fetch(`${API_BASE}/ai/dagster-expert/status`)).json();
    return { expert: !!d.dagster_expert_installed, community: !!d.community_skill_installed };
  } catch {
    return null;
  }
}

/** The text of the consent dialog: names only the skills that aren't installed yet (`have` is what already is). */
export function consentMessage(have: SkillStatus): string {
  const lines: string[] = [];
  if (!have.expert) {
    lines.push('• dagster-expert: Dagster\'s official skill (github.com/dagster-io/skills). Current knowledge of the dg CLI, components and integrations. Added as a Claude Code plugin.');
  }
  if (!have.community) {
    lines.push('• dagster-community-components: how to search and use the community components registry and its CLI. Copied from github.com/eric-thomas-dagster/dagster-community-components-cli.');
  }
  return (
    'Add Dagster skills to your Claude Code?\n\n' + lines.join('\n') +
    '\n\nThis downloads them from GitHub into your Claude Code setup (the .claude folder in your home directory). ' +
    'It does not touch your projects. To remove them later: claude plugin uninstall dagster-expert@dagster, and delete ' +
    '.claude/skills/dagster-community-components.'
  );
}

/**
 * Ask first, then install whichever skills are missing. 'declined' (remembered) if the user says no, unless `force`, which
 * asks again even after a past no. 'nothing' when both are already there.
 */
export async function askToInstallSkill(force = false): Promise<'installed' | 'declined' | 'failed' | 'nothing'> {
  if (!force && skillDeclined()) return 'declined';
  const have = (await fetchSkillStatus()) ?? { expert: false, community: false };
  if (have.expert && have.community) return 'nothing';
  const ok = await confirmDialog(consentMessage(have), { title: 'Add Dagster skills' });
  if (!ok) { setDeclined(true); return 'declined'; }
  setDeclined(false);
  let failed = false;
  const run = async (label: string, call: () => Promise<unknown>) => {
    try { await call(); notify.success(`${label} installed.`); }
    catch (e: any) { failed = true; notify.error(e?.response?.data?.detail || e?.message || `Could not install ${label}.`); }
  };
  if (!have.expert) await run('dagster-expert', () => aiFixApi.installSkill());
  if (!have.community) await run('dagster-community-components', () => api.post('/ai/community-skill/install'));
  return failed ? 'failed' : 'installed';
}
