// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MigrationImportModal } from './MigrationImportModal';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const made = { type: 'designer', event: 'imported', project_id: 'p1', target: 'new' };
const airflow = { id: 'airflow', label: 'Airflow', skill: 's', input_kind: 'folder', extensions: [], expects: 'Your DAGs' };

async function importWith(lines: object[]) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url.endsWith('/sources')) return new Response(JSON.stringify([airflow]));
    if (url.endsWith('/status')) return new Response(JSON.stringify({ can_run: true, program: 'Codex' }));
    return new Response(lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  }));
  const onImported = vi.fn();
  const { container } = render(<MigrationImportModal isOpen onClose={() => {}} onImported={onImported} projects={[]} />);
  fireEvent.click(await screen.findByText('Airflow'));
  const next = () => { const b = screen.queryByRole('button', { name: /next|continue/i }); if (b) fireEvent.click(b); };
  next();
  fireEvent.change(container.querySelector('input[type="text"], input:not([type])')!, { target: { value: '/tmp/dags' } });
  next();
  fireEvent.change(container.querySelector('input[type="text"], input:not([type])')!, { target: { value: 'My import' } });
  fireEvent.click(screen.getByRole('button', { name: /^(start )?import/i }));
  await vi.waitFor(() => expect(onImported).toHaveBeenCalledWith('p1', 'new'));
}

it('says so when a project was made but the work on it broke off', async () => {
  await importWith([{ type: 'designer', event: 'finished', returncode: 1, stderr: 'Codex took too long to answer.' }, made]);
  const said = (await screen.findByRole('alert')).textContent;
  expect(said).toContain("isn't finished");
  expect(said).toContain('Codex took too long to answer.');
  expect(screen.queryByText(/^Imported\./)).toBeNull();
});

it('just says it is imported when all went well', async () => {
  await importWith([{ type: 'result', is_error: false, result: 'Done.' }, { type: 'designer', event: 'finished', returncode: 0 }, made]);
  expect(await screen.findByText(/^Imported\./)).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});
