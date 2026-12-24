import { AgentFlowEditor } from './AgentFlowEditor';

/** The step editor in the side panel, which takes changes one setting at a time. */
export function AgentFlowSidebar({ attributes, onChange }: { attributes: Record<string, any>; onChange: (name: string, next: any) => void }) {
  return <AgentFlowEditor attributes={attributes} onChange={(next) => Object.entries(next).forEach(([k, v]) => { if (v !== attributes[k]) onChange(k, v); })} />;
}
