import { createContext, useContext } from 'react';

/** The code location of the Dagster+ agent whose settings are open. Null for one in a project on this computer. */
export const LiveAgent = createContext<string | null>(null);

/** What sits outside an agent's own file (its Slack trigger, a new tool, code) can't be changed along with a live one. */
export const useLiveAgent = () => useContext(LiveAgent);
