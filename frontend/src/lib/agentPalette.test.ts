import { describe, expect, it } from 'vitest';
import { COMMON_STEPS, STEP_GROUPS, STEP_KINDS } from './agentFlow';
import { EVENTS } from './agentTriggers';
import { findPieces, pieceHelp, pieceName, type Piece } from './agentPalette';

const pieces: Piece[] = [
  ...Object.keys(STEP_KINDS).map((op): Piece => ({ kind: 'step', op })),
  ...Object.entries(EVENTS).map(([event, k]): Piece => ({ kind: 'event', event, name: k.label })),
  { kind: 'tool', name: 'github' },
];
const names = (typed: string) => findPieces(pieces, typed).map(pieceName);

describe('what can be put on the canvas', () => {
  it('lists every kind of step in one group', () => {
    expect(STEP_GROUPS.flatMap((g) => g.ops).sort()).toEqual(Object.keys(STEP_KINDS).sort());
    expect(COMMON_STEPS.every((op) => op in STEP_KINDS)).toBe(true);
  });
  it('is found by the words people use for it', () => {
    expect(names('loop')).toContain('Do the same for each item');
    expect(names('if')).toContain('Decide what happens next');
    expect(names('human')).toEqual(['Wait for a person to approve']);
    expect(names('code')[0]).toBeDefined();
    expect(names('email')).toEqual(['An email']);
    expect(names('no such thing')).toEqual([]);
  });
  it('puts a match in the name first', () => {
    expect(names('github')[0]).toBe('github');
    expect(names('rows')[0]).toMatch(/rows/);
  });
  it('says what everything does', () => {
    for (const p of pieces) expect(pieceHelp(p)).toMatch(/\.$/);
    expect(pieceHelp({ kind: 'event', event: 'teams', name: 'A Teams message' })).toBe('Runs by itself when there is a Teams message.');
  });
});
