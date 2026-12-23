import { useState } from 'react';
import { getRunNotifications, setRunNotifications, type RunNotifications } from '@/lib/runNotificationsPref';

export function useRunNotificationsPref(): [RunNotifications, (v: RunNotifications) => void] {
  const [value, setValue] = useState<RunNotifications>(getRunNotifications);
  return [value, (v) => { setValue(v); setRunNotifications(v); }];
}
