/**
 * Keeps the "Add data" list to one card per thing you can connect to.
 *
 * Many sources ship twice: `<x>_ingestion` (one component that watches the source and loads it) and the older
 * `<x>_to_database_asset` (just the load half, meant to be wired to a separate sensor). Searching "sftp" showed both,
 * and picking the wrong one leaves you with half a pipeline. Where the newer one exists, show only it. A
 * `_to_database_asset` with no `_ingestion` sibling (Kafka, SQL query, ...) is the only way to that source, so it stays.
 *
 * `<x>_to_file_asset` goes the same way: the `_ingestion` one saves to a folder too, and "Salesforce To File" next to
 * "Salesforce Ingestion" read as if only the first could write files.
 */
type HasId = { id: string };

/** Components the library has replaced with a better one (`deprecated` in its list) aren't offered any more. What a
 *  project already uses keeps working, and can still be opened and edited. */
export function current<T>(components: T[] | undefined | null): T[] {
  return (components ?? []).filter((c) => !(c as { deprecated?: unknown }).deprecated);
}

const SUPERSEDED_SUFFIXES = ['_to_database_asset', '_to_file_asset'];

export function dropSuperseded<T extends HasId>(components: T[]): T[] {
  const ids = new Set(components.map((c) => c.id));
  return components.filter((c) => {
    const suffix = SUPERSEDED_SUFFIXES.find((s) => c.id.endsWith(s));
    if (!suffix) return true;
    const base = c.id.slice(0, -suffix.length);
    return !ids.has(`${base}_ingestion`);
  });
}
