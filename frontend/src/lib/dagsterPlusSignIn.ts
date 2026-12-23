/**
 * Sign in to Dagster+ through the system browser, the way `dg plus login` does (backend/app/services/dagster_plus_login.py).
 *
 * The backend listens on a localhost port; the Dagster+ page posts the org and a user token there once the user approves.
 * The token then goes into the OS keychain when the desktop app has one (and is only kept live in the backend), or into the
 * backend's .env otherwise -- the same split as the AI keys (lib/keySaving.ts). It is never shown or logged.
 */

/** The keychain entry / environment variable the backend reads the token from. */
export const DAGSTER_PLUS_TOKEN_ENV = 'DAGSTER_CLOUD_API_TOKEN';

export interface SignInDeps {
  start: (region: 'us' | 'eu') => Promise<{ login_id: string; url: string }>;
  status: (loginId: string) => Promise<{ status: string; error?: string | null }>;
  finish: (loginId: string, persist: boolean) => Promise<{ organization: string; region: string; token: string }>;
  persist: () => Promise<unknown>;
  cancel: (loginId: string) => Promise<void>;
  openUrl: (url: string) => Promise<void>;
  /** True when the OS keychain took the value. */
  secretSet: (name: string, value: string) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  /** Called with the Dagster+ URL, so the UI can offer it if no browser window opened. */
  onUrl?: (url: string) => void;
}

export class SignInCancelled extends Error {
  constructor() {
    super('Sign-in cancelled');
  }
}

const FAILURES: Record<string, string> = {
  expired: 'The sign-in timed out. Try again.',
  cancelled: 'Sign-in cancelled.',
  unknown: 'The sign-in was lost (did Designer restart?). Try again.',
  error: 'The sign-in failed. Try again.',
};

/**
 * Runs one browser sign-in to completion. `isCancelled` is checked between polls. Resolves with who signed in.
 */
export async function signInWithBrowser(
  region: 'us' | 'eu',
  deps: SignInDeps,
  isCancelled: () => boolean = () => false,
  { pollMs = 1000, maxPolls = 10 * 60 + 30 } = {},
): Promise<{ organization: string; region: string; keychain: boolean }> {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const { login_id, url } = await deps.start(region);
  deps.onUrl?.(url);
  await deps.openUrl(url);
  for (let i = 0; ; i++) {
    if (isCancelled()) {
      await deps.cancel(login_id).catch(() => {});
      throw new SignInCancelled();
    }
    const s = await deps.status(login_id);
    if (s.status === 'done') break;
    if (s.status !== 'pending') throw new Error(FAILURES[s.status] || FAILURES.error);
    if (i >= maxPolls) {
      await deps.cancel(login_id).catch(() => {});
      throw new Error(FAILURES.expired);
    }
    await sleep(pollMs);
  }
  // Keep it out of .env first; save it there only if the keychain won't take it.
  const done = await deps.finish(login_id, false);
  const keychain = await deps.secretSet(DAGSTER_PLUS_TOKEN_ENV, done.token).catch(() => false);
  if (!keychain) await deps.persist();
  return { organization: done.organization, region: done.region, keychain };
}

/** Adopt the sign-in `dg plus login` saved on this computer; the token goes to the keychain like a browser sign-in's. */
export async function signInWithDgCli(deps: {
  useCli: (persist: boolean) => Promise<{ organization: string; region: string; token: string }>;
  persist: () => Promise<unknown>;
  secretSet: (name: string, value: string) => Promise<boolean>;
}): Promise<{ organization: string; region: string; keychain: boolean }> {
  const done = await deps.useCli(false);
  const keychain = await deps.secretSet(DAGSTER_PLUS_TOKEN_ENV, done.token).catch(() => false);
  if (!keychain) await deps.persist();
  return { organization: done.organization, region: done.region, keychain };
}

export async function signOut(deps: { logout: () => Promise<unknown>; secretDelete: (name: string) => Promise<void> }): Promise<void> {
  await deps.secretDelete(DAGSTER_PLUS_TOKEN_ENV);
  await deps.logout();
}
