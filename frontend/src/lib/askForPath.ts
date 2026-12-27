/** Opens the in-page "choose a file or folder" window (components/LocalFilePicker) from anywhere, and waits for the answer. */
export interface PathQuestion {
  kind: 'file' | 'directory';
  title?: string;
  filters?: { name: string; extensions: string[] }[];
  /** Where to begin: what the field holds now. */
  startAt?: string;
}

let asker: ((q: PathQuestion) => Promise<string | null>) | null = null;

export function registerPathAsker(fn: (q: PathQuestion) => Promise<string | null>): () => void {
  asker = fn;
  return () => {
    if (asker === fn) asker = null;
  };
}

export function askForPath(q: PathQuestion): Promise<string | null> {
  return asker ? asker(q) : Promise.resolve(null);
}
