// "Edit steps": open the Transform editor on a pandas_pipeline / polars_pipeline / warehouse_pipeline
// component, with one step's
// operations loaded as recipe steps. Any screen can call openRecipeEditor(); App listens (subscribeRecipeEditor),
// asks the backend for the component's steps and opens DataPreviewModal on that step's input (an upstream asset, its
// own file or URL, or the earlier steps it reads). No React here, so panels, forms and canvas menus can all import it
// cheaply; the hook that decides whether to show the button is in usePipelineEditable.ts.

import type { PipelineRecipeStep } from '@/services/api';
import type { PipelineEngine, PipelineOp, WarehouseDialect } from './recipeOps';

/** The pipeline step the editor has open. */
export interface ExistingPipeline {
  componentId: string;
  engine: PipelineEngine;
  /** The step's ops as saved. */
  operations: PipelineOp[];
  /** Which step (0-based); the flat shape is step 0. */
  stepIndex: number;
  /** Every step, for the step picker; empty for the flat shape (one step). */
  steps: PipelineRecipeStep[];
  /** The table it makes, when these are its last steps: what the last run saved is then what they give. */
  madeAs?: string;
  /** What the step starts from, in words ("URL contacts.csv", "step clean"). */
  sourceLabel: string;
  /** warehouse_pipeline only: its SQL dialect. */
  dialect?: WarehouseDialect | null;
}

/** Pipeline component types whose steps the editor can open (package and vendored types alike). */
export function isPipelineComponentType(componentType: string | null | undefined): boolean {
  const cls = String(componentType || '').split('.').pop();
  return cls === 'PandasPipelineComponent' || cls === 'PolarsPipelineComponent' || cls === 'WarehousePipelineComponent';
}

type Listener = (componentId: string, step?: number) => void;
let listeners: Listener[] = [];

/** Open the editor on a component's steps. `step` (0-based) picks the step; by default the last one it can edit. */
export function openRecipeEditor(componentId: string, step?: number): void {
  if (!componentId) return;
  listeners.forEach((l) => l(componentId, step));
}

export function subscribeRecipeEditor(l: Listener): () => void {
  listeners.push(l);
  return () => { listeners = listeners.filter((x) => x !== l); };
}
