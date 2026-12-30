/**
 * Turns raw backend / subprocess error text (stderr tails, tracebacks, `response.data.detail`) into one plain
 * sentence plus a next step, for people who have never used Dagster, Python or dbt. The raw text is always kept as
 * `details` so nothing is hidden: the toast shows it behind a "Details" disclosure.
 *
 * Patterns are based on real messages: dagster_webserver.py's startup failures, dg's validation output, dbt's
 * "Failure in model" blocks, Python's ModuleNotFoundError, Dagster's EnvVar error, axios' network errors, and
 * the Designer's own "would have broken the project, so it was undone" rollback text.
 */
import { conciseValidationReason } from './validationReason';

export type FriendlyErrorKind =
  | 'rolled-back'
  | 'port-in-use'
  | 'missing-package'
  | 'missing-environment'
  | 'agent-limit'
  | 'missing-env-var'
  | 'credentials'
  | 'needs-ai'
  | 'dbt-missing-table'
  | 'dbt-compile'
  | 'run-failed'
  | 'definitions'
  | 'project-not-found'
  | 'file-not-found'
  | 'timeout'
  | 'network'
  | 'dev-server'
  | 'unknown';

export interface FriendlyError {
  kind: FriendlyErrorKind;
  /** One plain sentence: what went wrong. */
  summary: string;
  /** What to do next. */
  hint: string;
  /** The raw text, unchanged except for ANSI color codes. Empty when there was nothing more than the summary. */
  details: string;
}

