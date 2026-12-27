/** Editing the project map by hand: undo, connecting without waiting, and where something was dropped. */

export interface Edit { undo: () => void; redo: () => void }

/** What Undo and Redo go through. A new edit forgets what was undone, as everywhere else. */
export function createHistory(onChange: () => void = () => {}, max = 50) {
  let done: Edit[] = [];
  let undone: Edit[] = [];
  return {
    push(edit: Edit) { done = [...done, edit].slice(-max); undone = []; onChange(); },
    undo() { const e = done.pop(); if (e) { undone.push(e); e.undo(); onChange(); } return !!e; },
    redo() { const e = undone.pop(); if (e) { done.push(e); e.redo(); onChange(); } return !!e; },
    /** An edit that didn't work out: there is nothing to undo any more. */
    forget(edit: Edit) { done = done.filter((e) => e !== edit); undone = undone.filter((e) => e !== edit); onChange(); },
    clear() { done = []; undone = []; onChange(); },
    get canUndo() { return done.length > 0; },
    get canRedo() { return undone.length > 0; },
  };
}
export type History = ReturnType<typeof createHistory>;

export interface LineChange { add: boolean; source: string; target: string; edit?: Edit }

/**
 * Saves lines one after another, and reads the project again once, when nobody is drawing any more. That read is slow
 * (it loads the whole project) and is also the check that the project still works, so drawing never waits for it.
 */
export function createLineQueue<P>(io: {
  save: (c: LineChange) => Promise<unknown>;
  read: () => Promise<P>;
  /** All saved and the project loads. */
  onDone: (project: P, changes: LineChange[]) => void;
  /** These were taken back. */
  onFail: (error: unknown, changes: LineChange[], project: P | null) => void;
}) {
  let waiting: LineChange[] = [];
  let unread: LineChange[] = [];
  let running: Promise<void> | null = null;

  const takeBack = async (error: unknown) => {
    const failed = unread;
    unread = [];
    for (const c of [...failed].reverse()) await io.save({ ...c, add: !c.add }).catch(() => undefined);
    // Lines drawn meanwhile are still to come; they get their own read.
    io.onFail(error, failed, await io.read().catch(() => null));
  };

  const run = async () => {
    while (waiting.length || unread.length) {
      const next = waiting.shift();
      try {
        if (next) { unread.push(next); await io.save(next); continue; }
        const project = await io.read();
        if (waiting.length) continue;
        const changes = unread;
        unread = [];
        io.onDone(project, changes);
      } catch (error) {
        await takeBack(error);
      }
    }
    running = null;
  };

  return {
    add(change: LineChange) { waiting.push(change); running ??= run(); return running; },
    /** Resolves when everything drawn so far is saved and read. */
    idle: () => running ?? Promise.resolve(),
    get busy() { return running !== null; },
  };
}

/** Would a line from `source` to `target` lead back to where it starts? Then neither step could run first. */
export function makesLoop(lines: { source: string; target: string }[], source: string, target: string): boolean {
  const seen = new Set<string>();
  const next = [target];
  while (next.length) {
    const at = next.pop()!;
    if (at === source) return true;
    if (seen.has(at)) continue;
    seen.add(at);
    for (const l of lines) if (l.source === at) next.push(l.target);
  }
  return false;
}

// ── Where something was dropped ───────────────────────────────────

/** `after` and `before` are asset keys. Neither: in the open. */
export interface MapDrop { after?: string; before?: string; at?: { x: number; y: number }; type?: string; known: string[] }

let pending: { drop: MapDrop; since: number } | null = null;
const KEEP_MS = 15 * 60_000;
/** The step being added right now belongs here. Its form can take a while to fill in. */
export const setMapDrop = (drop: MapDrop | null) => { pending = drop && { drop, since: Date.now() }; };
export const getMapDrop = (): MapDrop | null => {
  if (pending && Date.now() - pending.since > KEEP_MS) pending = null;
  return pending?.drop ?? null;
};

/** What is under a point: a step's box, else a line within a few pixels, else nothing. */
export function underPoint(x: number, y: number, doc: Pick<Document, 'elementsFromPoint'> = document): { node?: string; edge?: string } {
  const node = doc.elementsFromPoint(x, y).map((e) => e.closest<HTMLElement>('.react-flow__node-asset')).find(Boolean);
  if (node?.dataset.id) return { node: node.dataset.id };
  for (const [dx, dy] of [[0, 0], [0, -12], [0, 12], [-12, 0], [12, 0]]) {
    const edge = doc.elementsFromPoint(x + dx, y + dy).map((e) => e.closest<Element>('.react-flow__edge')).find(Boolean);
    const id = edge?.getAttribute('data-testid')?.replace(/^rf__edge-/, '');
    if (id) return { edge: id };
  }
  return {};
}

const className = (type: unknown) => String(type ?? '').split('.').pop();

/** Which of the project's steps is the one that was dropped: new since, and of that kind or reading what it was dropped on. */
export function droppedStep(
  drop: MapDrop,
  steps: { id: string; key: string; type?: string }[],
  lines: { source: string; target: string }[],
): string | undefined {
  const fresh = steps.filter((s) => !drop.known.includes(s.key));
  const from = drop.after && steps.find((s) => s.key === drop.after)?.id;
  return (fresh.find((s) => drop.type && className(s.type) === className(drop.type))
    ?? fresh.find((s) => from && lines.some((l) => l.source === from && l.target === s.id)))?.key;
}

/** The setting that says what a new step reads, for a form opened from a drop. Undefined when it takes nothing. */
export function readsFrom(properties: Record<string, any> | undefined, source: string): Record<string, unknown> | undefined {
  const p = properties ?? {};
  if (p.upstream_asset_key) return { upstream_asset_key: source };
  if (p.upstream_asset_keys) {
    const list = [p.upstream_asset_keys, ...(p.upstream_asset_keys.anyOf ?? [])].some((t: any) => t?.type === 'array');
    return { upstream_asset_keys: list ? [source] : source };
  }
  if (p.left_asset_key) return { left_asset_key: source };
  return undefined;
}
