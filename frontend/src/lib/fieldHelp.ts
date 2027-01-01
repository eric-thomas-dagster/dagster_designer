// Library descriptions run to a paragraph and more. Forms show the start, and the rest on request.
const SHORT = 160;

/** The first sentence, and what follows it (empty when it's all short enough to show). */
export function splitHelp(text: string | undefined): { start: string; rest: string } {
  const t = (text ?? '').trim();
  if (t.length <= SHORT) return { start: t, rest: '' };
  // A sentence ends at . ! or ? before a capital or a quote, so "e.g. orders" doesn't end one.
  const end = t.match(/[.!?](?=\s+["'`A-Z(])/);
  let cut = end?.index !== undefined ? end.index + 1 : t.length;
  if (cut > SHORT) cut = Math.max(t.lastIndexOf(' ', SHORT), 1);
  return { start: t.slice(0, cut).trim(), rest: t.slice(cut).trim() };
}

const OPTION_LABELS: Record<string, Record<string, string>> = {
  asset_shape: { single: 'One table', multi_asset: 'A separate table for each' },
  action: { save_to_table: 'Save its messages to a table', start_runs: 'Start a job or agent for each message', send_rows: 'Send rows to it' },
  service: { azure_queue: 'Azure Storage queue', sqs: 'Amazon SQS', rabbitmq: 'RabbitMQ' },
  backfill_policy: { single_run: 'All dates in one run', multi_run: 'One run per date' },
};

export const optionLabel = (field: string, option: string) => OPTION_LABELS[field]?.[option] ?? option;
