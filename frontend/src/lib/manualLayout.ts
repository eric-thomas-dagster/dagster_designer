/** Whether the user has dragged boxes into place in a project, so Designer stops re-arranging it on load. Kept in
 * localStorage per project; the Arrange button clears it again (back to automatic layout). */
const key = (projectId: string) => `dd-manual-layout:${projectId}`;

export function isManualLayout(projectId: string | undefined | null): boolean {
  if (!projectId) return false;
  try { return localStorage.getItem(key(projectId)) === '1'; } catch { return false; }
}

export function markManualLayout(projectId: string | undefined | null, manual: boolean): void {
  if (!projectId) return;
  try {
    if (manual) localStorage.setItem(key(projectId), '1');
    else localStorage.removeItem(key(projectId));
  } catch { /* storage unavailable: layout just stays automatic */ }
}
