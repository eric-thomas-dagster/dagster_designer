import { describe, expect, it } from 'vitest';
import { connectionName, connectTitle, pickConnectionTypes, withServices } from './connectionTypes';

const all = [
  { id: 'postgres_resource', name: 'PostgreSQL Resource', description: 'A database' },
  { id: 'slack_resource', name: 'Slack Resource' },
  { id: 'supabase_resource', name: 'Supabase Resource', description: 'Hosted Postgres' },
  { id: 'cloud_postgres', name: 'Cloud Postgres Resource' },
];

describe('connection picker', () => {
  it('leaves out the word resource', () => {
    expect(connectionName('Slack Resource')).toBe('Slack');
    expect(connectionName('Resource')).toBe('Resource');
    expect([connectionName('Slack Connection'), connectionName('Redshift Data API Connection'), connectTitle('Slack Connection')]).toEqual(['Slack', 'Redshift Data', 'Connect Slack']);
  });
  it('offers popular ones before a search', () => {
    expect(pickConnectionTypes(all, '').map((c) => c.id)).toEqual(['slack_resource', 'postgres_resource']);
  });
  it('lists every one when asked', () => {
    expect(pickConnectionTypes(all, '', true)).toHaveLength(4);
  });
  it('puts names before descriptions', () => {
    expect(pickConnectionTypes(all, 'postgres').map((c) => c.id)).toEqual(['postgres_resource', 'cloud_postgres', 'supabase_resource']);
  });
});

describe('a service without a type of its own', () => {
  const catalog = [{ id: 'service_login_resource', name: 'Service Login' }, { id: 'slack_resource', name: 'Slack Resource' }];
  it('is offered last for any search', () => {
    expect(pickConnectionTypes(catalog, 'zoom').map((c) => c.id)).toEqual(['service_login_resource']);
    expect(pickConnectionTypes(catalog, 'slack').map((c) => c.id)).toEqual(['slack_resource', 'service_login_resource']);
    expect(connectTitle('Service Login')).toBe('Connect another service');
  });
  it('is found by its own name, unless it has a type of its own', () => {
    const all = withServices(catalog, ['PayPal', 'Slack', 'Zoom']);
    expect(pickConnectionTypes(all, 'paypal').map((c) => [c.name, c.service])).toEqual([['PayPal', 'PayPal'], ['Service Login', undefined]]);
    expect(pickConnectionTypes(all, 'slack').map((c) => c.id)).toEqual(['slack_resource', 'service_login_resource']);
    expect(withServices([catalog[1]], ['PayPal'])).toEqual([catalog[1]]);
  });
});
