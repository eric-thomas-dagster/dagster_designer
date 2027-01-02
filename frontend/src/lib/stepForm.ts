/** A step's form for people who don't know the component: what it needs first, in plain words, and the rest tucked away. */
import { classifyGenericField, prettifyFieldName, type GenericFieldGroupKey } from './genericFields';
import { visibleWhenRules } from './fieldVisibility';
import { componentTypeWords } from './simpleMode';

type Props = Record<string, any>;

const NAMES = ['asset_name', 'asset_key', 'sensor_name', 'schedule_name', 'job_name', 'check_name'];
const INPUTS = /^(source|asset_keys?|(?!additional).*_asset_keys?)$/;
const CREDENTIAL = /(_env_var|^api_key|^password|^username|^user|^host|^account|token|secret)$/;
/** Settings about how a step runs. Fine to change, never the first thing to ask. */
const PLUMBING = /(timeout|retr(y|ies)|interval|batch|chunk|poll|verify|^reset_|default_status|log_|^max_|dry_run|^on_|strict|encoding|_format$|metadata|cache|parallel|concurren|persist|^hash_|prefix|suffix|io_manager|resource_key)/;
/** What a step is about, even when its author left it optional. */
const POINT = /^(on|by|how|columns?|group_by|sort_by|query|sql|prompt|method)$/;
/** A form with few required fields still shows this many, so it says what the step can do. */
const ENOUGH = 4;

export interface FormParts {
  main: string[];
  /** Sign-in fields a saved connection takes the place of. */
  signIn: string[];
  more: string[];
  groups: Partial<Record<GenericFieldGroupKey, string[]>>;
}

const empty = (v: unknown) => v === undefined || v === null || v === '' || (typeof v === 'object' && Object.keys(v as object).length === 0);

/**
 * Sorts a component's fields into what to show first, more settings, and the settings every step has.
 * `saved` is what the step had when the form opened. It isn't what is being typed: a field must not move while in use.
 */
export function arrangeFields(properties: Props, required: string[], saved: Props = {}, special: (name: string) => boolean = () => false,
  connection: (name: string) => boolean = () => false): FormParts {
  const parts: FormParts = { main: [], signIn: [], more: [], groups: {} };
  const own: string[] = [];
  for (const name of Object.keys(properties)) {
    const group = special(name) ? null : classifyGenericField(name);
    if (group && !required.includes(name)) (parts.groups[group] ??= []).push(name);
    else own.push(name);
  }
  const changed = (n: string) => !empty(saved[n]) && JSON.stringify(saved[n]) !== JSON.stringify(properties[n]?.default);
  const credential = (n: string) => CREDENTIAL.test(n) && !/^hash_|^destination_/.test(n);
  if (own.some(connection)) {
    parts.signIn = own.filter((n) => credential(n) && !required.includes(n) && !special(n));
    own.splice(0, own.length, ...own.filter((n) => !parts.signIn.includes(n)));
  }
  const needed = (n: string) => required.includes(n) || special(n) || INPUTS.test(n) || POINT.test(n) || credential(n) || changed(n)
    || !!properties[n]?.['x-dagster-required-when'] || !!properties[n]?.['x-dagster-required-unless'];
  const first = new Set(own.filter(needed));
  let room = ENOUGH - first.size;
  for (const n of own) {
    if (room <= 0) break;
    if (first.has(n) || PLUMBING.test(n) || visibleWhenRules(properties[n]).length || /json|jinja|regex/i.test(n)) continue;
    first.add(n);
    room -= 1;
  }
  // A field that belongs to a choice stays next to it, wherever the choice is.
  for (let again = true; again;) {
    again = false;
    for (const n of own) if (!first.has(n) && visibleWhenRules(properties[n]).some((r) => first.has(r.field))) { first.add(n); again = true; }
  }
  const rank = (n: string) => (NAMES.includes(n) && required.includes(n) ? 0 : INPUTS.test(n) || n === 'file_path' ? 1 : special(n) ? 2 : required.includes(n) ? 3 : 4);
  parts.main = own.filter((n) => first.has(n) && !visibleWhenRules(properties[n]).length).sort((a, b) => rank(a) - rank(b));
  // Dependents go right after the field they depend on.
  for (const n of own.filter((o) => first.has(o) && !parts.main.includes(o))) {
    const at = Math.max(...visibleWhenRules(properties[n]).map((r) => parts.main.indexOf(r.field)));
    let end = at + 1;
    while (at >= 0 && end < parts.main.length && visibleWhenRules(properties[parts.main[end]]).some((r) => r.field === parts.main[at])) end += 1;
    parts.main.splice(at < 0 ? parts.main.length : end, 0, n);
  }
  parts.more = own.filter((n) => !first.has(n));
  return parts;
}

