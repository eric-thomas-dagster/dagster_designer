import { describe, expect, it } from 'vitest';
import { connectionLabel, connectionsIn, fits, isOfType, typesToSetUp, wantedTypes } from './connectionChoices';

const project = [
  { component_type: 'dagster_community_components.SlackResourceComponent', attributes: { resource_key: 'team_slack' } },
  { component_type: 'dagster_community_components.PostgresResourceComponent', attributes: { resource_key: 'orders_db' } },
  { component_type: 'dagster_community_components.SlackMessageSendComponent', attributes: { resource_key: 'typed_by_hand' } },
];
const catalog = [
  { id: 'slack_resource', name: 'Slack Resource', component_type: 'dagster_community_components.SlackResourceComponent' },
  { id: 'postgres_resource', name: 'Postgres Resource', component_type: 'dagster_community_components.PostgresResourceComponent' },
];

describe('which connections a step can use', () => {
  const slack = { 'x-dagster-resource-type': ['SlackResource'] };
  it('offers a Slack step only the Slack connections', () => {
    const wanted = wantedTypes(slack)!;
    expect(connectionsIn(project, wanted).filter((c) => fits(c, wanted)).map((c) => c.key)).toEqual(['team_slack']);
  });
  it("doesn't list steps that only use a connection", () => {
    expect(connectionsIn(project).map((c) => c.key)).toEqual(['team_slack', 'orders_db']);
  });
  it('tells FTP from SFTP', () => {
    expect(isOfType('x.SFTPResourceComponent', 'FTPResource')).toBe(false);
    expect(isOfType('x.FTPResourceComponent', 'FTPResource')).toBe(true);
  });
  it('names the field and what to set up', () => {
    expect(connectionLabel(slack, catalog)).toBe('Slack connection');
    expect(connectionLabel({ 'x-dagster-resource-type': ['SlackResource', 'PostgresResource'] }, catalog)).toBe('Connection');
    expect(connectionLabel({}, catalog)).toBeUndefined();
    expect(typesToSetUp(catalog, ['SlackResource']).map((c) => c.id)).toEqual(['slack_resource']);
  });
});
