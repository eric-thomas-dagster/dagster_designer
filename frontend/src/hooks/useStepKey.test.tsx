// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it } from 'vitest';
import { useStepKey } from './useStepKey';
import type { Step } from '../lib/agentFlow';

it('keeps the fields of a step when it gets another name, and builds them again for another step', () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement('div'));
  const keys: string[] = [];
  const Fields = ({ steps, at }: { steps: Step[]; at: number }) => { keys.push(useStepKey(steps[at], steps)); return null; };
  const show = (names: string[], at: number) => act(() => root.render(<Fields at={at} steps={names.map((id, i) => ({ id, op: 'llm_call', system_prompt: `Do ${i}` }) as Step)} />));
  show(['answer', 'check'], 1);
  show(['answer', 'checked'], 1);
  show(['answer', 'checked'], 0);
  show(['answer', 'checked'], 1);
  expect(keys[1]).toBe(keys[0]);
  expect(new Set(keys).size).toBe(3);
});
