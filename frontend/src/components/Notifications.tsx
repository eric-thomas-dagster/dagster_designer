import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { CheckCircle, AlertCircle, AlertTriangle, Info, X, ChevronDown, ChevronRight, Copy, Check, Sparkles } from 'lucide-react';
import { friendlyError } from '@/lib/friendlyError';
import { useProjectStore } from '@/hooks/useProject';
import { useEscape } from '@/hooks/useEscape';
import { currentRunResult, subscribeRunResult } from '@/lib/runResult';

// Lazy so the toast host doesn't pull the AI-fix panel (and its import of `notify`) into every bundle that shows a toast.
const AiFixPanel = lazy(() => import('./AiFixPanel').then((m) => ({ default: m.AiFixPanel })));
// "See the result" (opened with openRunResult from a toast, the Runs page or a canvas node); loaded on first open.
const RunResultDialog = lazy(() => import('./RunResultDialog').then((m) => ({ default: m.RunResultDialog })));

function RunResultHost() {
  const [open, setOpen] = useState(() => currentRunResult() !== null);
  useEffect(() => subscribeRunResult((r) => setOpen(r !== null)), []);
  if (!open) return null;
  return (
    <Suspense fallback={null}>
      <RunResultDialog />
    </Suspense>
  );
}

type ToastKind = 'success' | 'error' | 'info' | 'warning';

export interface ToastAction {
  label: string;
  onClick: () => void;
}

interface Toast {
  id: number;
  kind: ToastKind;
  message: string;
  action?: ToastAction;
  /** Short bold line above the message saying what was being done ("Materialize failed"). */
  title?: string;
  /** The next step, shown under the message. */
  hint?: string;
  /** Raw backend text, behind a "Details" disclosure with a copy button. */
  details?: string;
}

export interface ToastOptions {
  /** A link-style button shown on the toast (e.g. "View run"). Clicking it also dismisses the toast. */
  action?: ToastAction;
  durationMs?: number;
}

export interface ProblemOptions {
  /** What was being done, shown in bold above the plain explanation, e.g. "Materialize failed". */
  title?: string;
  /** 'error' (default) or 'warning'. */
  kind?: 'error' | 'warning';
  /** Default 12s; the toast also stops auto-closing once the user opens Details or hovers it. */
  durationMs?: number;
  action?: ToastAction;
  /** Full text for Details when `raw` is only the excerpt to explain (see friendlyError's `details` option). */
  details?: string;
}

interface ConfirmRequest {
  id: number;
  message: string;
  title: string;
  destructive: boolean;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Set when it asks for a line of text: what is in the box to start with. */
  input?: string;
  resolve: (ok: boolean, text?: string) => void;
}

type ToastListener = (toasts: Toast[]) => void;
type ConfirmListener = (req: ConfirmRequest | null) => void;

let toasts: Toast[] = [];
let toastListeners: ToastListener[] = [];
let toastSeq = 0;

const toastTimers = new Map<number, ReturnType<typeof setTimeout>>();

let activeConfirm: ConfirmRequest | null = null;
let confirmListeners: ConfirmListener[] = [];
let confirmSeq = 0;

function emitToasts() {
  toastListeners.forEach((l) => l(toasts));
}

function emitConfirm() {
  confirmListeners.forEach((l) => l(activeConfirm));
}

// Call sites across the app do `notify.error(e?.response?.data?.detail || ...)`,
// and a backend HTTPException's `detail` isn't always a string -- several
// routes (e.g. dagster-ui/start's failure cases) raise a structured object
// like {message, error, command, startup_log, returncode}. Rendering that
// object as a toast's text crashed the whole app with React error #31
// ("Objects are not valid as a React child") -- confirmed live. Coercing
// defensively here, once, closes this for every call site (existing and
// future) instead of relying on each of the ~15 call sites to remember to
// unwrap it themselves.
function toMessage(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value == null) return 'Unknown error';
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.message === 'string') return obj.message;
    if (typeof obj.error === 'string') return obj.error;
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function removeToast(id: number) {
  const timer = toastTimers.get(id);
  if (timer) clearTimeout(timer);
  toastTimers.delete(id);
  toasts = toasts.filter((t) => t.id !== id);
  emitToasts();
}

/** Stop a toast from auto-closing (the user is reading or expanding it). */
function pinToast(id: number) {
  const timer = toastTimers.get(id);
  if (timer) clearTimeout(timer);
  toastTimers.delete(id);
}

