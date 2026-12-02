/**
 * Keeps the "Add data" list to one card per thing you can connect to.
 *
 * Many sources ship twice: `<x>_ingestion` (one component that watches the source and loads it) and the older
 * `<x>_to_database_asset` (just the load half, meant to be wired to a separate sensor). Searching "sftp" showed both,
 * and picking the wrong one leaves you with half a pipeline. Where the newer one exists, show only it. A
 * `_to_database_asset` with no `_ingestion` sibling (Kafka, SQL query, ...) is the only way to that source, so it stays.
 */
type HasId = { id: string };

const SUPERSEDED_SUFFIX = '_to_database_asset';

export function dropSuperseded<T extends HasId>(components: T[]): T[] {
  const ids = new Set(components.map((c) => c.id));
  return components.filter((c) => {
    if (!c.id.endsWith(SUPERSEDED_SUFFIX)) return true;
    const base = c.id.slice(0, -SUPERSEDED_SUFFIX.length);
    return !ids.has(`${base}_ingestion`);
  });
}
