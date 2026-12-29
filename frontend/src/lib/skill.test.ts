import { expect, it } from 'vitest';
import { agentFromSkill } from './skill';

const skill = { name: 'Reply to reviews', description: 'Answers reviews.', prompt: 'Read rules.md, then write the reply.', folder: 'C:/skills/reply', files: ['rules.md'] };

it('works in the skill’s folder, where it only reads, and is handed something each time', () => {
  const { name, settings } = agentFromSkill({ skill, asked: true, claude: true });
  expect(name).toBe('reply_to_reviews');
  expect(settings.source).toEqual({ kind: 'asked' });
  expect(settings.steps[0]).toMatchObject({ op: 'claude_code', system_prompt: skill.prompt, working_directory: 'C:/skills/reply', allowed_tools: ['Read', 'Glob', 'Grep'] });
});
it('may run the scripts that come with it', () => {
  expect(agentFromSkill({ skill: { ...skill, files: ['scripts/count.py'] }, asked: true, claude: true }).settings.steps[0].allowed_tools).toContain('Bash(python *)');
});
it('is done by any model when Claude Code isn’t here, and gets no folder then', () => {
  const step = agentFromSkill({ skill, asked: false, claude: false }).settings.steps[0];
  expect(step).toMatchObject({ op: 'tool_use_loop', system_prompt: skill.prompt });
  expect(step.working_directory).toBeUndefined();
});
it('needs no folder when it is only words', () => {
  expect(agentFromSkill({ skill: { ...skill, folder: null, files: [] }, asked: true, claude: true }).settings.steps[0].working_directory).toBeUndefined();
});
