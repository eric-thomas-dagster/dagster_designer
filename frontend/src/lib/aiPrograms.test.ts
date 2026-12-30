import { describe, expect, it } from 'vitest';
import { bestProgram, programState, setupText, signedOutProgram } from './aiPrograms';

const codex = { id: 'codex' as const, name: 'Codex', found: true, get: '', on: false, signed_in: true };

describe('programState', () => {
  it('says what is missing', () => {
    expect(programState({ ...codex, found: false, signed_in: null })).toEqual({ ready: false, text: 'Not on this computer.' });
    expect(programState({ ...codex, signed_in: false }).ready).toBe(false);
  });
  it('does not claim a sign-in it cannot see', () => {
    expect(programState({ ...codex, id: 'vibe', signed_in: null })).toEqual({ ready: false, text: 'Found. If you haven’t signed in yet, run vibe --setup in a terminal first.' });
    expect(programState({ ...codex, id: 'vibe', signed_in: null, on: true }).text).toBe('On.');
  });
  it('names the command of each one that signs in from a terminal', () => {
    expect(programState({ ...codex, id: 'opencode', signed_in: null }).text).toContain('opencode auth login');
    expect(programState({ ...codex, id: 'pi', signed_in: null }).text).toContain('run pi in a terminal and type /login first');
  });
  it('tells free models only from not signed in', () => {
    const free = { ...codex, id: 'opencode' as const, name: 'OpenCode', on: true, signed_in: false, only_free: true };
    expect(programState(free)).toEqual({ ready: false, text: 'Signed in, but only with free models. Designer leaves those off, because some train on what you send.' });
    expect(setupText({ other_programs: [free] }).title).toBe('Connect a provider to OpenCode');
    expect(programState({ ...free, only_free: false }).text).toBe('Found, not signed in yet.');
  });
  it('is ready when signed in', () => {
    expect(programState({ ...codex, on: true })).toEqual({ ready: true, text: 'Signed in and on.' });
  });
});

describe('where AI is off', () => {
  const claude = { claude_code_installed: true, claude_code_enabled: false, claude_code_signed_in: true };
  it('names what is on this computer', () => {
    expect(setupText(claude).text).toBe('Claude Code is on this computer, so AI can use it. No key needed.');
    expect(setupText({ ...claude, other_programs: [codex, { ...codex, id: 'vibe', name: 'Mistral Vibe' }] }).text).toBe('Claude Code is on this computer, so AI can use it. No key needed.');
    expect(setupText({}).text).toContain('Set up an AI first');
  });
  it('suggests one that is signed in', () => {
    expect(bestProgram({ ...claude, other_programs: [codex] })?.id).toBe('claude');
    expect(bestProgram({ ...claude, claude_code_signed_in: false, other_programs: [codex] })?.id).toBe('codex');
    expect(bestProgram({ ...claude, claude_code_signed_in: false, other_programs: [{ ...codex, signed_in: null }] })?.id).toBe('codex');
    expect(bestProgram({ other_programs: [{ ...codex, found: false }] })).toBeUndefined();
  });
  it('asks for a sign-in only when that is all that is missing', () => {
    expect(signedOutProgram({ ...claude, claude_code_enabled: true, claude_code_signed_in: false })?.id).toBe('claude');
    expect(signedOutProgram({ ...claude, claude_code_signed_in: false })).toBeUndefined();
    expect(signedOutProgram({ ...claude, claude_code_enabled: true, claude_code_signed_in: null })).toBeUndefined(); // can't be told
    expect(setupText({ other_programs: [{ ...codex, on: true, signed_in: false }] }).title).toBe('Sign in to Codex');
  });
});
