import { create } from 'zustand';

/** What the AI bar is doing, for the empty map behind it: "Your project is empty" is not what to say while a plan is on its way. */
export const useAiBarState = create<{ doing: 'nothing' | 'planning' | 'plan' }>(() => ({ doing: 'nothing' }));
