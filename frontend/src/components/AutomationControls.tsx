import { useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, Loader2, X } from 'lucide-react';
import { automationsApi, type Automation } from '@/services/api';
import { buildCron, describeWhen, isValidCron, whenOf, type When } from '@/lib/quickSchedule';
import { confirmDialog, notify } from './Notifications';
import { WhenPicker } from './WhenPicker';

const key = (projectId: string) => ['automations', projectId];

/** Whether each schedule and sensor is on, as Dagster itself says. */
export function useAutomations(projectId: string | undefined, enabled: boolean) {
  return useQuery({ queryKey: key(projectId ?? ''), queryFn: () => automationsApi.list(projectId!), enabled: enabled && !!projectId, staleTime: 30_000, retry: false });
}

export function AutomationSwitch({ projectId, automation: a, live }: { projectId: string; automation: Automation; /** The deployment it runs in, when it isn't on this computer. */ live?: string }) {
  const queries = useQueryClient();
  const turning = useMutation({
    mutationFn: (on: boolean) => automationsApi.turn(projectId, a, on),
    onSuccess: ({ on }) => queries.setQueryData<Automation[]>(key(projectId), (all) => all?.map((x) => (x.name === a.name && x.kind === a.kind && x.code_location === a.code_location ? { ...x, on } : x))),
    onError: (e) => notify.problem(e, { title: `"${a.name}" stayed ${a.on ? 'on' : 'off'}` }),
  });
  const press = async () => {
    if (live && !(await confirmDialog(a.on ? `"${a.name}" stops running by itself in ${live}, for everyone.` : `"${a.name}" starts running by itself in ${live}, for everyone.`,
      { title: a.on ? 'Turn it off on Dagster+?' : 'Turn it on on Dagster+?', confirmLabel: a.on ? 'Turn off' : 'Turn on' }))) return;
    turning.mutate(!a.on);
  };
  return (
    <button type="button" role="switch" aria-checked={a.on} aria-label={`${a.name} is ${a.on ? 'on' : 'off'}`} disabled={turning.isPending} onClick={() => void press()} className="inline-flex items-center gap-1.5 text-xs text-gray-700 disabled:opacity-60">
      <span className="w-5 text-right">{turning.isPending ? <Loader2 className="inline h-3.5 w-3.5 animate-spin" /> : a.on ? 'On' : 'Off'}</span>
      <span className={`flex h-5 w-9 items-center rounded-full p-0.5 transition-colors ${a.on ? 'bg-emerald-600' : 'bg-gray-300'}`}><span className={`h-4 w-4 rounded-full bg-white shadow transition-transform ${a.on ? 'translate-x-4' : ''}`} /></span>
    </button>
  );
}

/** Another time for a schedule that is live on Dagster+, sent as a pull request. */
export function ChangeWhenDialog({ projectId, automation: a, onClose }: { projectId: string; automation: Automation; onClose: () => void }) {
  const [when, setWhen] = useState<When>(() => whenOf(a.cron ?? ''));
  const [timezone, setTimezone] = useState(a.timezone ?? 'UTC');
  const send = useMutation({ mutationFn: () => automationsApi.changeWhen(projectId, a, buildCron(when), timezone) });
  const same = buildCron(when) === whenOf(a.cron ?? '').cron && timezone === (a.timezone ?? 'UTC');
  const problem = send.error as any;
  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open && !send.isPending) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-40 bg-black/40" />
        <Dialog.Content aria-describedby={undefined} className="fixed left-1/2 top-[18vh] z-50 w-[560px] max-w-[95vw] -translate-x-1/2 rounded-lg border border-gray-200 bg-white shadow-2xl">
          <div className="flex items-center justify-between gap-2 border-b border-gray-200 px-5 py-3">
            <Dialog.Title className="min-w-0 truncate text-base font-semibold text-gray-900">When should {a.name} run?</Dialog.Title>
            <Dialog.Close className="rounded p-1 text-gray-500 hover:bg-gray-100" aria-label="Close"><X className="h-4 w-4" /></Dialog.Close>
          </div>
          {send.data ? (
            <div role="status" className="space-y-3 px-5 py-4 text-sm text-gray-800">
              <p>The change is ready as a pull request. Dagster+ builds a copy of it to try. The live schedule stays as it is until you merge it.</p>
              <a href={send.data.pull_request} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-primary hover:underline"><ExternalLink className="h-3.5 w-3.5" /> Open pull request {send.data.number}</a>
            </div>
          ) : (
            <div className="space-y-4 px-5 py-4">
              <p className="text-xs text-gray-500">Now: {describeWhen(whenOf(a.cron ?? ''))}, in {a.timezone ?? 'UTC'}.</p>
              <div><WhenPicker when={when} setWhen={setWhen} timezone={timezone} setTimezone={setTimezone} /></div>
              <p className="text-xs text-gray-500">This opens a pull request in the repository of {a.code_location}. Nothing changes on Dagster+ until it is merged.</p>
              {problem && <p role="alert" className="whitespace-pre-wrap break-words rounded-md border border-red-200 bg-red-50 p-2 text-xs text-red-800">{problem?.response?.data?.detail || problem?.message}</p>}
            </div>
          )}
          <div className="flex justify-end gap-2 border-t border-gray-200 px-5 py-3">
            <button type="button" onClick={onClose} disabled={send.isPending} className="rounded-md px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-100">{send.data ? 'Close' : 'Cancel'}</button>
            {!send.data && (
              <button type="button" onClick={() => send.mutate()} disabled={same || send.isPending || (when.cadence === 'custom' && !isValidCron(when.cron))} className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md bg-primary px-4 py-1.5 text-sm font-medium text-white hover:bg-accent disabled:opacity-50">
                {send.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{send.isPending ? 'Sending…' : 'Suggest this change'}
              </button>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
