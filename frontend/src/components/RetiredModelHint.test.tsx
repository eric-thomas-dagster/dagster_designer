// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DocumentExtractorSidebar } from './DocumentExtractorSidebar';

afterEach(cleanup);

it('keeps the retired model a project has, and says what to use', () => {
  const onChange = vi.fn();
  render(<DocumentExtractorSidebar attributes={{ model: 'gemini/gemini-2.5-flash' }} onChange={onChange} componentType="contract_extractor" />);
  const field = screen.getByDisplayValue('gemini/gemini-2.5-flash');
  expect(screen.getByRole('note').textContent).toBe('Google has retired gemini/gemini-2.5-flash. Use gemini/gemini-3.8-flash instead.');
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: 'gemini/gemini-3.8-flash' } });
  expect(onChange).toHaveBeenCalledWith('model', 'gemini/gemini-3.8-flash');
});

it('says nothing about a current model', () => {
  render(<DocumentExtractorSidebar attributes={{ model: 'gemini/gemini-3.8-flash' }} onChange={() => {}} componentType="contract_extractor" />);
  expect(screen.queryByRole('note')).toBeNull();
});
