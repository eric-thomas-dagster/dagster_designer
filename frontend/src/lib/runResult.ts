// "See the result": after a run, show people what their pipeline made -- the first rows, how many rows, and the file it
// wrote (with Open file / Show in folder). Any screen can open it with openRunResult(); RunResultDialog (mounted once
// next to the toasts) listens here. No React in this module so lists, toasts and canvas nodes can all import it cheaply.
import { plainDate } from './cellText';
import { humanize } from './planSummary';

export interface RunResultRequest {
  /** Asset keys the run produced, in the order to show them. */
  assetKeys: string[];
  /** Optional heading, e.g. "Your pipeline finished". */
  title?: string;
}

type Listener = (req: RunResultRequest | null) => void;
let current: RunResultRequest | null = null;
let listeners: Listener[] = [];

/** The canvas shows one step's data in its bottom panel. While it's on screen it takes single results, so the same rows
 *  don't open twice in two places; it returns false when it can't show this one. */
let viewer: ((assetKey: string) => boolean) | null = null;

export function setResultViewer(v: ((assetKey: string) => boolean) | null): void {
  viewer = v;
}

/** Show what these assets made: in the canvas's bottom panel when it can, else in the pop-up (`popup` forces that). */
export function openRunResult(assetKeys: string[], opts: { title?: string; popup?: boolean } = {}): void {
  const keys = Array.from(new Set(assetKeys.filter(Boolean)));
  if (keys.length === 0) return;
  if (keys.length === 1 && !opts.popup && viewer?.(keys[0])) return;
  current = { assetKeys: keys, title: opts.title };
  listeners.forEach((l) => l(current));
}

/** What a run somebody started just made: on the map while they are looking at it. False when they went on to another page, where
 *  a window opening by itself is in the way. */
export const showOnMap = (assetKey: string): boolean => viewer?.(assetKey) ?? false;

export function closeRunResult(): void {
  current = null;
  listeners.forEach((l) => l(null));
}

export function currentRunResult(): RunResultRequest | null {
  return current;
}

export function subscribeRunResult(l: Listener): () => void {
  listeners.push(l);
  return () => { listeners = listeners.filter((x) => x !== l); };
}

/** Fired when a run of these assets succeeded, so open previews can drop a stale error or old rows. */
export const ASSETS_RAN_EVENT = 'designer:assets-ran';
/** Fired when a run started by a click here has ended, well or not. */
export const RUN_ENDED_EVENT = 'designer:run-ended';

const told = new Map<string, number>();

/** Whether the click that ran these has just said "Done", so nothing needs to say it a second time. */
export const justAnnounced = (assetKeys: string[]): boolean => assetKeys.some((k) => Date.now() - (told.get(k) ?? 0) < 60_000);

/** A click here ran these, and says itself how that went. */
export const willTell = (assetKeys: string[]): void => assetKeys.forEach((k) => told.set(k.replace(/^\++|\++$/g, ''), Date.now()));

export function announceRan(assetKeys: string[]): void {
  willTell(assetKeys);
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(ASSETS_RAN_EVENT, { detail: { assetKeys } }));
}

/** The toast button that opens the result ({action} for notify.success). */
export function seeResultAction(assetKeys: string[]): { label: string; onClick: () => void } {
  // Every "Done: ... ran successfully" toast builds its button here, so this is also where the success is announced.
  announceRan(assetKeys);
  return { label: 'See the result', onClick: () => openRunResult(assetKeys) };
}

/** "analytics/revenue_by_region" -> "Revenue by region". */
export function resultName(assetKey: string): string {
  const last = assetKey.split('/').filter(Boolean).pop() || assetKey;
  return humanize(last);
}

export function formatCount(n: number | null | undefined, noun = 'row'): string {
  if (n == null) return '';
  return `${n.toLocaleString()} ${noun}${n === 1 ? '' : 's'}`;
}

export function formatBytes(n: number | null | undefined): string {
  if (n == null) return '';
  if (n < 1024) return `${n} bytes`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

/** Plain name for a file kind: "csv" -> "CSV file", "ndjson" -> "JSON lines file". */
export function fileKindLabel(kind: string | null | undefined): string {
  const k = (kind || '').toLowerCase();
  const names: Record<string, string> = {
    csv: 'CSV file', tsv: 'TSV file', parquet: 'Parquet file', json: 'JSON file', ndjson: 'JSON lines file',
    jsonl: 'JSON lines file', excel: 'Excel file', xlsx: 'Excel file', xls: 'Excel file', avro: 'Avro file',
    encrypted_file: 'Encrypted file',
  };
  return names[k] || 'File';
}

/** A table cell as short text: null -> "", objects as JSON, long text cut. */
export function cellText(v: unknown, max = 120): string {
  if (v == null) return '';
  const s = typeof v === 'object' ? JSON.stringify(v) : plainDate(String(v));
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** The folder part of a path, for "in <folder>" lines. Handles Windows and POSIX separators. */
export function folderOf(path: string): string {
  const i = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return i > 0 ? path.slice(0, i) : path;
}

export function fileNameOf(path: string): string {
  const i = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  return i >= 0 ? path.slice(i + 1) : path;
}

interface GraphLike {
  graph?: {
    nodes?: Array<{ id: string; node_kind?: string; data?: any }>;
    edges?: Array<{ source: string; target: string }>;
  };
}

/**
 * Every runnable asset of a project, end results first: assets nothing else reads from come before the steps that
 * feed them, so "See the result" after "run everything" opens on the final output rather than the raw input.
 */
export function producedAssetKeys(project: GraphLike | null | undefined): string[] {
  const nodes = (project?.graph?.nodes || []).filter((n) => n.node_kind === 'asset' && n.data?.is_executable !== false);
  const feeds = new Set((project?.graph?.edges || []).map((e) => e.source));
  const key = (n: { id: string; data?: any }) => n.data?.asset_key || n.id;
  return [...nodes.filter((n) => !feeds.has(n.id)), ...nodes.filter((n) => feeds.has(n.id))].map(key);
}

/**
 * What to run so an asset's result can be seen: the asset itself, plus each upstream asset that has no successful
 * run yet (and, through those, their own upstream that hasn't either). Upstream that already ran successfully is
 * reused, not re-run, so this doesn't redo work blindly. Returns asset keys, upstream first.
 */
export function assetsToRunForResult(
  target: string,
  boxes: { id: string; assetKey: string; succeeded: boolean }[],
  edges: { source: string; target: string }[],
): string[] {
  const byId = new Map(boxes.map((b) => [b.id, b]));
  const ups = new Map<string, string[]>();
  for (const e of edges) (ups.get(e.target) ?? ups.set(e.target, []).get(e.target)!).push(e.source);
  const order: string[] = [];
  const seen = new Set<string>();
  const visit = (id: string, isTarget: boolean) => {
    if (seen.has(id)) return;
    seen.add(id);
    const b = byId.get(id);
    if (!b) return;
    if (!isTarget && b.succeeded) return; // already has a result to read from
    for (const u of ups.get(id) ?? []) visit(u, false);
    order.push(b.assetKey);
  };
  visit(target, true);
  return order;
}
