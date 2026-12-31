import { expect, it } from 'vitest';
import { BACKUP_SINCE, backupsFor, hasAiStep, nameOf, withBackup } from './backupModel';

const key = (name: string, filled_in = true) => ({ name, filled_in });

it('offers the AIs of other providers whose key is there', () => {
  const keys = [key('OPENAI_API_KEY'), key('ANTHROPIC_API_KEY'), key('MISTRAL_API_KEY', false), key('SLACK_TOKEN')];
  expect(backupsFor('gemini/gemini-3.5-flash', keys)).toEqual(['gpt-5.4-mini', 'anthropic/claude-haiku-5-5']);
  expect(backupsFor('gpt-5.4-mini', keys)).toEqual(['anthropic/claude-haiku-5-5']);
  expect(backupsFor('claude-opus-5-6', keys, true)).toEqual(['gpt-5.4-mini', 'claude-code/claude-opus-5-6']);
  expect(backupsFor('claude-code/claude-opus-5-6', [], true)).toEqual([]);
});

it('says who that is', () => {
  expect(nameOf('anthropic/claude-haiku-5-5')).toBe('Anthropic (Claude Haiku 5.5)');
  expect(nameOf('gpt-5.4-mini')).toBe('OpenAI (gpt-5.4-mini)');
});

it('puts it on the steps that ask an AI, which takes a newer library', () => {
  const items = [
    { component_id: 'file_ingestion', instance_name: 'a', attributes: {} },
    { component_id: 'data_enricher', instance_name: 'b', needs_version: '0.10.320', attributes: { model: 'x' } },
    { component_id: 'agentic_pipeline', instance_name: 'c', attributes: { steps: [{ op: 'mcp_call' }] } },
  ];
  const [a, b, c] = withBackup(items, 'gpt-5.4-mini');
  expect([a, c]).toEqual([items[0], items[2]]);
  expect(b).toMatchObject({ needs_version: BACKUP_SINCE, attributes: { model: 'x', fallback_models: ['gpt-5.4-mini'] } });
  expect(withBackup(items, '')).toBe(items);
  expect([hasAiStep(items), hasAiStep([items[0], items[2]])]).toEqual([true, false]);
});
