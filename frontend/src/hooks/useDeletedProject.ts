import { useEffect } from 'react';
import api from '@/services/api';
import { notify } from '@/components/Notifications';
import { useProjectStore } from './useProject';

const GONE = /^Project( \S+)? not found$|^That project isn't there any more/;

/** Notices when the open project was deleted outside this window: closes it, says so, and refreshes the list. */
export function useDeletedProject(): void {
  useEffect(() => {
    let checking = false;
    const check = async () => {
      if (checking || !useProjectStore.getState().currentProject) return;
      checking = true;
      try {
        const name = await useProjectStore.getState().closeIfDeleted();
        if (name) notify.info(`"${name}" was deleted, so it was closed. Pick another project to go on.`);
      } finally {
        checking = false;
      }
    };
    const id = api.interceptors.response.use(undefined, (error) => {
      const detail = error?.response?.data?.detail;
      if (error?.response?.status === 404 && typeof detail === 'string' && GONE.test(detail)) void check();
      return Promise.reject(error);
    });
    const onShown = () => { if (document.visibilityState === 'visible') void check(); };
    window.addEventListener('focus', onShown);
    document.addEventListener('visibilitychange', onShown);
    return () => {
      api.interceptors.response.eject(id);
      window.removeEventListener('focus', onShown);
      document.removeEventListener('visibilitychange', onShown);
    };
  }, []);
}
