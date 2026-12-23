import { describe, expect, it } from 'vitest';
import { alertProblem, buildAlert, describeAlert, mailServerFor, type AlertAnswers } from './localAlert';

const base: AlertAnswers = { steps: ['raw/orders'], channel: 'slack', webhook: 'https://hooks.example.com/x', to: '', from: '', server: '', password: '', alsoRecovery: false };
const email: AlertAnswers = { ...base, channel: 'email', to: 'a@x.com, b@x.com', from: 'me@gmail.com', password: 'pw' };

describe('localAlert', () => {
  it('never puts a secret in the settings', () => {
    for (const a of [base, { ...base, channel: 'teams' as const }, email]) {
      const { attributes, secrets } = buildAlert(a, []);
      const text = JSON.stringify(attributes);
      expect(text).not.toContain('hooks.example.com');
      expect(text).not.toContain('"pw"');
      for (const name of Object.keys(secrets)) expect(text).toContain(name);
    }
  });
  it('gives a second alert its own name and secret', () => {
    const second = buildAlert(base, ['tell_me_by_slack']);
    expect(second.name).toBe('tell_me_by_slack_2');
    expect(Object.keys(second.secrets)).toEqual(['TELL_ME_BY_SLACK_2_LINK']);
  });
  it('knows the mail server of common addresses and asks for the rest', () => {
    expect(mailServerFor('Me@Gmail.com')).toBe('smtp.gmail.com');
    expect(alertProblem(email)).toBeNull();
    expect(alertProblem({ ...email, from: 'me@acme.io' })).toBe('Enter your mail server.');
    expect(alertProblem({ ...email, from: 'me@acme.io', server: 'mail.acme.io' })).toBeNull();
  });
  it('says what is missing', () => {
    expect(alertProblem(base)).toBeNull();
    expect(alertProblem({ ...base, steps: [] })).toMatch(/step/);
    expect(alertProblem({ ...base, webhook: 'hello' })).toMatch(/https/);
    expect(alertProblem({ ...email, to: 'nope' })).toMatch(/send to/);
  });
  it('describes an alert in a sentence', () => {
    expect(describeAlert(buildAlert(base, []).attributes)).toBe('Slack message when raw/orders fails');
    expect(describeAlert({ email: {}, assets: ['a', 'b'] })).toBe('Email when a or b fails');
  });
});
