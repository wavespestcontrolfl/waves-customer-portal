// admin-ui-standard: v1
// The stop menu (More) with the field tools of the signed-in person's own stop: Photos, Zone, Flag and Estimate, plus the
// photo check on a lawn stop and the fertilizer map on a lawn or tree stop (owner 2026-12-24), and the visit's SOP. On site it adds
// visual notes, recap clips and Treat today (owner 2026-12-25). A technician also has No-show, which only tells the office (owner 2026-12-26). Tapping the stop opens its report, so that has no row here.
import { Suspense, useCallback, useRef, useState } from 'react';
import { CalendarPlus, Camera, ClipboardList, FileText, Flag, Map as MapIcon, UserRound } from 'lucide-react';
import { lazyPanel } from '../LazyPanel';
import TechServicePhotosModal from '../tech/TechServicePhotosModal';
import { FieldPortalClassContext } from '../tech/fieldPortal';
import useTechEstimateSetup from '../tech/useTechEstimates';
import { zoneModalProps } from '../tech/zoneModalProps';
import { useFeatureFlag } from '../../hooks/useFeatureFlag';
import { isPestControlService } from '../../lib/pest-fast-complete';
import { useRecapRecovery } from '../../lib/recapUploads';
import { detectServiceCategory } from '../../lib/service-colors';
import { etDateString } from '../../lib/timezone';
import { DEAD_ASSIGNMENT_STATUSES, TERMINAL_STATUSES } from '../../pages/tech/routeStops';
import QuickActionMenu from './QuickActionMenu';

const TechTreatmentZoneModal = lazyPanel(() => import('../tech/TechTreatmentZoneModal'), { dialog: 'Treatment zone' });
const FieldLeadModal = lazyPanel(() => import('../tech/FieldLeadModal'), { dialog: 'Flag opportunity' });
const TechEstimateSheet = lazyPanel(() => import('../tech/TechEstimateSheet'), { dialog: 'Estimate' });
const LawnPhotoCheckSheet = lazyPanel(() => import('../tech/LawnPhotoCheckSheet'), { dialog: 'Photo check' });
const FertilizerMapDialog = lazyPanel(() => import('../tech/PropertyFertilizerMap').then((m) => m && { default: m.FertilizerMapDialog }), { dialog: 'Fertilizer map' });
const VisitSopSheet = lazyPanel(() => import('../protocols/VisitSop').then((m) => m && { default: m.VisitSopSheet }), { dialog: 'SOP' });
const stopToolSheet = (name, dialog) => lazyPanel(() => import('./StopToolSheets').then((m) => m && { default: m[name] }), { dialog });
const VisualNotesSheet = stopToolSheet('VisualNotesSheet', 'Visual notes');
const ClipsSheet = stopToolSheet('ClipsSheet', 'Clips');
const TreatTodaySheet = stopToolSheet('TreatTodaySheet', 'Treat today');
const BookVisitSheet = lazyPanel(() => import('./BookVisitSheet'), { dialog: 'Book' });
const PlanSheet = lazyPanel(() => import('./PlanSheet'), { dialog: 'Plan' });
const NoShowSheet = stopToolSheet('NoShowSheet', 'No-show');

// The estimate tool's setup is read once, the first time a menu with tools opens. Off means no Estimate row.
function EstimateSetup({ children }) {
  return children(useTechEstimateSetup());
}

// What the technician does only while at the home.
function onSiteTools(visit, flags) {
  if (visit.status !== 'on_site') return [];
  return [
    flags.visualNotes && ['Visual notes', Camera],
    flags.clips && isPestControlService(visit) && ['Clips', Camera],
    visit.onsiteTreatTodayOffer?.estimateId && ['Treat today', FileText],
  ];
}

// A technician tells the office nobody was home. The office marks a no-show itself, so it has no row here.
const canTellNoShow = (visit, office) => !office && !TERMINAL_STATUSES.has(visit.status) && visit.scheduledDate === etDateString();

