// Settings whose value can be picked from what's really in the connected account, instead of hunting for an id.
import { fits, wantedTypes } from './connectionChoices';

type Fields = Record<string, Record<string, unknown>>;
export interface Lookup {
  /** The list, as the server calls it. */
  what: string;
  /** What to keep: the id, or the name. */
  keep: 'id' | 'name';
  /** Several can be picked. */
  many: boolean;
  /** The saved connection to ask. */
  connection: string;
  /** What it is in, such as the base a table is in. */
  inside?: string;
  /** "channel" */
  noun: string;
}

const KNOWN: { type: string; field: RegExp; what: string; keep: 'id' | 'name'; noun: string; inside?: string; unless?: string }[] = [
  { type: 'SlackResource', field: /^(slack_)?channel_ids?$/, what: 'slack_channels', keep: 'id', noun: 'channel' },
  // Posting is fine with a name, but reading what was posted takes the ID, so that is what's kept. The name is what people see.
  { type: 'SlackResource', field: /^(slack_)?channel$/, what: 'slack_channels', keep: 'id', noun: 'channel' },
  { type: 'SlackResource', field: /^channel_template$/, what: 'slack_channels', keep: 'name', noun: 'channel' },
  { type: 'SlackResource', field: /^(approver_allowlist|ping_users_on_post|escalate_slack_user)$/, what: 'slack_people', keep: 'id', noun: 'person' },
  { type: 'NotionResource', field: /^database_ids?$/, what: 'notion_databases', keep: 'id', noun: 'database' },
  // Where the owner is a setting of its own, the name alone is wanted.
  { type: 'GithubResource', field: /^(repo|repository)$/, what: 'github_repositories', keep: 'name', noun: 'repository', unless: 'owner' },
  { type: 'AirtableResource', field: /^base_id$/, what: 'airtable_bases', keep: 'id', noun: 'base' },
  { type: 'AirtableResource', field: /^(table|table_names)$/, what: 'airtable_tables', keep: 'name', noun: 'table', inside: 'base_id' },
  { type: 'LinearResource', field: /^team_id$/, what: 'linear_teams', keep: 'id', noun: 'team' },
];

/** What a step's setting can be picked from, once the step has a connection. */
export function lookupFor(name: string, fields: Fields | undefined, values: Record<string, unknown>): Lookup | null {
  if (!fields) return null;
  for (const k of KNOWN) {
    if (!k.field.test(name) || (k.unless && k.unless in fields)) continue;
    const from = Object.keys(fields).find((f) => (wantedTypes(fields[f]) ?? []).some((t) => fits({ type: t }, [k.type])));
    const connection = from ? values[from] : undefined;
    const inside = k.inside ? values[k.inside] : undefined;
    if (typeof connection !== 'string' || !connection || (k.inside && (typeof inside !== 'string' || !inside))) continue;
    const { what, keep, noun } = k;
    return { what, keep, noun, connection, many: fields[name]?.type === 'array', ...(inside ? { inside: String(inside) } : {}) };
  }
  return null;
}