const WORDS: Record<string, { label: string; help?: string }> = {
  asset_name: { label: 'Name', help: 'What to call the result, for example clean_orders.' },
  upstream_asset_key: { label: 'Reads from', help: 'The step whose result this one works on.' },
  upstream_asset_keys: { label: 'Reads from', help: 'The steps whose results this one works on.' },
  left_asset_key: { label: 'First table', help: 'The step it comes from.' },
  right_asset_key: { label: 'Second table', help: 'The step it comes from.' },
  additional_asset_keys: { label: 'More tables' },
  ascending: { label: 'Smallest first', help: 'A to Z, lowest or oldest first. Untick to turn it around.' },
  na_position: { label: 'Where blank values go' },
  sensor_name: { label: 'Name', help: 'What to call this trigger.' },
  job_name: { label: 'Name of the job' },
  teams_team_id: { label: 'Team', help: 'Its ID. In Teams, open the ⋯ menu of the team and choose Get link: the ID is the groupId in that link.' },
  teams_channel_id: { label: 'Channel', help: 'Its ID, which starts with 19: and is part of the link you get with Get link to channel.' },
  approve_emoji: { label: 'Emoji for yes', help: 'Its name in Slack, without the colons. ✅ is white_check_mark, and 👍 is +1.' },
  reject_emoji: { label: 'Emoji for no', help: 'Its name in Slack, without the colons. ❌ is x, and 👎 is -1.' },
  approve_reaction: { label: 'Reaction for yes', help: 'Teams has six: like, heart, laugh, surprised, sad and angry.' },
  reject_reaction: { label: 'Reaction for no', help: 'Teams has six: like, heart, laugh, surprised, sad and angry.' },
  approve_reply_keyword: { label: 'Word for yes', help: 'Only when people answer by writing a reply. Capitals make no difference.' },
  reject_reply_keyword: { label: 'Word for no', help: 'Only when people answer by writing a reply. Capitals make no difference.' },
  ping_users_on_post: { label: 'Who gets a notification', help: 'They are mentioned in the message.' },
  timeout_hours: { label: 'Wait for an answer (hours)', help: 'It keeps waiting when left empty.' },
  escalate_slack_user: { label: 'Who to remind', help: 'The person to mention in Slack when nobody answers in time.' },
  escalate_teams_user: { label: 'Who to remind', help: 'The user ID of the person to mention when nobody answers in time.' },
  approval_dir: { label: 'Folder for the answers' },
  bucket_resource_key: { label: 'Cloud storage connection', help: 'Only when it’s in cloud storage. Empty: the sign-in of the computer it runs on.' },
  run_request_asset_selection: { label: 'What runs after a yes', help: 'The steps to start. After a no, nothing starts.' },
  description: { label: 'Description', help: 'A note for people looking at this step.' },
  owners: { label: 'Who looks after it', help: 'Email addresses, or team names written like team:analytics.' },
  asset_tags: { label: 'Tags', help: 'Labels with a value, for example domain: finance.' },
  kinds: { label: 'Labels on its box', help: 'For example snowflake or python. They are picked for you when left empty.' },
  group_name: { label: 'Group', help: 'Steps in the same group sit together on the map.' },
  deps: { label: 'Runs after', help: 'Steps that have to finish before this one starts. No data is passed along.' },
  column_lineage: { label: 'Where each column comes from', help: 'For each new column, the columns it is made from.' },
  include_preview_metadata: { label: 'Keep a preview of the result', help: 'Saves a few rows with each run, so you can look at them later.' },
  preview_rows: { label: 'Rows in the preview', help: 'A long table shows a random pick of its rows.' },
  pool: { label: 'Shared limit', help: 'Steps with the same limit name take turns. How many run at once is set in Dagster.' },
  freshness_max_lag_minutes: { label: 'Out of date after (minutes)', help: "Marks the result as late when it hasn't been refreshed for this long." },
  freshness_cron: { label: 'Should be ready by', help: 'A schedule (cron), for example 0 9 * * 1-5 for weekdays at 9am.' },
  retry_policy_max_retries: { label: 'Times to try again', help: 'Helps when a connection drops or a service is busy.' },
  retry_policy_delay_seconds: { label: 'Seconds between tries' },
  retry_policy_backoff: { label: 'Wait longer each time', help: 'linear adds the same wait each time. exponential doubles it.' },
  partition_type: { label: 'Split by', help: 'Work in parts, so you can run one day (or one region) at a time.' },
  partition_start: { label: 'First date', help: 'The first day to include, for example 2024-01-01.' },
  partition_values: { label: 'Values to split by', help: 'Separate them with commas, for example north, south, west.' },
  partition_date_column: { label: 'Date column', help: 'The column that says which date a row belongs to.' },
  partition_static_column: { label: 'Column with the value', help: 'The column that says which value a row belongs to, for example region.' },
  partition_static_dim: { label: 'Name for the values', help: 'What the values are, for example region.' },
  partition_timezone: { label: 'Time zone', help: 'For example America/New_York. UTC when left empty.' },
  partition_end_offset: { label: 'Extra parts at the end', help: '0 stops at the last finished day (or week, or month). 1 includes the one in progress.' },
  partition_cron_schedule: { label: 'Your schedule', help: 'One part for each time on this schedule (cron), for example 0 0 * * 1-5 for weekdays only.' },
  partition_cron_fmt: { label: 'How dates are written', help: 'Only change this when there is more than one part a day.' },
  dynamic_partition_name: { label: 'Name of the changing list', help: 'For values that are added while the project runs, for example customers.' },
  backfill_policy: { label: 'Filling in past dates', help: 'single_run does all of them in one run. multi_run uses a run for each.' },
  backfill_policy_max_partitions_per_run: { label: 'Dates in each run', help: 'Used when filling in past dates with multi_run. 1 when left empty.' },
  hash_columns: { label: 'Columns to scramble', help: 'For personal data: each value becomes a code, and the same value always gets the same code.' },
  hash_salt_env_var: { label: 'Saved secret for scrambling', help: 'Scrambling columns needs a secret, so nobody can work the values back out.' },
  exclude_columns: { label: 'Columns to leave out', help: 'These never reach the place the data is saved.' },
  max_rows_per_resource: { label: 'Most rows to load', help: 'Good for a first try. Everything is loaded when left empty.' },
  dataset_name: { label: 'Schema to save in', help: "The schema or dataset in your database. Uses the step's name when left empty." },
  write_disposition: { label: 'What to do with old rows', help: 'append adds to them, replace starts over, merge updates the ones that match.' },
  on_schema_change: { label: 'When columns change' },
  destination_file_format: { label: 'File type', help: 'csv, jsonl or parquet. Used when saving as files.' },
  bucket_url: { label: 'Where to save the files', help: 'For example s3://my-bucket/path, or a folder on this computer: file:///path.' },
  partition_dimensions: { label: 'Split by several things', help: 'For more than one split at once. Used in place of Split by.' },
  fields_map: { label: 'Which column goes where' },
  reset_index: { label: 'Number the rows again', help: 'Row numbers start over from 0.' },
  ascending_per_column: { label: 'Smallest first, for each column', help: 'One true or false for each column you sort by, in the same order.' },
  na_position_per_column: { label: 'Where blank values go, for each column', help: 'first or last for each column you sort by, in the same order.' },
  stable: { label: 'Keep ties in their original order' },
  dictionary_order: { label: 'Sort text like a dictionary', help: 'Capitals make no difference, and item2 comes before item10.' },
  dictionary_order_style: { label: 'Kind of dictionary sort', help: 'Only used when text is sorted like a dictionary.' },
  destination_credentials_url: { label: 'Connection address', help: 'Holds a password, so a saved secret is safer.' },
  destination_credentials_env_var: { label: 'Saved secret with the connection address' },
  athena_query_result_bucket: { label: 'Bucket for Athena results', help: 'For example s3://my-bucket/results/. Only used when saving to Athena.' },
  persist_only: { label: 'Only save it', help: 'Saves the result without passing it on to the next steps. Quicker for a lot of data.' },
  resources: { label: 'What to bring in' },
  asset_shape: { label: 'One table or several', help: 'Whether everything goes in one table, or each kind of record gets its own.' },
  hash_salt: { label: 'Secret for scrambling', help: 'Scrambling columns needs a secret. A saved secret is safer than typing it here.' },
  default_status: { label: 'Turned on from the start', help: 'RUNNING starts right away. STOPPED waits until you turn it on.' },
  partition_window_params: { label: "Ask only for the part's own dates", help: 'Each part then brings in only its own days, not everything.' },
  partition_window_resources: { label: 'Which records are asked for by date', help: 'All of them when left empty.' },
  poll_interval_seconds: { label: 'Seconds between checks', help: 'How often it looks. A low number notices things sooner, but asks the service more often.' },
  minimum_interval_seconds: { label: 'Seconds between checks', help: 'How often to look for something new, at most.' },
  check_interval_seconds: { label: 'Seconds between checks' },
  poll_timeout_seconds: { label: 'Give up after (seconds)', help: 'How long to wait for it to finish.' },
  timeout_seconds: { label: 'Give up after (seconds)' },
  request_timeout_seconds: { label: 'Give up on a request after (seconds)' },
  max_retries: { label: 'Times to try again', help: 'Helps when a connection drops or a service is busy.' },
  retry_delay_seconds: { label: 'Seconds between tries' },
  rate_limit_delay: { label: 'Seconds between requests', help: 'Raise this when the service says you ask too often.' },
  verify_ssl: { label: "Check the site's certificate", help: 'Keep this on, unless the service runs on your own network with its own certificate.' },
  dry_run: { label: 'Practice run', help: 'Says what it would do, without doing it.' },
  demo_mode: { label: 'Practice with made-up data', help: 'Nothing is sent, and no account is needed.' },
  wait_for_completion: { label: 'Wait until it is done' },
  if_exists: { label: 'When the table is there already', help: 'replace starts over, append adds to it, fail stops.' },
  temperature: { label: 'How freely it answers', help: 'Low gives much the same answer each time. High varies more.' },
  max_tokens: { label: 'Longest answer', help: 'In tokens. 1,000 tokens are about 750 words.' },
  system_prompt: { label: 'Standing instructions', help: 'What the AI should always keep in mind, for example how to answer and what to leave out.' },
  max_rows: { label: 'Most rows to read', help: 'Keeps a run from getting too long or costly.' },
  max_source_rows: { label: 'Most rows to read', help: 'Keeps a run from getting too long or costly.' },
  random_state: { label: 'Number for repeatable results', help: 'The same number gives the same result each time.' },
  test_size: { label: 'Share kept back for testing', help: '0.2 keeps a fifth of the rows to see how good the result is.' },
  target_column: { label: 'Column to predict' },
  feature_columns: { label: 'Columns to learn from', help: 'What the prediction is based on.' },
  execution_mode: { label: 'Where the work is done', help: 'python does it here. sql does it inside your database, which suits a lot of data.' },
  sql_dialect: { label: 'Kind of database', help: 'Only needed when the work is done inside your database.' },
  execution_timezone: { label: 'Time zone', help: 'For example America/New_York.' },
  cron_expression: { label: 'When it runs', help: 'Written as a schedule (cron), for example 0 9 * * * for every day at 9:00.' },
  id_column: { label: 'Column that identifies a row', help: 'Such as an ID. Results point back to the row they came from with it.' },
  parse_dates: { label: 'Columns with dates' },
  resource_key: { label: 'Connection' },
  resource_name: { label: 'Connection' },
  dtype: { label: 'Kind of value in a column', help: 'For columns that are read wrong, for example {id: str} to keep the zeros at the start.' },
  skiprows: { label: 'Rows to skip at the top' },
  nrows: { label: 'Most rows to read', help: 'All of them when left empty.' },
  delimiter: { label: 'What separates the columns', help: 'A comma in most files.' },
  encoding: { label: 'How the text is saved', help: 'utf-8 for most files. Try cp1252 when letters with accents look wrong.' },
  suffixes: { label: 'Endings for columns in both tables', help: 'Added to the name when both tables have a column with the same name.' },
  retrieval_eval: { label: 'Test questions', help: 'Questions with the passages that should be found, to see how well the search works.' },
  include_confidence: { label: 'Say how sure it is' },
  confidence_column: { label: 'Column for how sure it is' },
  include_reasoning: { label: 'Keep how it got there', help: "Saves the AI's reasoning in a column of its own, for models that give it." },
  output_column: { label: 'Column for the result' },
  answer_column: { label: 'Column for the answers' },
  query_column: { label: 'Column with the questions' },
  include_sources: { label: 'Say where the answer came from' },
  sources_column: { label: 'Column for the sources' },
};

