export interface StreamedPlan { [key: string]: unknown }

/** Reads the progress of a planner on this computer: status lines while it works, then the finished plan (or an error). */
export async function readPlanStream<T = StreamedPlan>(res: Response, onStatus: (text: string) => void): Promise<T> {
  if (!res.body) throw new Error('No response from the backend.');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffered = '';
  let plan: T | null = null;
  const handle = (line: string) => {
    if (!line.trim()) return;
    const ev = JSON.parse(line);
    if (ev.type === 'status') onStatus(ev.text);
    else if (ev.type === 'plan') plan = ev.plan as T;
    else if (ev.type === 'error') throw new Error(ev.detail || 'The planner stopped with an error.');
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffered += decoder.decode(value, { stream: true });
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? '';
    lines.forEach(handle);
  }
  handle(buffered);
  if (!plan) throw new Error('The planner finished without a plan.');
  return plan;
}

