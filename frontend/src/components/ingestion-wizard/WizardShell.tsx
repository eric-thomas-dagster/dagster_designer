import * as Dialog from '@radix-ui/react-dialog';
import { useEffect, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, ChevronDown, ChevronRight, Loader2, X } from 'lucide-react';

/** The frame every ingestion wizard shares: title, step bar, scrolling body, and Back / Next / finish footer. */
export function WizardShell({
  title, description, steps, stepIndex, onStep, loading, loadingLabel, failed, failedMessage, problem, saving,
  savingLabel = 'Adding it and checking the project still loads. This can take up to a minute.',
  finishLabel, onFinish, onClose, onUseFullForm, children,
}: {
  title: string;
  description?: string;
  steps: string[];
  stepIndex: number;
  onStep: (index: number) => void;
  loading?: boolean;
  loadingLabel?: string;
  failed?: boolean;
  failedMessage?: string;
  /** Why the current step can't continue yet; blocks Next / finish. */
  problem: string | null;
  saving?: boolean;
  /** Shown beside the finish button while saving, with the seconds so far, so a long save doesn't look frozen. */
  savingLabel?: string;
  finishLabel: string;
  onFinish: () => void;
  onClose: () => void;
  onUseFullForm: () => void;
  children: React.ReactNode;
}) {
  const last = stepIndex === steps.length - 1;
  const savingFor = useElapsedSeconds(!!saving);
  return (
    <Dialog.Root open onOpenChange={(o) => !o && onClose()}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/50" />
        <Dialog.Content className="fixed left-1/2 top-1/2 z-50 flex h-[85vh] max-h-[760px] w-[760px] max-w-[95vw] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg bg-white shadow-xl">
          <div className="flex items-start justify-between border-b border-gray-200 px-6 py-4">
            <div>
              <Dialog.Title className="text-lg font-semibold text-gray-900">{title}</Dialog.Title>
              <Dialog.Description className="mt-0.5 text-sm text-gray-500">{description}</Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button className="rounded-lg p-2 hover:bg-gray-100" aria-label="Close"><X className="h-5 w-5 text-gray-500" /></button>
            </Dialog.Close>
          </div>

          <ol className="flex items-center gap-2 border-b border-gray-100 px-6 py-3 text-sm">
            {steps.map((label, i) => (
              <li key={label} className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={i > stepIndex}
                  onClick={() => onStep(i)}
                  className={`flex items-center gap-1.5 ${i === stepIndex ? 'font-semibold text-blue-700' : i < stepIndex ? 'text-gray-700 hover:underline' : 'text-gray-400'}`}
                >
                  <span className={`flex h-5 w-5 items-center justify-center rounded-full text-xs ${i < stepIndex ? 'bg-emerald-500 text-white' : i === stepIndex ? 'bg-blue-600 text-white' : 'bg-gray-200 text-gray-600'}`}>
                    {i < stepIndex ? <Check className="h-3 w-3" /> : i + 1}
                  </span>
                  {label}
                </button>
                {i < steps.length - 1 && <ChevronRight className="h-4 w-4 text-gray-300" />}
              </li>
            ))}
          </ol>

          <div className="flex-1 overflow-y-auto px-6 py-5">
            {loading ? (
              <div className="flex h-full items-center justify-center gap-2 text-sm text-gray-500"><Loader2 className="h-4 w-4 animate-spin" /> {loadingLabel ?? 'Loading…'}</div>
            ) : failed ? (
              <div className="space-y-3 text-sm text-gray-700">
                <p>{failedMessage ?? "Couldn't load this source's settings, so the guided setup isn't available."}</p>
                <button className="text-blue-600 hover:underline" onClick={onUseFullForm}>Open the full configuration form instead</button>
              </div>
            ) : children}
          </div>

          <div className="flex items-center justify-between border-t border-gray-200 px-6 py-3">
            <button type="button" className="text-xs text-gray-500 hover:underline" onClick={onUseFullForm}>Use the full form</button>
            <div className="flex items-center gap-3">
              {saving ? (
                <span className="max-w-[360px] text-xs text-gray-600" role="status">{savingLabel}{savingFor >= 3 ? ` (${savingFor}s)` : ''}</span>
              ) : problem && <span className="max-w-[320px] truncate text-xs text-amber-700" title={problem}>{problem}</span>}
              {stepIndex > 0 && (
                <button type="button" onClick={() => onStep(stepIndex - 1)} className="inline-flex items-center gap-1 rounded-md border border-gray-300 px-3 py-2 text-sm hover:bg-gray-50">
                  <ArrowLeft className="h-4 w-4" /> Back
                </button>
              )}
              {last ? (
                <button type="button" disabled={!!problem || saving || loading || failed} onClick={onFinish} className="inline-flex items-center gap-1.5 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
                  {saving && <Loader2 className="h-4 w-4 animate-spin" />} {finishLabel}
                </button>
              ) : (
                <button type="button" disabled={!!problem || loading || failed} onClick={() => onStep(stepIndex + 1)} className="inline-flex items-center gap-1 rounded-md bg-blue-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
                  Next <ArrowRight className="h-4 w-4" />
                </button>
              )}
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/** Whole seconds since `active` became true; 0 while inactive. */
function useElapsedSeconds(active: boolean): number {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    setSeconds(0);
    if (!active) return;
    const started = Date.now();
    const id = window.setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(id);
  }, [active]);
  return seconds;
}

export function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex gap-4 px-4 py-2.5">
      <dt className="w-28 shrink-0 text-gray-500">{label}</dt>
      <dd className="text-gray-900">{children}</dd>
    </div>
  );
}

export function Collapsible({ open, onToggle, label, children }: { open: boolean; onToggle: () => void; label: string; children: React.ReactNode }) {
  return (
    <div className="rounded-md border border-gray-200">
      <button type="button" onClick={onToggle} className="flex w-full items-center gap-1.5 px-3 py-2 text-left text-sm font-medium text-gray-700 hover:bg-gray-50">
        {open ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />} {label}
      </button>
      {open && <div className="border-t border-gray-100 p-3">{children}</div>}
    </div>
  );
}

/** Pick one of a handful of values, all visible at once. */
export function Chips({ options, value, onChange }: { options: { value: string; label: string }[]; value: string; onChange: (v: string) => void }) {
  return (
    <div className="flex flex-wrap gap-2" role="radiogroup">
      {options.map((o) => (
        <button
          key={o.value || 'none'}
          type="button"
          role="radio"
          aria-checked={value === o.value}
          onClick={() => onChange(o.value)}
          className={`rounded-full border px-3.5 py-1.5 text-sm ${value === o.value ? 'border-blue-500 bg-blue-50 font-medium text-blue-700' : 'border-gray-300 text-gray-700 hover:border-gray-400'}`}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
