import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useProjectStore } from '@/hooks/useProject';
import { readable, stepsOf } from '@/lib/agentFlow';
import { libraryProblem } from '@/lib/agentLookups';
import { replyChanges, saveReplies } from '@/lib/agentReplies';
import { channelsFrom, fromSlack, isChannelId, replyWith, REPLIES_LIBRARY, saveAgentWithSlack, slackLibrary, withoutOutputs, withoutReply, type SlackIn, type SlackReply } from '@/lib/agentSlack';
import { postedStep, sendsOf, teamsChannelFrom, teamsLink, type EmailOut, type Sends, type TeamsOut } from '@/lib/agentSends';
import { EVENTS, fromTeams, teamsAnswer, type EventField, type EventIn } from '@/lib/agentTriggers';
import type { SavedStep } from '@/lib/addStep';
import { connectionsIn, fits, liveFits } from '@/lib/connectionChoices';
import { useLiveAgent } from '@/lib/liveAgent';
import { useUpgradeLibrary } from '@/lib/libraryVersion';
import { ConnectionField } from './ConnectionField';
import { LookupPicker } from './LookupPicker';
import { firstModel } from './KnowledgeFields';
import { confirmDialog, notify } from './Notifications';
import { connectionsApi } from '@/services/api';

type Settings = Record<string, any>;
const SLACK = ['SlackResource'];
const INPUT_CLASS = 'mt-1 w-full rounded-md border border-gray-300 bg-white px-2 py-1.5 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-blue-500';
const HELP = 'mt-0.5 block text-[11px] font-normal text-gray-500';
const LABEL = 'block text-xs font-medium text-gray-700';

/** The project's only Slack connection, so nobody has to pick it. */
export function useSlackConnection(): string {
  const project = useProjectStore((s) => s.currentProject), place = useLiveAgent();
  const components = project?.components, live = !!project?.is_dagster_plus && !!place;
  const { data: there } = useQuery({ queryKey: ['live-connections', project?.id], queryFn: () => connectionsApi.live(project!.id), enabled: live, staleTime: 5 * 60_000, retry: false });
  const online = live ? (there?.connections ?? []).filter((c) => c.code_location === place && !c.for_agents && liveFits(c, SLACK)) : [];
  if (online.length === 1) return online[0].name;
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
      {fromTeams(attributes) && <RepliesToo on={!!settings.follow_up_own_messages} onChange={(on) => set('follow_up_own_messages', on || undefined)} label="Also answer replies under messages this app posted, such as a report" />}
    </div>
  );
}

/** Keeps what is typed as it is typed: a list is only split up in what is saved. */
function TypedField({ label, value, placeholder, onChange }: { label: string; value: string; placeholder?: string; onChange: (text: string) => void }) {
  const [text, setText] = useState(value);
  return <input aria-label={label} value={text} placeholder={placeholder} onChange={(e) => { setText(e.target.value); onChange(e.target.value); }} className={INPUT_CLASS} />;
}

const SMTP = ['SMTPResource'], TEAMS = ['MSTeamsResource'];
const COMES = 'This comes with the next update of the component library.';

