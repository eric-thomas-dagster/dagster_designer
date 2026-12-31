/**
 * Who hears about it when an agent goes wrong. In the project that is one `failure_alert_sensor`, which watches the agent and its checks, one
 * `cron_schedule` when its tests run by themselves, and one `agent_health_checks` with the checks on what it costs and how it is rated.
 * What is on screen is read back from those, so they can be changed anywhere.
 */
import { envVarsApi, projectsApi } from '../services/api';
import { addStep, type SavedStep } from './addStep';
import { stepsOf } from './agentFlow';
import { usageOn } from './agentLookups';
import { BACKUP_SINCE } from './backupModel';
import { isChannelId } from './agentSlack';
import { extractComponentId } from './componentId';
import { emailList } from './localAlert';
import { describeWhen, whenOf } from './quickSchedule';

type Settings = Record<string, any>;
interface Component { id: string; component_type: string; attributes?: Settings }

/** The first library known to have a failure_alert_sensor that uses the project's own Slack and Teams connections. */
export const WARNINGS_LIBRARY = '0.10.314';
/** The first one with checks on what an agent costs and how it is rated. */
export const HEALTH_LIBRARY = '0.10.336';
/** The first one that says when a backup AI answered. */
export const libraryFor = (w: Warnings) => (w.backup ? BACKUP_SINCE : w.cost || w.ratings ? HEALTH_LIBRARY : WARNINGS_LIBRARY);
const [COST, RATINGS, BACKUP] = ['usual_cost', 'good_ratings', 'backup_not_needed'];
export const [SLACK, TEAMS, SMTP] = [['SlackResource'], ['MSTeamsResource'], ['SMTPResource']];

/** `kept`: it goes out through something that was set another way, such as a link of its own, and stays as it is. */
interface Place { connection: string; kept?: boolean }
export interface Warnings {
  runs: boolean;
  tests: boolean;
  /** Its last runs cost clearly more than usual. */
  cost: boolean;
  /** Too few of its last ratings are good. */
  ratings: boolean;
  /** Its backup AI had to answer. */
  backup?: boolean;
  /** When its tests run by themselves. Empty: only when somebody runs them. */
  cron: string;
  slack?: Place & { channel: string };
  teams?: Place;
  email?: Place & { to: string; from: string };
}
export const NOTHING_SET: Warnings = { runs: true, tests: false, cost: false, ratings: false, cron: '' };

const of = (components: Component[], type: string) => components.filter((c) => extractComponentId(c.component_type) === type);
const connectionOf = (components: Component[], key?: string): Settings | undefined => (key ? components.find((c) => c.attributes?.resource_key === key)?.attributes : undefined);
const makes = (a: Settings) => stepsOf(a).map((s) => `${a.asset_name_prefix}_${s.id}`);
const list = (names: string[], last = 'and') => names.join(', ').replace(/, ([^,]*)$/, ` ${last} $1`);

const savedOf = (a: Settings) => stepsOf(a).filter((s) => !a.outputs?.assets || a.outputs.assets.includes(s.id));

/**
 * The one result that stands for a whole run. A run that fails counts as a failure of all of them, and each would send a message of its own.
 * One that is only made on some of its ways through wouldn't show that it works again.
 */
export function watchedOf(a: Settings): string {
  const saved = savedOf(a);
  const one = saved.filter((s) => !s.when).pop() ?? saved.pop();
  return one ? `${a.asset_name_prefix}_${one.id}` : '';
}

/** The step with its tests, and the check it makes. */
export function testsOf(components: Component[], agent: Component): { asset: string; check: string } | null {
  const step = of(components, 'agent_eval').find((c) => { const at = String(c.attributes?.agent ?? '').replace(/^\/+|\/+$/g, ''); return at === agent.id || at.endsWith(`/${agent.id}`); });
  const asset = String(step?.attributes?.asset_name ?? '');
  return asset ? { asset, check: `${asset}:${asset.split('/').pop()}_check` } : null;
}

