import { describe, expect, it } from 'vitest';
import { heldKeyHelp, keyHelp, keyLabel, savedTwinShown, rankKeys, usualNames } from './savedKeys';

describe('saved keys', () => {
  it("puts the service's own keys first, then the same kind of setting", () => {
    expect(rankKeys(['A_URL', 'ADYEN_SECRET', 'ADYEN_API_KEY', 'STRIPE_API_KEY'], 'x.AdyenIngestionComponent', 'api_key_env_var'))
      .toEqual(['ADYEN_API_KEY', 'ADYEN_SECRET', 'STRIPE_API_KEY', 'A_URL']);
  });
  it('knows what a key is called when it is pasted', () => {
    expect(usualNames('x.AdyenIngestionComponent', 'api_key_env_var')).toEqual(['ADYEN_API_KEY']);
    expect(usualNames('x.GoogleAdsIngestionComponent', 'developer_token_env_var')).toEqual(['GOOGLE_ADS_DEVELOPER_TOKEN']);
    expect(usualNames('salesforce_ingestion', 'password_env_var')).toEqual(['SALESFORCE_PASSWORD', 'SALESFORCE_INGESTION_PASSWORD']);
    expect(usualNames('postgres', 'postgres_destination_url')).toEqual(['POSTGRES_DESTINATION_URL']);
    expect(usualNames('', 'api_key_env_var')).toEqual(['API_KEY']);
  });
  it('talks about the key, not the variable', () => {
    expect(keyLabel('API Key Env Var')).toBe('API Key');
    expect(keyLabel('Env Var')).toBe('Env Var');
    expect(keyHelp('Environment variable holding the Adyen API key')).toBe('Adyen API key');
    expect(keyHelp('Adyen account')).toBe('Adyen account');
    expect(keyHelp('Env var holding the API key; read at run time. Alternative to api_key, so the secret never appears in YAML.')).toBe('API key.');
    expect(savedTwinShown('api_key', '', { api_key: {}, api_key_env_var: {} })).toBe(true);
    expect(savedTwinShown('api_key', 'abc', { api_key: {}, api_key_env_var: {} })).toBe(false);
    expect(savedTwinShown('user_email', '', { user_email: {} })).toBe(false);
  });
});

it('leaves out how to point to a variable where a saved key can be picked', () => {
  expect(heldKeyHelp('API key for Cohere. Use ${COHERE_API_KEY} for env vars.')).toBe('API key for Cohere.');
  expect(heldKeyHelp('Slack Bot token (use ${SLACK_TOKEN} for env var)')).toBe('Slack Bot token');
  expect(heldKeyHelp('Password for the database. Set this OR password_env_var.')).toBe('Password for the database. Set this OR password_env_var.');
});
