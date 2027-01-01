import { lazy, Suspense, type ComponentType, type ReactNode } from 'react';

/**
 * A component that loads its code the first time it renders.
 *
 *   const DbtPanel = lazyComponent(() => import('./components/DbtPanel'), 'DbtPanel');
 *
 * Each one carries its own Suspense boundary, so a screen loading its code never blanks the rest of the app (a single boundary
 * around everything would). The fallback is empty by default: the code is on local disk, so it's a flash, not a wait. A whole
 * tab is the exception (lazyPage): on a busy computer the flash can last seconds, and an empty page looks broken.
 * Props and types are the original component's.
 */
export function lazyComponent<M extends Record<string, unknown>, K extends keyof M>(
  load: () => Promise<M>,
  name: K,
  fallback: ReactNode = null,
): M[K] {
  const Lazy = lazy(() => {
    const code = (m: M) => ({ default: m[name] as ComponentType<any> });
    const here = ahead.get(load) as M | undefined;
    // Already here: answer at once. A real promise, even a settled one, makes React show the fallback and hold the page back.
    return here ? ({ then: (done: (m: unknown) => void) => done(code(here)) } as unknown as Promise<ReturnType<typeof code>>) : load().then(code);
  });
  const Wrapped = (props: Record<string, unknown>) => (
    <Suspense fallback={fallback}>
      <Lazy {...props} />
    </Suspense>
  );
  Wrapped.displayName = `Lazy(${String(name)})`;
  return Wrapped as unknown as M[K];
}

const pages: (() => Promise<unknown>)[] = [];
/** The code loadPagesAhead got, by the function that gets it. */
const ahead = new Map<() => Promise<unknown>, unknown>();

/** lazyComponent for a whole tab: says "Loading…" when the code takes longer than a blink. */
export function lazyPage<M extends Record<string, unknown>, K extends keyof M>(load: () => Promise<M>, name: K): M[K] {
  pages.push(load);
  return lazyComponent(load, name, <p role="status" className="appear-late p-6 text-sm text-gray-500">Loading…</p>);
}

/** Get every tab's code, one after the other, so the first click on a tab is as quick as the second. Without it React holds the
 *  first one back for 0.3 s, however fast the code arrives. */
export async function loadPagesAhead(): Promise<void> {
  for (const load of pages.splice(0)) await load().then((m) => ahead.set(load, m), () => {}); // the tab itself tries again, and says what is wrong
}