/** What is there for this agent alone. A sensor that also watches something else is somebody's own. */
export function warningPieces(components: Component[], agent: Component): { sensor?: Component; schedule?: Component; health?: Component } {
  const tests = testsOf(components, agent);
  const made = makes(agent.attributes ?? {});
  const own = new Set([...made, ...made.flatMap((m) => [`${m}:${COST}`, `${m}:${RATINGS}`, `${m}:${BACKUP}`]), ...(tests ? [tests.check] : [])]);
  const only = (names: unknown[]) => names.length > 0 && names.every((n) => own.has(String(n)));
  const [sensors, schedules] = [of(components, 'failure_alert_sensor'), of(components, 'cron_schedule')];
  return {
    sensor: sensors.find((c) => only([...(c.attributes?.assets ?? []), ...(c.attributes?.checks ?? [])])),
    health: of(components, 'agent_health_checks').find((c) => made.includes(String(c.attributes?.asset_key))),
    schedule: tests ? schedules.find((c) => c.attributes?.asset_keys?.length === 1 && c.attributes.asset_keys[0] === tests.asset) : undefined,
  };
}

/** What a mail connection says, the way the sensor wants it. It can't use the connection itself. */
const mailOf = (c: Settings) => ({
  provider: 'smtp', smtp_host: c.host, smtp_port: Number(c.port ?? 587), smtp_security: Number(c.port) === 465 ? 'ssl' : c.use_tls === false ? 'none' : 'starttls',
  ...(c.password_env_var ? { smtp_password_env_var: c.password_env_var } : {}),
});
const variable = (text: unknown) => String(text ?? '').match(/^\{\{\s*env\.(\w+)\s*\}\}$/)?.[1];
export const addressOf = (components: Component[], connection: string) => { const user = String(connectionOf(components, connection)?.username ?? ''); return user.includes('@') ? user : ''; };

export function warningsOf(components: Component[], agent: Component): Warnings | null {
  const { sensor, schedule, health } = warningPieces(components, agent);
  const tests = testsOf(components, agent);
  const s = sensor?.attributes;
  if (!s || s.dry_run || s.default_status === 'stopped') return null;
  const mail = s.email && of(components, 'smtp_resource').find((c) => { const m = mailOf(c.attributes ?? {}); return m.smtp_host === s.email.smtp_host && m.smtp_password_env_var === s.email.smtp_password_env_var; })?.attributes?.resource_key;
  const slackOwn = !!(s.slack?.webhook_url_env_var || s.slack?.bot_token_env_var);
  const hears = (check: string, on: unknown) => on !== false && !!health && (s.checks ?? []).includes(`${health.attributes?.asset_key}:${check}`);
  return {
    runs: !!s.assets?.length, tests: !!tests && (s.checks ?? []).includes(tests.check), cost: hears(COST, health?.attributes?.check_cost), ratings: hears(RATINGS, health?.attributes?.check_ratings), ...(hears(BACKUP, health?.attributes?.check_backup ?? false) && { backup: true }), cron: schedule && String(schedule.attributes?.default_status).toUpperCase() === 'RUNNING' ? String(schedule.attributes?.cron_expression ?? '') : '',
    ...(s.slack || s.slack_resource_key ? { slack: { connection: slackOwn ? '' : s.slack_resource_key ?? '', channel: s.slack?.channel ?? '', ...(slackOwn && { kept: true }) } } : {}),
    ...(s.teams || s.teams_resource_key ? { teams: s.teams?.webhook_url_env_var ? { connection: '', kept: true } : { connection: s.teams_resource_key ?? '' } } : {}),
    ...(s.email ? { email: { connection: mail ?? '', to: (s.email.to ?? []).join(', '), from: s.email.from_addr ?? '', ...(!mail && { kept: true }) } } : {}),
  };
}

/** Its messages go to a channel that has to be picked, unless the connection is a link that belongs to one. */
export const needsChannel = (components: Component[], connection: string) => !connectionOf(components, connection)?.webhook_url_env_var || !!connectionOf(components, connection)?.token_env_var;
/** A connection that signs in to Teams has no link to a channel, and the sensor can only post through one. */
export const cantWarn = (components: Component[], connection: string) => { const c = connectionOf(components, connection); return !!c && !c.webhook_url_env_var; };

