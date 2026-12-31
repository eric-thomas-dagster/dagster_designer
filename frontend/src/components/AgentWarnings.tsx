import { useState, type ReactNode } from 'react';
import { useMutation } from '@tanstack/react-query';
import { BellRing, Loader2 } from 'lucide-react';
import { libraryProblem } from '@/lib/agentLookups';
import { rulesOf } from '@/lib/agentRules';
import { addressOf, cantWarn, describeWarnings, needsChannel, NOTHING_SET, planWarnings, saveWarnings, SLACK, SMTP, TEAMS, testsOf, testsRun, warningsOf, warningsProblem, libraryFor, type Warnings } from '@/lib/agentWarnings';
import { connectionsIn, fits } from '@/lib/connectionChoices';
import { friendlyError } from '@/lib/friendlyError';
import { useUpgradeLibrary } from '@/lib/libraryVersion';
import { buildCron, WEEKDAYS, whenOf } from '@/lib/quickSchedule';
import { restartForKeys } from '@/lib/restartForKeys';
import type { ComponentInstance } from '@/types';
import { ConnectionField } from './ConnectionField';
import { LookupPicker } from './LookupPicker';
import { confirmDialog, notify } from './Notifications';

const BUTTON = 'whitespace-nowrap rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs text-gray-700 hover:bg-gray-50 disabled:opacity-50';
const LINK = 'whitespace-nowrap text-xs font-medium text-primary hover:underline disabled:opacity-50';
const INPUT = 'mt-1 w-full rounded-md border border-gray-300 bg-white px-2 py-1.5 text-sm font-normal focus:outline-none focus:ring-2 focus:ring-blue-500';
const LABEL = 'block text-xs font-medium text-gray-700';
const SMALL = 'text-xs text-gray-500';

function Section({ children, button }: { children: ReactNode; button?: ReactNode }) {
  return (
    <section aria-label="Tell me when something is wrong" className="flex gap-3 rounded-lg border border-gray-200 bg-white p-4">
      <BellRing className="mt-0.5 h-4 w-4 flex-shrink-0 text-amber-600" aria-hidden />
      <div className="min-w-0 flex-1 text-sm">
        <div className="flex items-center justify-between gap-3"><h3 className="font-semibold text-gray-900">Tell me when something is wrong</h3>{button}</div>
        {children}
      </div>
    </section>
  );
}

