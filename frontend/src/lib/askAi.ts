import { emitMenuAction } from '@/services/tauri';

/** Opens the Dagster AI bar on the map with these words in it. Nothing is sent: the person reads them first. */
let words: string | null = null;
export function askAi(text: string): void {
  words = text;
  emitMenuAction('ai:focus');
}
export function takeAskAi(): string | null {
  const now = words;
  words = null;
  return now;
}
