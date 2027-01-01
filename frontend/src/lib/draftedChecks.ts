import { notify } from '@/components/Notifications';

/** Checks for a live project wait as one draft: say so, and show it. Nothing on this computer has to be read again. */
export function saidAsDraft({ drafts = 0, failed }: { drafts?: number; failed: unknown[] }): boolean {
  if (!drafts) return false;
  notify.success(`Saved ${drafts} check${drafts === 1 ? '' : 's'} as one draft. ${drafts === 1 ? 'It runs' : 'They run'} on Dagster+ once the pull request is merged.`);
  if (failed.length) notify.error(`${failed.length} could not be added to a live project.`);
  window.dispatchEvent(new Event('designer:open-drafts'));
  return true;
}
