// admin-ui-standard: v1
// What the office still has to settle, as the Follow-ups view of Schedule (owner 2026-12-24): every list open, one card each. It changes no
// visit by itself. The calendar stays unmounted here, so a visit's link starts on its own day.
import { Suspense, useState } from 'react';
import { lazyPanel } from '../../components/LazyPanel';
import { withOfficeFields } from '../../components/schedule/useHydratedOfficeService';
import { ActionFeedback, UiSurface } from '../../components/ui';
import useVisiblePageRefresh from '../../hooks/useVisiblePageRefresh';
import { adminFetch } from '../../utils/admin-fetch';
import {
  AlertsToCheck, FollowUpsToBook, HeldVisits, MissedBookings, QuotesToSend, StuckCharges, VisitsToBill, VisitsToClose,
} from './followUps/FollowUpLists';
import openAlerts from './followUps/openAlerts';
import openVisits from './followUps/openVisits';
import useOfficeList, { readPages } from './followUps/useOfficeList';
import useRowActions from './followUps/useRowActions';

const RescheduleModal = withOfficeFields(lazyPanel(
  () => import('./SchedulePage').then((m) => ({ default: m.RescheduleModal })),
  { dialog: 'Reschedule appointment' },
), { block: true });

const REFRESH_MS = 120000;
const askVisits = () => readPages('/admin/command-center/stale-visits', ['visits']);
const askMoney = () => readPages('/admin/schedule/forgotten-money', ['stuckOnSite', 'droppedBookings', 'forgottenQuotes']);
const askAlerts = () => readPages('/admin/dispatch/alerts', ['alerts']);
// Holds can be switched off on the server: then there is no such list, and nothing failed.
const askHeld = () => adminFetch('/admin/schedule/on-hold').catch((error) => {
  if (error.details?.enabled === false) return { visits: [] };
  throw error;
});

const toMove = (row) => ({
  id: row.id, customerId: row.customerId, customerName: row.customerName || row.name, serviceType: row.serviceType || row.service,
  scheduledDate: row.scheduledDate || row.day, windowStart: row.windowStart, windowEnd: row.windowEnd,
  technicianId: row.technicianId, estimatedDuration: row.estimatedDuration, heldAt: row.heldAt,
});

// What did not load, each with the list to ask again.
function notLoaded({ visits, alerts, money, held }) {
  return [
    [visits.failed, visits.data ? 'Open visits are not up to date.' : 'Open visits did not load.', visits],
    [visits.data?.invoiceStatusUnavailable, 'Invoices did not load.', visits],
    [visits.data?.unbilledCompletedError, visits.data?.unbilledCompletedError, visits],
    [visits.data?.ambiguousChargesError, visits.data?.ambiguousChargesError, visits],
    [alerts.failed, alerts.data ? 'Follow-ups to book and To check are not up to date.' : 'Follow-ups to book and To check did not load.', alerts],
    [money.failed, money.data ? 'Missed bookings and quotes are not up to date.' : 'Missed bookings and quotes did not load.', money],
    [held.failed, held.data ? 'Visits on hold are not up to date.' : 'Visits on hold did not load.', held],
  ].filter(([failed]) => failed);
}

function Lists({ visits, alerts, money, held, onMove, onChanged }) {
  const act = useRowActions(onChanged);
  const { flagged, toBook, toCheck } = openAlerts(alerts.data || {});
  const { recent, older, noArrival } = openVisits(visits.data || {}, money.data || {}, flagged);
  const { droppedBookings = [], forgottenQuotes = [] } = money.data || {};
  const { unbilledCompleted = [], ambiguousCharges = [] } = visits.data || {};
  const heldRows = held.data?.visits || [];
  const failures = notLoaded({ visits, alerts, money, held });
  const any = [recent, older, noArrival, toBook, heldRows, toCheck, droppedBookings, forgottenQuotes, unbilledCompleted, ambiguousCharges, failures].some((rows) => rows.length);
  if (!any) return <ActionFeedback>Nothing to follow up.</ActionFeedback>;
  return (
    <>
      {failures.map(([, text, list]) => <ActionFeedback key={text} error onRetry={list.read} className="mb-4">{text}</ActionFeedback>)}
      <div className="lg:columns-2 lg:gap-6">
        <VisitsToClose title="Not closed out" rows={recent} act={act} onMove={onMove} />
        <VisitsToClose title="No arrival on record" rows={noArrival} act={act} onMove={onMove} />
        <FollowUpsToBook rows={toBook} act={act} />
        <HeldVisits rows={heldRows} act={act} onMove={onMove} />
        <AlertsToCheck rows={toCheck} act={act} />
        <MissedBookings rows={droppedBookings} />
        <QuotesToSend rows={forgottenQuotes} />
        <VisitsToBill rows={unbilledCompleted} />
        <StuckCharges rows={ambiguousCharges} />
        <VisitsToClose title="Older, not closed out" rows={older} act={act} onMove={onMove} />
      </div>
    </>
  );
}

export default function FollowUpsPage() {
  const lists = { visits: useOfficeList(askVisits), alerts: useOfficeList(askAlerts), money: useOfficeList(askMoney), held: useOfficeList(askHeld) };
  const refresh = () => Promise.all(Object.values(lists).map((list) => list.read()));
  useVisiblePageRefresh(refresh, { intervalMs: REFRESH_MS });
  const [moving, setMoving] = useState(null);
  const settled = Object.values(lists).every((list) => list.data || list.failed);
  return (
    <UiSurface density="comfortable" className="min-h-full text-14 text-zinc-900 pb-36 md:pb-6">
      {settled ? <Lists {...lists} onMove={setMoving} onChanged={refresh} /> : <ActionFeedback>Loading</ActionFeedback>}
      {moving && (
        <Suspense fallback={null}>
          <RescheduleModal service={toMove(moving)} onClose={() => setMoving(null)} onRescheduled={() => { setMoving(null); void refresh(); }} />
        </Suspense>
      )}
    </UiSurface>
  );
}
