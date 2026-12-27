// Helpers for the optional Tauri desktop shell. Everything here is a no-op
// when the app is running as a plain web page (e.g. `vite dev`, or a normal
// browser deploy) so the rest of the codebase doesn't need to branch on it.

export const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

/**
 * 'windows' | 'macos' | 'linux' | ... -- null outside Tauri (there's no
 * concept of "the OS" for a plain browser tab). Used to render a custom
 * Windows-style title bar (minimize/maximize/close buttons) alongside our
 * own header, since Windows has no macOS-style "overlay" title bar mode --
 * decorations are either a full native title bar (which then visually
 * duplicates our own header right below it) or none at all, and we want
 * the latter plus our own drawn controls, matching how VS Code/Windows
 * Terminal do this.
 */
export async function getPlatform(): Promise<string | null> {
  if (!isTauri) return null;
  try {
    const { platform } = await import('@tauri-apps/plugin-os');
    return platform();
  } catch {
    return null;
  }
}

/** Minimize the main window. No-op outside Tauri. */
export async function minimizeWindow(): Promise<void> {
  if (!isTauri) return;
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().minimize();
}

/** Toggle maximize/restore on the main window. No-op outside Tauri. */
export async function toggleMaximizeWindow(): Promise<void> {
  if (!isTauri) return;
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().toggleMaximize();
}

/** Whether the main window is currently maximized. False outside Tauri. */
export async function isWindowMaximized(): Promise<boolean> {
  if (!isTauri) return false;
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  return getCurrentWindow().isMaximized();
}

/** Close the main window -- goes through the same quit-requested flow as
 *  the red button / Cmd+Q (see onQuitRequested), not an immediate exit. */
export async function closeWindow(): Promise<void> {
  if (!isTauri) return;
  const { getCurrentWindow } = await import('@tauri-apps/api/window');
  await getCurrentWindow().close();
}

/** 'granted' | 'denied' | 'default' (never asked), or 'unsupported' where there is no such thing. The desktop app asks by itself. */
export type AlertPermission = NotificationPermission | 'unsupported';

export function alertPermission(): AlertPermission {
  if (isTauri) return 'granted';
  return typeof window !== 'undefined' && 'Notification' in window && window.isSecureContext ? Notification.permission : 'unsupported';
}

/** Has the browser ask whether we may show alerts. Must come from a click. */
export async function askToAlert(): Promise<AlertPermission> {
  if (alertPermission() !== 'default') return alertPermission();
  try {
    return await Notification.requestPermission();
  } catch {
    return alertPermission();
  }
}

/**
 * Shows a desktop notification: the system's own in the desktop app, the browser's elsewhere (once allowed). Says whether it was
 * sent. Callers also show an in-app message (via `notify`), so not being allowed loses nothing. `id` keeps two open tabs from
 * showing the same one twice. `onClick` only works in the browser: the desktop plugin doesn't report clicks.
 */
export async function sendNativeNotification(title: string, body: string, opts: { id?: string; onClick?: () => void } = {}): Promise<boolean> {
  try {
    if (!isTauri) {
      if (alertPermission() !== 'granted') return false;
      const shown = new Notification(title, { body, tag: opts.id });
      shown.onclick = () => { window.focus(); shown.close(); opts.onClick?.(); };
      return true;
    }
    const { isPermissionGranted, requestPermission, sendNotification } = await import(
      '@tauri-apps/plugin-notification'
    );
    const granted = (await isPermissionGranted()) || (await requestPermission()) === 'granted';
    if (granted) sendNotification({ title, body });
    return granted;
  } catch {
    // Not available for some reason: the in-app message the caller also shows is enough.
    return false;
  }
}

