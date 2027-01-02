import type { RunSetting, StepRunSettings } from '@/services/api';

/** What is typed in, by step and then by setting. Only what was touched is in it. */
export type Typed = Record<string, Record<string, string>>;

/** A setting's value as its field shows it. */
export function shown(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value) && value.every((v) => typeof v === 'string')) return value.join('\n');
  return typeof value === 'object' ? JSON.stringify(value) : String(value);
}

/** What was typed as the value Dagster takes, or what is wrong with it. */
export function read(field: RunSetting, text: string): { value?: unknown; problem?: string } {
  const said = text.trim();
  if (field.kind === 'list') return { value: text.split('\n').map((l) => l.trim()).filter(Boolean) };
  if (!said && field.kind !== 'text') return field.required ? { problem: 'Fill this in.' } : { value: null };
  if (field.kind === 'whole') return /^-?\d+$/.test(said) ? { value: Number(said) } : { problem: 'This has to be a whole number.' };
  if (field.kind === 'number') return Number.isFinite(Number(said)) ? { value: Number(said) } : { problem: 'This has to be a number.' };
  if (field.kind === 'yes_no') return { value: said === 'true' };
  if (field.kind === 'other') {
    try { return { value: JSON.parse(said) }; } catch { return { problem: 'This has to be written as JSON.' }; }
  }
  if (!said && field.required) return { problem: 'Fill this in.' };
  return { value: text };
}

/** The run's settings in the form Dagster takes, with only what differs from how each step is set up. */
export function toConfig(steps: StepRunSettings[], typed: Typed): { config: Record<string, any>; problems: Typed } {
  const ops: Record<string, { config: Record<string, unknown> }> = {};
  const problems: Typed = {};
  for (const step of steps) {
    for (const field of step.fields) {
      const text = typed[step.op_name]?.[field.name] ?? shown(field.default);
      if (!field.required && text === shown(field.default)) continue;
      const { value, problem } = read(field, text);
      if (problem) (problems[step.op_name] ??= {})[field.name] = problem;
      else (ops[step.op_name] ??= { config: {} }).config[field.name] = value;
    }
  }
  return { config: Object.keys(ops).length ? { ops } : {}, problems };
}