/** Where the answer goes, and which step's, and whether people who reply there are answered. */
export function SendTo({ attributes, onChange, keep = false }: {
  attributes: Settings; onChange: (next: Settings) => void;
  /** Stays open with nowhere picked. */
  keep?: boolean;
}) {
  const projectId = useProjectStore((s) => s.currentProject?.id ?? '');
  const components = (useProjectStore((s) => s.currentProject?.components) ?? []) as any[];
  const slackOnly = useSlackConnection();
  const inThread = fromSlack(attributes);
  const { data: old } = useQuery({ queryKey: ['library-problem', projectId, REPLIES_LIBRARY], queryFn: () => libraryProblem(projectId, REPLIES_LIBRARY), enabled: !!projectId, staleTime: 60_000 });
  const later = !!old && !old.canUpdate;
  const steps = stepsOf(attributes);
  const last = steps[steps.length - 1]?.id ?? '';
  const step = postedStep(attributes) || last;
  const reply = (attributes.slack_reply || undefined) as SlackReply | undefined;
  const sends = sendsOf(attributes);
  const attrs = (key: string): Settings => components.find((c) => c.attributes?.resource_key === key)?.attributes ?? {};
  const teamsWith = (connection: string): TeamsOut => ({ connection, app: !!attrs(connection).tenant_id_env_var });
  const emailWith = (connection: string, was: EmailOut = {}): EmailOut => { const user = String(attrs(connection).username ?? ''); return { ...was, connection, login: !!user, sender: was.sender || (user.includes('@') ? user : '') }; };
  const only = (wanted: string[]) => { const all = connectionsIn(components, wanted).filter((c) => fits(c, wanted)); return all.length === 1 ? all[0].key : ''; };

  // Listening takes the channel's ID, where posting is fine with its name.
  const { data: channels } = useQuery({
    queryKey: ['lookup', projectId, 'slack_channels', reply?.connection, '', ''], queryFn: () => connectionsApi.values(projectId, { what: 'slack_channels', connection: reply!.connection! }),
    enabled: !!projectId && !!reply?.connection && !inThread, staleTime: 5 * 60_000, retry: false, refetchOnWindowFocus: false,
  });
  const channelId = reply?.channel && !isChannelId(reply.channel) ? channels?.values.find((v) => v.name.replace(/^#/, '') === reply.channel!.replace(/^#/, ''))?.id : undefined;

  const reconnect = (change: Partial<SlackReply>) => onChange({ ...attributes, slack_reply: { ...reply, ...change } });
  const put = (more: Partial<Sends>) => {
    const next = { step, ...sends, ...more };
    const any = !!(next.teams || next.email);
    if (any || (keep && !reply)) onChange(replyWith({ ...attributes, slack_reply: reply ?? false, sends: next }, step));
    else onChange({ ...attributes, slack_reply: reply ?? false, sends: false });
  };
  const toggleSlack = (on: boolean) => {
    if (on) return onChange(withReply(attributes, step, slackOnly));
    onChange({ ...withoutReply(attributes), ...(keep && !sends ? { sends: { step } } : {}) });
  };
  const box = (label: string, on: boolean, change: (on: boolean) => void, inside: ReactNode) => (
    <div>
      <label className="flex items-center gap-2 text-sm text-gray-800"><input type="checkbox" checked={on} onChange={(e) => change(e.target.checked)} /> {label}</label>
      {on && inside && <div className="mb-1 mt-2 space-y-2.5 border-l-2 border-gray-200 pl-3">{inside}</div>}
    </div>
  );
  const connection = (label: string, wanted: string[], value: string | undefined, change: (key: string) => void) => (
    <div><span className={LABEL}>{label}</span><div className="mt-1"><ConnectionField value={value ?? ''} wanted={wanted} onChange={change} /></div></div>
  );
  const askAnswers = (on: boolean, change: (on: boolean) => void) => (
    <RepliesToo on={on} onChange={change} label="Answer when somebody replies" help="People can ask about it right under the message. The agent that listens in this channel answers, or a new one is added that can look things up in the same places as this one. This goes for everything posted there." />
  );
  const t = sends?.teams, e = sends?.email;
  return (
    <div className="space-y-2">
      {steps.length > 1 && (reply || sends) && (
        <label className={LABEL}>What it sends
          <select value={step} onChange={(ev) => onChange(replyWith(attributes, ev.target.value))} className={INPUT_CLASS}>
            {!steps.some((s) => s.id === step) && <option value="">Pick a step…</option>}
            {steps.map((s) => <option key={s.id} value={s.id}>{readable(s.id)}</option>)}
          </select>
        </label>
      )}
      {box(inThread ? 'Reply in Slack' : 'Slack', !!reply, toggleSlack, inThread ? <p className="text-xs text-gray-500">Under the message that asked. If something goes wrong, it says so there.</p> : reply && (
        <>
          {(!slackOnly || reply.connection !== slackOnly) && connection('Slack connection', SLACK, reply.connection, (key) => reconnect({ connection: key }))}
          {reply.connection && (
            <div><span className={LABEL}>Channel</span>
              <LookupPicker projectId={projectId} lookup={channelLookup(reply.connection, reply.answers ? 'id' : 'name', false)} label="Channel" value={reply.channel ? [reply.channel] : []} read={reply.answers ? channelsFrom : undefined} onChange={([channel = '']) => reconnect({ channel })} />
            </div>
          )}
          {reply.connection && askAnswers(!!reply.answers, (on) => reconnect({ answers: on || undefined, ...(on && channelId ? { channel: channelId } : {}) }))}
        </>
      ))}
      {box('Microsoft Teams', !!t, (on) => put({ teams: on ? teamsWith(only(TEAMS)) : undefined }), t && (
        <>
          {connection('Microsoft Teams connection', TEAMS, t.connection, (key) => put({ teams: { ...t, ...teamsWith(key) } }))}
          {t.connection && !t.app && <p className="text-xs text-gray-500">It posts in the channel this connection is for. To choose a channel, or to answer replies, use a connection that signs in.</p>}
          {t.connection && t.app && (
            <>
              <TeamsChannel value={t} onChange={(at) => put({ teams: { ...t, ...at } })} />
              {later && <p className="text-xs text-amber-800">{COMES}</p>}
              {askAnswers(!!t.answers, (on) => put({ teams: { ...t, answers: on || undefined } }))}
            </>
          )}
        </>
      ))}
      {box('Email', !!e, (on) => put({ email: on ? emailWith(only(SMTP)) : undefined }), e && (
        <>
          {connection('Email connection', SMTP, e.connection, (key) => put({ email: emailWith(key, e) }))}
          {e.login && later && <p className="text-xs text-amber-800">{COMES}</p>}
          <label className={LABEL}>To<input value={e.to ?? ''} placeholder="team@example.com" onChange={(ev) => put({ email: { ...e, to: ev.target.value } })} className={INPUT_CLASS} /><span className={HELP}>Separate several addresses with commas.</span></label>
          <label className={LABEL}>From<input value={e.sender ?? ''} placeholder="me@example.com" onChange={(ev) => put({ email: { ...e, sender: ev.target.value } })} className={INPUT_CLASS} /><span className={HELP}>Usually the address of that account.</span></label>
        </>
      ))}
    </div>
  );
}

/** A Teams channel by the link Teams copies for it. Both IDs it needs are in there. */
function TeamsChannel({ value, onChange }: { value: TeamsOut; onChange: (next: { team?: string; channel?: string }) => void }) {
  const [text, setText] = useState(() => teamsLink(value));
  return (
    <label className={LABEL}>Link to the channel
      <input value={text} placeholder="https://teams.microsoft.com/l/channel/…" onChange={(e) => { setText(e.target.value); onChange(teamsChannelFrom(e.target.value) ?? { team: undefined, channel: undefined }); }} className={INPUT_CLASS} />
      <span className={text && !value.channel ? 'mt-0.5 block text-[11px] font-normal text-red-600' : HELP}>{text && !value.channel ? 'That isn’t a channel link. ' : ''}In Teams, open the channel’s “…” menu and choose “Get link to channel”.</span>
    </label>
  );
}

/** The same choice in the form. */
export function FlowOutput({ attributes, onChange, framed = false }: { attributes: Settings; onChange: (next: Settings) => void; framed?: boolean }) {
  if (!stepsOf(attributes).length || fromTeams(attributes)) return null;
  return (
    <section aria-label="Send it to" className={framed ? 'rounded-lg border border-gray-200 p-3' : ''}>
      <h4 className="text-xs font-semibold text-gray-700">Send it to</h4>
      <p className="mb-1.5 mt-0.5 text-xs text-gray-500">The answer is always saved in the project too.</p>
      <SendTo attributes={attributes} onChange={onChange} />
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
  if (fromTeams(next)) return withoutOutputs(next);
  return fromSlack(a) && a.slack_reply && !a.slack_reply.channel ? withoutReply(next) : { slack_reply: false, ...next };
}

/** Saves an agent that uses Slack, asking first when the project's library has to be updated. Null when that was declined. */
export function useSaveSlackAgent() {
  const project = useProjectStore((s) => s.currentProject);
  const loadProject = useProjectStore((s) => s.loadProject);
  const update = useUpgradeLibrary(project?.id);
  return async (id: string, view: Settings, before?: Settings, onProgress?: (text: string) => void): Promise<SavedStep | null> => {
    if (!project) return null;
    const old = await libraryProblem(project.id, slackLibrary(view));
    if (old) {
      if (!old.canUpdate) throw new Error(old.message);
      if (!(await confirmDialog(`${old.message}\n\nUpdate it now? Your other steps keep working.`, { title: 'Library update needed' }))) return null;
      await update.mutateAsync();
    }
    const saved = await saveAgentWithSlack(project.id, project.components, id, view, before);
    const changes = replyChanges(project.components, view, before);
    if (changes.length) {
      onProgress?.('Setting up who answers replies…');
      try {
        await saveReplies(async () => { await loadProject(project.id); return useProjectStore.getState().currentProject!; }, changes, { ...view, asset_name_prefix: view.asset_name_prefix ?? id }, firstModel(project.components));
      } catch (e) { notify.problem(e, { title: "The agent was saved, but whether it answers replies wasn't" }); }
    }
    return saved;
  };
}