const ADDRESS = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;
export function warningsProblem(components: Component[], w: Warnings): string | null {
  if (!w.runs && !w.tests && !w.cost && !w.ratings && !w.backup) return 'Pick what to be told about.';
  if (!w.slack && !w.teams && !w.email) return 'Pick where to send it.';
  if (w.slack && !w.slack.kept) {
    if (!w.slack.connection) return 'Pick a Slack connection.';
    if (needsChannel(components, w.slack.connection) && !w.slack.channel.trim()) return 'Pick a Slack channel.';
  }
  if (w.teams && !w.teams.kept) {
    if (!w.teams.connection) return 'Pick a Microsoft Teams connection.';
    if (cantWarn(components, w.teams.connection)) return 'Pick a Microsoft Teams connection that has a link to a channel.';
  }
  if (w.email) {
    if (!w.email.connection && !w.email.kept) return 'Pick an email connection.';
    const to = emailList(w.email.to);
    if (!to.length || !to.every((t) => ADDRESS.test(t))) return 'Enter the email address to send to.';
    if (!ADDRESS.test(w.email.from.trim())) return 'Enter the email address to send from.';
  }
  return null;
}

/** "Tells you in Slack (#support) when a run fails or its tests stop passing. Its tests run every day at 7:00 AM." */
export function describeWarnings(w: Warnings): string {
  const channel = w.slack?.channel && !isChannelId(w.slack.channel) ? ` (#${w.slack.channel.replace(/^#/, '')})` : '';
  const where = [w.slack && `in Slack${channel}`, w.teams && 'in Microsoft Teams', w.email && `by email to ${list(emailList(w.email.to))}`].filter(Boolean) as string[];
  const what = list([w.runs && 'a run fails', w.tests && 'its tests stop passing', w.cost && 'it costs much more than usual', w.ratings && 'its answers get worse', w.backup && 'its backup AI has to answer'].filter(Boolean) as string[], 'or');
  return `Tells you ${list(where)} when ${what}.${w.tests && w.cron ? ` ${testsRun(w.cron)}.` : ''}`;
}
/** "Its tests run every day at 7:00 AM". */
export const testsRun = (cron: string) => describeWhen(whenOf(cron)).replace(/^Runs/, 'Its tests run');

export interface WarningPlan { sensor: Settings; schedule: Settings | null; health: Settings | null; /** The project's receipt store has to say on the agent how it is rated. */ usage: boolean; /** For the project's .env. */ keys: Record<string, string> }

/** The components it takes. What somebody else set on them stays. */
export function planWarnings(components: Component[], agent: Component, label: string, w: Warnings, timezone: string): WarningPlan {
  const had = warningPieces(components, agent);
  const tests = testsOf(components, agent);
  const taken = new Set(components.map((c) => c.id));
  const free = (what: string) => { const wanted = `${agent.id}_${what}`.replace(/\W/g, '_'); let name = wanted; for (let i = 2; taken.has(name); i++) name = `${wanted}_${i}`; return name; };
  const was = had.sensor?.attributes ?? {};
  const name = had.sensor?.id ?? free('warnings');
  const keys: Record<string, string> = {};
  const { assets: _a, checks: _c, slack, slack_resource_key: _s, teams, teams_resource_key: _t, email, dry_run: _d, ...own } = was;

  const sensor: Settings = { notify_on_recovery: true, include_check_details: true, sensor_name: name, label, ...own, name, default_status: 'running' };
  if (w.runs) sensor.assets = [watchedOf(agent.attributes ?? {})];
  const settings = agent.attributes ?? {}, set = had.health?.attributes, at_ = had.health?.id ?? free('health');
  // Checks somebody added in another way stay.
  const theirs = !!had.health && !madeHere(agent, had.health.id);
  const health = w.cost || w.ratings || w.backup || theirs ? {
    ...set, name: at_, asset_key: set?.asset_key ?? watchedOf(settings), result_keys: savedOf(settings).map((s) => `${settings.asset_name_prefix}_${s.id}`),
    check_cost: w.cost || (theirs && set?.check_cost !== false), check_ratings: w.ratings || (theirs && set?.check_ratings !== false),
    ...((w.backup || set?.check_backup) && { check_backup: !!w.backup || theirs }),
  } : null;
  const checks = [w.tests && tests?.check, w.cost && `${health!.asset_key}:${COST}`, w.ratings && `${health!.asset_key}:${RATINGS}`, w.backup && `${health!.asset_key}:${BACKUP}`].filter(Boolean);
  if (checks.length) sensor.checks = checks;
  if (w.slack?.kept) Object.assign(sensor, { slack });
  else if (w.slack) {
    const channel = needsChannel(components, w.slack.connection) ? { channel: w.slack.channel.trim() } : {};
    const { channel: _was, ...rest } = slack && !slack.webhook_url_env_var && !slack.bot_token_env_var ? slack : {};
    sensor.slack_resource_key = w.slack.connection;
    if (Object.keys({ ...rest, ...channel }).length) sensor.slack = { ...rest, ...channel };
  }
  if (w.teams?.kept) sensor.teams = teams;
  else if (w.teams) sensor.teams_resource_key = w.teams.connection;
  if (w.email) {
    const from = { to: emailList(w.email.to), from_addr: w.email.from.trim() };
    const c = connectionOf(components, w.email.connection);
    if (w.email.kept || !c) sensor.email = { ...email, ...from };
    else {
      sensor.email = { ...from, ...mailOf(c) };
      if (c.username) {
        const user = variable(c.username) ?? `${name.toUpperCase()}_USER`;
        sensor.email.smtp_username_env_var = user;
        if (!variable(c.username)) keys[user] = String(c.username);
      }
    }
  }

  const at = had.schedule?.id ?? free('tests_schedule');
  const schedule = w.tests && w.cron && tests ? {
    schedule_name: at, description: `Runs the tests of ${label}.`, execution_timezone: timezone, ...had.schedule?.attributes, name: at, asset_keys: [tests.asset], cron_expression: w.cron, default_status: 'RUNNING',
  } : null;
  return { sensor, schedule, health, usage: w.ratings, keys };
}

