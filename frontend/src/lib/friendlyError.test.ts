import { describe, expect, it } from 'vitest';
import { errorText, friendlyError } from './friendlyError';

const PYDANTIC = `dagster.components.core.component_tree.ComponentTreeException: Error while loading component customers_with_domain[0]:
pydantic_core._pydantic_core.ValidationError: 1 validation error for DataframeExtractFieldComponent
\`attributes.source at /p/defs/customers_with_domain/defs.yaml:8\`
  Input should be a valid dictionary [type=dict_type, input_value='@(.+)$', input_type=str]`;

describe('friendlyError', () => {
  it('explains a rollback and names the field that broke it', () => {
    const f = friendlyError(`This change would have broken the project, so it was undone:\n${PYDANTIC}`);
    expect(f.kind).toBe('rolled-back');
    expect(f.summary).toMatch(/undid it/);
    expect(f.hint).toContain('attributes.source');
    expect(f.details).toContain('Input should be a valid dictionary');
  });

  it('recognises a port that is already taken', () => {
    const f = friendlyError('OSError: [Errno 48] error while attempting to bind on address (127.0.0.1, port 3000): address already in use');
    expect(f.kind).toBe('port-in-use');
    expect(f.summary).toContain('3000');
    expect(f.hint).toMatch(/Kill All Dagster Processes/);
  });

  it('recognises a Windows port conflict', () => {
    expect(friendlyError('[WinError 10048] Only one usage of each socket address is normally permitted').kind).toBe('port-in-use');
  });

  it('names a missing Python package', () => {
    const f = friendlyError('Traceback (most recent call last):\n  File "x.py", line 1\nModuleNotFoundError: No module named \'snowflake.connector\'');
    expect(f.kind).toBe('missing-package');
    expect(f.summary).toContain('(snowflake)');
  });

  it('prefers the missing package over the generic dev-server failure that wraps it', () => {
    const f = friendlyError({
      response: {
        data: {
          detail: {
            message: 'Dagster process exited unexpectedly with code 1',
            startup_log: ['Loading...', "ModuleNotFoundError: No module named 'pandas'"],
            returncode: 1,
          },
        },
      },
    });
    expect(f.kind).toBe('missing-package');
    expect(f.summary).toContain('pandas');
    expect(f.details).toContain('exited unexpectedly');
  });

  it('recognises a missing project environment', () => {
    expect(friendlyError('Project virtual environment not found. Please reinstall dependencies.').kind).toBe('missing-environment');
    expect(friendlyError('`dg` CLI not found at /p/.venv/bin/dg or on PATH.').kind).toBe('missing-environment');
  });

  it('names a missing environment variable (Dagster EnvVar wording)', () => {
    const f = friendlyError('dagster._core.errors.DagsterInvalidConfigError: You have attempted to fetch the environment variable "SNOWFLAKE_PASSWORD" which is not set.');
    expect(f.kind).toBe('missing-env-var');
    expect(f.summary).toContain('SNOWFLAKE_PASSWORD');
    expect(f.hint).toContain('Environment Variables');
  });

  it('reads a KeyError on an upper-case name as a missing environment variable', () => {
    expect(friendlyError("KeyError: 'OPENAI_API_KEY'").kind).toBe('missing-env-var');
  });

  it('recognises rejected credentials', () => {
    expect(friendlyError('psycopg2.OperationalError: FATAL:  password authentication failed for user "x"').kind).toBe('credentials');
    expect(friendlyError('Request failed with status code 401').kind).toBe('credentials');
  });

  it('explains a dbt model that reads a table that does not exist', () => {
    const f = friendlyError('Failure in model stg_orders (models/staging/stg_orders.sql)\n  Runtime Error in model stg_orders\n  Catalog Error: Table with name raw_orders does not exist!');
    expect(f.kind).toBe('dbt-missing-table');
    expect(f.summary).toContain('raw_orders');
  });

  it('explains a dbt compile error and names the model', () => {
    const f = friendlyError("Compilation Error in model customers (models/customers.sql)\n  Model 'model.p.customers' depends on a node named 'stg_custmers' which was not found");
    expect(f.kind).toBe('dbt-compile');
    expect(f.summary).toContain('"customers"');
  });

  it('explains a definitions load error with the concise reason', () => {
    const f = friendlyError(PYDANTIC);
    expect(f.kind).toBe('definitions');
    expect(f.summary).toMatch(/could not load the project/);
    expect(f.hint).toContain('customers_with_domain: attributes.source');
  });

  it('explains an error raised by asset code during a run, naming the real exception', () => {
    const raw = [
      'dagster._core.errors.DagsterExecutionStepExecutionError: Error occurred while executing op "orders":',
      '  File "/p/defs/orders.py", line 12, in orders',
      "KeyError: 'amount'",
      'RUN_FAILURE - Execution of run for "__ASSET_JOB" failed.',
    ].join('\n');
    const f = friendlyError(raw);
    expect(f.kind).toBe('run-failed');
    expect(f.hint).toContain("KeyError: 'amount'");
  });

  it('treats the bare "validation failed" headline as a definitions error', () => {
    expect(friendlyError('Project validation failed').kind).toBe('definitions');
  });

  it('recognises a missing project', () => {
    expect(friendlyError({ response: { data: { detail: 'Project not found' } } }).kind).toBe('project-not-found');
  });

  it('names a missing file', () => {
    const f = friendlyError("FileNotFoundError: [Errno 2] No such file or directory: 'data/orders.csv'");
    expect(f.kind).toBe('file-not-found');
    expect(f.summary).toContain('data/orders.csv');
    expect(friendlyError('No dbt_project.yml at analytics/').kind).toBe('file-not-found');
  });

  it('recognises timeouts and network failures', () => {
    expect(friendlyError(new Error('timeout of 30000ms exceeded')).kind).toBe('timeout');
    expect(friendlyError('Installation of dagster-snowflake timed out after 5 minutes').kind).toBe('timeout');
    expect(friendlyError(new Error('Network Error')).kind).toBe('network');
    expect(friendlyError(new TypeError('Failed to fetch')).kind).toBe('network');
    expect(friendlyError(new Error('Request failed with status code 502')).summary).toBe("Designer isn't responding.");
    expect(friendlyError('requests.exceptions.ConnectionError: Max retries exceeded with url').kind).toBe('network');
  });

  it('recognises a dev server that did not start for an unrecognised reason', () => {
    const f = friendlyError({ message: 'Dagster process exited unexpectedly with code 3', startup_log: ['hello'] });
    expect(f.kind).toBe('dev-server');
    expect(f.hint).toMatch(/Explain this error/);
  });

  it('strips ANSI color codes', () => {
    expect(friendlyError('\u001b[31mFailure in model x\u001b[0m').details).toBe('Failure in model x');
  });

  it('shows a short unknown message as-is, without an empty Details', () => {
    const f = friendlyError('Draft not found');
    expect(f).toEqual({ kind: 'unknown', summary: 'Draft not found', hint: '', details: '' });
  });

  it('gives an unknown traceback a generic summary and keeps the raw text', () => {
    const raw = 'Traceback (most recent call last):\n  File "a.py", line 3, in <module>\nZeroDivisionError: division by zero';
    const f = friendlyError(raw);
    expect(f.kind).toBe('unknown');
    expect(f.summary).toBe('Something unexpected went wrong.');
    expect(f.details).toBe(raw);
  });

  it('says which limit of an agent was reached', () => {
    expect(friendlyError('PolicyViolation: [policy:budget] policy.budget.max_cost_usd=0.05 exceeded (spent 0.0612)').summary).toBe('The agent was stopped by its limit: it has spent the $0.05 it may spend.');
    expect(friendlyError("[policy:env] reading environment variable 'MISTRAL_API_KEY' is not allowed (policy.env.allow)").summary).toContain('isn’t allowed to read the key MISTRAL_API_KEY');
  });
  it('copes with empty and odd input', () => {
    expect(friendlyError(undefined).summary).toBe('Something unexpected went wrong.');
    expect(friendlyError(42).summary).toBe('42');
  });
});

describe('errorText', () => {
  it('prefers response.data.detail, flattening structured details', () => {
    expect(errorText({ message: 'Request failed with status code 500', response: { data: { detail: 'boom' } } })).toBe('boom');
    expect(errorText({ response: { data: { detail: { message: 'm', traceback: 'tb', startup_log: ['a', 'b'] } } } })).toBe('m\n\ntb\n\na\nb');
  });
  it('falls back to the Error message', () => {
    expect(errorText(new Error('x'))).toBe('x');
  });
});
