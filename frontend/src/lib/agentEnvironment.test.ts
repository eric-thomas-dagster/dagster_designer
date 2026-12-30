import { describe, expect, it } from 'vitest';
import { commandsOf, environmentIn, environmentProblem, inShort, listed, runsCommands, siteName, withCommands } from './agentEnvironment';

describe('an agent’s environment', () => {
  it('keeps commands apart from git and the other tools', () => {
    const s = { allowed_tools: ['Read', 'Bash(git *)', 'mcp__docs'] };
    expect(commandsOf(s)).toEqual([]);
    const some = withCommands(s, ['uv *', './scripts/*']);
    expect(some.allowed_tools).toEqual(['Read', 'Bash(git *)', 'mcp__docs', 'Bash(uv *)', 'Bash(./scripts/*)']);
    expect(commandsOf(some)).toEqual(['uv *', './scripts/*']);
    expect(commandsOf(withCommands(some, 'any'))).toBe('any');
    expect(withCommands(withCommands(some, 'any'), []).allowed_tools).toEqual(s.allowed_tools);
    expect([runsCommands(s), runsCommands({ allowed_tools: ['Read'] }), runsCommands({})]).toEqual([true, false, false]);
  });
  it('reads what is typed', () => {
    expect(listed('uv *\n\n dg *, uv *')).toEqual(['uv *', 'dg *']);
    expect(['https://Docs.dagster.io/guides', '*.dagster.cloud', 'localhost:3000'].map(siteName)).toEqual(['docs.dagster.io', '*.dagster.cloud', 'localhost']);
    expect(environmentProblem({ allowed_domains: ['pypi.org', '*.dagster.cloud'] }, 'Build')).toBeNull();
    expect(environmentProblem({ allowed_domains: ['*'] }, 'Build')).toContain('example.com');
  });
  it('says it in one line', () => {
    expect(inShort({}, true)).toBe('All keys · any website · no commands · 30 minutes');
    expect(inShort({ env_vars: ['A'], allowed_domains: ['a.b', 'c.d'], allowed_tools: ['Bash(uv *)'], setup_command: 'uv sync', timeout_seconds: 7200 }, true)).toBe('1 key · 2 websites · 1 kind of command · a setup step · 120 minutes');
    expect(inShort({ env_vars: [] }, false)).toBe('No keys · 30 minutes');
  });
  it('finds the keys and commands a task names', () => {
    const task = 'Run ./scripts/deploy.sh <slug>, then:\n  uv sync\n  dg check defs\npython scripts/gen.py x\nCheck GH_TOKEN first. Never print DAGSTER_CLOUD_API_TOKEN or GH_TOKEN.';
    expect(environmentIn(task)).toEqual({ keys: ['GH_TOKEN', 'DAGSTER_CLOUD_API_TOKEN'], commands: ['./scripts/*', 'uv *', 'dg *', 'python *', 'python3 *'] });
    expect(environmentIn('Look at my calendar and make sure to write a brief in Python or npm terms.')).toEqual({ keys: [], commands: [] });
  });
});
