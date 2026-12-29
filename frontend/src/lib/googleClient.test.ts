import { describe, expect, it } from 'vitest';
import { googleClientFrom } from './googleClient';

describe('googleClientFrom', () => {
  it('reads the client from the file Google offers', () => {
    const client = { client_id: 'a.apps.googleusercontent.com', client_secret: 'made-up' };
    expect(googleClientFrom(JSON.stringify({ web: { ...client, project_id: 'p' } }))).toEqual(client);
    expect(googleClientFrom(JSON.stringify({ installed: client }))).toEqual(client);
  });
  it('says so when it is another file', () => {
    for (const other of ['not json', 'null', '{}', '{"type":"service_account"}', '{"web":{"client_id":"a"}}']) expect(googleClientFrom(other)).toHaveProperty('problem');
  });
});