const JOIN: typeof WORDS = {
  on: { label: 'Match rows on', help: 'The columns both tables have in common.' },
  how: { label: 'Which rows to keep', help: 'What happens to rows with no match in the other table.' },
  left_on: { label: 'Match on, in the first table', help: 'Only when the columns have different names.' },
  right_on: { label: 'Match on, in the second table', help: 'Only when the columns have different names.' },
};

/** Settings whose name means different things in different steps: these words are only for the ones described this way. */
const WHERE: Array<[string, RegExp, { label: string; help?: string }]> = [
  ['source', /^Pull (raw text )?rows directly via SQL/i, { label: 'Read from a database', help: 'A query to run, when the rows come straight from a database and not from an earlier step.' }],
  ['text_column', /raw text to chunk/i, { label: 'Column with the text', help: 'The text that is cut into passages, so it can be searched.' }],
  ['metadata_columns', /every chunk/i, { label: 'Columns to keep with each passage', help: 'For example a product or a date, so a search can be narrowed down.' }],
  ['output_table', /execution_mode='sql'/i, { label: 'Table to save in', help: 'Only needed when the work is done inside your database.' }],
  ['incremental', /embeddings/i, { label: 'Only do what is new', help: 'Keeps what was made before for text that has not changed, which costs less.' }],
  ['receipts', /receipts/i, { label: 'Keep a record of what was found', help: 'Saves which passages were used for each answer.' }],
  ['context_policy', /governance policy/i, { label: 'Who may see it', help: 'How sensitive the documents are, and who a search may show them to.' }],
  ['steps', /\{id, op/i, { label: 'What it does, in order' }],
  ['operations', /ordered list of/i, { label: 'Changes to make, in order' }],
  ['asset_keys', /materialize|included in the job/i, { label: 'Steps to run', help: 'Steps that are not listed here do not run with the rest.' }],
  ['schedule_name', /./, { label: 'Name', help: 'What to call this schedule.' }],
  ['job_name', /builds internally/i, { label: 'Name of the job', help: 'Made from the name of the schedule when left empty.' }],
  ['file_path', /file to ingest/i, { label: 'File', help: 'Its path, a web address (https://…), or its place in cloud storage (s3://…, gs://…, abfss://…).' }],
  ['format', /inspects the URI/i, { label: 'Kind of file', help: 'auto goes by the end of the file’s name.' }],
  ['file_path', /^Path to CSV/i, { label: 'File', help: 'A CSV file on this computer or in the project, for example data/orders.csv.' }],
  ['group_by', /per-group anomaly/i, { label: 'Look at each group by itself', help: 'The column that says which group a row is in, for example customer.' }],
  ['source', /encrypted-file source/i, { label: 'Read from a file or link', help: 'When the rows come from a file or a web address, and not from an earlier step.' }],
  ['raw_key_env_var', /./, { label: 'Saved secret for encrypted files', help: 'Only needed to read or write encrypted files.' }],
  ['content_asset_key', /Document asset/i, { label: 'Step with the text', help: 'A step whose result is the text to show, for example a landing page or an introduction.' }],
  ['columns', /Map page fields/i, { label: 'Which column goes where', help: 'For example title: name, image: photo_url.' }],
  ['sort_by', /^directory:/i, { label: 'Ways to sort', help: 'For a directory: the columns visitors can sort by.' }],
  ['input_column', /text/i, { label: 'Column with the text' }],
  ['provider', /^LLM provider/i, { label: 'AI service' }],
  ['model', /LLM|model identifier/i, { label: 'AI model' }],
  ['categories', /classify/i, { label: 'Categories', help: 'What each row can be, for example praise, problem, question.' }],
  ['required_approvers', /allowlisted/i, { label: 'How many must say yes', help: 'Of the people who may say yes or no.' }],
  ['required_approvers', /./, { label: 'How many must say yes' }],
  ['slack_channel', /#channel-name/i, { label: 'Channel', help: 'Choose the connection first, then pick it by name. Not in the list? Paste a link to the channel, or its ID.' }],
  ['slack_channel', /./, { label: 'Channel' }],
  ['approver_allowlist', /^Slack user IDs( \(`U123\.\.\.`\))? allowed to vote(\.|$)/i, { label: 'Who may say yes or no', help: 'Pick them by name, once a connection is chosen. Answers from anyone else don’t count.' }],
  ['approver_allowlist', /^Azure AD object IDs/i, { label: 'Who may say yes or no', help: 'Their user IDs (object IDs) from Microsoft Entra. Answers from anyone else don’t count.' }],
  ['approver_allowlist', /^Email addresses/i, { label: 'Who may say yes or no', help: 'Their email addresses. Answers from anyone else don’t count.' }],
  ['approver_allowlist', /./, { label: 'Who may say yes or no' }],
  ['on_timeout', /escalate_slack_user|escalation contact|^`escalate` \(default\) \\?\| `reject` \\?\| `approve`$/i, { label: 'When nobody answers in time', help: 'escalate reminds someone and keeps waiting, reject counts as a no, approve counts as a yes.' }],
  ['message_template', /\{upstream_text\}/i, { label: 'Your own message', help: 'Put {upstream_text} where the question goes. A standard message is used when left empty.' }],
  ['mode', /approvers react/i, { label: 'How people answer', help: 'reactions is with an emoji, reply is by writing a word under the message.' }],
  ['history_lookback_hours', /approval/i, { label: 'How far back to look (hours)', help: 'Older questions are no longer picked up. Make it longer than the time you wait for an answer.' }],
  ['mode', /create_if_not_exists/i, { label: 'When it is there already' }],
];

/** Whether a field has words written for it here, better than any made from its name. */
export const hasWords = (name: string) => name in WORDS;

/** Names that say nothing by themselves ("By"). Their short description is the better label. */
const VAGUE = /^(by|on|how|to|top|k|n)$/i;

/** A field's label and help text. Outside Simple mode the setting keeps its own name. */
export function fieldWords(name: string, schema: any, simple: boolean, label = prettifyFieldName(name)): { label: string; help?: string } {
  const description: string | undefined = schema?.description || undefined;
  if (VAGUE.test(name) && description && description.length <= 40 && !/[:(]/.test(description)) return { label: description.replace(/\.$/, '') };
  // A label that depends on another choice was written for this component.
  const plain = simple && !schema?.['x-dagster-label-by'] ? (/\bjoin/i.test(description ?? '') && JOIN[name]) || WORDS[name] || WHERE.find(([n, says]) => n === name && says.test(description ?? ''))?.[2] : undefined;
  return plain ? { label: plain.label, help: plain.help ?? plainHelp(description) } : { label: simple ? plainLabel(label) : label, help: simple ? plainHelp(description) : description };
}

/** "Github Token Env Var" -> "Github Token (saved secret)". */
const plainLabel = (label: string): string => label.replace(/ Env Var$/, ' (saved secret)').replace(/\bApi\b/g, 'API').replace(/\bUrl\b/g, 'URL').replace(/\bId\b/g, 'ID').replace(/\bSql\b/g, 'SQL');

const SWAPS: Array<[RegExp, string]> = [
  [/\bRequired unless `?resource_key`? is (?:set|given)\b/gi, 'Not needed with a saved connection'], [/\bIgnored (?:when|if) `?resource_key`? is (?:set|given)\b/gi, 'Not used with a saved connection'],
  [/\bName \(resource_key\) of an? /g, 'A '], [/\bName \(resource_key\) of the /g, 'The '], [/ \(an? \w+_resource component\)/g, ''],
  [/\bSet this OR (?:database_url|database_url_env_var) OR resource_key\b/g, 'Not needed with a saved connection'],
  [/\b(?:upstream|input|incoming) (?:pandas )?data ?frame(s?)\b(?: asset(?! key))?/gi, 'incoming table$1'], [/\bdata ?frame asset\b(?! key)/gi, 'table'],
  [/\bdata ?frames\b/gi, 'tables'], [/\bdata ?frame\b/gi, 'table'],
  [/\bupstream (columns?|rows?|tables?|data)\b/gi, 'incoming $1'],
  [/\ban upstream asset\b/gi, 'an earlier step'], [/\bupstream assets\b/gi, 'earlier steps'], [/\bupstream asset\b(?! key)/gi, 'earlier step'],
  [/\ba Dagster asset\b/g, 'a step'], [/\bthe sink\b/gi, 'this step'], [/\bthe upsert match key\b/gi, 'the match key'],
  [/\b(?:Optional )?(?:env(?:ironment)? var(?:iable)?)(?: name)? (?:holding|with|containing) /gi, 'Saved secret with '],
  [/\bmaterialized\b/gi, 'run'], [/\bmaterializes?\b/gi, 'run'], [/\bLLM\b/g, 'AI model'],
  [/\bNaNs?\b/g, 'blank'], [/\b(blank|null) values? values?\b/gi, 'blank values'],
];

/** A component's own help text with the words most people don't know taken out. */
export function plainHelp(text: string | undefined): string | undefined {
  if (!text) return text;
  const out = SWAPS.reduce((t, [from, to]) => t.replace(from, to), text);
  return out === text ? text : out.replace(/^[a-z]/, (c) => (/^[A-Z]/.test(text) ? c.toUpperCase() : c));
}

const SPLITS: Record<string, string> = {
  daily: 'Day', weekly: 'Week', monthly: 'Month', hourly: 'Hour', cron: 'My own schedule', static: 'A list of values', multi: 'Date and value', dynamic: 'A list that changes',
};
const BY_TIME = ['daily', 'weekly', 'monthly', 'hourly', 'cron'];
const SPLIT_FIELDS: Record<string, string[]> = {
  partition_start: [...BY_TIME, 'multi'], partition_date_column: [...BY_TIME, 'multi'], partition_timezone: [...BY_TIME, 'multi'], partition_end_offset: [...BY_TIME, 'multi'],
  partition_cron_schedule: ['cron'], partition_cron_fmt: ['cron'], partition_values: ['static', 'multi'], partition_static_column: ['static', 'multi', 'dynamic'],
  partition_static_dim: ['multi'], dynamic_partition_name: ['dynamic', 'multi'],
};

/** What a split choice means. Undefined for other settings. */
export const splitWords = (name: string, option: string): string | undefined => (name === 'partition_type' && SPLITS[option] ? `${SPLITS[option]} (${option})` : undefined);

/** Whether a split setting has a use with what is chosen in "Split by". One that was filled in always shows. */
export function splitFieldShown(name: string, values: Props, properties: Props): boolean {
  const uses = SPLIT_FIELDS[name];
  return !uses || !properties.partition_type || (!empty(values[name]) && values[name] !== properties[name]?.default) || uses.includes(String(values.partition_type || properties.partition_type.default || ''));
}

/** Many components can split by a schedule of your own without saying so in their list of choices. */
export function choicesFor(name: string, choices: string[] | undefined, properties: Props): string[] | undefined {
  return name === 'partition_type' && choices?.includes('daily') && !choices.includes('cron') && properties.partition_cron_schedule ? [...choices, 'cron'] : choices;
}

const JOIN_KINDS: Record<string, string> = {
  inner: 'Only rows that match', left: 'Everything in the first table', right: 'Everything in the second table', outer: 'Everything in both tables',
  cross: 'Every combination of rows', semi: 'Rows of the first table that have a match', anti: 'Rows of the first table without a match',
};

/** What a join choice does, with its usual name after it. Undefined when it isn't one. */
export function joinWords(name: string, description: string | undefined, option: string): string | undefined {
  return name === 'how' && /\bjoin/i.test(description ?? '') && JOIN_KINDS[option] ? `${JOIN_KINDS[option]} (${option})` : undefined;
}

/** "SortComponent" -> "Sort". A name that was written for people stays as it is. */
export function stepTitle(name: string, type: string): string {
  return /Component$/.test(name) && !/\s/.test(name) ? componentTypeWords(name || type) : name;
}

/** Most steps that take data by SQL want `{kind: warehouse_query, sql}`; the ones that send data out want `{kind: sql, query}`. */
export function sourceTakesOnlySql(sourceSchema: any): boolean {
  const d = String(sourceSchema?.description ?? '');
  return /kind: *['"]?warehouse_query/.test(d) && !/kind: *['"]?(sql|csv|inline)\b/.test(d);
}

type Step = { id: string; label?: string; attributes?: Props | null };
type Graph = { nodes: Array<{ id: string; data?: any }>; edges: Array<{ source: string; target: string }> };

/**
 * What the lines into a step's box say it reads, for its `upstream_asset_keys`. Empty when the step has no such setting
 * (Dagster won't load a project with a setting a component doesn't know) or already says what it reads.
 */
export function inputsFromMap(step: Step, graph: Graph, properties: Props): string[] {
  const has = (n: string) => !empty(step.attributes?.[n]);
  if (!properties.upstream_asset_keys || ['source', 'steps', 'upstream_asset_key', 'upstream_asset_keys'].some(has)) return [];
  const box = graph.nodes.find((n) => n.id === step.id || (!!step.label && n.data?.label === step.label));
  return !box ? [] : graph.edges.filter((e) => e.target === box.id).map((e) => {
    const from = graph.nodes.find((n) => n.id === e.source);
    return from?.data?.asset_key || from?.data?.label || e.source;
  });
}
