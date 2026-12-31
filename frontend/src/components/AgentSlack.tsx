import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useProjectStore } from '@/hooks/useProject';
import { readable, stepsOf } from '@/lib/agentFlow';
import { libraryProblem } from '@/lib/agentLookups';
import { channelsFrom, fromSlack, replyWith, REPLIES_LIBRARY, saveAgentWithSlack, slackLibrary, withoutReply, type SlackIn, type SlackReply } from '@/lib/agentSlack';
import { EVENTS, fromTeams, teamsAnswer, type EventField, type EventIn } from '@/lib/agentTriggers';
import type { SavedStep } from '@/lib/addStep';
import { connectionsIn } from '@/lib/connectionChoices';
import { useUpgradeLibrary } from '@/lib/libraryVersion';
import { ConnectionField } from './ConnectionField';
import { LookupPicker } from './LookupPicker';
import { confirmDialog } from './Notifications';

type Settings = Record<string, any>;
const SLACK = ['SlackResource'];
const INPUT_CLASS = 'mt-1 w-full rounded-md border border-gray-300 bg-white px-2 py-1.5 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-blue-500';
const HELP = 'mt-0.5 block text-[11px] font-normal text-gray-500';
const LABEL = 'block text-xs font-medium text-gray-700';

/** The project's only Slack connection, so nobody has to pick it. */
export function useSlackConnection(): string {
  const components = useProjectStore((s) => s.currentProject?.components);
  const all = connectionsIn((components ?? []) as any[], SLACK).filter((c) => /slack/i.test(c.type));
  return all.length === 1 ? all[0].key : '';
}

const channelLookup = (connection: string, keep: 'id' | 'name', many: boolean) => ({ what: 'slack_channels', noun: 'channel', connection, keep, many });

/** Which Slack messages start the agent. */
export function SlackInFields({ value, onChange }: { value: SlackIn; onChange: (next: SlackIn) => void }) {
  const projectId = useProjectStore((s) => s.currentProject?.id ?? '');
  return (
    <div className="space-y-2.5">
      <div><span className={LABEL}>Slack connection</span><div className="mt-1"><ConnectionField value={value.connection ?? ''} wanted={SLACK} onChange={(connection) => onChange({ ...value, connection })} /></div></div>
      {value.connection && (
        <div><span className={LABEL}>Channels</span>
          <LookupPicker projectId={projectId} lookup={channelLookup(value.connection, 'id', true)} label="Channels" value={value.channels ?? []} read={channelsFrom} onChange={(channels) => onChange({ ...value, channels })} />
          <span className={HELP}>For a direct message, paste its link: right-click it in Slack, then Copy link.</span>
        </div>
      )}
      <label className={LABEL}>It answers
        <select value={value.listens ?? 'mention'} onChange={(e) => onChange({ ...value, listens: e.target.value as SlackIn['listens'] })} className={INPUT_CLASS}>
          <option value="mention">When somebody mentions it</option>
          <option value="all">Every message (for a direct message or a channel of its own)</option>
        </select>
        <span className={HELP}>Replies in a conversation it has answered count too. It reads that whole conversation each time.</span>
      </label>
      <RepliesToo on={!!value.replies} onChange={(replies) => onChange({ ...value, replies })} label="Also answer replies under messages this app posted, such as a report" />
    </div>
  );
}

/** Not to be ticked while the library that can do it isn't out, unless it is on already. */
function RepliesToo({ on, onChange, label, help }: { on: boolean; onChange: (on: boolean) => void; label: string; help?: string }) {
  const projectId = useProjectStore((s) => s.currentProject?.id ?? '');
  const { data: old } = useQuery({ queryKey: ['library-problem', projectId, REPLIES_LIBRARY], queryFn: () => libraryProblem(projectId, REPLIES_LIBRARY), enabled: !!projectId, staleTime: 60_000 });
  const later = !!old && !old.canUpdate && !on;
  return (
    <label className={`flex items-start gap-2 text-sm ${later ? 'text-gray-400' : 'text-gray-800'}`}>
      <input type="checkbox" checked={on} disabled={later} onChange={(e) => onChange(e.target.checked)} className="mt-0.5" />
      <span>{label}{(later || help) && <span className={HELP}>{later ? 'This comes with the next update of the component library.' : help}</span>}</span>
    </label>
  );
}

