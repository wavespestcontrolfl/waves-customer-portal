// admin-ui-standard: v1
// The SOPs tab of Schedule (owner 2026-12-24): every service's SOP, in All, Lawn, Tree & Shrub and Pest, with the field tools as its
// buttons. The office also gets the steps marked wrong and the Pest ID photos to approve, on All.
import { useSearchParams } from 'react-router-dom';
import DiagnoseAnswers from '../../components/protocols/DiagnoseAnswers';
import DiagnoseReads from '../../components/protocols/DiagnoseReads';
import DiagnoseSheet from '../../components/protocols/DiagnoseSheet';
import IdentifySheet, { useIdentify } from '../../components/protocols/IdentifySheet';
import MixSheet from '../../components/protocols/MixSheet';
import PhotoDiagnosis from '../../components/protocols/PhotoDiagnosis';
import PestPhotoLibrary from '../../components/protocols/PestPhotoLibrary';
import SopLibrary from '../../components/protocols/SopLibrary';
import SopStepReports from '../../components/protocols/SopStepReports';
import { SOP_LINK_PARAMS, SOP_VIEWS } from '../../components/protocols/sopGroups';
import { StockOrdersProvider } from '../../components/schedule/StockOrders';
import { UiSurface } from '../../components/ui';

// The service lines of a view, its own first.
const LINES = { lawn: ['lawn'], 'tree-shrub': ['tree_shrub'], pest: ['pest', 'termite', 'mosquito', 'rodent'] };

// One Diagnose in place of the two photo tools, for the logins the server gives it to.
function toolsFor(view, identify) {
  if (identify?.diagnose) return ['Mix', 'Diagnose'];
  return ['Mix', view === 'lawn' && 'Diagnose', identify && 'Identify'].filter(Boolean);
}

function PhotoTool({ tool, identify, isAdmin, ...sheet }) {
  if (tool === 'Diagnose') return identify?.diagnose ? <StockOrdersProvider isAdmin={isAdmin}><PhotoDiagnosis isAdmin={isAdmin} {...sheet} /></StockOrdersProvider> : <DiagnoseSheet onClose={sheet.onClose} />;
  return tool === 'Identify' ? <IdentifySheet canSaveExample={identify.canSaveExample} {...sheet} /> : null;
}

export default function SopsPage({ renderHubHeader, isAdmin }) {
  const [params, setParams] = useSearchParams();
  const view = SOP_VIEWS.find(({ key }) => key === params.get('view'))?.key || 'all';
  const office = isAdmin && view === 'all';
  const identify = useIdentify();
  const tools = toolsFor(view, identify);
  const asked = params.get('tool');
  const tool = tools.find((name) => name === asked) || (asked === 'Identify' && identify?.diagnose && 'Diagnose');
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
      {office && <DiagnoseAnswers />}
      {office && <DiagnoseReads />}
      <SopLibrary searchParams={params} view={view}>{office && <PestPhotoLibrary />}</SopLibrary>
      {tool === 'Mix' && <MixSheet lines={LINES[view]} onClose={close} />}
      <PhotoTool tool={tool} identify={identify} isAdmin={isAdmin} line={LINES[view]?.[0]} onClose={close} />
    </UiSurface>
  );
}
