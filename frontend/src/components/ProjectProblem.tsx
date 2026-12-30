import type { ReactNode } from 'react';
import { Loader2, RefreshCw, X } from 'lucide-react';
import { conciseValidationReason } from '@/lib/validationReason';
import { useEscape } from '@/hooks/useEscape';

export interface CheckResult {
  /** null: not known yet. */
  valid: boolean | null;
  message?: string;
  error?: string;
  /** The steps the error names, by component id. */
  failing_components?: string[];
  details?: { stdout?: string; stderr?: string; warnings?: string | null; validation_error?: string } | null;
}

interface Step { id: string; label?: string; attributes?: Record<string, any> }

interface Props {
  result: CheckResult;
  steps: Step[];
  checking: boolean;
  deleting: boolean;
  onCheck: () => void;
  onOpenStep: (id: string) => void;
  onDelete: (id: string) => void;
  onClose: () => void;
  /** Ways to put it right, such as the AI fix. */
  children?: ReactNode;
}

const nameOf = (steps: Step[], id: string): string => {
  const step = steps.find((s) => s.id === id);
  return String(step?.attributes?.asset_name || step?.label || id);
};

const Output = ({ title, text }: { title: string; text: string }) => (
  <details className="text-sm">
    <summary className="cursor-pointer text-gray-600 hover:text-gray-900">{title}</summary>
    <pre className="mt-2 max-h-72 overflow-auto whitespace-pre-wrap rounded-md border border-gray-200 bg-gray-50 p-3 text-xs text-gray-800">{text}</pre>
  </details>
);

/** Why the project doesn't load, in one sentence, with what to do about it. The raw output is there for who wants it, folded. */
export function ProjectProblem({ result, steps, checking, deleting, onCheck, onOpenStep, onDelete, onClose, children }: Props) {
  useEscape(onClose);
  const failing = result.failing_components ?? [];
  const full = result.details?.stderr || result.details?.validation_error || '';
  const known = conciseValidationReason(full);
  // The sentence above it names the step already.
  const reason = failing.length === 1 && known?.startsWith(`${failing[0]}: `) ? known.slice(failing[0].length + 2) : known ?? (full ? null : result.error);
  const title = result.valid ? 'This project loads' : result.valid == null ? 'Checking your project…'
    : failing.length === 1 ? 'One step stops this project from loading' : 'This project doesn’t load';
  const stepRow = (id: string, open: boolean) => (
    <li key={id} className="flex items-center justify-between gap-3 text-sm">
      <span className="min-w-0 truncate font-medium text-gray-900">{nameOf(steps, id)}</span>
      <span className="flex flex-shrink-0 items-center gap-2">
        {open && <button type="button" onClick={() => onOpenStep(id)} className="rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50">Open its file</button>}
        <button type="button" onClick={() => onDelete(id)} disabled={deleting} className="rounded-md px-2.5 py-1 text-xs text-gray-600 hover:bg-gray-100 disabled:opacity-50">Remove…</button>
      </span>
    </li>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black bg-opacity-50 p-4">
      <div role="dialog" aria-modal="true" aria-label={title} className="flex max-h-[80vh] w-full max-w-2xl flex-col rounded-lg bg-white shadow-xl">
        <div className="flex items-center justify-between border-b px-6 py-4">
          <h2 className="text-lg font-semibold">{title}</h2>
          <button type="button" onClick={onClose} aria-label="Close"><X className="h-5 w-5 text-gray-400 hover:text-gray-600" /></button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-6">
          {result.valid == null ? (
            <p role="status" className="flex items-start gap-3 text-sm text-gray-700">
              <Loader2 className="mt-0.5 h-4 w-4 flex-shrink-0 animate-spin" /> This takes a moment, and updates by itself.
            </p>
          ) : result.valid ? (
            <>
              <p className="text-sm text-gray-700">Every step can be read.</p>
              {result.details?.stdout && <Output title="What it holds" text={result.details.stdout} />}
              {result.details?.warnings && <Output title="Warnings" text={result.details.warnings} />}
            </>
          ) : (
            <>
              <div className="space-y-1 text-sm text-gray-700">
                <p>{failing.length === 1
                  ? <><b className="font-semibold text-gray-900">{nameOf(steps, failing[0])}</b> can’t be loaded. Until that is put right, nothing in this project can run.</>
                  : 'Something in it can’t be read. Until that is put right, nothing in this project can run.'}</p>
                {reason && <p className="break-words text-gray-600">What Dagster says: {reason}</p>}
              </div>
              {children}
              {failing.length > 0 ? (
                <div>
                  <h3 className="mb-2 text-sm font-semibold text-gray-900">Or change it yourself</h3>
                  <ul className="space-y-1.5">{failing.map((id) => stepRow(id, true))}</ul>
                </div>
              ) : steps.length > 0 && (
                <details className="text-sm">
                  <summary className="cursor-pointer text-gray-600 hover:text-gray-900">Remove a step yourself</summary>
                  <p className="my-2 text-gray-600">The error doesn’t say which step it is, and most of these are fine. Remove one only if you know it’s the cause.</p>
                  <ul className="max-h-48 space-y-1.5 overflow-y-auto">{steps.map((s) => stepRow(s.id, false))}</ul>
                </details>
              )}
              {full && <Output title="Technical details" text={full} />}
            </>
          )}
        </div>

        <div className="flex justify-end gap-2 border-t p-4">
          {result.valid === false && (
            <button type="button" onClick={onCheck} disabled={checking} className="inline-flex items-center gap-1.5 rounded-md border border-gray-300 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50">
              <RefreshCw className={`h-3.5 w-3.5 ${checking ? 'animate-spin' : ''}`} /> {checking ? 'Checking…' : 'Check again'}
            </button>
          )}
          <button type="button" onClick={onClose} className="rounded-md bg-gray-600 px-4 py-2 text-sm text-white hover:bg-gray-700">Close</button>
        </div>
      </div>
    </div>
  );
}
