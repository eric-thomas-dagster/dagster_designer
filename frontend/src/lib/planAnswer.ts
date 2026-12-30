interface Answered { picks: unknown[]; clarifying_question?: unknown; summary?: string }

/** What the AI said when the person asked a question instead of for steps to add. */
export const answerIn = (plan: Answered): string | null =>
  (plan.picks.length === 0 && !plan.clarifying_question && plan.summary?.trim()) || null;
