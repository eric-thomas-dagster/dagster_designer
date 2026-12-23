import { useEffect } from 'react';
import { projectsApi } from '@/services/api';

/** While a step's settings are open, have the backend ready to check them, so saving takes about a second instead of ten. */
export function usePrepareCheck(projectId: string | undefined, stepId?: string) {
  useEffect(() => {
    if (!projectId) return;
    // A moment later, so it doesn't compete with loading what was just clicked, or run for steps only passed over.
    const timer = setTimeout(() => { projectsApi.prepareCheck(projectId).catch(() => {}); }, 1000);
    return () => clearTimeout(timer);
  }, [projectId, stepId]);
}