/** For an agent that looks after the project: tell people in Slack, and answer what they write back. Before anything else in its form. */
export function TellInSlack({ attributes, onChange, answers, onAnswers }: { attributes: Settings; onChange: (next: Settings) => void; answers: boolean; onAnswers: (on: boolean) => void }) {
  const projectId = useProjectStore((s) => s.currentProject?.id ?? '');
  const only = useSlackConnection();
  const steps = stepsOf(attributes);
  if (!steps.length || fromSlack(attributes) || fromTeams(attributes)) return null;
  const reply = (attributes.slack_reply || undefined) as SlackReply | undefined;
  const change = (more: Partial<SlackReply>) => onChange({ ...attributes, slack_reply: { ...reply, ...more } });
  return (
    <section aria-label="Slack" className="rounded-lg border border-gray-200 p-3">
      <label className="flex items-center gap-2 text-sm font-medium text-gray-900">
        <input type="checkbox" checked={!!reply} onChange={(e) => { onAnswers(false); onChange(e.target.checked ? withReply(attributes, steps[steps.length - 1].id, only) : withoutReply(attributes)); }} />
        Send it to Slack
      </label>
      {reply && (
        <div className="mt-2.5 space-y-2.5 pl-6">
          {(!only || reply.connection !== only) && <div><span className={LABEL}>Slack connection</span><div className="mt-1"><ConnectionField value={reply.connection ?? ''} wanted={SLACK} onChange={(connection) => change({ connection })} /></div></div>}
          {reply.connection && (
            <div><span className={LABEL}>Channel</span>
              <LookupPicker projectId={projectId} lookup={channelLookup(reply.connection, 'id', false)} label="Channel" value={reply.channel ? [reply.channel] : []} read={channelsFrom} onChange={([channel = '']) => change({ channel })} />
            </div>
          )}
          <RepliesToo on={answers} onChange={onAnswers} label="Answer when somebody replies" help="People can ask about it right under the message. This adds an agent that looks up the answer in this project's runs." />
        </div>
      )}
    </section>
  );
}

/** What the sensor for it needs to know. */
export function EventFields({ value, attributes, onChange }: { value: EventIn; attributes: Settings; onChange: (next: EventIn & { answer?: string }) => void }) {
  const projectId = useProjectStore((s) => s.currentProject?.id ?? '');
  const kind = EVENTS[value.event];
  const { data: old } = useQuery({ queryKey: ['library-problem', projectId, kind?.since], queryFn: () => libraryProblem(projectId, kind.since), enabled: !!projectId && !!kind, staleTime: 60_000 });
  if (!kind) return null;
  const settings = value.settings ?? {};
  const set = (name: string, v: unknown) => onChange({ ...value, settings: { ...settings, [name]: v } });
  const steps = stepsOf(attributes);
  const field = (f: EventField) => {
    const shown = f.list ? [settings[f.name] ?? []].flat().join(', ') : String(settings[f.name] ?? '');
    return (
      <div key={f.name}>
        <span className={LABEL}>{f.label}{f.required ? '' : ' (optional)'}</span>
        {f.lookup && settings.resource_key
          ? <LookupPicker projectId={projectId} lookup={{ ...f.lookup, connection: settings.resource_key, keep: 'name', many: false }} label={f.label} value={shown ? [shown] : []} onChange={([v = '']) => set(f.name, v)} />
          : <TypedField key={`${value.event}:${f.name}`} label={f.label} value={shown} placeholder={f.placeholder} onChange={(text) => set(f.name, f.list ? text.split(',').map((t) => t.trim()).filter(Boolean) : text)} />}
        {f.help && <span className={HELP}>{f.help}</span>}
      </div>
    );
  };
  return (
    <div className="space-y-2.5">
      <p className="text-xs text-gray-500">Each one starts it. It reads {kind.gives}.</p>
      {old && !old.canUpdate && <p className="rounded-md border border-amber-300 bg-amber-50 px-2 py-1.5 text-xs text-amber-900">{old.message}</p>}
      {kind.connection && <div><span className={LABEL}>{kind.connection.label}</span><div className="mt-1"><ConnectionField value={settings.resource_key ?? ''} wanted={kind.connection.wanted} service={kind.connection.service} onChange={(key) => set('resource_key', key)} /></div></div>}
      {kind.fields.map(field)}
      {fromTeams(attributes) && steps.length > 1 && (
        <label className={LABEL}>What it answers with
          <select value={teamsAnswer(attributes, steps)} onChange={(e) => onChange({ ...value, answer: e.target.value })} className={INPUT_CLASS}>{steps.map((s) => <option key={s.id} value={s.id}>{readable(s.id)}</option>)}</select>
        </label>
      )}
      {fromTeams(attributes) && <p className="text-xs text-gray-500">It answers when somebody mentions it, under their message.</p>}
    </div>
  );
}

