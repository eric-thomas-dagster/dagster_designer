/** The project opened most recently, so the welcome screen can offer "Continue with …" after a restart. */
const KEY = 'dd-last-project';

export function rememberLastProject(id: string, name: string): void {
  try { localStorage.setItem(KEY, JSON.stringify({ id, name })); } catch { /* storage unavailable */ }
}

export function lastProject(): { id: string; name: string } | null {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || 'null');
    return v && typeof v.id === 'string' && typeof v.name === 'string' ? v : null;
  } catch { return null; }
}
