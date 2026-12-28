import { useState } from 'react';
import { useProjectStore } from '@/hooks/useProject';
import { AutoMLConfigStep } from './AutoMLConfigStep';
import { DataPreviewModal } from './DataPreviewModal';
import { JoinConfigStep } from './JoinConfigStep';
import { SqlTransformConfigStep } from './SqlTransformConfigStep';
import { TransformSourcePicker } from './TransformSourcePicker';

type Step =
  | { at: 'pick' }
  | { at: 'connect' }
  | { at: 'transform'; assetKey: string }
  | { at: 'join'; left: string }
  | { at: 'learn'; assetKey: string };

/** Clean up or combine a table: pick one (or connect it first), then work on it with its rows in view. */
export function CleanUpData({ onClose }: { onClose: () => void }) {
  const { currentProject, loadProject } = useProjectStore();
  const [step, setStep] = useState<Step>({ at: 'pick' });
  if (!currentProject) return null;
  const transform = (assetKey: string) => setStep({ at: 'transform', assetKey });
  switch (step.at) {
    case 'pick':
      return <TransformSourcePicker onPickExistingAsset={transform} onPickRawSource={() => setStep({ at: 'connect' })} onClose={onClose} />;
    case 'connect':
      return <SqlTransformConfigStep onConnected={transform} onClose={onClose} />;
    case 'transform':
      return (
        <DataPreviewModal
          isOpen
          onClose={onClose}
          projectId={currentProject.id}
          assetKey={step.assetKey}
          assetName={step.assetKey}
          initialMode="transform"
          onTransformerCreated={() => { loadProject(currentProject.id); }}
          onHandoffToAutoML={(assetKey) => setStep({ at: 'learn', assetKey })}
          onHandoffToJoin={(left) => setStep({ at: 'join', left })}
        />
      );
    case 'join':
      return <JoinConfigStep initialLeftAssetKey={step.left} onDone={onClose} onClose={onClose} />;
    case 'learn':
      return <AutoMLConfigStep componentType="automl_asset" initialAttributes={{ upstream_asset_key: step.assetKey }} onDone={onClose} onClose={onClose} />;
  }
}
