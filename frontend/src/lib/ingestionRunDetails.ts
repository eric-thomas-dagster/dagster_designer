/**
 * What one ingestion run says about itself, read from the metadata Dagster attached to its materialization:
 * columns, files loaded, files skipped because they were already loaded, and (for a failed run) why it failed.
 */
import type { IngestionEvent, MetadataEntry } from '@/services/api';

export type RunDetails = {
  columns: number | null;
  filesLoaded: string[] | null;
  filesSkipped: string[] | null;
};

const entry = (event: Pick<IngestionEvent, 'metadata'>, label: string): MetadataEntry | undefined =>
  event.metadata?.find((m) => m.label === label);

const stringList = (value: unknown): string[] | null => {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : null;
  } catch {
    return null;
  }
};

export function runDetails(event: Pick<IngestionEvent, 'metadata'>): RunDetails {
  const cols = entry(event, 'num_columns')?.value;
  return {
    columns: typeof cols === 'number' ? cols : typeof cols === 'string' && cols.trim() !== '' && !Number.isNaN(Number(cols)) ? Number(cols) : null,
    filesLoaded: stringList(entry(event, 'files_loaded')?.value),
    filesSkipped: stringList(entry(event, 'files_skipped_already_loaded')?.value),
  };
}

export type ColumnChange = { from: number; to: number };

/** Events (by timestamp) whose column count differs from the run before, so a schema change is visible. */
export function columnChanges(events: Array<Pick<IngestionEvent, 'ts' | 'metadata'>>): Map<string, ColumnChange> {
  const withCols = events
    .map((e) => ({ ts: e.ts, columns: runDetails(e).columns }))
    .filter((e): e is { ts: string; columns: number } => e.columns !== null)
    .sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const out = new Map<string, ColumnChange>();
  for (let i = 1; i < withCols.length; i++) {
    if (withCols[i].columns !== withCols[i - 1].columns) out.set(withCols[i].ts, { from: withCols[i - 1].columns, to: withCols[i].columns });
  }
  return out;
}

type LogEvent = { type_name: string; message: string | null };

/** Why a run failed, from its failure event: the first line of the message without a leading Python class path. */
export function failureReason(events: LogEvent[] | undefined): string | null {
  const failure = events?.find((e) => /RunFailure/i.test(e.type_name) || /RunFailed/i.test(e.type_name));
  const line = (failure?.message ?? '').trim().split('\n')[0] ?? '';
  return line.replace(/^[\w.]+\.[A-Z]\w*:\s*/, '') || null;
}
