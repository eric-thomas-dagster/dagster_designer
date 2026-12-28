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
