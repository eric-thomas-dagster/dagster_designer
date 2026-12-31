/** The Claude Code on this computer as the AI of a step: "claude-code/claude-opus-5-6". It answers on the person's own plan, without a key. */
import type { ModelChoice } from '@/components/KnowledgeFields';
import { BEST_CLAUDE } from './claudeModels';

export const CLAUDE_CODE = 'claude-code';
/** The library that can. */
export const CLAUDE_MODEL_SINCE = '0.10.335';
export const claudeCodeModel = (): ModelChoice => ({ connection: '', provider: CLAUDE_CODE, model: `${CLAUDE_CODE}/${BEST_CLAUDE}`, apiKeyEnvVar: '' });
export const byClaudeCode = (model: unknown): boolean => String(model ?? '').startsWith(`${CLAUDE_CODE}/`);

/** Whether anything in these settings has it as its model. */
export const asksClaudeCode = (settings: unknown): boolean =>
  !!settings && typeof settings === 'object' && Object.entries(settings).some(([k, v]) => (k === 'model' && byClaudeCode(v)) || asksClaudeCode(v));

/** It answers, and doesn't use tools that way: a step that does is one of its own kind. */
export const needsTools = (settings: unknown): boolean =>
  !!settings && typeof settings === 'object' && ((settings as Record<string, unknown>).op === 'tool_use_loop'
    || (!['claude_code', 'codex', 'vibe', 'opencode', 'mcp_call'].includes(String((settings as Record<string, unknown>).op)) && !!((settings as Record<string, any>).mcp_servers?.length))
    || Object.values(settings).some(needsTools));
