import { useState } from 'react';
import { Blocks, Package } from 'lucide-react';
import { PageHeader } from './PageHeader';
import { CommunityTemplates } from './CommunityTemplates';
import { IntegrationCatalog } from './IntegrationCatalog';
import { useProjectStore } from '@/hooks/useProject';

type LibraryTab = 'components' | 'integrations';

interface LibraryProps {
  /** Forwarded to CommunityTemplates — called with the installed
   *  component_type once "Install Component" succeeds, so the caller can
   *  route it into the shared ComponentConfigModal flow (App.tsx's
   *  handleAddComponentType) the same way ComponentPalette/AddDataDialog
   *  already do. Optional: TemplateBuilder's Community tab renders
   *  CommunityTemplates without this, which just skips the auto-configure
   *  handoff. */
  onComponentInstalled?: (componentType: string) => void;
}

export function Library({ onComponentInstalled }: LibraryProps = {}) {
  const { currentProject } = useProjectStore();
  const [tab, setTab] = useState<LibraryTab>('components');

  return (
    <div className="h-full flex flex-col bg-white">
      <PageHeader title="Library" about="Everything you can add to a project." className="px-8 pb-2 pt-6" />
      {/* Sub-nav — flush left to match Automation tab style */}
      <div className="flex-shrink-0 border-b border-gray-200 flex items-center px-4">
        <button
          onClick={() => setTab('components')}
          className={`flex items-center gap-2 px-4 py-3 text-sm font-medium border-b-2 transition-colors ${
            tab === 'components'
              ? 'border-primary text-primary'
              : 'border-transparent text-gray-600 hover:text-gray-900'
          }`}
        >
          <Blocks className="w-4 h-4" />
          <span>Eric's component library</span>
          <span className="text-xs text-gray-400">Steps, checks and connections to add</span>
        </button>
        <button
          onClick={() => setTab('integrations')}
          className={`flex items-center gap-2 px-4 py-3 text-sm font-medium border-b-2 transition-colors ${
            tab === 'integrations'
              ? 'border-primary text-primary'
              : 'border-transparent text-gray-600 hover:text-gray-900'
          }`}
        >
          <Package className="w-4 h-4" />
          <span>Integrations</span>
          <span className="text-xs text-gray-400">Packages made by Dagster</span>
        </button>
      </div>

      {/* Body */}
      <div className="flex-1 min-h-0 overflow-hidden">
        {tab === 'components' && <CommunityTemplates onComponentInstalled={onComponentInstalled} />}
        {tab === 'integrations' && <IntegrationCatalog projectId={currentProject?.id} />}
      </div>
    </div>
  );
}
