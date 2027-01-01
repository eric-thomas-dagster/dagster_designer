// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { DbtProjectCards } from './DbtProjectCards';

afterEach(cleanup);
const project = (name: string, models?: any[], more = {}) => ({ name, relative_path: `dbt/${name}`, model_paths: [], profile: null, version: null, is_git_repo: false, is_remote_git: false, remote_git_url: null, remote_git_relative_path: '.', models, ...more }) as any;

it('shows each dbt project, where it lives and how it is doing, and opens the one you pick', () => {
  const pick = vi.fn();
  render(<DbtProjectCards picked="dbt/shop" onPick={pick} projects={[
    project('shop', [{ unique_id: 'a', name: 'a', resource_type: 'model', asset_key: 'a', last_run_status: 'success' }]),
    project('marketing', undefined, { remote_git_url: 'https://token@github.com/acme/marketing.git' }),
  ]} />);
  expect(screen.getByRole('radio', { name: /shop/ }).getAttribute('aria-checked')).toBe('true');
  expect(screen.getByText('1 model, all worked')).toBeTruthy();
  expect(screen.getByText('github.com/acme/marketing')).toBeTruthy();
  fireEvent.click(screen.getByRole('radio', { name: /marketing/ }));
  expect(pick).toHaveBeenCalledWith('dbt/marketing');
});
