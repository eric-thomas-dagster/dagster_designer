import { useState } from 'react';
import { create } from 'zustand';
import { Play } from 'lucide-react';
import { isAgentFlow, readable, stepsOf } from '@/lib/agentFlow';
import { openSlack } from '@/lib/agentSlack';
import { eventOf, INPUT_TAG, isAsked } from '@/lib/agentTriggers';

type Component = { id: string; component_type: string; attributes?: Record<string, any> };
interface Asking { name: string; hint: string; done: (text: string | null) => void }
const useAsking = create<{ asking: Asking | null }>(() => ({ asking: null }));

/** What an agent makes, as Dagster names it. */
export const madeBy = (a: Record<string, any>): string[] => (a.outputs?.assets ?? stepsOf(a).map((s) => s.id)).map((id: string) => `${a.asset_name_prefix}_${id}`);

const BY_TIME = ['hourly', 'daily', 'weekly', 'monthly', 'cron'];
/**
 * The day (or hour, week, month) to run an agent for that keeps each of them apart: the newest. undefined when it doesn't,
 * null when only a person can say which one, such as a customer.
 */
export async function newestPart(attributes: Record<string, any>, partsOf: (key: string) => Promise<{ keys: { key: string }[] }>): Promise<string | undefined | null> {
  if (!attributes.partition_type || attributes.partition_type === 'none') return undefined;
  if (!BY_TIME.includes(attributes.partition_type)) return null;
  return (await partsOf(madeBy(attributes)[0])).keys.slice(-1)[0]?.key ?? null;
}

/**
 * Asks what an agent should work on, when one of these is made by an agent that waits for something. The answer goes on the run
 * as tags; undefined when nothing has to be asked, null when the person changed their mind.
 */
export function askWhatGoesIn(components: Component[], keys: string[]): Promise<Record<string, string> | undefined | null> {
  const wanted = new Set(keys.map((k) => k.replace(/^\++/, '')));
  const agent = components.filter((c) => isAgentFlow(c.component_type)).map((c) => ({ c, view: openSlack(components, c.attributes ?? {}) }))
    .find(({ c, view }) => (isAsked(view) || (eventOf(view) && view.source.event !== 'teams')) && madeBy(c.attributes ?? {}).some((k) => wanted.has(k)));
  if (!agent) return Promise.resolve(undefined);
  const event = eventOf(agent.view);
  return new Promise((resolve) => useAsking.setState({
    asking: {
      name: readable(String(agent.view.asset_name_prefix || agent.c.id)), hint: event ? `It normally starts from ${event.label.replace(/^An? /, (m) => m.toLowerCase())}. Type or paste an example.` : 'Type or paste what it should work on.',
      done: (text) => { useAsking.setState({ asking: null }); resolve(text === null ? null : { [agent.c.attributes?.run_input_tag || INPUT_TAG]: text }); },
    },
  }));
}

/** The question itself. Rendered once, for the whole app. */
export function AskWhatGoesIn() {
  const asking = useAsking((s) => s.asking);
  return asking ? <Question key={asking.name} {...asking} /> : null;
}

function Question({ name, hint, done }: Asking) {
  const [text, setText] = useState('');
  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/40 p-4" onKeyDown={(e) => { if (e.key === 'Escape') done(null); }}>
      <form role="dialog" aria-modal="true" aria-label={`Run ${name}`} onSubmit={(e) => { e.preventDefault(); if (text.trim()) done(text); }} className="w-full max-w-lg rounded-lg bg-white p-5 shadow-xl">
        <h2 className="text-base font-semibold text-gray-900">Run “{name}”</h2>
        <p className="mt-1 text-sm text-gray-600">{hint}</p>
        <textarea autoFocus aria-label="What goes in" rows={5} value={text} onChange={(e) => setText(e.target.value)} className="mt-3 w-full rounded-md border border-gray-300 px-2.5 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
        <div className="mt-3 flex justify-end gap-2">
          <button type="button" onClick={() => done(null)} className="rounded-md border border-gray-300 px-3 py-1.5 text-sm text-gray-700 hover:bg-gray-50">Cancel</button>
          <button type="submit" disabled={!text.trim()} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm text-primary-foreground hover:bg-accent disabled:opacity-50"><Play className="h-3.5 w-3.5" /> Run</button>
        </div>
      </form>
    </div>
  );
}
