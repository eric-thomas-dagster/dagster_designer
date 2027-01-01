// The connection picker's list: what to call each one, and which to offer first.

export interface ConnectionType {
  id: string;
  name: string;
  description?: string;
  /** Which service a general login is for, when it is offered by the service's own name. */
  service?: string;
}

/** Offered before anyone searches, in this order. */
const POPULAR = [
  'slack_resource', 'postgres_resource', 'snowflake_resource', 'bigquery_resource', 'google_sheets_resource', 'aws_s3_resource',
  'openai_resource', 'anthropic_resource', 'salesforce_resource', 'hubspot_resource', 'github_resource', 'mysql_resource',
];

/** The login for any service without a type of its own: always the last answer to a search. */
const ANY_SERVICE = 'service_login_resource';

/** "Slack Connection" (or "Slack Resource", its older name) -> "Slack": every one of them is a connection here, so the word says nothing. */
export function connectionName(name: string): string {
  if (name === 'Service Login') return 'Another service';
  return name.replace(/\s*(API\s+)?(Resource|Connection)(\s+Component)?$/i, '').trim() || name;
}

/** The general login once per service it can be for, so that searching "PayPal" finds PayPal. */
export function withServices(all: ConnectionType[], services: string[]): ConnectionType[] {
  const general = all.find((c) => c.id === ANY_SERVICE);
  if (!general) return all;
  const named = new Set(all.map((c) => connectionName(c.name).toLowerCase()));
  return [...all, ...services.filter((s) => !named.has(s.toLowerCase())).map((s) => ({ id: ANY_SERVICE, name: s, description: general.description, service: s }))];
}

export const connectTitle = (name: string) => `Connect ${connectionName(name).replace(/^Another/, 'another')}`;

/** What to show for a search: names that start with it, then names containing it, then descriptions. When empty: the popular ones, or everything by name. */
export function pickConnectionTypes(types: ConnectionType[], search: string, everything = false): ConnectionType[] {
  const all = types.filter((c) => c.id !== 'branding_resource'); // colors and templates aren't an account: they have a page of their own
  const q = search.trim().toLowerCase();
  if (!q && everything) return [...all].sort((a, b) => a.name.localeCompare(b.name));
  if (!q) {
    const byId = new Map(all.map((c) => [c.id, c]));
    return POPULAR.map((id) => byId.get(id)).filter((c): c is ConnectionType => !!c);
  }
  const rank = (c: ConnectionType) => {
    const name = connectionName(c.name).toLowerCase();
    if (name.startsWith(q)) return 0;
    if (name.includes(q)) return 1;
    if (c.service) return 3;
    if (c.id === ANY_SERVICE) return 2.5;
    return (c.description ?? '').toLowerCase().includes(q) ? 2 : 3;
  };
  return all
    .map((c) => ({ c, r: rank(c) }))
    .filter((x) => x.r < 3)
    .sort((a, b) => a.r - b.r || a.c.name.localeCompare(b.c.name))
    .map((x) => x.c);
}
