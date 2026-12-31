/** Settings a plan left open: the AI writes "TODO: path of the file" or "TODO_model" where it has to be told. */
export interface Unfinished {
  path: (string | number)[];
  key: string;
}

export const isUnfinished = (v: unknown): v is string => typeof v === 'string' && /^TODO(?![a-z])/.test(v.trim());

export function unfinished(config: unknown, path: (string | number)[] = []): Unfinished[] {
  if (isUnfinished(config)) return [{ path, key: String([...path].reverse().find((p) => typeof p === 'string') ?? '') }];
  if (Array.isArray(config)) return config.flatMap((v, i) => unfinished(v, [...path, i]));
  if (config && typeof config === 'object') return Object.entries(config).flatMap(([k, v]) => unfinished(v, [...path, k]));
  return [];
}

const WORDS: Record<string, string> = { file_path: 'the file', path: 'the file', model: 'which AI', api_key_env_var: 'the AI key', connection_string: 'the connection' };

/** What is still open, in words and each once: "the file, which AI". */
export function sayUnfinished(config: unknown): string {
  return [...new Set(unfinished(config).map((u) => WORDS[u.key] ?? u.key.replace(/_/g, ' ')))].join(', ');
}

/** The same settings with one filled in; the original stays as it was. */
export function fillIn<T>(config: T, [first, ...rest]: (string | number)[], value: string): T {
  const copy: any = Array.isArray(config) ? [...config] : { ...config };
  copy[first] = rest.length ? fillIn(copy[first], rest, value) : value;
  return copy;
}

const READS: [RegExp, string[]][] = [
  [/csv/, ['csv', 'tsv', 'txt']],
  [/excel|xlsx/, ['xlsx', 'xls', 'xlsm']],
  [/parquet/, ['parquet']],
  [/json/, ['json', 'jsonl', 'ndjson']],
];

/** The kinds of file a component reads, or none when it isn't known. */
export const readsFiles = (componentType: string): string[] => READS.find(([re]) => re.test(componentType))?.[1] ?? [];

interface Pick {
  component_type: string;
  config: Record<string, any>;
}

/** The one file a plan still has to be told, or null (none, or more than one: the question says which). */
export function openFile(picks: Pick[]): { pick: number; path: (string | number)[]; kinds: string[] } | null {
  const found = picks.flatMap((p, pick) =>
    unfinished(p.config).filter((u) => /^(file_?path|path|file|input_path|source_path)$/.test(u.key)).map((u) => ({ pick, path: u.path, kinds: readsFiles(p.component_type) })));
  return found.length === 1 ? found[0] : null;
}