const ANSI = /\u001b\[[0-9;]*m/g;

/**
 * Best-effort extraction of ALL the useful text out of anything a catch block can receive: a string, an Error, an
 * axios error whose `response.data.detail` may be a string or a structured object
 * ({message, error, traceback, startup_log, stderr, ...}), or a plain object.
 */
export function errorText(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (typeof value !== 'object') return String(value);
  const v = value as any;
  const data = v.response?.data;
  if (data !== undefined && data !== null && data !== '') {
    const fromData = typeof data === 'string' ? data : errorText(data.detail ?? data);
    if (fromData) return fromData;
  }
  const parts: string[] = [];
  const push = (x: unknown) => {
    if (typeof x === 'string' && x.trim() && !parts.includes(x)) parts.push(x);
  };
  push(v.message);
  push(v.error);
  push(v.detail);
  push(v.validation_error);
  push(v.traceback);
  if (Array.isArray(v.startup_log)) push(v.startup_log.join('\n'));
  push(v.stderr);
  push(v.stdout);
  push(v.details?.validation_error);
  push(v.details?.stderr);
  if (parts.length) return parts.join('\n\n');
  if (typeof v.detail === 'object' && v.detail) return errorText(v.detail);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function firstMatch(text: string, re: RegExp): string | undefined {
  const m = text.match(re);
  if (!m) return undefined;
  return m.slice(1).find((g) => g !== undefined);
}

/** The first line that reads like a message (not a stack frame), when it is short enough to show as-is. */
function shortReadableLine(text: string): string | undefined {
  if (/Traceback \(most recent call last\)/.test(text)) return undefined;
  const line = text.split('\n').map((l) => l.trim()).find(Boolean);
  if (!line || line.length > 180) return undefined;
  if (/^(at |File "|\s*\^)/.test(line) || /^[{[]/.test(line)) return undefined;
  return line;
}

type Rule = {
  kind: FriendlyErrorKind;
  test: { test(text: string): boolean };
  build: (text: string) => { summary: string; hint: string };
};

const ENV_VAR_TEXT =
  /environment variable\s+["'`]?[A-Za-z_][A-Za-z0-9_]*["'`]?\s+(which\s+)?(is not set|is unset|was not found|is missing|not set)|EnvVar\(["'][A-Za-z0-9_]+["']\).*(not set|missing)|Missing (required )?environment variable/i;

const RULES: Rule[] = [
  {
    // App.tsx / GraphEditor.tsx / applyGeniePicks: "This change would have broken the project, so it was undone:\n<reason>"
    kind: 'rolled-back',
    test: /would have broken the project|so it was undone|The change was undone/i,
    build: (text) => {
      const reason = conciseValidationReason(text);
      return {
        summary: 'That change would have stopped the project from loading, so Designer undid it. Nothing was lost.',
        hint: reason
          ? `Check this setting and try again: ${reason}`
          : 'Check the settings you just changed (Details says which one), then try again.',
      };
    },
  },
  {
    kind: 'port-in-use',
    test: /address already in use|EADDRINUSE|Errno (48|98|10048)|only one usage of each socket address|port \d+ is (already )?(in use|taken)/i,
    build: (text) => {
      const port = firstMatch(text, /port[ :]+(\d{2,5})/i);
      return {
        summary: `Another program is already using the network port Dagster needs${port ? ` (${port})` : ''}.`,
        hint: 'Close other Dagster or Designer windows, or use Kill All Dagster Processes in the Dagster menu, then try again.',
      };
    },
  },
  {
    kind: 'missing-package',
    test: /ModuleNotFoundError|No module named|ImportError: cannot import name|Could not find a version that satisfies|No matching distribution found/i,
    build: (text) => {
      const pkg = firstMatch(text, /No module named ['"]([^'"]+)['"]/) || firstMatch(text, /satisfies the requirement ([\w.\-\[\]]+)/i);
      return {
        summary: pkg
          ? `A Python package this project needs is not installed (${pkg.split('.')[0]}).`
          : 'A Python package this project needs is not installed.',
        hint: 'Reopen the project so Designer reinstalls its dependencies, or add the package to the project and try again.',
      };
    },
  },
  {
    kind: 'missing-environment',
    test: /virtual environment not found|`?dg`? CLI not found|uvx? not found|\.venv.*(not found|does not exist)|python(3)?(\.exe)?: not found|is not recognized as an internal or external command/i,
    build: () => ({
      summary: 'The project\u2019s Python environment is missing or incomplete.',
      hint: 'Reopen the project so Designer installs its dependencies again. If this keeps happening, make sure uv is installed.',
    }),
  },
  {
    // Limits set on the Agents page (the component's `policy`).
    kind: 'agent-limit',
    test: /\[policy:\w+\]/,
    build: (text) => {
      const cost = firstMatch(text, /max_cost_usd(?:_per_\w+)?=([\d.]+)/), key = firstMatch(text, /reading environment variable ['"]([A-Za-z0-9_]+)['"] is not allowed/), site = firstMatch(text, /call to ['"]([^'"]+)['"] is not in policy/);
      return {
        summary: cost ? `The agent was stopped by its limit: it has spent the $${cost} it may spend.`
          : /max_llm_calls/.test(text) ? 'The agent was stopped by its limit: it asked an AI as often as it may.'
          : /max_seconds/.test(text) ? 'The agent was stopped by its limit: it took longer than it may.'
          : key ? `The agent was stopped by its limit: it isn’t allowed to read the key ${key}.`
          : site ? `The agent was stopped by its limit: it isn’t allowed to open ${site}.`
          : 'The agent was stopped by one of its limits.',
        hint: 'If that is too strict, change it under “What it’s allowed to do” on the agent’s page.',
      };
    },
  },
  {
    kind: 'missing-env-var',
    // Case-sensitive on purpose: KeyError: 'OPENAI_API_KEY' is an env var lookup, KeyError: 'amount' is not.
    test: { test: (t: string) => ENV_VAR_TEXT.test(t) || /KeyError: ['"][A-Z][A-Z0-9_]{2,}['"]/.test(t) },
    build: (text) => {
      const name =
        firstMatch(text, /environment variable\s+["'`]?([A-Za-z_][A-Za-z0-9_]*)/i) ||
        firstMatch(text, /EnvVar\(["']([A-Za-z0-9_]+)["']\)/) ||
        firstMatch(text, /KeyError: ['"]([A-Z][A-Z0-9_]{2,})['"]/);
      return {
        summary: name
          ? `A setting this project needs has not been filled in: ${name}.`
          : 'A setting this project needs (an environment variable) has not been filled in.',
        hint: 'Add it under Resources > Environment Variables, then try again.',
      };
    },
  },
  {
    kind: 'needs-ai',
    test: /No LLM API key configured/i,
    build: () => ({ summary: 'This needs an AI, and none is on yet.', hint: 'Open Settings to turn on Claude Code or another AI on this computer, or to add a key.' }),
  },
  {
    kind: 'credentials',
    test: /invalid (api )?key|invalid credentials|authentication failed|could not authenticate|401 Unauthorized|status code 401|403 Forbidden|access denied|password authentication failed|NoCredentialsError|Unable to locate credentials|DefaultCredentialsError/i,
    build: () => ({
      summary: 'The login, key or password for an outside service was missing or rejected.',
      hint: 'Check the credentials under Resources > Environment Variables (look for typos or an expired key), then try again.',
    }),
  },
  {
    // dbt: "Catalog Error: Table with name x does not exist" / "relation ... does not exist"
    kind: 'dbt-missing-table',
    test: /Catalog Error:.*(does not exist|not found)|relation "?[\w.]+"? does not exist|Table with name \S+ does not exist|Object '[^']+' does not exist/i,
    build: (text) => {
      const table =
        firstMatch(text, /Table with name (\S+) does not exist/i) ||
        firstMatch(text, /relation "?([\w.]+)"? does not exist/i) ||
        firstMatch(text, /Object '([^']+)' does not exist/i);
      return {
        summary: `A model reads from a table that does not exist yet${table ? ` (${table})` : ''}.`,
        hint: 'Run (materialize) the upstream models or ingestion first, or check the table name in the SQL.',
      };
    },
  },
  {
    kind: 'dbt-compile',
    test: /Compilation Error|Parsing Error|Database Error in model|Runtime Error in model|Failure in (model|test)|dbt (run|build|compile|parse) failed|Failed to install dbt packages/i,
    build: (text) => {
      const model = firstMatch(text, /(?:Error|Failure) in (?:model|test) ([\w.]+)/i);
      return {
        summary: model ? `dbt could not build the model "${model}".` : 'dbt could not build one of your models.',
        hint: 'Open the model\u2019s SQL and check the line shown in Details. Common causes: a misspelled column or table, or ref() to a model that does not exist.',
      };
    },
  },
  {
    // The project loaded, but the asset's own code raised while running (dg launch / materialize).
    kind: 'run-failed',
    test: /DagsterExecutionStepExecutionError|Error occurred while executing (op|asset)|STEP_FAILURE|RUN_FAILURE|Execution of run for .* failed/i,
    build: (text) => {
      const lines = text.split('\n').map((l) => l.trim());
      const exc = [...lines].reverse().find(
        (l) => /^([\w.]+\.)?\w*(Error|Exception): \S/.test(l) && !/^([\w.]+\.)?Dagster\w*Error/.test(l),
      );
      return {
        summary: 'The asset started running, but its code hit an error.',
        hint: exc
          ? `The error: ${exc.slice(0, 200)}. Use Explain this error for what it means and how to fix it.`
          : 'Open Details for the error, or use Explain this error.',
      };
    },
  },
  {
    kind: 'definitions',
    test: /Error while loading component|Dagster(InvalidDefinition|InvalidConfig|InvalidSubset|Unresolvable\w*|UserCodeLoad|UserCodeUnreachable|Import)Error|Loading location \S+ failed|Duplicate (asset|definition)|validation failed|failed to validate|Input should be|Field required|Could not load definitions|code location.*(failed|error)|Component type '.+' not found|Invalid YAML|Config validation failed/i,
    build: (text) => {
      const reason = conciseValidationReason(text);
      return {
        summary: 'Dagster could not load the project, so it cannot see your assets right now.',
        hint: reason
          ? `The problem: ${reason}. Fix that setting, or use Explain this error.`
          : 'Open Details to see which component is affected, or use Explain this error.',
      };
    },
  },
  {
    kind: 'project-not-found',
    test: /^Project( \S+)? not found|Project directory not found|Dagster project not found/im,
    build: () => ({
      summary: 'Designer could not find this project\u2019s folder. It may have been moved, renamed or deleted.',
      hint: 'Reopen the project from its new location, or pick another project.',
    }),
  },
  {
    kind: 'file-not-found',
    test: /FileNotFoundError|No such file or directory|ENOENT|(file|folder|directory|path) not found|cannot find the (file|path)|does not exist|No dbt_project\.yml/i,
    build: (text) => {
      const path =
        firstMatch(text, /No such file or directory:\s*['"]([^'"]+)['"]/) ||
        firstMatch(text, /not found(?: at)?:\s*(\S+)/i) ||
        firstMatch(text, /['"]([^'"\s]+\.(?:ya?ml|py|sql|csv|json|parquet|xlsx?|txt))['"]/i);
      return {
        summary: `A file or folder could not be found${path ? `: ${path}` : ''}.`,
        hint: 'Check that the path is right and the file still exists (it may have been moved or renamed).',
      };
    },
  },
  {
    kind: 'timeout',
    test: /timed out|timeout of \d+ms exceeded|ETIMEDOUT|TimeoutError|deadline exceeded/i,
    build: () => ({
      summary: 'That took too long and was stopped.',
      hint: 'Try again. If it keeps happening, check your network connection or VPN.',
    }),
  },
  {
    // What the browser says when Designer's own server, on this computer, doesn't answer. No network is involved.
    // A bare status code is the same thing: Designer's server always says more when something else didn't answer.
    kind: 'network',
    test: /^(?:\w*Error:\s*)?(?:Network Error|Failed to fetch|NetworkError when attempting to fetch resource\.?|Load failed|Request failed with status code 50[234])$/i,
    build: () => ({
      summary: "Designer isn't responding.",
      hint: 'It may be restarting. Wait a few seconds and try again. If it keeps happening, close Designer and open it again.',
    }),
  },
  {
    kind: 'network',
    test: /Network Error|status code 50[234]|Failed to fetch|NetworkError|ECONNREFUSED|ECONNRESET|ENOTFOUND|getaddrinfo|Connection refused|Could not resolve host|Name or service not known|socket hang up|ERR_NETWORK|Max retries exceeded|SSL: CERTIFICATE_VERIFY_FAILED/i,
    build: () => ({
      summary: 'Could not connect to the server.',
      hint: 'Check your internet connection, VPN or proxy, and that the address is right, then try again.',
    }),
  },
  {
    kind: 'dev-server',
    test: /Dagster process exited unexpectedly|Failed to start Dagster UI|Failed to start dg dev|dev server failed to start|dev server (did not|didn't) start|Failed to install dagster-webserver/i,
    build: () => ({
      summary: 'The local Dagster server did not start.',
      hint: 'This usually means the project has an error that stops it loading. Open Details, or use Explain this error.',
    }),
  },
];

export interface FriendlyErrorOptions {
  /**
   * Full text to show behind "Details" when `raw` is only the useful excerpt (for example a run's whole stdout+stderr,
   * whose startup noise should not decide the explanation). Matching always uses `raw`.
   */
  details?: string;
}

export function friendlyError(raw: unknown, opts: FriendlyErrorOptions = {}): FriendlyError {
  const text = errorText(raw).replace(ANSI, '').trim();
  const full = opts.details ? opts.details.replace(ANSI, '').trim() : '';
  for (const rule of RULES) {
    if (rule.test.test(text)) {
      return { kind: rule.kind, ...rule.build(text), details: full || text };
    }
  }
  const line = shortReadableLine(text);
  const onlyThatLine = !!line && line === text && !full;
  return {
    kind: 'unknown',
    summary: line || 'Something unexpected went wrong.',
    hint: onlyThatLine ? '' : 'Open Details for the full message, or use Explain this error.',
    details: onlyThatLine ? '' : full || text,
  };
}
