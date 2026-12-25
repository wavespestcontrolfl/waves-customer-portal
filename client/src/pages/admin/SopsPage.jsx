// admin-ui-standard: v1
// The SOPs tab of Schedule (owner 2026-12-24): every service's SOP, in All, Lawn, Tree & Shrub and Pest, with the field tools as its
// buttons. The office also gets the steps marked wrong and the Pest ID photos to approve, on All.
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import IdentifySheet, { useIdentify } from '../../components/protocols/IdentifySheet';
import PestPhotoLibrary from '../../components/protocols/PestPhotoLibrary';
import ProtocolGlancePanel from '../../components/protocols/ProtocolGlancePanel';
import SopStepReports from '../../components/protocols/SopStepReports';
import { SOP_LINK_PARAMS, SOP_VIEWS } from '../../components/protocols/sopGroups';
import { UiSurface } from '../../components/ui';

const LINES = { lawn: 'lawn', 'tree-shrub': 'tree_shrub', pest: 'pest' };

export default function SopsPage({ renderHubHeader, isAdmin }) {
  const [params, setParams] = useSearchParams();
  const view = SOP_VIEWS.find(({ key }) => key === params.get('view'))?.key || 'all';
  const office = isAdmin && view === 'all';
  const identify = useIdentify();
  const [identifying, setIdentifying] = useState(false);
  const actions = identify ? [{ label: 'Identify', onClick: () => setIdentifying(true) }] : [];
  const setView = (next) => setParams((had) => {
    const kept = new URLSearchParams([...had].filter(([key]) => !SOP_LINK_PARAMS.includes(key)));
    if (next !== 'all') kept.set('view', next);
    return kept;
  }, { replace: true });
  return (
    <UiSurface density="comfortable" className="min-h-full text-14 text-zinc-900 pb-36 md:pb-6">
      {renderHubHeader({ actions, secondarySections: SOP_VIEWS, secondaryActiveKey: view, onSecondaryChange: setView, secondaryAriaLabel: 'SOPs view' })}
      {office && <SopStepReports />}
      <ProtocolGlancePanel searchParams={params} view={view} />
      {office && <PestPhotoLibrary />}
      {identifying && <IdentifySheet line={LINES[view]} canSaveExample={identify.canSaveExample} onClose={() => setIdentifying(false)} />}
    </UiSurface>
  );
}
