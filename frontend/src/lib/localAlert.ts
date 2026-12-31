/** The few questions behind "message me when a step fails", turned into settings for the failure_alert_sensor component. */
export type AlertChannel = 'slack' | 'teams' | 'email';

export interface AlertAnswers {
  /** Asset keys, "raw/orders". */
  steps: string[];
  /** Checks instead of steps, "shop/orders:enough_rows". */
  checks?: string[];
  channel: AlertChannel;
  webhook: string;
  to: string;
  from: string;
  server: string;
  password: string;
  /** The name of a link or password that is saved already, used instead of a typed one. */
  saved?: string;
  alsoRecovery: boolean;
}

const MAIL_SERVERS: Record<string, string> = {
  'gmail.com': 'smtp.gmail.com', 'googlemail.com': 'smtp.gmail.com',
  'outlook.com': 'smtp-mail.outlook.com', 'hotmail.com': 'smtp-mail.outlook.com', 'live.com': 'smtp-mail.outlook.com',
  'yahoo.com': 'smtp.mail.yahoo.com', 'icloud.com': 'smtp.mail.me.com', 'me.com': 'smtp.mail.me.com',
};

const EMAIL = /^[^\s@,;]+@[^\s@,;]+\.[^\s@,;]+$/;

/** The mail server of a well-known address, or '' when we'd be guessing. */
export const mailServerFor = (address: string): string => MAIL_SERVERS[address.trim().toLowerCase().split('@')[1] ?? ''] ?? '';

export const emailList = (text: string): string[] => text.split(/[\s,;]+/).filter(Boolean);

/** What still has to be filled in, in words; null when it's ready. */
export function alertProblem(a: AlertAnswers): string | null {
  if (!a.steps.length && !a.checks?.length) return 'Pick at least one step to watch.';
  if (a.channel !== 'email') {
    return a.saved || /^https:\/\/\S+$/.test(a.webhook.trim()) ? null : 'Paste the link that starts with https://';
  }
  const to = emailList(a.to);
  if (!to.length || !to.every((e) => EMAIL.test(e))) return 'Enter the email address to send to.';
  if (!EMAIL.test(a.from.trim())) return 'Enter the email address to send from.';
  if (!(a.server.trim() || mailServerFor(a.from))) return 'Enter your mail server.';
  return a.saved || a.password ? null : 'Enter the password for the sending address.';
}

/** Settings that only name the secrets, plus the secrets themselves for the project's .env. `taken`: names already in use. */
export function buildAlert(a: AlertAnswers, taken: string[]): { name: string; attributes: Record<string, any>; secrets: Record<string, string> } {
  let name = `tell_me_by_${a.channel}`;
  for (let i = 2; taken.includes(name); i++) name = `tell_me_by_${a.channel}_${i}`;
  const env = name.toUpperCase();
  const attributes: Record<string, any> = { sensor_name: name, ...(a.checks?.length ? { checks: a.checks } : { assets: a.steps }) };
  if (a.alsoRecovery) attributes.notify_on_recovery = true;
  if (a.channel !== 'email') {
    attributes[a.channel] = { webhook_url_env_var: a.saved ?? `${env}_LINK` };
    return { name, attributes, secrets: a.saved ? {} : { [`${env}_LINK`]: a.webhook.trim() } };
  }
  attributes.email = {
    to: emailList(a.to), from_addr: a.from.trim(), provider: 'smtp', smtp_host: a.server.trim() || mailServerFor(a.from),
    smtp_username_env_var: `${env}_USER`, smtp_password_env_var: a.saved ?? `${env}_PASSWORD`,
  };
  return { name, attributes, secrets: { [`${env}_USER`]: a.from.trim(), ...(a.saved ? {} : { [`${env}_PASSWORD`]: a.password }) } };
}

/** What a typed link or password would be saved as. */
export const secretNameOf = (a: AlertAnswers, taken: string[]): string => Object.keys(buildAlert({ ...a, saved: undefined }, taken).secrets).pop()!;

/** "Slack message when sales_2024 fails" */
export function describeAlert(attributes: Record<string, any> | undefined): string {
  const a = attributes ?? {};
  const where = [a.slack && 'Slack', a.teams && 'Teams', a.email && 'email'].filter(Boolean).join(' and ') || 'message';
  const what: string[] = [...(a.assets ?? []), ...(a.checks ?? [])];
  const names = what.length > 3 ? `any of ${what.length} ${!a.assets?.length ? 'checks' : a.checks?.length ? 'steps and checks' : 'steps'}` : what.join(', ').replace(/, ([^,]*)$/, ' or $1') || 'a step';
  const how = where === 'message' ? 'Message' : where === 'email' ? 'Email' : `${where} message`;
  return `${how} when ${names} fails`;
}
