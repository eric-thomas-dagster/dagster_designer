// @vitest-environment jsdom
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Step } from '@/lib/agentFlow';
import { ToolFields } from './AgentStepFields';

const tool = { name: 'search', description: 'Search', inputs: { properties: { above: { type: 'number' }, open: { type: 'boolean' }, words: { type: 'string' } } } };
vi.mock('@monaco-editor/react', () => ({ default: () => null }));
vi.mock('@/hooks/useProject', () => ({ useProjectStore: Object.assign((pick: any) => pick({ currentProject: { id: 'p' } }), { subscribe: () => () => {}, getState: () => ({ currentProject: null }) }) }));
vi.mock('./AgentTools', () => ({
  AddAgentTools: () => null, useAgentTools: () => ({ data: { servers: [{ name: 'shop' }], offered: [] } }), ServerToolList: ({ children }: any) => children([tool]),
}));

let now: Record<string, any>;
function Held({ args }: { args: Record<string, any> }) {
  const [step, setStep] = useState<any>({ id: 'look', op: 'mcp_call', server: { server_resource_key: 'shop' }, mcp_tool_name: 'search', tool_args: args });
  now = step.tool_args;
  return <ToolFields step={step as Step} set={(c) => setStep((s: any) => ({ ...s, ...c }))} />;
}
const field = (name: RegExp) => screen.getByLabelText(name) as HTMLInputElement;
/** One letter at a time, on top of what the field shows by then. */
const type = (name: RegExp, text: string) => { for (const letter of text) fireEvent.change(field(name), { target: { value: field(name).value + letter } }); };

afterEach(cleanup);

it('takes a number with decimals as it is typed', () => {
  render(<Held args={{}} />);
  type(/Above/, '0.05');
  expect(field(/Above/).value).toBe('0.05');
  expect(now).toEqual({ above: 0.05 });
});

it('lets a yes or no be picked', () => {
  render(<Held args={{ open: false }} />);
  fireEvent.change(field(/Open/), { target: { value: 'true' } });
  expect(now).toEqual({ open: true });
  expect(field(/Open/).tagName).toBe('SELECT');
  fireEvent.change(field(/Open/), { target: { value: '' } });
  expect(now).toEqual({});
});

it('leaves what the step fills in as it is', () => {
  render(<Held args={{ open: '{item[open]}' }} />);
  expect(field(/Open/).value).toBe('{item[open]}');
});
