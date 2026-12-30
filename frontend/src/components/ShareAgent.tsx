import { useEffect, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useQuery } from '@tanstack/react-query';
import { Download, Loader2, Share2, X } from 'lucide-react';
import { within, type AgentHistory } from '@/lib/agentHistory';
import { agentPage, type Include } from '@/lib/agentPage';
import { ratedIn } from '@/lib/agentReceipts';
import type { AgentLastRun } from '@/services/api';
import type { ComponentInstance } from '@/types';
import { useRatings } from './RateAnswer';

const NONE: ComponentInstance[] = [];
interface Props {
  projectId: string; name: string; attributes: Record<string, any>; components?: ComponentInstance[]; limits?: boolean; assets: string[];
  history?: AgentHistory; days: number; readLast: () => Promise<AgentLastRun | null>;
}

/** Makes a page about the agent to send to somebody who doesn't have Designer. */
export function ShareAgent(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)} className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50"><Share2 className="h-3.5 w-3.5" /> Share</button>
      {open && <ShareDialog {...props} onClose={() => setOpen(false)} />}
    </>
  );
}

function ShareDialog({ projectId, name, attributes, components = NONE, limits = false, assets, history, days, readLast, onClose }: Props & { onClose: () => void }) {
  const [include, setInclude] = useState<Include>({ numbers: true, answers: false, instructions: false });
  const [page, setPage] = useState<string | null>(null);
  const ratings = useRatings(projectId)?.[assets[0]];
  const { data: last, isLoading, error } = useQuery({ queryKey: ['agent-to-share', projectId, assets], queryFn: readLast, enabled: include.answers, staleTime: 60_000 });
  const waits = include.answers && isLoading;
  useEffect(() => {
    let on = true;
    const runs = within(history, days);
    void agentPage({ name, attributes, components, limits, runs, days, rated: ratedIn(runs, ratings), last: last ?? null, include }).then((p) => { if (on) setPage(p); });
    return () => { on = false; };
  }, [name, attributes, components, limits, history, days, ratings, last, include]);
  const written = (attributes.steps ?? []).some((s: any) => typeof s?.system_prompt === 'string' && s.system_prompt.trim());
  const save = () => {
    const url = URL.createObjectURL(new Blob([page!], { type: 'text/html' }));
    const a = document.createElement('a');
    a.href = url; a.download = `${name.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').toLowerCase() || 'agent'}.html`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const box = (key: keyof Include, label: string) => <label className="flex items-center gap-2"><input type="checkbox" checked={include[key]} onChange={(e) => setInclude({ ...include, [key]: e.target.checked })} /> {label}</label>;
  return (
    <Dialog.Root open onOpenChange={(o) => { if (!o) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/40" />
        <Dialog.Content aria-describedby={undefined} className="fixed left-1/2 top-1/2 z-50 flex h-[85vh] w-[860px] max-w-[95vw] -translate-x-1/2 -translate-y-1/2 flex-col rounded-lg bg-white shadow-xl">
          <div className="flex items-center justify-between border-b border-gray-200 px-5 py-3">
            <Dialog.Title className="text-base font-semibold text-gray-900">Share {name} as a page</Dialog.Title>
            <Dialog.Close aria-label="Close" className="rounded p-1 text-gray-500 hover:bg-gray-100"><X className="h-4 w-4" /></Dialog.Close>
          </div>
          <div className="space-y-2 px-5 py-3 text-sm text-gray-800">
            <p>One file that opens in any browser, to send to anyone. It is saved on your computer, and nothing is put online.</p>
            <div className="flex flex-wrap gap-x-5 gap-y-1">{box('numbers', 'Runs, cost and time')}{box('answers', 'What it said last')}{written && box('instructions', 'Its instructions')}</div>
            {(include.answers || include.instructions) && <p className="text-amber-800">Read it below before you send it. {include.answers ? 'Answers' : 'Instructions'} can hold names, prices and other private details.</p>}
            {waits && <p role="status" className="flex items-center gap-2 text-gray-500"><Loader2 className="h-3.5 w-3.5 animate-spin" /> Reading its last answers…</p>}
            {include.answers && !isLoading && (error || !last) && <p className="text-gray-600">{error ? 'Its last answers couldn’t be read.' : 'It has no answers yet.'}</p>}
          </div>
          <div className="min-h-0 flex-1 border-y border-gray-200 bg-gray-50">{page && <iframe title="How the page looks" sandbox="" srcDoc={page} className="h-full w-full" />}</div>
          <div className="flex justify-end px-5 py-3"><button type="button" disabled={!page || waits} onClick={save} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50"><Download className="h-3.5 w-3.5" /> Save the page</button></div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
