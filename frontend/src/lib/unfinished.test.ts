import { describe, expect, it } from 'vitest';
import { fillIn, isUnfinished, openFile, sayUnfinished, unfinished } from './unfinished';

const csv = { component_type: 'dataframe_from_csv', config: { asset_name: 'raw', file_path: 'TODO: path or URL of the reviews' } };
const agent = { component_type: 'agentic_pipeline', config: { steps: [{ id: 'a', model: 'TODO_model', api_key_env_var: 'TODO_key' }, { id: 'b', model: 'TODO_model' }] } };

describe('what a plan left open', () => {
  it('sees every way the AI writes it, but not a list called todos', () => {
    expect(['TODO', 'TODO_model', 'TODO: the path', 'TODO the path'].every(isUnfinished)).toBe(true);
    expect(['todos.csv', 'TODOs', 'data/TODO.csv', '', null].some(isUnfinished)).toBe(false);
  });
  it('looks inside the steps of an agent, and says each thing once', () => {
    expect(unfinished(agent.config)).toHaveLength(3);
    expect(sayUnfinished(agent.config)).toBe('which AI, the AI key');
    expect(sayUnfinished(csv.config)).toBe('the file');
  });
  it('finds the one file to choose and fills it in without touching the plan it had', () => {
    const open = openFile([csv, agent])!;
    expect(open).toEqual({ pick: 0, path: ['file_path'], kinds: ['csv', 'tsv', 'txt'] });
    expect(fillIn(csv.config, open.path, 'C:/r.csv').file_path).toBe('C:/r.csv');
    expect(csv.config.file_path).toContain('TODO');
    expect(openFile([csv, csv])).toBeNull();
    expect(openFile([agent])).toBeNull();
  });
  it('fills in a setting inside a list', () => {
    expect(fillIn(agent.config, ['steps', 1, 'model'], 'm').steps.map((s) => s.model)).toEqual(['TODO_model', 'm']);
  });
});
