const KEY = 'dagsterDesigner.notifyOnRunCompletion';

/** Which finished runs also pop a native OS notification, on top of the in-app toast (which always shows). */
export type RunNotifications = 'all' | 'failures' | 'off';

/** Defaults to 'all'. 'true'/'false' is what earlier versions saved. Plain functions rather than a hook so
 *  useRunNotifications' poll loop can read the current value at each check without a stale closure. */
export function getRunNotifications(): RunNotifications {
  try {
    const raw = localStorage.getItem(KEY);
    if (raw === 'false' || raw === 'off') return 'off';
    return raw === 'failures' ? 'failures' : 'all';
  } catch {
    return 'all';
  }
}

export function setRunNotifications(value: RunNotifications): void {
  try {
    localStorage.setItem(KEY, value);
  } catch {
    // Still applies for the rest of this session either way.
  }
}

/** Whether a run that ended this way should pop a notification. */
export function shouldNotify(status: string, pref: RunNotifications = getRunNotifications()): boolean {
  return pref === 'all' || (pref === 'failures' && status.toUpperCase() === 'FAILURE');
}
