import { expect, it } from 'vitest';
import { claudeSignedOut } from './aiStatus';

it('asks for a sign-in only when that is all that is missing', () => {
  const on = { claude_code_installed: true, claude_code_enabled: true, claude_code_signed_in: false };
  expect(claudeSignedOut(on)).toBe(true);
  expect(claudeSignedOut({ ...on, claude_code_enabled: false })).toBe(false);
  expect(claudeSignedOut({ ...on, claude_code_signed_in: true })).toBe(false);
  expect(claudeSignedOut({ ...on, claude_code_signed_in: null })).toBe(false); // can't be told
});