/**
 * Opens the native OS folder picker (Finder on macOS, Explorer on Windows,
 * whatever GTK/portal dialog on Linux) and returns the chosen absolute
 * path, or null if the user canceled or this isn't running under Tauri.
 * Browsers can't offer this for arbitrary filesystem paths (the File
 * System Access API is Chromium-only and still won't hand back a plain
 * absolute path), so outside Tauri callers should keep the manual text
 * input as the only option.
 */
export async function pickDirectory(title?: string): Promise<string | null> {
  if (!isTauri) return null;
  try {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const result = await open({ directory: true, multiple: false, title });
    return typeof result === 'string' ? result : null;
  } catch {
    return null;
  }
}

/**
 * Opens the native OS file picker and returns the chosen absolute path,
 * or null if the user canceled or this isn't running under Tauri. Same
 * "only Tauri can do this" reasoning as pickDirectory -- used for a
 * single-file field (a credentials JSON, a specific CSV/video file)
 * rather than a folder/glob.
 */
export async function pickFile(opts?: { title?: string; filters?: { name: string; extensions: string[] }[] }): Promise<string | null> {
  if (!isTauri) return null;
  try {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const result = await open({ directory: false, multiple: false, title: opts?.title, filters: opts?.filters });
    return typeof result === 'string' ? result : null;
  } catch {
    return null;
  }
}

/**
 * Opens a URL in the system's default browser. Outside Tauri, this is
 * just `window.open(url, '_blank')` -- but inside Tauri's WKWebView,
 * `window.open` doesn't reliably open the OS browser (it's swallowed or
 * opens a chromeless in-app window depending on platform), so it needs
 * the opener plugin instead.
 */
export async function openExternalUrl(url: string): Promise<void> {
  if (!isTauri) {
    window.open(url, '_blank');
    return;
  }
  try {
    const { openUrl } = await import('@tauri-apps/plugin-opener');
    await openUrl(url);
  } catch {
    window.open(url, '_blank');
  }
}

/**
 * The folder new projects are created in (see src-tauri/src/main.rs's
 * resolve_projects_dir) -- defaults to ~/Documents/Dagster Designer, but
 * the user can point it elsewhere from Settings. Outside Tauri there's no
 * such concept (the backend isn't spawned by this process), so this
 * returns null.
 */
export async function getProjectsDir(): Promise<string | null> {
  if (!isTauri) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<string>('get_projects_dir');
  } catch {
    return null;
  }
}

/**
 * Changes the projects folder and restarts the backend pointed at it --
 * takes a few seconds (the same as a normal app launch) while the backend
 * comes back up. Existing projects aren't moved; they just stop showing up
 * until/unless that folder is pointed back to. Throws on failure (e.g. the
 * chosen folder isn't writable), so callers should catch and surface it.
 */
export async function setProjectsDir(path: string): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('set_projects_dir', { path });
}

/**
 * Stores an API key in the OS keychain (macOS Keychain, Windows Credential Manager, the Linux secret service) through the
 * desktop shell. Returns false when it couldn't -- not the desktop app, or no usable keychain on this machine -- so the
 * caller can fall back to saving it the old way. The shell never lets the page read a key back.
 */
export async function secretSet(name: string, value: string): Promise<boolean> {
  if (!isTauri) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('secret_set', { name, value });
    return true;
  } catch {
    return false;
  }
}

/** Shows a file or folder in Finder / Explorer / the file manager. Throws if it can't. */
export async function revealInFileManager(path: string): Promise<void> {
  if (!isTauri) throw new Error('Only available in the desktop app');
  const { revealItemInDir } = await import('@tauri-apps/plugin-opener');
  await revealItemInDir(path);
}

/** Opens a file in its default app (Excel for a CSV, ...). Throws if it can't. */
export async function openFilePath(path: string): Promise<void> {
  if (!isTauri) throw new Error('Only available in the desktop app');
  const { openPath } = await import('@tauri-apps/plugin-opener');
  await openPath(path);
}

export type EditorId = 'code' | 'cursor';

