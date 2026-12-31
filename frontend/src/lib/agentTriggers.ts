/**
 * What can start an agent, besides a run by hand. In the project each is a sensor from the library that runs the agent and puts what
 * happened on the run, where the agent reads it as `{input}`. On screen it is `source: { kind: 'event', event, settings }`.
 * Microsoft Teams works like Slack instead: a first step reads the conversation, and the answer goes back into it.
 */
import type { Step } from './agentFlow';
import { connectionsIn, fits } from './connectionChoices';

type Settings = Record<string, any>;
export interface EventIn { kind: 'event'; event: string; settings: Settings }

export interface EventField {
  name: string; label: string; help?: string; placeholder?: string; required?: boolean;
  /** Several, typed with commas in between. */
  list?: boolean;
  /** What it can be picked from, once there is a connection. */
  lookup?: { what: string; noun: string };
}
export interface EventKind {
  label: string;
  /** On the box where it goes in. */
  box: string;
  /** What the agent gets to read. */
  gives: string;
  component: string;
  /** The first library whose sensor can start an agent. */
  since: string;
  connection?: { wanted: string[]; service?: string; label: string };
  fields: EventField[];
  /** Always set this way. */
  fixed?: Settings;
  /** More of its settings that are on screen, in a way of their own. */
  also?: string[];
  /** What a new one starts with. */
  start?: Settings;
}

/** The first library where these sensors pass on what happened. */
const NEXT = '0.10.296';
const EACH = { per_event_runs: true, event_payload_target: ['tag'], default_status: 'running' };
const queue = (name: string, wanted: string, component: string, fields: EventField[]): EventKind => ({
  label: name, box: `A ${name} message`, gives: 'the message', component, since: NEXT, connection: { wanted: [wanted], label: `${name} connection` }, fields, fixed: { default_status: 'running' },
});

export const EVENTS: Record<string, EventKind> = {
  teams: {
    label: 'A Teams message', box: 'A Teams message', gives: 'the conversation', component: 'teams_agent_request_sensor', since: '0.10.294', connection: { wanted: ['MSTeamsResource'], label: 'Microsoft Teams connection' },
    fields: [
      { name: 'teams_team_id', label: 'Team ID', required: true, help: 'In Teams, choose “Get link to team”. It is the part after groupId=.' },
      { name: 'teams_channel_id', label: 'Channel ID', required: true, placeholder: '19:…@thread.tacv2', help: 'Choose “Get link to channel”. It is the part that starts with 19:.' },
    ],
    fixed: { default_status: 'RUNNING' }, also: ['follow_up_own_messages'],
  },
  email: {
    label: 'An email', box: 'An email', gives: 'who it is from, the subject and the text', component: 'email_inbox_sensor', since: NEXT, connection: { wanted: ['ServiceLoginResource'], service: 'Email inbox (IMAP)', label: 'Email inbox' },
    fields: [
      { name: 'subject_pattern', label: 'Only when the subject has', placeholder: 'invoice' }, { name: 'from_pattern', label: 'Only when it is from', placeholder: '@example.com' },
      { name: 'mailbox', label: 'Folder', placeholder: 'INBOX' },
    ],
    fixed: { default_status: 'running' },
  },
  failed_run: {
    label: 'A run that failed', box: 'A run that failed', gives: 'which run it was, which steps failed and the error', component: 'failed_run_agent_sensor', since: NEXT,
    fields: [{ name: 'job_names', label: 'Only these jobs', list: true, help: 'Leave it empty for every run. The same failure starts it once an hour at most.' }], fixed: { default_status: 'RUNNING' },
  },
  github: {
    label: 'A pull request', box: 'A GitHub pull request', gives: 'its title, text, author and link', component: 'github_pull_request_agent_sensor', since: NEXT, connection: { wanted: ['GithubResource'], label: 'GitHub connection' },
    fields: [{ name: 'repo', label: 'Repository', required: true, placeholder: 'owner/name', lookup: { what: 'github_repositories', noun: 'repository' } }],
    // By itself the sensor only looks at branches that start with agent/.
    fixed: { default_status: 'RUNNING', branch_prefix: '' },
  },
  jira: {
    label: 'A Jira issue', box: 'A Jira issue', gives: 'the whole issue', component: 'jira_issue_sensor', since: '0.10.291', connection: { wanted: ['JiraResource'], label: 'Jira connection' },
    fields: [{ name: 'jql', label: 'Which issues?', required: true, help: 'A Jira search (JQL).', placeholder: 'project = OPS AND status = "To Do"' }], fixed: { ...EACH, retrigger_on_update: false },
  },
  zendesk: {
    label: 'A Zendesk ticket', box: 'A Zendesk ticket', gives: 'the whole ticket', component: 'zendesk_ticket_sensor', since: '0.10.291', connection: { wanted: ['ZendeskResource'], label: 'Zendesk connection' },
    fields: [{ name: 'statuses', label: 'Only with this status', list: true, placeholder: 'new, open' }], fixed: EACH, start: { statuses: ['new'] },
  },
  kafka: queue('Kafka', 'KafkaResource', 'kafka_monitor', [{ name: 'topic', label: 'Topic', required: true }]),
  sqs: queue('Amazon SQS', 'SQSResource', 'sqs_monitor', [{ name: 'queue_url', label: 'Queue address', required: true, placeholder: 'https://sqs.…' }]),
  pubsub: queue('Google Pub/Sub', 'PubsubResource', 'pubsub_monitor', [{ name: 'project', label: 'Google Cloud project', required: true }, { name: 'subscription', label: 'Subscription', required: true }]),
  rabbitmq: queue('RabbitMQ', 'RabbitMQResource', 'rabbitmq_monitor', [{ name: 'queue_name', label: 'Queue', required: true }]),
  servicebus: queue('Azure Service Bus', 'ServiceBusResource', 'servicebus_monitor', [{ name: 'queue_name', label: 'Queue', required: true }]),
};
EVENTS.sqs.box = 'An Amazon SQS message';
EVENTS.servicebus.box = 'An Azure Service Bus message';