function pushToast(
  kind: ToastKind,
  message: unknown,
  durationMs = 4000,
  action?: ToastAction,
  extra: Pick<Toast, 'title' | 'hint' | 'details'> = {},
) {
  const id = ++toastSeq;
  toasts = [...toasts, { id, kind, message: toMessage(message), action, ...extra }];
  emitToasts();
  if (durationMs > 0) {
    toastTimers.set(id, setTimeout(() => removeToast(id), durationMs));
  }
}

export const notify = {
  /** Take down a message that no longer holds, such as a question that was answered. */
  over: (message: string) => toasts.filter((t) => t.message === message).forEach((t) => removeToast(t.id)),
  success: (message: unknown, opts?: ToastOptions) => pushToast('success', message, opts?.durationMs ?? 4000, opts?.action),
  error: (message: unknown, durationMs = 6000) => pushToast('error', message, durationMs),
  info: (message: unknown, opts?: ToastOptions) => pushToast('info', message, opts?.durationMs ?? 4000, opts?.action),
  warning: (message: unknown, durationMs = 5000, action?: ToastAction) => pushToast('warning', message, durationMs, action),
  /**
   * Show a failure in plain words: `raw` (a caught error, an axios error, stderr, a validation result's text) goes
   * through friendlyError() for a one-sentence summary and a next step; the raw text sits behind "Details" with a copy
   * button, and "Explain this error" is offered when a local project is open.
   */
  problem: (raw: unknown, opts: ProblemOptions = {}) => {
    const f = friendlyError(raw, { details: opts.details });
    pushToast(opts.kind ?? 'error', f.summary, opts.durationMs ?? 12_000, opts.action, {
      title: opts.title,
      hint: f.hint || undefined,
      details: f.details || undefined,
    });
  },
};

// ---- "Explain this error" (the AiFixPanel flow), reachable from any error toast or modal ----
type ExplainListener = (text: string | null) => void;
let explainText: string | null = null;
let explainListeners: ExplainListener[] = [];

/** Open the "Explain this error" dialog for `text` (runs Claude Code read-only on the open project). */
export function openExplainError(text: string) {
  explainText = text;
  explainListeners.forEach((l) => l(explainText));
}

function closeExplainError() {
  explainText = null;
  explainListeners.forEach((l) => l(null));
}

/** True when "Explain this error" can work: a local (non-Dagster+) project is open. */
export function useCanExplainErrors(): boolean {
  const project = useProjectStore((s) => s.currentProject);
  return !!project && !(project as any).is_dagster_plus;
}

export function ExplainErrorButton({ text, onClick, className }: { text: string; onClick?: () => void; className?: string }) {
  const canExplain = useCanExplainErrors();
  if (!canExplain || !text.trim()) return null;
  return (
    <button
      onClick={() => { openExplainError(text); onClick?.(); }}
      className={className ?? 'inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline'}
    >
      <Sparkles className="w-3 h-3" />
      Explain this error
    </button>
  );
}

function ExplainErrorDialog() {
  const [text, setText] = useState<string | null>(explainText);
  const project = useProjectStore((s) => s.currentProject);
  useEffect(() => {
    const l: ExplainListener = (next) => setText(next);
    explainListeners.push(l);
    return () => { explainListeners = explainListeners.filter((x) => x !== l); };
  }, []);
  useEscape(closeExplainError, !!text && !!project);
  if (!text || !project) return null;
  return (
    <div className="fixed inset-0 bg-black/40 z-[105] flex items-center justify-center p-4" onClick={closeExplainError}>
      <div className="bg-white rounded-lg shadow-xl w-full max-w-2xl max-h-[85vh] flex flex-col" onClick={(e) => e.stopPropagation()}>
        <div className="px-5 py-3 border-b border-gray-200 flex items-center justify-between">
          <h3 className="text-base font-semibold text-gray-900">Explain this error</h3>
          <button onClick={closeExplainError} className="text-gray-400 hover:text-gray-600" aria-label="Close">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="px-5 py-4 overflow-y-auto">
          <Suspense fallback={<p className="text-sm text-gray-500">Loading…</p>}>
            <AiFixPanel
              projectId={project.id}
              errorText={text}
              autoStart="explain"
              onKept={async () => {
                await useProjectStore.getState().loadProject(project.id, { silent: true });
              }}
            />
          </Suspense>
        </div>
      </div>
    </div>
  );
}

