/** Helpers for live refresh: reacting to files in the open project that changed outside Designer (Claude Code, an editor,
 *  `git pull`). The backend watches the folder and streams debounced batches (GET /projects/{id}/watch). */

export interface FileChange {
  kind: string; // 'added' | 'modified' | 'deleted'
  path: string; // project-relative, forward slashes
}

/** Window events the live-refresh host sends so open views can react without a shared store. */
export const FILES_CHANGED_EVENT = 'designer:files-changed';
export const PROJECT_SYNCED_EVENT = 'designer:project-synced';

export interface FilesChangedDetail {
  projectId: string;
  changes: FileChange[];
}

export interface ProjectSyncedDetail {
  projectId: string;
  added: string[];
  updated: string[];
  removed: string[];
}

/** Two batches as one: per path, the later change wins (added then modified is still there; modified then deleted is gone). */
export function mergeChanges(a: FileChange[], b: FileChange[]): FileChange[] {
  const byPath = new Map<string, FileChange>();
  for (const c of [...a, ...b]) byPath.set(c.path, c);
  return [...byPath.values()].sort((x, y) => x.path.localeCompare(y.path));
}

const DEFINITION_FILE = /\.(py|ya?ml|sql|toml|csv|json)$/i;

/** Whether a batch can change what the project defines (so its assets should be re-read), not just docs or notes. */
export function affectsDefinitions(changes: FileChange[]): boolean {
  return changes.some((c) => DEFINITION_FILE.test(c.path));
}

/** What a batch means for the files open in the Code tab: ones to reload quietly (no unsaved edits), ones whose unsaved edits
 *  now conflict with the disk, and ones deleted on disk. */
export function openFileImpact(
  openFiles: { path: string; isDirty: boolean }[],
  changes: FileChange[],
): { reload: string[]; conflicts: string[]; deleted: string[] } {
  const byPath = new Map(changes.map((c) => [normalize(c.path), c]));
  const out = { reload: [] as string[], conflicts: [] as string[], deleted: [] as string[] };
  for (const f of openFiles) {
    const change = byPath.get(normalize(f.path));
    if (!change) continue;
    if (change.kind === 'deleted') out.deleted.push(f.path);
    else if (f.isDirty) out.conflicts.push(f.path);
    else out.reload.push(f.path);
  }
  return out;
}

function normalize(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\/+/, '');
}

/** One-line description of what a sync changed in the component list, or null when it changed nothing there. */
export function describeSync(s: { added: string[]; updated: string[]; removed: string[] }): string | null {
  const parts: string[] = [];
  const n = (count: number, verb: string) => `${count} component${count === 1 ? '' : 's'} ${verb}`;
  if (s.added.length) parts.push(n(s.added.length, 'added'));
  if (s.updated.length) parts.push(n(s.updated.length, 'updated'));
  if (s.removed.length) parts.push(n(s.removed.length, 'removed'));
  return parts.length ? `Picked up changes made outside Designer: ${parts.join(', ')}.` : null;
}

/** Retry delay for the change stream after it drops: 5s, doubling, at most a minute. */
export function reconnectDelayMs(attempt: number): number {
  return Math.min(60_000, 5_000 * 2 ** Math.max(0, attempt));
}
