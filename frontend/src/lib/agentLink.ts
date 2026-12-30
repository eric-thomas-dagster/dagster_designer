import type { From } from './claudeTask';

/** Opens the Agents page on one agent. The page may only be drawn after it was asked for. */
let wanted: string | null = null;
export function openAgent(id: string): void {
  wanted = id;
  window.dispatchEvent(new CustomEvent('designer:open-tab', { detail: 'agents' }));
}
/** The agent to open. Asking takes it, a moment later: while developing, React draws a new page twice. */
export function takeWantedAgent(): string | null {
  const now = wanted;
  if (now) setTimeout(() => { if (wanted === now) wanted = null; }, 0);
  return now;
}

let from: From | null = null;
export const BRING_EVENT = 'designer:bring-task';
/** Says that a project about to open is opened for a task, so it starts on the Agents page. */
export const expectTask = (app: From | null): void => { from = app; };
export const expectsTask = (): boolean => from !== null;
/** Opens the Agents page on "Bring over a scheduled task". The page may be on screen already, or only be drawn after this. */
export function bringTask(app: From): void {
  from = app;
  window.dispatchEvent(new CustomEvent('designer:open-tab', { detail: 'agents' }));
  window.dispatchEvent(new CustomEvent(BRING_EVENT));
}
export function takeWantedTask(): From | null {
  const now = from;
  if (now) setTimeout(() => { if (from === now) from = null; }, 0);
  return now;
}
