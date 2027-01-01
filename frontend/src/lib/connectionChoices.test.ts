import { describe, expect, it } from 'vitest';
import { CONNECTION_HELP, connectionHelp, connectionLabel, severalOf, connectionsIn, fits, isOfType, typesToSetUp, wantedService, wantedTypes } from './connectionChoices';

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
  it('offers a Zoom step the Zoom login, not the PayPal one', () => {
    const zoom = { 'x-dagster-resource-type': ['ServiceLoginResource'], 'x-dagster-resource-service': 'Zoom' };
    const logins = ['Zoom', 'PayPal'].map((service) => ({
      component_type: 'x.ServiceLoginResourceComponent', attributes: { resource_key: service.toLowerCase(), service },
    }));
    const wanted = wantedTypes(zoom)!;
    expect(connectionsIn(logins, wanted).filter((c) => fits(c, wanted, wantedService(zoom))).map((c) => c.key)).toEqual(['zoom']);
    expect(connectionLabel(zoom, catalog)).toBe('Zoom connection');
  });
  it('names the field and what to set up', () => {
    expect(connectionLabel(slack, catalog)).toBe('Slack connection');
    expect(connectionLabel({ 'x-dagster-resource-type': ['SlackResource', 'PostgresResource'] }, catalog)).toBe('Connection');
    expect(connectionLabel({}, catalog)).toBeUndefined();
  });
  it('tells the connections of one step apart', () => {
    const databases = { 'x-dagster-resource-type': ['PostgresResource', 'MssqlResource', 'MongoDBResource'] };
    expect(connectionLabel(databases, catalog, 'resource_key')).toBe('Database connection');
    expect(connectionLabel(databases, catalog, 'source_resource_key')).toBe('Connection to read from');
    expect(connectionLabel(databases, catalog, 'destination_resource_key')).toBe('Connection to write to');
    expect(connectionLabel(slack, catalog, 'slack_resource_key')).toBe('Slack connection');
    expect(connectionHelp('Key of a Kafka connection in this project (KafkaResourceComponent)')).toBe(CONNECTION_HELP);
    expect(connectionHelp('Where the approvals are kept.')).toBe('Where the approvals are kept.');
  });
  it('finds what to set up', () => {
    expect(typesToSetUp(catalog, ['SlackResource']).map((c) => c.id)).toEqual(['slack_resource']);
  });

  it('reads a list of accounts from its items', () => {
    const items = { type: 'string', 'x-dagster-resource-type': ['HostedMcpServer'], 'x-dagster-resource-service': 'Google Calendar', 'x-dagster-resource-access': 'change' };
    expect(severalOf({ type: 'array', items })).toEqual({ service: 'Google Calendar', changes: true });
    expect(severalOf({ type: 'array', items: { type: 'string' } })).toBeNull();
    expect(severalOf({ type: 'string', 'x-dagster-resource-type': ['SlackResource'] })).toBeNull();
  });
});
