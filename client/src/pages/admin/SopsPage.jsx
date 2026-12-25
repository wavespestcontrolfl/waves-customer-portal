// admin-ui-standard: v1
// The SOPs tab of Schedule (owner 2026-12-24): every service's SOP, in All, Lawn, Tree & Shrub and Pest, with the field tools as its
// buttons. The office also gets the steps marked wrong and the Pest ID photos to approve, on All.
import { useSearchParams } from 'react-router-dom';
import DiagnoseSheet from '../../components/protocols/DiagnoseSheet';
import IdentifySheet, { useIdentify } from '../../components/protocols/IdentifySheet';
import MixSheet from '../../components/protocols/MixSheet';
import PestPhotoLibrary from '../../components/protocols/PestPhotoLibrary';
import ProtocolGlancePanel from '../../components/protocols/ProtocolGlancePanel';
import SopStepReports from '../../components/protocols/SopStepReports';
import { SOP_LINK_PARAMS, SOP_VIEWS } from '../../components/protocols/sopGroups';
import { UiSurface } from '../../components/ui';

// The service lines of a view, its own first.
const LINES = { lawn: ['lawn'], 'tree-shrub': ['tree_shrub'], pest: ['pest', 'termite', 'mosquito', 'rodent'] };

export default function SopsPage({ renderHubHeader, isAdmin }) {
  const [params, setParams] = useSearchParams();
  const view = SOP_VIEWS.find(({ key }) => key === params.get('view'))?.key || 'all';
  const office = isAdmin && view === 'all';
  const identify = useIdentify();
  const tools = ['Mix', view === 'lawn' && 'Diagnose', identify && 'Identify'].filter(Boolean);
  const tool = tools.find((name) => name === params.get('tool'));
  // The view and the open tool are in the address, so a link can open them too.
  const setParam = (key, value, gone = [key]) => setParams((had) => {
    const kept = new URLSearchParams([...had].filter(([name]) => !gone.includes(name)));
    if (value) kept.set(key, value);
    return kept;
  }, { replace: true });
  const setView = (next) => setParam('view', next !== 'all' && next, SOP_LINK_PARAMS);
  const actions = tools.map((label) => ({ label, onClick: () => setParam('tool', label) }));
  const close = () => setParam('tool');
  return (
    <UiSurface density="comfortable" className="min-h-full text-14 text-zinc-900 pb-36 md:pb-6">
      {renderHubHeader({ actions, secondarySections: SOP_VIEWS, secondaryActiveKey: view, onSecondaryChange: setView, secondaryAriaLabel: 'SOPs view' })}
      {office && <SopStepReports />}
      <ProtocolGlancePanel searchParams={params} view={view}>{office && <PestPhotoLibrary />}</ProtocolGlancePanel>
      {tool === 'Mix' && <MixSheet lines={LINES[view]} onClose={close} />}
      {tool === 'Diagnose' && <DiagnoseSheet onClose={close} />}
      {tool === 'Identify' && <IdentifySheet line={LINES[view]?.[0]} canSaveExample={identify.canSaveExample} onClose={close} />}
    </UiSurface>
  );
}