/** Where a sensor puts what happened, and a run by hand what was typed. */
export const RUN_INPUT = '{input}';
export const INPUT_TAG = 'agentic/input';

export const eventOf = (a: Settings): EventKind | undefined => (a.source?.kind === 'event' ? EVENTS[a.source.event] : undefined);
export const fromTeams = (a: Settings) => a.source?.kind === 'event' && a.source.event === 'teams';
/** Something typed in when it's run, instead of anything written in its settings. */
export const isAsked = (a: Settings) => a.source?.kind === 'asked' || (a.source?.kind === 'literal' && String(a.source.text ?? '').trim() === RUN_INPUT);
export const startsItself = (a: Settings) => a.source?.kind === 'event' || a.source?.kind === 'slack';

export function eventProblem(a: Settings): string | null {
  const kind = eventOf(a);
  if (!kind) return null;
  const settings: Settings = a.source.settings ?? {};
  if (kind.connection && !settings.resource_key) return `Pick the ${kind.connection.label} it listens with.`;
  const empty = kind.fields.find((f) => f.required && !String(settings[f.name] ?? '').trim());
  return empty ? `Fill in "${empty.label.replace(/\?$/, '')}" for what starts it.` : null;
}

/** The setting that names what the sensor runs. */
export const runsIn = (component: string) => (component === 'teams_agent_request_sensor' ? 'asset_selection' : 'asset_keys');

const namesOf = (kind: EventKind) => ['resource_key', ...kind.fields.map((f) => f.name), ...(kind.also ?? [])];

/** What to save for the sensor. `was`: its settings now. */
export function sensorFor(source: EventIn, name: string, runs: string[], was?: Settings): Settings {
  const kind = EVENTS[source.event];
  const own = Object.fromEntries(namesOf(kind).map((n) => [n, Array.isArray(source.settings[n]) && !source.settings[n].length ? undefined : source.settings[n]]));
  return {
    ...(was ? {} : kind.fixed), ...was, name, sensor_name: was?.sensor_name ?? name, ...own, ...(source.event === 'kafka' ? { group_id: was?.group_id ?? name } : {}), [runsIn(kind.component)]: runs,
  };
}
/** The other way around: what is on screen for a saved sensor. */
export function eventFrom(component: string, saved: Settings): EventIn | null {
  const found = Object.entries(EVENTS).find(([, k]) => k.component === component);
  if (!found) return null;
  const names = namesOf(found[1]);
  return { kind: 'event', event: found[0], settings: Object.fromEntries(names.filter((n) => saved[n] !== undefined && saved[n] !== null).map((n) => [n, saved[n]])) };
}

/** The step whose result is posted back in Teams: the last one, unless another was picked. */
export const teamsAnswer = (a: Settings, steps: Step[]): string => (steps.some((s) => s.id === a.source?.answer) ? a.source.answer : steps[steps.length - 1]?.id ?? '');

/** The project's only connection for it, so nobody has to pick it. */
export const onlyConnection = (components: unknown, event: string) => {
  const { connection } = EVENTS[event];
  const all = connection ? connectionsIn((components ?? []) as any[], connection.wanted).filter((c) => fits(c, connection.wanted, connection.service)) : [];
  return all.length === 1 ? { resource_key: all[0].key } : {};
};
