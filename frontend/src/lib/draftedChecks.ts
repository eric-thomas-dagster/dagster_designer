import { notify } from '@/components/Notifications';

/** Checks for a live project wait as a draft, one for each project there: say so, and show it. Nothing on this computer has to be read again. */
export function saidAsDraft({ drafts = 0, failed }: { drafts?: number; failed: unknown[] }): boolean {
  if (!drafts) return false;
  notify.success(drafts === 1 ? 'Saved as a draft. The check runs on Dagster+ once its pull request is merged.' : `Saved ${drafts} checks as drafts. They run on Dagster+ once their pull request is merged.`);
  if (failed.length) notify.error(`${failed.length} could not be added to a live project.`);
  window.dispatchEvent(new Event('designer:open-drafts'));
  return true;
}
