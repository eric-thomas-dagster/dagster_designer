import { describe, expect, it } from 'vitest';
import { agentFrom, needsOf, onceADay } from './claudeTask';
import { whenOf } from './quickSchedule';

const task = { name: 'Prospect brief!', prompt: 'Read {this}. Use web search, the Google Calendar connector and a Gmail draft.', timezone: 'America/New_York', scheduled: true, today: '2026-12-28' };

describe('a Claude task as an agent', () => {
  it('keeps the prompt word for word, and splits the agent and its schedule by day the same way', () => {
    const { name, settings, schedule } = agentFrom({ ...task, daily: true, when: whenOf('30 7 * * 1-5') });
    const split = { partition_type: 'daily', partition_start: '2026-12-28', partition_timezone: 'America/New_York', partition_end_offset: 1 };
    expect(name).toBe('prospect_brief');
    expect(settings.steps[0].system_prompt).toBe(task.prompt);
    expect(settings.source.text).toContain('{partition_key}');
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
  it('says what it uses, and what can’t be added yet', () => {
    expect(needsOf(task.prompt).map((n) => [n.id, n.ready])).toEqual([['web', true], ['calendar', false], ['gmail', false]]);
    expect(needsOf('Tidy the shared folder.')).toEqual([]);
  });
});
