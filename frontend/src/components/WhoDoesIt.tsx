import { useState } from 'react';
import type { Step } from '@/lib/agentFlow';
import { doerOf, doneBy, DOERS } from '@/lib/doneBy';
import { Field, INPUT_CLASS } from './AgentFields';

/** Hands a step to another AI, with its instructions, tools and place to work. */
export function WhoDoesIt({ step, onChange }: { step: Step; onChange: (next: Step) => void }) {
  const [before, setBefore] = useState<{ step: Step; left: string[]; to: string; after: string } | null>(null);
  const doer = doerOf(step);
  const said = before?.to === doer ? before : null;
  const change = (op: string) => {
    if (before && op === doerOf(before.step) && JSON.stringify(step) === before.after) { onChange(before.step); setBefore(null); return; } // exactly as it was, unless something was changed since
    const next = doneBy(step, op);
    setBefore({ step, left: next.left, to: op, after: JSON.stringify(next.step) });
    onChange(next.step);
  };
  return (
    <div className="space-y-1.5">
      <Field label="Who does it" help={DOERS[doer].note}>
        <select value={doer} onChange={(e) => change(e.target.value)} className={INPUT_CLASS}>
          {Object.entries(DOERS).map(([op, d]) => <option key={op} value={op}>{d.label}</option>)}
        </select>
      </Field>
      {said && (
        <div role="status" className="rounded border border-blue-200 bg-blue-50 px-2 py-1.5 text-xs text-blue-900">
          Its instructions and this project’s tools stay as they were.
          {said.left.length > 0 && <> This doesn’t come along:<ul className="ml-4 mt-0.5 list-disc">{said.left.map((l) => <li key={l}>{l}</li>)}</ul></>}
          <button type="button" onClick={() => change(doerOf(said.step))} className="mt-1 text-primary hover:underline">Change it back</button>
        </div>
      )}
    </div>
  );
}
