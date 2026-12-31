import { useState } from 'react';
import { ContextEngineeringConfigStep } from './ContextEngineeringConfigStep';
import { KnowledgeGraphConfigStep } from './KnowledgeGraphConfigStep';

/** The guided form for something agents can look things up in, and the one for its graph when that is asked for too. */
export function AddKnowledge({ onClose }: { onClose: () => void }) {
  const [graphOf, setGraphOf] = useState<string | null>(null);
  return graphOf ? <KnowledgeGraphConfigStep initialSource={graphOf} onDone={onClose} onClose={onClose} />
    : <ContextEngineeringConfigStep componentType="context_engineering_pipeline" initialAttributes={{}} onBuildGraph={setGraphOf} onDone={onClose} onClose={onClose} />;
}