/** Keeps what is typed as it is typed: a list is only split up in what is saved. */
function TypedField({ label, value, placeholder, onChange }: { label: string; value: string; placeholder?: string; onChange: (text: string) => void }) {
  const [text, setText] = useState(value);
  return <input aria-label={label} value={text} placeholder={placeholder} onChange={(e) => { setText(e.target.value); onChange(e.target.value); }} className={INPUT_CLASS} />;
}

/** Which step's result is posted, and where. */
export function SlackReplyFields({ attributes, onChange }: { attributes: Settings; onChange: (next: Settings) => void }) {
  const projectId = useProjectStore((s) => s.currentProject?.id ?? '');
  const reply = (attributes.slack_reply || { step: '' }) as SlackReply;
  const change = (more: Partial<SlackReply>) => onChange({ ...attributes, slack_reply: { ...reply, ...more } });
  const steps = stepsOf(attributes);
  return (
    <div className="space-y-2.5">
      <label className={LABEL}>What it posts
        <select value={reply.step} onChange={(e) => onChange(replyWith(attributes, e.target.value))} className={INPUT_CLASS}>
          {!steps.some((s) => s.id === reply.step) && <option value="">Pick a step…</option>}
          {steps.map((s) => <option key={s.id} value={s.id}>{readable(s.id)}</option>)}
        </select>
      </label>
      {fromSlack(attributes) ? <p className="text-xs text-gray-500">Under the message that asked. If something goes wrong, it says so there.</p> : (
        <>
          <div><span className={LABEL}>Slack connection</span><div className="mt-1"><ConnectionField value={reply.connection ?? ''} wanted={SLACK} onChange={(connection) => change({ connection })} /></div></div>
          {reply.connection && (
            <div><span className={LABEL}>Channel</span>
              <LookupPicker projectId={projectId} lookup={channelLookup(reply.connection, 'name', false)} label="Channel" value={reply.channel ? [reply.channel] : []} onChange={([channel = '']) => change({ channel })} />
              <span className={HELP}>It posts there every time the agent runs.</span>
            </div>
          )}
        </>
      )}
    </div>
  );
}

/** The same choice in the form. */
export function FlowOutput({ attributes, onChange }: { attributes: Settings; onChange: (next: Settings) => void }) {
  const connection = useSlackConnection();
  const steps = stepsOf(attributes);
  if (!steps.length || fromTeams(attributes)) return null;
  const on = !!attributes.slack_reply;
  return (
    <section aria-label="Where the answer goes">
      <h4 className="text-xs font-semibold text-gray-700">Where the answer goes</h4>
      <p className="mt-0.5 text-xs text-gray-500">It is saved in the project.</p>
      <label className="mt-1 flex items-center gap-2 text-sm text-gray-800">
        <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked ? withReply(attributes, steps[steps.length - 1].id, connection) : withoutReply(attributes))} />
        {fromSlack(attributes) ? 'Reply in Slack too' : 'Post it in Slack too'}
      </label>
      {on && <div className="mt-2 border-l-2 border-gray-200 pl-3"><SlackReplyFields attributes={attributes} onChange={onChange} /></div>}
    </section>
  );
}

export const withReply = (a: Settings, step: string, connection: string): Settings =>
  replyWith({ ...a, slack_reply: { ...(a.slack_reply || {}), ...(connection && !(a.slack_reply || {}).connection ? { connection } : {}) } }, step);

/** Starts from another place. From Slack, it also answers there; what was only a reply goes with it. */
export function withSource(a: Settings, source: Settings, connection: string): Settings {
  const steps = stepsOf(a);
  const next = { ...a, source };
  if (source.kind === 'slack') return a.slack_reply || !steps.length ? next : withReply(next, steps[steps.length - 1].id, connection);
  // Teams answers where it was asked.
  if (fromTeams(next)) return withoutReply(next);
  return fromSlack(a) && a.slack_reply && !a.slack_reply.channel ? withoutReply(next) : { slack_reply: false, ...next };
}

/** Saves an agent that uses Slack, asking first when the project's library has to be updated. Null when that was declined. */
export function useSaveSlackAgent() {
  const project = useProjectStore((s) => s.currentProject);
  const update = useUpgradeLibrary(project?.id);
  return async (id: string, view: Settings, before?: Settings): Promise<SavedStep | null> => {
    if (!project) return null;
    const old = await libraryProblem(project.id, slackLibrary(view));
    if (old) {
      if (!old.canUpdate) throw new Error(old.message);
      if (!(await confirmDialog(`${old.message}\n\nUpdate it now? Your other steps keep working.`, { title: 'Library update needed' }))) return null;
      await update.mutateAsync();
    }
    return saveAgentWithSlack(project.id, project.components, id, view, before);
  };
}
