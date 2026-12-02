import { describe, it, expect } from 'vitest';
import { columnChanges, failureReason, runDetails } from './ingestionRunDetails';

const md = (label: string, value: any) => ({ label, description: null, type: 'other' as const, value });

describe('runDetails', () => {
  it('reads columns and file lists from metadata, as numbers, arrays or JSON text', () => {
    const d = runDetails({ metadata: [md('num_columns', 12), md('files_loaded', '["a.csv","b.csv"]'), md('files_skipped_already_loaded', ['c.csv'])] });
    expect(d).toEqual({ columns: 12, filesLoaded: ['a.csv', 'b.csv'], filesSkipped: ['c.csv'] });
  });
  it('is empty when the component recorded nothing', () => {
    expect(runDetails({})).toEqual({ columns: null, filesLoaded: null, filesSkipped: null });
    expect(runDetails({ metadata: [md('files_loaded', 'not json')] }).filesLoaded).toBeNull();
  });
});

describe('columnChanges', () => {
  it('marks only the runs where the column count changed', () => {
    const ev = [
      { ts: '2026-01-01T00:00:00Z', metadata: [md('num_columns', 10)] },
      { ts: '2026-01-02T00:00:00Z', metadata: [md('num_columns', 10)] },
      { ts: '2026-01-03T00:00:00Z', metadata: [md('num_columns', 12)] },
      { ts: '2026-01-04T00:00:00Z' },
    ];
    expect([...columnChanges(ev)]).toEqual([['2026-01-03T00:00:00Z', { from: 10, to: 12 }]]);
  });
});

describe('failureReason', () => {
  it('uses the failure event and drops a leading class path', () => {
    expect(failureReason([
      { type_name: 'RunStartEvent', message: 'started' },
      { type_name: 'RunFailureEvent', message: 'dagster._core.errors.DagsterExecutionStepExecutionError: boom\nTraceback...' },
    ])).toBe('boom');
  });
  it('is null when there is no failure event', () => {
    expect(failureReason([{ type_name: 'RunSuccessEvent', message: 'ok' }])).toBeNull();
    expect(failureReason(undefined)).toBeNull();
  });
});
