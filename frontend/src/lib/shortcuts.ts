// Every keyboard shortcut the app offers, in one place: the key handler, the Keyboard Shortcuts dialog and the
// native macOS menu all describe the same list, so what the dialog shows is what actually works.
//
// `keys` notation: "+"-joined, `mod` is Cmd on macOS and Ctrl elsewhere, then alt / shift, then the key itself
// (as KeyboardEvent.key, case-insensitive): "mod+k", "mod+alt+ArrowRight", "?".
//
// `action` is a menu-action id, the same ids the native macOS menu emits (see src-tauri/src/main.rs), so a shortcut
// and the menu item behind it run the same code. `native` marks shortcuts the macOS menu bar already owns as an
// accelerator: the desktop app on a Mac skips those in JavaScript (the menu fires them), everywhere else JavaScript does.

export type ShortcutGroup = 'Navigate' | 'Project' | 'Ask AI' | 'Help';

export interface Shortcut {
  keys: string;
  label: string;
  group: ShortcutGroup;
  action: string;
  native?: boolean;
}

/** Tab ids in Cmd/Ctrl+1..9 order: the sidebar from the top. Matches the View menu in src-tauri/src/main.rs. */
export const TAB_SHORTCUT_ORDER = [
  ['home', 'Today'], ['assets', 'Map'], ['catalog', 'Catalog'], ['templates', 'Templates'], ['ingestions', 'Ingestions'],
  ['resources', 'Connections'], ['agents', 'Agents'], ['activate', 'Activate'], ['primitives', 'Schedules & triggers'],
] as const;

export const SHORTCUTS: Shortcut[] = [
  ...TAB_SHORTCUT_ORDER.map(([id, label], i): Shortcut => ({
    keys: `mod+${i + 1}`, label: `Go to ${label}`, group: 'Navigate', action: `view:${id}`, native: true,
  })),
  { keys: 'mod+alt+ArrowRight', label: 'Next section', group: 'Navigate', action: 'view:next' },
  { keys: 'mod+alt+ArrowLeft', label: 'Previous section', group: 'Navigate', action: 'view:prev' },
  { keys: 'mod+,', label: 'Settings', group: 'Navigate', action: 'app:settings', native: true },
  { keys: 'mod+n', label: 'New project', group: 'Project', action: 'project:new', native: true },
  { keys: 'mod+o', label: 'Open project', group: 'Project', action: 'project:open', native: true },
  { keys: 'mod+s', label: 'Save project', group: 'Project', action: 'project:save', native: true },
  { keys: 'mod+k', label: 'Find anything', group: 'Navigate', action: 'app:search' },
  { keys: 'mod+j', label: 'Ask Dagster AI', group: 'Ask AI', action: 'ai:focus' },
  { keys: 'mod+/', label: 'Keyboard shortcuts', group: 'Help', action: 'help:shortcuts', native: true },
  { keys: '?', label: 'Keyboard shortcuts', group: 'Help', action: 'help:shortcuts' },
];

export interface KeyLike {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

interface Parsed { mod: boolean; alt: boolean; shift: boolean; key: string }

export function parseKeys(keys: string): Parsed {
  // A bare "+" is not a key we use, so splitting on "+" is safe.
  const parts = keys.split('+');
  const key = parts[parts.length - 1].toLowerCase();
  const mods = new Set(parts.slice(0, -1).map((p) => p.toLowerCase()));
  return { mod: mods.has('mod'), alt: mods.has('alt'), shift: mods.has('shift'), key };
}

function matches(e: KeyLike, keys: string, isMac: boolean): boolean {
  const p = parseKeys(keys);
  if (e.key.toLowerCase() !== p.key) return false;
  const hasMod = isMac ? e.metaKey : e.ctrlKey;
  // The other platform's modifier means a different shortcut (Ctrl on a Mac is not Cmd).
  const strayMod = isMac ? e.ctrlKey : e.metaKey;
  if (hasMod !== p.mod || strayMod || e.altKey !== p.alt) return false;
  // Shift is part of how "?" is typed, so it only has to match for letter/digit shortcuts.
  return p.key === '?' ? true : e.shiftKey === p.shift;
}

export function shortcutForEvent(e: KeyLike, isMac: boolean): Shortcut | null {
  return SHORTCUTS.find((s) => matches(e, s.keys, isMac)) ?? null;
}

const MAC_SYMBOLS: Record<string, string> = { mod: '⌘', alt: '⌥', shift: '⇧' };
const KEY_NAMES: Record<string, string> = { arrowright: '→', arrowleft: '←', arrowup: '↑', arrowdown: '↓', escape: 'Esc' };

/** Display parts for a shortcut: ["⌘", "K"] on a Mac, ["Ctrl", "K"] elsewhere. */
export function keyParts(keys: string, isMac: boolean): string[] {
  const p = parseKeys(keys);
  const out: string[] = [];
  if (p.mod) out.push(isMac ? MAC_SYMBOLS.mod : 'Ctrl');
  if (p.alt) out.push(isMac ? MAC_SYMBOLS.alt : 'Alt');
  if (p.shift) out.push(isMac ? MAC_SYMBOLS.shift : 'Shift');
  out.push(KEY_NAMES[p.key] ?? p.key.toUpperCase());
  return out;
}

/** Whether a keypress target is somewhere the user is typing, where bare-key shortcuts like "?" must not fire. */
export function isTypingTarget(t: EventTarget | null): boolean {
  const el = t as HTMLElement | null;
  if (!el || !el.tagName) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable === true;
}

/** The next/previous id in `order`, wrapping; `skip` ids are passed over. Unknown `current` starts from the first. */
export function cycleTab(order: readonly string[], current: string, dir: 1 | -1, skip: ReadonlySet<string> = new Set()): string {
  const usable = order.filter((id) => !skip.has(id));
  if (usable.length === 0) return current;
  const i = usable.indexOf(current);
  if (i === -1) return usable[dir === 1 ? 0 : usable.length - 1];
  return usable[(i + dir + usable.length) % usable.length];
}
