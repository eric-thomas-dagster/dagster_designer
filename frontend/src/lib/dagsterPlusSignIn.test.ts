import { describe, it, expect } from 'vitest';
import { signInWithBrowser, signOut, SignInCancelled, DAGSTER_PLUS_TOKEN_ENV, type SignInDeps } from './dagsterPlusSignIn';

function fakeDeps(statuses: string[], keychain: boolean) {
  const calls: string[] = [];
  const stored: Record<string, string> = {};
  let i = 0;
  const deps: SignInDeps = {
    start: async (region) => { calls.push(`start:${region}`); return { login_id: 'L1', url: 'https://dagster.cloud?next=x' }; },
    status: async () => ({ status: statuses[Math.min(i++, statuses.length - 1)] }),
    finish: async (id, persist) => { calls.push(`finish:${id}:${persist}`); return { organization: 'acme', region: 'us', token: 'user:t' }; },
    persist: async () => { calls.push('persist'); },
    cancel: async (id) => { calls.push(`cancel:${id}`); },
    openUrl: async (url) => { calls.push(`open:${url}`); },
    secretSet: async (name, value) => { if (keychain) stored[name] = value; return keychain; },
    sleep: async () => {},
  };
  return { deps, calls, stored };
}

describe('signInWithBrowser', () => {
  it('opens the browser, waits, and puts the token in the keychain without saving it to .env', async () => {
    const { deps, calls, stored } = fakeDeps(['pending', 'pending', 'done'], true);
    const r = await signInWithBrowser('us', deps);
    expect(r).toEqual({ organization: 'acme', region: 'us', keychain: true });
    expect(calls).toEqual(['start:us', 'open:https://dagster.cloud?next=x', 'finish:L1:false']);
    expect(stored[DAGSTER_PLUS_TOKEN_ENV]).toBe('user:t');
  });

  it('falls back to saving it in the backend when there is no keychain', async () => {
    const { deps, calls } = fakeDeps(['done'], false);
    const r = await signInWithBrowser('eu', deps);
    expect(r.keychain).toBe(false);
    expect(calls).toContain('persist');
  });

  it('reports an expired sign-in', async () => {
    const { deps } = fakeDeps(['pending', 'expired'], true);
    await expect(signInWithBrowser('us', deps)).rejects.toThrow(/timed out/);
  });

  it('cancels the backend attempt when the user cancels', async () => {
    const { deps, calls } = fakeDeps(['pending'], true);
    let n = 0;
    await expect(signInWithBrowser('us', deps, () => ++n > 2)).rejects.toBeInstanceOf(SignInCancelled);
    expect(calls).toContain('cancel:L1');
    expect(calls.some((c) => c.startsWith('finish'))).toBe(false);
  });

  it('gives up after the poll limit', async () => {
    const { deps, calls } = fakeDeps(['pending'], true);
    await expect(signInWithBrowser('us', deps, undefined, { pollMs: 0, maxPolls: 3 })).rejects.toThrow(/timed out/);
    expect(calls).toContain('cancel:L1');
  });
});

describe('signOut', () => {
  it('removes the keychain entry and signs the backend out', async () => {
    const calls: string[] = [];
    await signOut({ secretDelete: async (n) => { calls.push(`delete:${n}`); }, logout: async () => { calls.push('logout'); } });
    expect(calls).toEqual([`delete:${DAGSTER_PLUS_TOKEN_ENV}`, 'logout']);
  });
});

describe('signInWithDgCli', () => {
  it('adopts dg\'s sign-in, keychain first, .env only as a fallback', async () => {
    const { signInWithDgCli } = await import('./dagsterPlusSignIn');
    const calls: string[] = [];
    const deps = {
      useCli: async (persist: boolean) => { calls.push(`use:${persist}`); return { organization: 'acme', region: 'us', token: 'user:t' }; },
      persist: async () => { calls.push('persist'); },
      secretSet: async (name: string, value: string) => { calls.push(`secret:${name}:${value}`); return true; },
    };
    expect(await signInWithDgCli(deps)).toEqual({ organization: 'acme', region: 'us', keychain: true });
    expect(calls).toEqual(['use:false', 'secret:DAGSTER_CLOUD_API_TOKEN:user:t']);
    calls.length = 0;
    expect((await signInWithDgCli({ ...deps, secretSet: async () => false })).keychain).toBe(false);
    expect(calls).toEqual(['use:false', 'persist']);
  });
});
