import { describe, expect, it } from 'vitest';
import { programState } from './aiPrograms';

const codex = { id: 'codex' as const, name: 'Codex', found: true, get: '', on: false, signed_in: true };

describe('programState', () => {
  it('says what is missing', () => {
    expect(programState({ ...codex, found: false, signed_in: null })).toEqual({ ready: false, text: 'Not on this computer.' });
    expect(programState({ ...codex, signed_in: false }).ready).toBe(false);
    expect(programState({ ...codex, id: 'vibe', signed_in: false }).text).toContain('vibe --setup');
  });
  it('does not claim a sign-in it cannot see', () => {
    expect(programState({ ...codex, id: 'vibe', signed_in: null })).toEqual({ ready: false, text: 'Found. If you haven’t signed in yet, run vibe --setup in a terminal first.' });
    expect(programState({ ...codex, id: 'vibe', signed_in: null, on: true }).text).toBe('On.');
  });
  it('is ready when signed in', () => {
    expect(programState({ ...codex, on: true })).toEqual({ ready: true, text: 'Signed in and on.' });
  });
});
