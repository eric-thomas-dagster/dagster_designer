import { useState, type ReactNode } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Loader2, ShieldCheck } from 'lucide-react';
import { readable, stepsOf } from '@/lib/agentFlow';
import { toolsOn } from '@/lib/agentCanvas';
import { money } from '@/lib/agentHistory';
import { approvalsOf, heldTo, keysOf, knowsItsKeys, onComputer, retriesOf, rulesOf, siteOf, withRetries, withRules, type Rules } from '@/lib/agentRules';
import { friendlyError } from '@/lib/friendlyError';
import { agentsApi } from '@/services/api';
import type { ComponentInstance } from '@/types';
import { INPUT_CLASS } from './AgentFields';

const number = (typed: string) => { const n = Number(typed); return typed.trim() && Number.isFinite(n) && n > 0 ? n : undefined; };
const list = (names: string[]) => names.join(', ');
const tried = (n: number) => (n ? `It tries again, up to ${n} more time${n === 1 ? '' : 's'}` : 'It stops');

/** What an agent may spend, reach and do by itself. `onSave` keeps the new `policy`, and the `retries` when they changed; `onPicture` opens its picture, where steps and tools are changed. Without them it only shows. */
export function AgentRules({ projectId, components, agent, onSave, onPicture, saves = 'Save' }: { /** What the button says. */ saves?: string; projectId?: string; components: ComponentInstance[]; agent: ComponentInstance; onSave?: (policy: Record<string, any>, retries?: Record<string, any>) => Promise<void>; onPicture?: () => void }) {
  const attributes = agent.attributes ?? {};
  const now = rulesOf(attributes);
  const tries = retriesOf(attributes);
  const [draft, setDraft] = useState<{ spend: string; asks: string; minutes: string; sites: string; anySite: boolean; ownKeys: boolean; carryOn: boolean; retries: number } | null>(null);
  const save = useMutation({ mutationFn: ({ retries, ...r }: Rules & { retries: number }) => onSave!(withRules(attributes, r), retries === tries ? undefined : withRetries(attributes, retries)), onSuccess: () => setDraft(null) });
  const { data: again } = useQuery({ queryKey: ['agent-retries', projectId, agent.id, JSON.stringify(attributes.steps ?? null)], queryFn: () => agentsApi.retries(projectId!, agent.id), enabled: !!projectId, staleTime: 60_000 });
  const keys = keysOf(attributes);
  const people = approvalsOf(attributes);
  const tools = [...new Set(stepsOf(attributes).flatMap((s) => toolsOn(components, s).map((t) => t.name)))];
  const can = [...onComputer(attributes), ...tools.map(readable)];
  const [itsKeys, itsSites] = [heldTo(attributes, 'env_vars'), heldTo(attributes, 'allowed_domains')];
  const change = onPicture && <button type="button" onClick={onPicture} className="whitespace-nowrap text-xs font-medium text-primary hover:underline">Change it in the picture</button>;
  const edit = () => setDraft({ spend: String(now.spend ?? ''), asks: String(now.asks ?? ''), minutes: String(now.minutes ?? ''), sites: (now.sites ?? []).join('\n'), anySite: !now.sites, ownKeys: !!now.ownKeys, carryOn: !!now.carryOn, retries: tries });
  const put = (next: Partial<NonNullable<typeof draft>>) => setDraft((d) => d && { ...d, ...next });
  const limited = now.spend !== undefined || now.asks !== undefined || now.minutes !== undefined;
  const bad = draft && [draft.spend, draft.asks, draft.minutes].some((v) => v.trim() && number(v) === undefined);
  const done = () => draft && save.mutate({
    spend: number(draft.spend), asks: number(draft.asks) && Math.max(1, Math.round(number(draft.asks)!)), minutes: number(draft.minutes),
    sites: draft.anySite ? undefined : [...new Set(draft.sites.split(/[\s,]+/).map(siteOf).filter(Boolean))], ownKeys: draft.ownKeys || undefined, carryOn: draft.carryOn || undefined, retries: draft.retries,
  });
  const box = (label: string, name: 'spend' | 'asks' | 'minutes', before = '', after = '') => (
    <span className="inline-flex items-center gap-1.5">{before}<input aria-label={label} inputMode="decimal" value={draft![name]} placeholder="No limit" onChange={(e) => put({ [name]: e.target.value })} className={`${INPUT_CLASS} !w-24`} />{after}</span>
  );
  return (
    <section aria-label="What it’s allowed to do" className="flex gap-3 rounded-lg border border-gray-200 bg-white p-4">
      <ShieldCheck className="mt-0.5 h-4 w-4 flex-shrink-0 text-emerald-600" aria-hidden />
      <div className="min-w-0 flex-1 text-sm">
        <div className="mb-2 flex items-center justify-between gap-3">
          <div><h3 className="font-semibold text-gray-900">What it’s allowed to do</h3><p className="text-xs text-gray-500">Instructions are requests. These are limits: the run checks them itself, whatever the AI answers.</p></div>
          {!draft && onSave && <button type="button" onClick={edit} className="whitespace-nowrap rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50">Set limits</button>}
        </div>
        <dl className="divide-y divide-gray-100">
          <Row label="A person has to approve">{people.length ? <>{people.map((p) => (p.before.length ? `${list(p.before)}, at “${p.name}”` : p.name)).join('; ')}</> : <Free>Nothing</Free>} {change}</Row>
          <Row label="What it can do and use">{can.length ? can.join('. ') : 'None. It only reads what goes in, and answers.'} {change}</Row>
          {!draft && !limited && <Row label="What it may spend, ask and take"><Free>No limit</Free></Row>}
          {(draft || limited) && <><Row label="Most one run may spend">{draft ? box('Most one run may spend, in dollars', 'spend', '$') : now.spend !== undefined ? money(now.spend) : <Free>No limit</Free>}</Row>
          <Row label="Most times it may ask an AI">{draft ? box('Most times one run may ask an AI', 'asks') : now.asks ?? <Free>No limit</Free>}</Row>
          <Row label="Asks nothing more after">{draft ? box('Asks nothing more after this many minutes', 'minutes', '', 'minutes') : now.minutes !== undefined ? `${Math.round(now.minutes * 10) / 10} minute${now.minutes === 1 ? '' : 's'}` : <Free>No limit</Free>}</Row></>}
          <Row label="Websites it can reach, besides its AI">
            {draft ? (
              <span className="block space-y-1.5">
                <label className="flex items-center gap-2"><input type="checkbox" checked={!draft.anySite} onChange={(e) => put({ anySite: !e.target.checked })} /> Only these</label>
                {!draft.anySite && <textarea aria-label="Only these websites, one on each line" rows={2} value={draft.sites} placeholder={'api.example.com\nEmpty: none at all'} onChange={(e) => put({ sites: e.target.value })} className={INPUT_CLASS} />}
              </span>
            ) : now.sites ? (now.sites.length ? list(now.sites) : 'None') : itsSites ? `Its commands: ${itsSites.length ? list(itsSites) : 'none'}` : <Free>Any</Free>}
          </Row>
          <Row label="Keys it can read">
            {draft && (knowsItsKeys(attributes) || now.ownKeys) ? <label className="flex items-center gap-2"><input type="checkbox" checked={draft.ownKeys} onChange={(e) => put({ ownKeys: e.target.checked })} /> Only the ones its steps use: {list(keys)}</label>
              : now.ownKeys ? `Only ${list(attributes.policy.env.allow)}` : itsKeys ? (itsKeys.length ? `Only ${list(itsKeys)}` : 'None') : <Free>Every key in this project</Free>}
          </Row>
          {(again?.can || tries > 0) && (
            <Row label="When something breaks">
              {draft && again?.can ? (
                <span className="block space-y-1.5">
                  <select aria-label="When something breaks" value={draft.retries} onChange={(e) => put({ retries: Number(e.target.value) })} className={`${INPUT_CLASS} !w-auto`}>
                    {[...new Set([0, 1, 2, 3, tries])].sort((a, b) => a - b).map((n) => <option key={n} value={n}>{tried(n)}</option>)}
                  </select>
                  {draft.retries > 0 && <span className="block text-xs text-gray-500">Not when a person said no, or it reached a limit. Limits count for each try.{again.twice.length > 0 && <strong className="font-medium text-amber-700"> {list(again.twice.map(readable))} would do all of its work again, also what it already sent or changed.</strong>}</span>}
                </span>
              ) : tried(tries)}
            </Row>
          )}
          {(draft || limited || now.sites || now.ownKeys) && <Row label="When it reaches a limit">
            {draft ? (
              <select aria-label="When it reaches a limit" value={draft.carryOn ? 'on' : 'stop'} onChange={(e) => put({ carryOn: e.target.value === 'on' })} className={`${INPUT_CLASS} !w-auto`}><option value="stop">Stop the run</option><option value="on">Carry on, and note it</option></select>
            ) : now.carryOn ? 'It carries on, and the run says so' : 'The run stops, and says why'}
          </Row>}
        </dl>
        {draft && (
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <button type="button" disabled={!!bad || save.isPending} onClick={done} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50">{save.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{save.isPending ? 'Saving…' : saves}</button>
            <button type="button" disabled={save.isPending} onClick={() => { setDraft(null); save.reset(); }} className="text-sm text-gray-600 hover:underline">Cancel</button>
            {bad && <span role="alert" className="text-xs text-red-700">Use a number above zero, or leave it empty.</span>}
            {!bad && draft.spend.trim() && <span className="text-xs text-gray-500">It stops as soon as it has spent this much, so the last answer can go a little over. An AI without a known price isn’t counted.</span>}
          </div>
        )}
        {save.error && <p role="alert" className="mt-2 text-red-700">{friendlyError((save.error as any)?.response?.data?.detail ?? (save.error as Error).message).summary}</p>}
      </div>
    </section>
  );
}

const Row = ({ label, children }: { label: string; children: ReactNode }) => (
  <div className="grid gap-x-4 gap-y-0.5 py-1.5 sm:grid-cols-[16rem_1fr]"><dt className="text-gray-600">{label}</dt><dd className="min-w-0 break-words text-gray-900">{children}</dd></div>
);
const Free = ({ children }: { children: ReactNode }) => <span className="text-gray-500">{children}</span>;
