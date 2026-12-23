// "Edit steps": open the Transform editor on a pandas_pipeline / polars_pipeline / warehouse_pipeline component, with its operations
// loaded as recipe steps. Any screen can call openRecipeEditor(); App listens (subscribeRecipeEditor), asks the
// backend for the component's steps and opens DataPreviewModal on its upstream data. No React here, so panels,
// forms and canvas menus can all import it cheaply.

/** Pipeline component types whose steps the editor can open (package and vendored types alike). */
export function isPipelineComponentType(componentType: string | null | undefined): boolean {
  const cls = String(componentType || '').split('.').pop();
  return cls === 'PandasPipelineComponent' || cls === 'PolarsPipelineComponent' || cls === 'WarehousePipelineComponent';
}

type Listener = (componentId: string) => void;
let listeners: Listener[] = [];

export function openRecipeEditor(componentId: string): void {
  if (!componentId) return;
  listeners.forEach((l) => l(componentId));
}

export function subscribeRecipeEditor(l: Listener): () => void {
  listeners.push(l);
  return () => { listeners = listeners.filter((x) => x !== l); };
}