function toolsFor(visit, setup, flags, open) {
  const kind = detectServiceCategory(visit.serviceType);
  return [
    ['Photos', Camera],
    kind === 'lawn' && !TERMINAL_STATUSES.has(visit.status) && ['Photo check', Camera],
    visit.traceEligible !== false && ['Zone', MapIcon],
    ['lawn', 'tree'].includes(kind) && !DEAD_ASSIGNMENT_STATUSES.has(visit.status) && ['Fertilizer', MapIcon],
    ['Flag', Flag],
    setup && !DEAD_ASSIGNMENT_STATUSES.has(visit.status) && ['Estimate', FileText],
    ['SOP', ClipboardList],
    ...onSiteTools(visit, flags),
    flags.book && visit.customerId && !DEAD_ASSIGNMENT_STATUSES.has(visit.status) && ['Book', CalendarPlus],
    flags.plan && visit.isRecurring && !DEAD_ASSIGNMENT_STATUSES.has(visit.status) && ['Plan', CalendarPlus],
    canTellNoShow(visit, flags.office) && ['No-show', UserRound],
  ].filter(Boolean).map(([label, Icon]) => ({ label, Icon, onOpen: () => open({ name: label, service: visit }) }));
}

const SCREENS = { SOP: ({ service, onClose }) => <VisitSopSheet visit={service} onClose={onClose} />, 'Visual notes': VisualNotesSheet, Clips: ClipsSheet, 'Treat today': TreatTodaySheet, Book: BookVisitSheet, Plan: PlanSheet, 'No-show': NoShowSheet };

function ToolScreen({ tool, setup, onOpen, onClose, ...shared }) {
  const { name, service, prospect, onChanged } = tool;
  const Screen = SCREENS[name];
  if (Screen) return <Screen service={service} onChanged={onChanged} onClose={onClose} {...shared} />;
  if (name === 'Photos') return <TechServicePhotosModal serviceId={service.id} customerName={service.customerName || 'Customer'} onClose={onClose} />;
  if (name === 'Photo check') return <LawnPhotoCheckSheet service={service} onClose={onClose} />;
  if (name === 'Fertilizer') return <FertilizerMapDialog endpoint={`/admin/schedule/${encodeURIComponent(service.id)}/property-areas/fertilizer-map`} onClose={onClose} />;
  if (name === 'Zone') return <TechTreatmentZoneModal {...zoneModalProps(service)} onClose={onClose} />;
  if (name === 'Flag') return <FieldLeadModal service={service} initialProspect={prospect || null} onClose={onClose} />;
  // A price only the office can give goes on as a flag, with what was already typed.
  return <TechEstimateSheet setup={setup} service={service} onClose={onClose}
    onHandOff={(handed) => onOpen({ name: 'Flag', service: handed.service || {}, prospect: handed.prospect })} />;
}

function OwnStopMenu({ setup, staffId, ...menu }) {
  const flags = { visualNotes: useFeatureFlag('visual_service_notes_enabled', false), clips: useFeatureFlag('pest-recap-v1', false), office: menu.office, book: menu.canBook && !menu.office, plan: menu.canChangePlan && !menu.office };
  const recovery = useRecapRecovery();
  const [tool, setTool] = useState(null);
  const close = useCallback(() => setTool(null), []);
  const { dayActions, ownStop } = menu;
  // The day's actions go when the menu closes, so the open screen keeps the refresh it may need.
  const openTool = (next) => setTool({ ...next, onChanged: dayActions.onRefresh });
  const actions = ownStop && dayActions ? { ...dayActions, tools: toolsFor(dayActions.visit, setup, flags, openTool) } : dayActions;
  return (
    <>
      <QuickActionMenu {...menu} dayActions={actions} />
      {/* The field class gives these screens the look they have on Today. */}
      {tool && <FieldPortalClassContext.Provider value="tech-field-portal">
        <Suspense fallback={null}><ToolScreen tool={tool} setup={setup} onOpen={setTool} onClose={close} staffId={staffId} recovery={recovery} /></Suspense>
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
  return <EstimateSetup>{(setup) => <OwnStopMenu {...menu} staffId={staffId} ownStop={ownStop} setup={setup} />}</EstimateSetup>;
}
