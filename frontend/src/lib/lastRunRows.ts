import type { AssetDataPreview, AssetResult } from '@/services/api';

/** A step that reads a real database can't be worked out again just to look at it. If it ran with the settings it has now, what that
 *  run saved is shown. After a change, or a run that failed, people need to see what is wrong instead. */
export async function orLastRun(live: AssetDataPreview, about: () => Promise<AssetResult>, saved: () => Promise<AssetDataPreview>): Promise<AssetDataPreview> {
  if (live.success) return live;
  try {
    const { last_run } = await about();
    if (last_run?.status !== 'success' || last_run.settings_changed !== false) return live;
    const rows = await saved();
    return rows.success ? { ...rows, from_last_run: true } : live;
  } catch {
    return live;
  }
}