/** Opens a folder in VS Code or Cursor. Throws a readable message when the editor isn't installed. */
export async function openInEditor(editor: EditorId, path: string): Promise<void> {
  if (!isTauri) throw new Error('Only available in the desktop app');
  const { invoke } = await import('@tauri-apps/api/core');
  try {
    await invoke('open_in_editor', { editor, path });
  } catch (e) {
    throw new Error(typeof e === 'string' ? e : (e as Error)?.message || 'Could not open the editor');
  }
}

/**
 * Files or folders dragged onto the window from Finder / Explorer. The page can't see native drops itself, so the shell
 * reports them (with absolute paths). Returns an unsubscribe function; a no-op outside the desktop app.
 */
export async function onFileDrop(handlers: { onEnter?: () => void; onLeave?: () => void; onDrop: (paths: string[]) => void }): Promise<() => void> {
  if (!isTauri) return () => {};
  const { getCurrentWebview } = await import('@tauri-apps/api/webview');
  return getCurrentWebview().onDragDropEvent((event) => {
    const p = event.payload;
    if (p.type === 'enter') handlers.onEnter?.();
    else if (p.type === 'leave') handlers.onLeave?.();
    else if (p.type === 'drop') {
      handlers.onLeave?.();
      handlers.onDrop(p.paths);
    }
  });
}

/** Whether the OS keychain works on this machine (desktop app only). */
export async function secretsAvailable(): Promise<boolean> {
  if (!isTauri) return false;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<boolean>('secrets_available');
  } catch {
    return false;
  }
}

/** Removes an API key from the OS keychain. Best effort: a missing key or keychain is not an error. */
export async function secretDelete(name: string): Promise<void> {
  if (!isTauri) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('secret_delete', { name });
  } catch {
    /* nothing to remove, or no keychain */
  }
}

/**
 * Subscribes to "menu-action" events emitted by the native menu bar (see
 * src-tauri/src/main.rs). No-op outside Tauri. Returns an unsubscribe
 * function, mirroring `@tauri-apps/api/event`'s own `listen()`.
 */
export async function onMenuAction(handler: (id: string) => void): Promise<() => void> {
  // In-page shortcuts (see lib/shortcuts.ts) feed the same listeners as the native menu, so a keypress and the menu item
  // behind it run the same code, and they work in a plain browser and on Windows, which have no native menu.
  localMenuListeners.add(handler);
  const removeLocal = () => { localMenuListeners.delete(handler); };
  if (!isTauri) return removeLocal;
  try {
    const { listen } = await import('@tauri-apps/api/event');
    const unlisten = await listen<string>('menu-action', (event) => handler(event.payload));
    return () => { removeLocal(); unlisten(); };
  } catch {
    return removeLocal;
  }
}

const localMenuListeners = new Set<(id: string) => void>();

/** Run a menu action from inside the page, exactly as if the native menu had sent it. */
export function emitMenuAction(id: string): void {
  [...localMenuListeners].forEach((l) => l(id));
}

/**
 * Subscribes to "quit-requested" events, fired instead of quitting outright
 * whenever the user closes the window / hits Cmd+Q / picks Dock > Quit (see
 * src-tauri/src/main.rs) so the frontend gets a chance to confirm first when
 * there are unsaved edits. No-op outside Tauri. Returns an unsubscribe
 * function, mirroring `onMenuAction`.
 */
export async function onQuitRequested(handler: () => void): Promise<() => void> {
  if (!isTauri) return () => {};
  try {
    const { listen } = await import('@tauri-apps/api/event');
    const unlisten = await listen('quit-requested', () => handler());
    return unlisten;
  } catch {
    return () => {};
  }
}

/**
 * Actually tears down the backend and exits -- the other half of
 * quit-requested. Only call this once the frontend has decided it's safe to
 * quit (nothing unsaved, or the user confirmed anyway).
 */
export async function confirmQuit(): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('confirm_quit');
}

