import { describe, expect, it } from 'vitest';
import { lookupFor } from './serviceLookups';

const slack = { resource_key: { 'x-dagster-resource-type': ['SlackResource'] }, slack_channel_ids: { type: 'array' }, channel: { type: 'string' } };

describe('lookupFor', () => {
  it('offers the channels of the chosen connection, by id or by name', () => {
    expect(lookupFor('slack_channel_ids', slack, { resource_key: 'team' })).toEqual({ what: 'slack_channels', keep: 'id', noun: 'channel', connection: 'team', many: true });
    expect(lookupFor('channel', slack, { resource_key: 'team' })).toMatchObject({ keep: 'id', many: false });
    expect(lookupFor('channel_template', { ...slack, channel_template: {} }, { resource_key: 'team' })).toMatchObject({ keep: 'name' });
  });
  it('offers the people of a Slack connection by name, and keeps their id', () => {
    const fields = { ...slack, approver_allowlist: { type: 'array' }, escalate_slack_user: { type: 'string' } };
    expect(lookupFor('approver_allowlist', fields, { resource_key: 'team' })).toEqual({ what: 'slack_people', keep: 'id', noun: 'person', connection: 'team', many: true });
    expect(lookupFor('escalate_slack_user', fields, { resource_key: 'team' })).toMatchObject({ many: false });
    expect(lookupFor('approver_allowlist', { approver_allowlist: { type: 'array' } }, { resource_key: 'team' })).toBeNull();
  });
  it('offers nothing before there is a connection, or for a service it is not', () => {
    expect(lookupFor('channel', slack, {})).toBeNull();
    expect(lookupFor('channel', { resource_key: { 'x-dagster-resource-type': ['DiscordResource'] }, channel: {} }, { resource_key: 'x' })).toBeNull();
  });
  it('asks for a base before its tables', () => {
    const fields = { resource_key: { 'x-dagster-resource-type': ['AirtableResource'] }, base_id: {}, table: {} };
    expect(lookupFor('table', fields, { resource_key: 'a' })).toBeNull();
    expect(lookupFor('table', fields, { resource_key: 'a', base_id: 'app1' })).toMatchObject({ what: 'airtable_tables', inside: 'app1' });
  });
  it('leaves a repository alone when its owner is asked separately', () => {
    const fields = { resource_key: { 'x-dagster-resource-type': ['GithubResource'] }, repo: {} };
    expect(lookupFor('repo', fields, { resource_key: 'g' })).toMatchObject({ keep: 'name' });
    expect(lookupFor('repo', { ...fields, owner: {} }, { resource_key: 'g' })).toBeNull();
  });
});
