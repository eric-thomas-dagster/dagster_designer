/** What a knowledge base holds, by document: from its last run at once, then from the store itself. */
import type { KnowledgePassage } from '@/services/api';
import { extractComponentId } from './componentId';

export const isKnowledgeBase = (componentType?: string | null) => !!componentType && extractComponentId(componentType) === 'context_engineering_pipeline';

export interface KnowledgeDoc { source: string; title: string; url: string | null; passages: number; problem?: string }

type Entry = { label: string; value: unknown };
const parsed = (metadata: Entry[] | null | undefined, label: string): any => {
  const v = metadata?.find((m) => m.label === label)?.value;
  if (typeof v !== 'string') return v;
  try { return JSON.parse(v); } catch { return undefined; }
};

/** The documents the last run recorded, with the ones that didn't get in first. Null when it recorded none. */
export function docsFromRun(metadata?: Entry[] | null): { docs: KnowledgeDoc[]; totalDocs: number; totalPassages: number } | null {
  const summary = parsed(metadata, 'document_summary');
  if (!Array.isArray(summary) || summary.length === 0) return null;
  const docs: KnowledgeDoc[] = summary.map((d: any) => ({
    source: String(d.doc_id), title: String(d.doc_id), url: /^https?:/.test(String(d.doc_id)) ? String(d.doc_id) : null, passages: Number(d.chunks) || 0,
    ...(d.status && d.status !== 'indexed' ? { problem: String(d.reason || d.status) } : {}),
  }));
  docs.sort((a, b) => Number(!!b.problem) - Number(!!a.problem));
  return {
    docs, totalDocs: Number(parsed(metadata, 'document_count')) || docs.length,
    totalPassages: Number(parsed(metadata, 'chunks_indexed') ?? parsed(metadata, 'chunks_created')) || docs.reduce((n, d) => n + d.passages, 0),
  };
}

export function docsFromStore(passages: KnowledgePassage[]): KnowledgeDoc[] {
  const docs = new Map<string, KnowledgeDoc>();
  for (const p of passages) {
    const d = docs.get(p.source);
    if (d) d.passages += 1;
    else docs.set(p.source, { source: p.source, title: p.title, url: p.url, passages: 1 });
  }
  return [...docs.values()].sort((a, b) => b.passages - a.passages || a.title.localeCompare(b.title));
}

/** Where to write each document's name on the map: in the middle of its passages, largest document first. */
export function docCentres(passages: KnowledgePassage[], places: Map<string, { x: number; y: number }>) {
  return docsFromStore(passages).map((d) => {
    const at = passages.filter((p) => p.source === d.source).map((p) => places.get(p.id)!);
    return { source: d.source, title: d.title, x: at.reduce((n, p) => n + p.x, 0) / at.length, y: at.reduce((n, p) => n + p.y, 0) / at.length };
  });
}
