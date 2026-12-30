import { useRef } from 'react';
import type { Step } from '../lib/agentFlow';

/** A key for the fields of one step. It stays the same when the step only got another name: with a new key the
 *  fields are built again, and the click that ended the typing is lost. */
export function useStepKey(step: Step | undefined, steps: Step[]): string {
  const seen = useRef<{ step: Step; steps: Step[]; key: number } | null>(null);
  if (step && seen.current?.step !== step) {
    const was = seen.current;
    const renamed = !!was && was.steps.length === steps.length && was.steps.indexOf(was.step) === steps.indexOf(step)
      && JSON.stringify({ ...was.step, id: '' }) === JSON.stringify({ ...step, id: '' });
    seen.current = { step, steps, key: !was ? 0 : was.step.id === step.id || renamed ? was.key : was.key + 1 };
  }
  return String(seen.current?.key ?? 0);
}
