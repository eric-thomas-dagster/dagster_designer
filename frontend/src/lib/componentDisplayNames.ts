/** The human name a source was picked by ("CSV File"), so the setup form that opens next can use the same words
 * instead of the class name ("Dataframe From Csv"). Keyed by class name; filled by Add data when a card is picked. */
const names = new Map<string, string>();
const key = (componentType: string) => componentType.slice(componentType.lastIndexOf('.') + 1);

export function rememberDisplayName(componentType: string, name: string | undefined | null): void {
  if (componentType && name) names.set(key(componentType), name);
}

export function displayNameFor(componentType: string): string | undefined {
  return names.get(key(componentType));
}

/** A starting name for the data from a file path: "C:\\data\\Sales 2024.csv" -> "sales_2024". Empty when there's none. */
export function assetNameFromPath(path: unknown): string {
  if (typeof path !== 'string' || !path.trim() || path.includes('${')) return '';
  const base = path.trim().split(/[\\/]/).pop() ?? '';
  const stem = base.replace(/\.[A-Za-z0-9]+$/, '');
  const snake = stem.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!snake) return '';
  return /^[0-9]/.test(snake) ? `file_${snake}` : snake;
}
