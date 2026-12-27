import { useState } from 'react';
import { alertPermission, askToAlert } from '@/services/tauri';

/** Whether this computer lets us show desktop alerts, and the way to ask. The browser only shows its question on a click. */
export function useDesktopAlerts() {
  const [permission, setPermission] = useState(alertPermission);
  const ask = async () => {
    const now = await askToAlert();
    setPermission(now);
    return now;
  };
  return { permission, ask };
}
