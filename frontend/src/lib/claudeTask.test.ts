import { describe, expect, it } from 'vitest';
import { agentFrom, givenTo, needsOf, onceADay } from './claudeTask';
import { whenOf } from './quickSchedule';

const task = { name: 'Prospect brief!', prompt: 'Read {this}. Use web search, the Google Calendar connector and a Gmail draft.', timezone: 'America/New_York', scheduled: true, today: '2026-12-28' };

describe('a Claude task as an agent', () => {
  it('keeps the prompt word for word, and splits the agent and its schedule by day the same way', () => {
    const { name, settings, schedule } = agentFrom({ ...task, daily: true, when: whenOf('30 7 * * 1-5') });
    const split = { partition_type: 'daily', partition_start: '2026-12-28', partition_timezone: 'America/New_York', partition_end_offset: 1 };
    expect(name).toBe('prospect_brief');
    expect(settings.steps[0].system_prompt).toBe(task.prompt);
    expect(settings.source.text).toBe('Today is {partition_key}. Follow your instructions.');
    expect(agentFrom({ ...task, daily: true, when: whenOf('0 7 * * *'), way: 'claude' }).settings.source.text).toBe('Today is {partition_key}.');
    expect(settings).toMatchObject(split);
    expect(schedule).toEqual({ cron_expression: '30 7 * * 1-5', execution_timezone: 'America/New_York', default_status: 'STOPPED', ...split });
  });
  it('leaves the days out when it runs more often', () => {
    const { settings, schedule } = agentFrom({ ...task, daily: false, when: whenOf('0 * * * *') });
    expect(settings.partition_type ?? schedule!.partition_type).toBeUndefined();
    expect(settings.source.text).not.toContain('{');
    expect(agentFrom({ ...task, daily: true, scheduled: false, when: whenOf('0 7 * * *') }).schedule).toBeUndefined();
  });
  it('knows what runs at most once a day', () => {
    expect(['0 7 * * *', '30 7 * * 1-5', '0 9 1 * *'].map((c) => onceADay(whenOf(c)))).toEqual([true, true, true]);
    expect(['0 * * * *', '*/15 * * * *', '0 7,19 * * *'].map((c) => onceADay(whenOf(c)))).toEqual([false, false, false]);
  });
  it('lets the person’s own Claude do it, with what it names and nothing that sends', () => {
    const connectors = [
      { id: 'mcp__claude_ai_Gmail', name: 'Gmail', state: 'ready' as const, tools: ['create_draft', 'search_threads', 'send_message', 'trash_thread'] },
      { id: 'mcp__claude_ai_Google_Calendar', name: 'Google Calendar', state: 'ready' as const, tools: ['delete_event', 'list_events'] },
      { id: 'mcp__claude_ai_Neon', name: 'Neon', state: 'ready' as const, tools: ['list_projects'] },
    ];
    const [step] = agentFrom({ ...task, daily: true, when: whenOf('0 7 * * *'), way: 'claude', connectors }).settings.steps;
    expect(step).toMatchObject({ op: 'claude_code', system_prompt: task.prompt });
    expect(step.allowed_tools).toEqual(['WebSearch', 'WebFetch', 'mcp__claude_ai_Google_Calendar__list_events', 'mcp__claude_ai_Gmail__search_threads', 'mcp__claude_ai_Gmail__create_draft']);
    expect(givenTo('Tidy these files', [], 'C:/work')).toMatchObject({ working_directory: 'C:/work', use_project_settings: true, allowed_tools: ['Read', 'Glob', 'Grep', 'Write', 'Edit'] });
    expect(givenTo('Commit it to GitHub', [], null, 'acme/briefs')).toMatchObject({ repository: 'acme/briefs', github_resource_key: '', use_project_settings: true });
    expect(givenTo('Commit it to GitHub', [])).toEqual({ allowed_tools: ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash(git *)'], use_project_settings: true });
    expect(givenTo('Run ./scripts/deploy.sh with DEPLOY_TOKEN and commit it to GitHub', [], null, 'acme/demos')).toMatchObject({ env_vars: ['DEPLOY_TOKEN'], timeout_seconds: 7200, allowed_tools: ['Read', 'Glob', 'Grep', 'Write', 'Edit', 'Bash(git *)', 'Bash(./scripts/*)'] });
  });
  it('says what it uses, and what can’t be added yet', () => {
    expect(needsOf(task.prompt).map((n) => [n.id, n.ready])).toEqual([['web', true], ['calendar', true], ['gmail', true]]);
    expect(needsOf('Tidy the shared folder.')).toEqual([]);
  });

  it('uses the account that was picked', () => {
    const task = { name: 'Brief', prompt: 'Look at my calendar.', daily: false, when: whenOf('0 7 * * *'), timezone: 'UTC', scheduled: false, today: '2026-12-28' };
    const step = (more: object) => agentFrom({ ...task, ...more }).settings.steps[0];
    expect(step({ way: 'claude', account: '~/.dagster-designer/claude-accounts/work' }).claude_account_folder).toBe('~/.dagster-designer/claude-accounts/work');
    expect(step({ way: 'claude' })).not.toHaveProperty('claude_account_folder');
    expect([step({ way: 'claude' }).model, step({ way: 'claude', model: 'claude-sonnet-5-5' }).model]).toEqual(['claude-opus-5-6', 'claude-sonnet-5-6']);
    expect(step({ way: 'dagster', account: 'x' })).not.toHaveProperty('claude_account_folder');
  });
});