/** Who hears about it when a run fails, its tests stop passing, it gets expensive or its answers get worse. `onChanged` reads the project again. */
export function AgentWarnings({ projectId, components, agent, name, onChanged }: { projectId: string; components: ComponentInstance[]; agent: ComponentInstance; name: string; onChanged: () => Promise<unknown> }) {
  const now = warningsOf(components, agent);
  const tests = testsOf(components, agent);
  const { spend, carryOn } = rulesOf(agent.attributes ?? {});
  const update = useUpgradeLibrary(projectId);
  const [draft, setDraft] = useState<Warnings | null>(null);
  const put = (more: Partial<Warnings>) => setDraft((d) => d && { ...d, ...more });

  const save = useMutation({ mutationFn: async (w: Warnings | null) => {
    if (!w) { await saveWarnings(projectId, components, agent, null); await onChanged(); return; }
    const old = await libraryProblem(projectId, libraryFor(w));
    if (old) {
      if (!old.canUpdate) throw new Error(old.message);
      if (!(await confirmDialog(`${old.message}\n\nUpdate it now? Your other steps keep working.`, { title: 'Library update needed' }))) return;
      await update.mutateAsync();
    }
    await saveWarnings(projectId, components, agent, planWarnings(components, agent, name, w, Intl.DateTimeFormat().resolvedOptions().timeZone));
    setDraft(null);
    await onChanged();
    const places = (x: Warnings | null) => JSON.stringify([x?.slack, x?.teams, x?.email]);
    if (places(w) !== places(now) && !(await restartForKeys(projectId))) notify.warning('Saved. Messages may only go out after you open Dagster Designer again. It can’t restart Dagster now, because something is running.');
  } });
  const turnOff = async () => {
    if (now?.cron && !(await confirmDialog('Its tests won’t run by themselves any more either. The tests stay.', { title: 'Turn off these messages?', confirmLabel: 'Turn off' }))) return;
    save.mutate(null);
  };
  const failed = save.error && <p role="alert" className="mt-2 text-red-700">{friendlyError((save.error as any)?.response?.data?.detail ?? (save.error as Error).message).summary}</p>;

  if (!draft) return (
    <Section button={now ? undefined : <button type="button" onClick={() => setDraft(NOTHING_SET)} className={BUTTON}>Set it up</button>}>
      {now ? (
        <p className="mt-1 text-gray-800">{describeWarnings(now)}{' '}
          <span className="whitespace-nowrap"><button type="button" disabled={save.isPending} onClick={() => { save.reset(); setDraft(now); }} className={LINK}>Change</button>{' · '}<button type="button" disabled={save.isPending} onClick={() => void turnOff()} className={LINK}>{save.isPending && save.variables === null ? 'Turning off…' : 'Turn off'}</button></span>
        </p>
      ) : <p className="text-gray-500">Nobody gets a message when this agent goes wrong.</p>}
      {failed}
    </Section>
  );

  const only = (wanted: string[]) => { const all = connectionsIn(components as any[], wanted).filter((c) => fits(c, wanted)); return all.length === 1 ? all[0].key : ''; };
  const problem = warningsProblem(components, draft);
  const when = whenOf(draft.cron || '0 7 * * 1');
  const { slack, teams, email } = draft;
  const box = (label: string, on: boolean, change: (on: boolean) => void, inside: ReactNode, off = false) => (
    <div>
      <label className={`flex items-center gap-2 ${off ? 'text-gray-400' : 'text-gray-800'}`}><input type="checkbox" checked={on} disabled={off} onChange={(e) => change(e.target.checked)} /> {label}</label>
      {inside && <div className="mb-1 ml-1.5 mt-1.5 space-y-2.5 border-l-2 border-gray-200 pl-3">{inside}</div>}
    </div>
  );
  /** One that was set another way stays, until another connection is picked. */
  const connection = (wanted: string[], at: { connection: string; kept?: boolean }, change: (key: string) => void) => (
    <div>{at.kept && <p className={SMALL}>It goes where it was set up to go. Pick a connection to change that.</p>}<ConnectionField value={at.connection} wanted={wanted} onChange={change} /></div>
  );
  return (
    <Section>
      <fieldset disabled={save.isPending} className="mt-2 max-w-xl space-y-4">
        <div className="space-y-1.5">
          <h4 className={LABEL}>When</h4>
          {box('A run fails', draft.runs, (runs) => put({ runs }), draft.runs && (
            <p className={SMALL}>{spend === undefined ? 'You can also stop a run that costs too much, with “Set limits” above. That counts as failed.'
              : carryOn ? 'A run that reaches its limit carries on, so you won’t hear about that. “Set limits” above can make it stop.' : 'Also when it stops at the limits you set above.'}</p>
          ))}
          {box('Its tests stop passing', draft.tests, (on) => put({ tests: on }), !tests ? <p className={SMALL}>It has no tests yet. Add some under Tests first.</p> : draft.tests && (
            <>
              <label className={LABEL}>Run its tests
                <select value={!draft.cron ? '' : when.cadence === 'daily' || when.cadence === 'weekly' ? when.cadence : 'other'} onChange={(e) => put({ cron: e.target.value ? buildCron({ ...when, cadence: e.target.value as 'daily' | 'weekly' }) : '' })} className={INPUT}>
                  <option value="">Only when somebody runs them</option>
                  <option value="daily">Every day</option>
                  <option value="weekly">Every week</option>
                  {draft.cron && when.cadence !== 'daily' && when.cadence !== 'weekly' && <option value="other" disabled>{testsRun(draft.cron)}</option>}
                </select>
              </label>
              {draft.cron && (when.cadence === 'daily' || when.cadence === 'weekly') && (
                <div className="flex gap-3">
                  {when.cadence === 'weekly' && <label className={LABEL}>On<select value={when.weekday} onChange={(e) => put({ cron: buildCron({ ...when, weekday: Number(e.target.value) }) })} className={INPUT}>{WEEKDAYS.map((d, i) => <option key={d} value={i}>{d}</option>)}</select></label>}
                  <label className={LABEL}>At<input type="time" value={when.time} onChange={(e) => e.target.value && put({ cron: buildCron({ ...when, time: e.target.value }) })} className={INPUT} /></label>
                </div>
              )}
              <p className={SMALL}>{draft.cron ? 'Every time costs money: each test asks the AI, and once more to check the answer.' : 'You only hear about it after somebody runs them. Running them by themselves costs money each time.'}</p>
            </>
          ), !tests && !draft.tests)}
          {box('It costs much more than usual', draft.cost, (cost) => put({ cost }), draft.cost && <p className={SMALL}>When its last 3 runs cost more than twice as much as before. It takes 8 runs before it can tell.</p>)}
          {box('Its answers get worse', draft.ratings, (ratings) => put({ ratings }), draft.ratings && <p className={SMALL}>When fewer than 7 of the last 10 ratings people gave it are good. It takes 5 ratings before it can tell, and is looked at each time the agent runs.</p>)}
          {(draft.backup || agent.attributes?.fallback_models?.length > 0) && box('Its backup AI had to answer', !!draft.backup, (backup) => put({ backup }), draft.backup && <p className={SMALL}>The work was done, but the usual AI is out of credits, its key was refused, or it couldn’t be reached.</p>)}
          {(draft.cost || draft.ratings || draft.backup) && <p className={SMALL}>These are checks on the agent, so you also see them in Dagster.</p>}
        </div>
        <div className="space-y-1.5">
          <h4 className={LABEL}>Where</h4>
          {box('Slack', !!slack, (on) => put({ slack: on ? { connection: only(SLACK), channel: '' } : undefined }), slack && (
            <>
              {connection(SLACK, slack, (key) => put({ slack: { connection: key, channel: '' } }))}
              {slack.connection && needsChannel(components, slack.connection) && (
                <div><span className={LABEL}>Channel</span><LookupPicker projectId={projectId} lookup={{ what: 'slack_channels', noun: 'channel', connection: slack.connection, keep: 'name', many: false }} label="Channel" value={slack.channel ? [slack.channel] : []} onChange={([channel = '']) => put({ slack: { ...slack, channel } })} /></div>
              )}
            </>
          ))}
          {box('Microsoft Teams', !!teams, (on) => put({ teams: on ? { connection: only(TEAMS) } : undefined }), teams && (
            <>
              {connection(TEAMS, teams, (key) => put({ teams: { connection: key } }))}
              {teams.connection && <p className={SMALL}>{cantWarn(components, teams.connection) ? 'This connection signs in, and these messages need one with a link to a channel. Set up a new one with that link.' : 'It posts in the channel this connection is for.'}</p>}
            </>
          ))}
          {box('Email', !!email, (on) => { const key = only(SMTP); put({ email: on ? { connection: key, to: '', from: addressOf(components, key) } : undefined }); }, email && (
            <>
              {connection(SMTP, email, (key) => put({ email: { connection: key, to: email.to, from: addressOf(components, key) || email.from } }))}
              <label className={LABEL}>To<input value={email.to} placeholder="team@example.com" onChange={(e) => put({ email: { ...email, to: e.target.value } })} className={INPUT} /></label>
              <label className={LABEL}>From<input value={email.from} placeholder="me@example.com" onChange={(e) => put({ email: { ...email, from: e.target.value } })} className={INPUT} /></label>
              <p className={SMALL}>If you change this email connection later, save this again too.</p>
            </>
          ))}
        </div>
        <p className={SMALL}>You get one message when it starts going wrong and one when it works again, not one for every run. They only go out while Dagster is running. One that can’t be delivered isn’t sent again.</p>
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" disabled={!!problem || save.isPending} onClick={() => save.mutate(draft)} className="inline-flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-white hover:opacity-90 disabled:opacity-50">{save.isPending && <Loader2 className="h-3.5 w-3.5 animate-spin" />}{save.isPending ? 'Saving…' : 'Save'}</button>
          <button type="button" onClick={() => { setDraft(null); save.reset(); }} className="text-sm text-gray-600 hover:underline">Cancel</button>
          {problem && <span className={SMALL}>{problem}</span>}
        </div>
      </fieldset>
      {failed}
    </Section>
  );
}

/** For an agent on Dagster+, which has messages of its own. */
export const DeployedWarnings = () => (
  <Section button={<button type="button" onClick={() => window.dispatchEvent(new CustomEvent('designer:open-tab', { detail: 'alerts' }))} className={BUTTON}>Open Alerts</button>}>
    <p className="text-gray-500">Dagster+ can send a message when a run or a test fails. You choose what and where on the Alerts page.</p>
  </Section>
);
