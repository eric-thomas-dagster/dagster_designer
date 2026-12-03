import { describe, expect, it } from 'vitest';
import { readPlanStream } from './planStream';

function streamOf(chunks: string[]): Response {
  const enc = new TextEncoder();
  return new Response(new ReadableStream({ start(c) { chunks.forEach((x) => c.enqueue(enc.encode(x))); c.close(); } }));
}

describe('readPlanStream', () => {
  it('reports status lines then returns the plan, even when lines are split across chunks', async () => {
    const seen: string[] = [];
    const res = streamOf(['{"type":"status","text":"Reading a.sql"}\n{"type":"sta', 'tus","text":"Writing up the plan"}\n{"type":"plan","plan":{"picks":[]}}\n']);
    expect(await readPlanStream(res, (t) => seen.push(t))).toEqual({ picks: [] });
    expect(seen).toEqual(['Reading a.sql', 'Writing up the plan']);
  });

  it('throws the error the backend sent', async () => {
    await expect(readPlanStream(streamOf(['{"type":"error","detail":"Claude Code failed: boom"}\n']), () => {})).rejects.toThrow('Claude Code failed: boom');
  });

  it('throws when the stream ends with no plan', async () => {
    await expect(readPlanStream(streamOf(['{"type":"status","text":"x"}\n']), () => {})).rejects.toThrow('without a plan');
  });
});
