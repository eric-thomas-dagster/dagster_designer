// @vitest-environment jsdom
import { useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('@monaco-editor/react', () => ({ default: () => null }));
import { LLMSidebar } from './LLMSidebar';
import { pickSpecializedSidebar } from './SpecializedSidebar';

afterEach(cleanup);
// As the components define them.
const GEMINI = { api_key_env_var: { default: 'GEMINI_API_KEY' }, text_model: { default: 'gemini-3.8-flash' }, max_output_tokens: { default: 8192 }, temperature: { default: 0 }, top_p: {} };
const OPENAI = { api_key: {}, model: { default: 'gpt-5.4-mini' }, max_tokens: {}, temperature: { default: 0.7 }, top_p: {}, stream: {} };

let now: Record<string, any>;
function Page({ start, properties, type }: { start: Record<string, any>; properties: Record<string, any>; type: string }) {
  const [attributes, set] = useState(start);
  now = attributes;
  return (
    <QueryClientProvider client={new QueryClient()}>
      <LLMSidebar attributes={attributes} onChange={(name, v) => set((was) => ({ ...was, [name]: v }))} componentType={type} properties={properties} />
    </QueryClientProvider>
  );
}
const saved = () => JSON.parse(JSON.stringify(now));

it("writes Gemini's settings under the names its step has", () => {
  render(<Page start={{}} properties={GEMINI} type="gemini_llm" />);
  fireEvent.change(screen.getByPlaceholderText('gemini-3.8-flash'), { target: { value: 'gemini-4-neon' } });
  fireEvent.change(screen.getByDisplayValue('8192'), { target: { value: '500' } });
  expect(saved()).toEqual({ text_model: 'gemini-4-neon', max_output_tokens: 500 });
  expect(screen.queryByText('Stream tokens as they arrive')).toBeNull();
});

it("leaves OpenAI's as they were", () => {
  render(<Page start={{}} properties={OPENAI} type="openai_llm" />);
  fireEvent.change(screen.getByPlaceholderText('gpt-5.4-mini'), { target: { value: 'gpt-5.5' } });
  fireEvent.click(screen.getByText('Stream tokens as they arrive'));
  expect(saved()).toEqual({ model: 'gpt-5.5', stream: true });
  expect(screen.queryByRole('alert')).toBeNull();
});

it('says when Google has retired the model of a Gemini step', () => {
  render(<Page start={{ text_model: 'gemini-2.5-flash' }} properties={GEMINI} type="gemini_llm" />);
  expect(screen.getByRole('note').textContent).toContain('Use gemini-3.8-flash instead');
});

it('repairs a step that got the wrong names', () => {
  render(<Page start={{ model: 'gemini-3.8-flash', api_key: '${MY_KEY}', max_tokens: 50, stream: true, input_column: 'text' }} properties={GEMINI} type="gemini_llm" />);
  expect(screen.getByRole('alert').textContent).toContain('model, api_key, max_tokens, stream');
  fireEvent.click(screen.getByText('Fix it'));
  expect(saved()).toEqual({ text_model: 'gemini-3.8-flash', api_key_env_var: 'MY_KEY', max_output_tokens: 50, input_column: 'text' });
  expect(screen.queryByRole('alert')).toBeNull();
});

it('is for steps that go through rows, not for one chat', () => {
  for (const t of ['gemini_llm', 'x.GeminiLLMComponent', 'x.MistralLLMComponent', 'openai_llm']) expect(pickSpecializedSidebar(t)).not.toBeNull();
  expect(pickSpecializedSidebar('huggingface_chat_completion')).toBeNull();
});