function ToastItem({ t, onDismiss }: { t: Toast; onDismiss: () => void }) {
  const s = toastStyles[t.kind];
  const Icon = s.icon;
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (copiedTimer.current) clearTimeout(copiedTimer.current); }, []);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText([t.title, t.message, t.details].filter(Boolean).join('\n\n'));
      setCopied(true);
      copiedTimer.current = setTimeout(() => setCopied(false), 1500);
    } catch {
      /* clipboard can be unavailable (permissions); the text is still selectable */
    }
  };
  const isProblem = t.kind === 'error' || t.kind === 'warning';
  return (
    <div
      className={`${s.bg} ${s.border} ${s.textColor} border rounded-md shadow-lg px-4 py-3 flex items-start gap-3 min-w-[320px] ${open ? 'max-w-xl' : 'max-w-md'} pointer-events-auto`}
      role="status"
      onMouseEnter={() => { if (t.details || t.hint) pinToast(t.id); }}
    >
      <Icon className={`w-5 h-5 flex-shrink-0 mt-0.5 ${s.iconColor}`} />
      <div className="flex-1 min-w-0 text-sm whitespace-pre-wrap break-words">
        {t.title && <div className="font-semibold mb-0.5">{t.title}</div>}
        {t.message}
        {t.hint && <div className="mt-1 text-xs text-gray-600">{t.hint}</div>}
        {t.action && (
          <button
            onClick={() => { t.action?.onClick(); onDismiss(); }}
            className="block mt-1 text-sm font-medium text-primary hover:underline"
          >
            {t.action.label} →
          </button>
        )}
        {isProblem && (t.details || t.hint) && (
          <div className="mt-2 flex flex-wrap items-center gap-3">
            {t.details && (
              <button
                onClick={() => { setOpen((o) => !o); pinToast(t.id); }}
                className="inline-flex items-center gap-0.5 text-xs font-medium text-gray-600 hover:text-gray-900"
                aria-expanded={open}
              >
                {open ? <ChevronDown className="w-3 h-3" /> : <ChevronRight className="w-3 h-3" />}
                Details
              </button>
            )}
            {t.details && (
              <button onClick={copy} className="inline-flex items-center gap-1 text-xs font-medium text-gray-600 hover:text-gray-900">
                {copied ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                {copied ? 'Copied' : 'Copy'}
              </button>
            )}
            <ExplainErrorButton text={[t.title, t.message, t.details].filter(Boolean).join('\n\n')} onClick={onDismiss} />
          </div>
        )}
        {open && t.details && (
          <pre className="mt-2 max-h-60 overflow-auto rounded bg-gray-50 border border-gray-200 p-2 text-[11px] leading-snug text-gray-800 whitespace-pre-wrap">
            {t.details}
          </pre>
        )}
      </div>
      <button onClick={onDismiss} className="text-gray-400 hover:text-gray-600 flex-shrink-0" aria-label="Dismiss">
        <X className="w-4 h-4" />
      </button>
    </div>
  );
}

export function confirmDialog(
  message: string,
  opts: { title?: string; destructive?: boolean; confirmLabel?: string; cancelLabel?: string } = {}
): Promise<boolean> {
  return new Promise((resolve) => {
    if (activeConfirm) {
      activeConfirm.resolve(false);
    }
    activeConfirm = {
      id: ++confirmSeq,
      message,
      title: opts.title ?? 'Confirm',
      destructive: opts.destructive ?? false,
      confirmLabel: opts.confirmLabel,
      cancelLabel: opts.cancelLabel,
      resolve,
    };
    emitConfirm();
  });
}

/** Asks for one line of text; null when the person cancels. The browser's own `prompt` does nothing in the desktop app. */
export function promptDialog(message: string, opts: { title: string; value?: string; confirmLabel?: string }): Promise<string | null> {
  return new Promise((resolve) => {
    activeConfirm?.resolve(false);
    activeConfirm = {
      id: ++confirmSeq,
      message,
      title: opts.title,
      destructive: false,
      confirmLabel: opts.confirmLabel ?? 'OK',
      input: opts.value ?? '',
      resolve: (ok, text) => resolve(ok ? text ?? '' : null),
    };
    emitConfirm();
  });
}