const madeHere = (agent: Component, id: string) => new RegExp(`^${agent.id.replace(/\W/g, '_')}_health(_\\d+)?$`).test(id);

/** Writes them, and then loads the project once to check them. Throws when that fails, after putting everything back. */
export async function saveWarnings(projectId: string, components: Component[], agent: Component, plan: WarningPlan | null): Promise<void> {
  const had = warningPieces(components, agent);
  const undo: (() => Promise<unknown>)[] = [];
  const put = (type: string, settings: Settings, isEditing: boolean, refresh = false) => addStep(projectId, type, settings, isEditing, { refresh });
  const drop = (id: string) => projectsApi.deleteComponentInstance(projectId, id, { refresh: false });
  const pieces = [{ type: 'agent_health_checks', now: plan?.health, was: had.health && (plan?.health || madeHere(agent, had.health.id)) ? had.health : undefined }, { type: 'cron_schedule', now: plan?.schedule, was: had.schedule }, { type: 'failure_alert_sensor', now: plan?.sensor, was: had.sensor }];
  try {
    if (plan && Object.keys(plan.keys).length) {
      const before = (await envVarsApi.get(projectId)).variables;
      if (Object.entries(plan.keys).some(([key, value]) => before.find((v) => v.key === key)?.value !== value)) {
        await envVarsApi.update(projectId, [...before.filter((v) => !(v.key in plan.keys)), ...Object.entries(plan.keys).map(([key, value]) => ({ key, value, is_sensitive: false }))]);
        undo.push(() => envVarsApi.update(projectId, before));
      }
    }
    for (const { type, now, was } of pieces) {
      if (now || !was) continue;
      await drop(was.id);
      undo.push(() => put(type, { ...was.attributes, name: was.id }, true));
    }
    if (plan?.usage) await usageOn(projectId, components);
    const kept = pieces.filter((p) => p.now);
    let saved: SavedStep | undefined;
    for (const [i, { type, now, was }] of kept.entries()) {
      undo.push(() => (was ? put(type, { ...was.attributes, name: was.id }, true) : drop(now!.name)));
      saved = await put(type, now!, !!was, i === kept.length - 1);
      if (saved.dependency_warning) throw new Error(saved.dependency_warning);
    }
    if (saved && !saved.assets_regenerated) throw new Error(saved.regenerate_error || "Dagster couldn't load it.");
    if (!saved) await projectsApi.regenerateAssets(projectId, false);
  } catch (e) {
    for (const back of undo.reverse()) await back().catch(() => undefined);
    throw e;
  }
}
