/** Opens the map and brings some assets into view. The map may only be drawn after it was asked for. */
const EVENT = 'designer:show-on-map';
let wanted: string[] | null = null;

export function focusOnMap(assetKeys: string[]): void {
  wanted = assetKeys;
  window.dispatchEvent(new CustomEvent(EVENT));
}
/** What is still to be shown; asking takes it. */
export function takeFocusOnMap(): string[] | null {
  const now = wanted;
  wanted = null;
  return now;
}
export function onFocusOnMap(then: () => void): () => void {
  window.addEventListener(EVENT, then);
  return () => window.removeEventListener(EVENT, then);
}