const toastStyles: Record<ToastKind, { icon: typeof CheckCircle; bg: string; border: string; iconColor: string; textColor: string }> = {
  success: {
    icon: CheckCircle,
    bg: 'bg-white',
    border: 'border-emerald-200',
    iconColor: 'text-emerald-600',
    textColor: 'text-gray-900',
  },
  error: {
    icon: AlertCircle,
    bg: 'bg-white',
    border: 'border-red-200',
    iconColor: 'text-red-600',
    textColor: 'text-gray-900',
  },
  warning: {
    icon: AlertTriangle,
    bg: 'bg-white',
    border: 'border-amber-200',
    iconColor: 'text-amber-600',
    textColor: 'text-gray-900',
  },
  info: {
    icon: Info,
    bg: 'bg-white',
    border: 'border-blue-200',
    iconColor: 'text-blue-600',
    textColor: 'text-gray-900',
  },
};

export function NotificationHost() {
  const [items, setItems] = useState<Toast[]>(toasts);
  const [confirm, setConfirm] = useState<ConfirmRequest | null>(activeConfirm);
  const inputRef = useRef<HTMLInputElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const tl: ToastListener = (next) => setItems(next);
    const cl: ConfirmListener = (next) => setConfirm(next);
    toastListeners.push(tl);
    confirmListeners.push(cl);
    return () => {
      toastListeners = toastListeners.filter((l) => l !== tl);
      confirmListeners = confirmListeners.filter((l) => l !== cl);
    };
  }, []);

  const dismiss = (id: number) => removeToast(id);

  const respond = (ok: boolean) => {
    if (!activeConfirm) return;
    activeConfirm.resolve(ok, inputRef.current?.value);
    activeConfirm = null;
    emitConfirm();
  };

  return (
    <>
      {/* A message can lie over an open window. Radix listens on the document, and would take a click on one for a click outside it. */}
      <div data-notice onPointerDown={(e) => e.stopPropagation()} onFocus={(e) => e.stopPropagation()} className="fixed bottom-20 right-6 z-[100] flex flex-col gap-2 pointer-events-none">
        {items.map((t) => (
          <ToastItem key={t.id} t={t} onDismiss={() => dismiss(t.id)} />
        ))}
      </div>

      <ExplainErrorDialog />
      <RunResultHost />

      {/* A dialog of its own kind, so that over another one Esc closes only this and typing stays here. data-confirm-dialog:
          the one below must not take a click in here for a click outside itself (see DataPreviewModal). */}
      <Dialog.Root open={!!confirm} onOpenChange={(open) => { if (!open) respond(false); }}>
        {confirm && (
          <Dialog.Portal>
            <Dialog.Overlay data-confirm-dialog className="fixed inset-0 bg-black/40 z-[110]" />
            <Dialog.Content
              key={confirm.id}
              ref={contentRef}
              data-confirm-dialog
              className="fixed left-1/2 top-1/2 z-[110] flex max-h-[calc(100vh-2rem)] w-[calc(100vw-2rem)] max-w-md -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg bg-white shadow-xl outline-none"
              // Nothing is chosen until the person chooses it: Enter right after opening must not delete anything.
              onOpenAutoFocus={(e) => { e.preventDefault(); if (inputRef.current) inputRef.current.select(); else contentRef.current?.focus(); }}
            >
            <div className="px-6 py-4 border-b border-gray-200">
              <Dialog.Title className="text-base font-semibold text-gray-900">{confirm.title}</Dialog.Title>
            </div>
            <Dialog.Description className="overflow-y-auto px-6 py-4 text-sm text-gray-700 whitespace-pre-wrap break-words">{confirm.message}</Dialog.Description>
            {confirm.input !== undefined && (
              <div className="px-6 pb-4">
                <input ref={inputRef} defaultValue={confirm.input} aria-label={confirm.message}
                  onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); respond(true); } }}
                  className="w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900" />
              </div>
            )}
            <div className="px-6 py-3 border-t border-gray-200 flex justify-end gap-2">
              <button
                onClick={() => respond(false)}
                className="px-4 py-2 text-sm font-medium text-gray-700 hover:bg-gray-100 rounded-md"
              >
                {confirm.cancelLabel ?? 'Cancel'}
              </button>
              <button
                onClick={() => respond(true)}
                className={`px-4 py-2 text-sm font-medium text-white rounded-md ${
                  confirm.destructive
                    ? 'bg-red-600 hover:bg-red-700'
                    : 'bg-blue-600 hover:bg-blue-700'
                }`}
              >
                {confirm.confirmLabel ?? (confirm.destructive ? 'Delete' : 'Confirm')}
              </button>
            </div>
            </Dialog.Content>
          </Dialog.Portal>
        )}
      </Dialog.Root>
    </>
  );
}
