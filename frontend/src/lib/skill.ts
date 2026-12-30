/** A skill as an agent: its instructions, the files that go with them, and what it seems to need. */
import type { ClaudeConnector, Skill } from '@/services/api';
import { environmentIn, PYTHON, withCommands } from './agentEnvironment';
import { STEP_KINDS, toId, type Step } from './agentFlow';
import type { AgentStarter } from './agentStarters';
import { BEST_CLAUDE } from './claudeModels';
import { givenTo } from './claudeTask';
import { withFolder } from './claudeStep';
import { doneBy } from './doneBy';
import { inRepository } from './workPlace';

/** The programs its own scripts are run with. */
const RUNS: [RegExp, string][] = [[/\.py$/i, PYTHON[0]], [/\.py$/i, PYTHON[1]], [/\.(js|mjs)$/i, 'node *'], [/\.sh$/i, 'bash *']];

export function agentFromSkill({ skill, asked, claude, connectors }: {
  skill: Skill;
  /** It works on something a person or another program hands it, every time. Otherwise it knows what to do by itself. */
  asked: boolean;
  /** Claude Code is here and signed in, so it can do it with the skill's files. */
  claude: boolean;
  connectors?: ClaudeConnector[];
}): AgentStarter {
  let step: Record<string, any> = { ...givenTo(skill.prompt, connectors), id: 'answer', op: 'claude_code', model: BEST_CLAUDE, description: STEP_KINDS.claude_code.help, source: 'source', system_prompt: skill.prompt };
  // What its instructions call "scripts/check.py" is found when it works in the skill's own folder.
  if (skill.folder && skill.files.length && !inRepository(step)) {
    step = { ...step, ...withFolder(step, 'look'), working_directory: skill.folder };
    const commands = [...new Set([...environmentIn(skill.prompt).commands, ...RUNS.filter(([kind]) => skill.files.some((f) => kind.test(f))).map(([, run]) => run)])];
    if (commands.length) step = { ...step, ...withCommands(step, commands) };
  }
  return {
    id: 'claude_task', title: skill.name.trim(), name: toId(skill.name) || 'skill',
    description: 'Your skill, word for word. Look over what it may use, then try it on an example. The skill itself stays as it is.',
    settings: {
      source: asked ? { kind: 'asked' } : { kind: 'literal', text: 'Follow your instructions.' },
      outputs: { assets: ['answer'] },
      steps: [claude ? step : doneBy(step as Step, 'tool_use_loop').step],
    },
  };
}
