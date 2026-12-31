import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useProjectStore } from './useProject';
import { ASSETS_RAN_EVENT, RUN_ENDED_EVENT } from '@/lib/runResult';

/** When a run ends, whoever started it and from where, the boxes on the map learn how it went. Without this a box kept
 *  saying "Run to see the result" with its result already on screen. */
export function useMapAfterRuns() {
  const queryClient = useQueryClient();
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const soon = () => {
      clearTimeout(timer); // the click and the run list can both report the same run
      timer = setTimeout(() => {
        const id = useProjectStore.getState().currentProject?.id;
        if (!id) return;
        void useProjectStore.getState().refreshLiveStatus(id);
        for (const what of ['last-made', 'home-runs', 'home-checks']) void queryClient.invalidateQueries({ queryKey: [what, id] });
      }, 300);
    };
    window.addEventListener(ASSETS_RAN_EVENT, soon);
    window.addEventListener(RUN_ENDED_EVENT, soon);
    return () => { clearTimeout(timer); window.removeEventListener(ASSETS_RAN_EVENT, soon); window.removeEventListener(RUN_ENDED_EVENT, soon); };
  }, [queryClient]);
}
