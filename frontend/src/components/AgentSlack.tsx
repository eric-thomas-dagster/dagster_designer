import { useProjectStore } from '@/hooks/useProject';
import { readable, stepsOf } from '@/lib/agentFlow';
import { libraryProblem } from '@/lib/agentLookups';
import { channelsFrom, fromSlack, replyWith, saveAgentWithSlack, slackLibrary, withoutReply, type SlackIn, type SlackReply } from '@/lib/agentSlack';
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
    </div>
  );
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
  if (!steps.length) return null;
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