/**
 * Fires the handler once when the Rust backend emits "backend-ready" -- i.e.
 * the Python/uv backend is accepting TCP connections. On fast starts (warm uv
 * cache, backend already running) this fires almost immediately; on a first
 * install it can take 30–120 s while uv downloads Python + packages.
 * No-op outside Tauri (web dev mode talks to a separately running backend).
 * Returns an unsubscribe function.
 */
export async function onBackendReady(handler: () => void): Promise<() => void> {
  if (!isTauri) return () => {};
  try {
    const { listen } = await import('@tauri-apps/api/event');
    const unlisten = await listen('backend-ready', () => handler());
    return unlisten;
  } catch {
    return () => {};
  }
}

/**
 * `dagster-designer://` links opened from outside the app (a browser, Slack, a README). Delivers each raw URL to `handler`, both
 * links that launched the app and ones that arrive while it runs. A no-op outside the desktop app.
 */
export async function onDeepLink(handler: (url: string) => void): Promise<() => void> {
  if (!isTauri) return () => {};
  const { getCurrent, onOpenUrl } = await import('@tauri-apps/plugin-deep-link');
  const launched = await getCurrent().catch(() => null);
  launched?.forEach(handler);
  return onOpenUrl((urls) => urls.forEach(handler));
}

/** Shows a tray icon and keeps the app running there when its window is closed. Desktop app only; best effort. */
export async function setBackgroundMode(enabled: boolean): Promise<void> {
  if (!isTauri) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('set_background_mode', { enabled });
  } catch {
    // An older shell without the command just keeps its old behaviour.
  }
}

/** The desktop app's own version (0.1.<build number>); null in a plain browser. */
export async function getAppVersion(): Promise<string | null> {
  if (!isTauri) return null;
  try {
    const { getVersion } = await import('@tauri-apps/api/app');
    return await getVersion();
  } catch {
    return null;
  }
}

/**
 * Project folders the OS hands to the desktop app: `designer .` in a terminal, a jump-list / Dock / tray / Open Recent entry,
 * a folder dropped on the Dock icon, or the app launched with a folder argument. Folders that arrived before the page was ready
 * are delivered first, then each new one as it comes. A no-op outside the desktop app.
 */
export async function onOpenProjectPath(handler: (path: string) => void): Promise<() => void> {
  if (!isTauri) return () => {};
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const { listen } = await import('@tauri-apps/api/event');
    const unlisten = await listen<string>('open-project-path', (event) => handler(event.payload));
    const pending = await invoke<string[]>('take_pending_open_paths').catch(() => [] as string[]);
    pending.forEach(handler);
    return unlisten;
  } catch {
    return () => {};
  }
}

export interface RecentProject {
  path: string;
  name: string;
}

/** Puts a project at the top of Open Recent (menu bar, Dock, jump list, tray). Best effort; desktop app only. */
export async function noteRecentProject(path: string, name: string): Promise<void> {
  if (!isTauri) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('note_recent_project', { path, name });
  } catch {
    // An older shell without the command just has no recent list.
  }
}

/** The recent projects, newest first. Empty outside the desktop app. */
export async function getRecentProjects(): Promise<RecentProject[]> {
  if (!isTauri) return [];
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    return await invoke<RecentProject[]>('get_recent_projects');
  } catch {
    return [];
  }
}

export async function clearRecentProjects(): Promise<void> {
  if (!isTauri) return;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    await invoke('clear_recent_projects');
  } catch {
    /* nothing to clear */
  }
}

/** Opens a recent project the same way the native Open Recent menu does (it comes back as an open-project-path event). */
export async function openRecentProject(path: string): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('open_recent_project', { path });
}

/** Offers to install the `designer` terminal command (the shell shows its own confirmation and result). Desktop app only. */
export async function installCliCommand(): Promise<void> {
  if (!isTauri) return;
  const { invoke } = await import('@tauri-apps/api/core');
  await invoke('install_cli_command');
}
