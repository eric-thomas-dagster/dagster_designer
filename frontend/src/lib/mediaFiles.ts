/** Videos and recordings a step made, so they can be played where its result is shown. */
const VIDEO = /\.(mp4|mov|webm|m4v)$/i;
const AUDIO = /\.(mp3|wav|m4a|ogg|flac)$/i;
/** With a folder in it: a name on its own says nothing about where the file is. Not a web address. */
const PATH = /^(?![a-z][a-z0-9+.-]+:\/\/).*[\\/]/i;

export interface MediaFile { path: string; kind: 'video' | 'audio'; name: string }

const media = (value: unknown, name?: unknown): MediaFile | null => {
  if (typeof value !== 'string' || !PATH.test(value)) return null;
  const kind = VIDEO.test(value) ? 'video' : AUDIO.test(value) ? 'audio' : null;
  return kind && { path: value, kind, name: typeof name === 'string' && name ? name : value.split(/[\\/]/).pop()! };
};

/** From a table: the last column that holds any, since a step adds what it makes after the columns it was given. From a value: its own file. */
export function mediaIn(data: { columns: string[]; rows: Record<string, any>[] } | null, value?: unknown): MediaFile[] {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const own = Object.values(value).map((v) => media(v)).filter((m): m is MediaFile => !!m);
    return [...new Map(own.map((m) => [m.path, m])).values()];
  }
  const column = data && [...data.columns].reverse().find((c) => data.rows.some((r) => media(r[c])));
  if (!data || !column) return [];
  const files = data.rows.map((r) => media(r[column], r.title)).filter((m): m is MediaFile => !!m);
  return [...new Map(files.map((m) => [m.path, m])).values()];
}
