// admin-ui-standard: v1
// The stop menu (More) with the field tools of the signed-in person's own stop: Photos, Zone, Flag and Estimate, the ones
// Today's full brief had (owner 2026-12-24). Tapping the stop opens its report, so that has no row here.
import { Suspense, useCallback, useRef, useState } from 'react';
import { Camera, FileText, Flag, Map as MapIcon } from 'lucide-react';
import { lazyPanel } from '../LazyPanel';
import TechServicePhotosModal from '../tech/TechServicePhotosModal';
import { FieldPortalClassContext } from '../tech/fieldPortal';
import useTechEstimateSetup from '../tech/useTechEstimates';
import { zoneModalProps } from '../tech/zoneModalProps';
import { DEAD_ASSIGNMENT_STATUSES } from '../../pages/tech/routeStops';
import QuickActionMenu from './QuickActionMenu';

const TechTreatmentZoneModal = lazyPanel(() => import('../tech/TechTreatmentZoneModal'), { dialog: 'Treatment zone' });
const FieldLeadModal = lazyPanel(() => import('../tech/FieldLeadModal'), { dialog: 'Flag opportunity' });
const TechEstimateSheet = lazyPanel(() => import('../tech/TechEstimateSheet'), { dialog: 'Estimate' });

// The estimate tool's setup is read once, the first time a menu with tools opens. Off means no Estimate row.
function EstimateSetup({ children }) {
  return children(useTechEstimateSetup());
}

function toolsFor(visit, setup, open) {
  return [
    ['Photos', Camera],
    visit.traceEligible !== false && ['Zone', MapIcon],
    ['Flag', Flag],
    setup && !DEAD_ASSIGNMENT_STATUSES.has(visit.status) && ['Estimate', FileText],
  ].filter(Boolean).map(([label, Icon]) => ({ label, Icon, onOpen: () => open({ name: label, service: visit }) }));
}

function ToolScreen({ tool, setup, onOpen, onClose }) {
  const { name, service, prospect } = tool;
  if (name === 'Photos') return <TechServicePhotosModal serviceId={service.id} customerName={service.customerName || 'Customer'} onClose={onClose} />;
  if (name === 'Zone') return <TechTreatmentZoneModal {...zoneModalProps(service)} onClose={onClose} />;
  if (name === 'Flag') return <FieldLeadModal service={service} initialProspect={prospect || null} onClose={onClose} />;
  // A price only the office can give goes on as a flag, with what was already typed.
  return <TechEstimateSheet setup={setup} service={service} onClose={onClose}
    onHandOff={(handed) => onOpen({ name: 'Flag', service: handed.service || {}, prospect: handed.prospect })} />;
}

function OwnStopMenu({ setup, ...menu }) {
  const [tool, setTool] = useState(null);
  const close = useCallback(() => setTool(null), []);
  const { dayActions, ownStop } = menu;
  const actions = ownStop && dayActions ? { ...dayActions, tools: toolsFor(dayActions.visit, setup, setTool) } : dayActions;
  return (
    <>
      <QuickActionMenu {...menu} dayActions={actions} />
      {/* The field class gives these screens the look they have on Today. */}
      {tool && <FieldPortalClassContext.Provider value="tech-field-portal">
        <Suspense fallback={null}><ToolScreen tool={tool} setup={setup} onOpen={setTool} onClose={close} /></Suspense>
      </FieldPortalClassContext.Provider>}
    </>
  );
}

export default function StopMenu({ staffId, ...menu }) {
  // Asked of the stop, not of the day's actions: those come back with the signal, and an open screen of the menu must stay.
  const ownStop = Boolean(staffId && menu.service && String(menu.service.technicianId ?? '') === String(staffId));
  const used = useRef(false);
  if (ownStop) used.current = true;
  if (!used.current) return <QuickActionMenu {...menu} />;
  return <EstimateSetup>{(setup) => <OwnStopMenu {...menu} ownStop={ownStop} setup={setup} />}</EstimateSetup>;
}
