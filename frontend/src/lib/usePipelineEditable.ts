import { useEffect, useState } from 'react';
import { assetsApi } from '@/services/api';

/** Whether a pandas_pipeline / polars_pipeline component has a step the Transform editor can open, so "Edit steps"
 *  shows only where it works (a pipeline reading from a database or an encrypted file can't be previewed). Asks the
 *  backend, which reads the component's defs.yaml; `refreshKey` (e.g. its attributes) re-asks after an edit. */
export function usePipelineEditable(projectId: string | undefined, componentId: string | undefined, refreshKey?: unknown): boolean {
  const [editable, setEditable] = useState(false);
  const key = JSON.stringify(refreshKey ?? null);
  // A different component starts hidden; a re-check of the same one keeps the button until the answer arrives.
  useEffect(() => { setEditable(false); }, [projectId, componentId]);
  useEffect(() => {
    if (!projectId || !componentId) return;
    let cancelled = false;
    assetsApi.getPipelineRecipe(projectId, componentId)
      .then((r) => { if (!cancelled) setEditable(!!r.editable); })
      .catch(() => { if (!cancelled) setEditable(false); });
    return () => { cancelled = true; };
  }, [projectId, componentId, key]);
  return editable;
}
