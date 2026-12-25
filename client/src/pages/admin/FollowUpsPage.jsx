// admin-ui-standard: v1
// What the office still has to settle, as the Follow-ups view of Schedule (owner 2026-12-24): every list open, one card each. It changes no
// visit by itself. The calendar stays unmounted here, so a visit's link starts on its own day.
import { Suspense, useState } from 'react';
import { lazyPanel } from '../../components/LazyPanel';
import { withOfficeFields } from '../../components/schedule/useHydratedOfficeService';
import { ActionFeedback, UiSurface } from '../../components/ui';
import useVisiblePageRefresh from '../../hooks/useVisiblePageRefresh';
import { adminFetch } from '../../utils/admin-fetch';
import { HeldVisits, MissedBookings, QuotesToSend, StuckCharges, VisitsToBill, VisitsToClose } from './followUps/FollowUpLists';
import openVisits from './followUps/openVisits';
import useOfficeList, { readPages } from './followUps/useOfficeList';

const RescheduleModal = withOfficeFields(lazyPanel(
  () => import('./SchedulePage').then((m) => ({ default: m.RescheduleModal })),
  { dialog: 'Reschedule appointment' },
), { block: true });

const REFRESH_MS = 120000;
const askVisits = () => readPages('/admin/command-center/stale-visits', ['visits']);
const askMoney = () => readPages('/admin/schedule/forgotten-money', ['stuckOnSite', 'droppedBookings', 'forgottenQuotes']);
// Holds can be switched off on the server: then there is no such list, and nothing failed.
const askHeld = () => adminFetch('/admin/schedule/on-hold').catch((error) => {
  if (error.details?.enabled === false) return { visits: [] };
  throw error;
});

const toMove = (row) => ({
  id: row.id, customerId: row.customerId, customerName: row.customerName, serviceType: row.serviceType,
  scheduledDate: row.scheduledDate, windowStart: row.windowStart, windowEnd: row.windowEnd,
  technicianId: row.technicianId, estimatedDuration: row.estimatedDuration, heldAt: row.heldAt,
});

// What did not load, each with the list to ask again.
function notLoaded({ visits, money, held }) {
  return [
    [visits.failed, visits.data ? 'Open visits are not up to date.' : 'Open visits did not load.', visits],
    [visits.data?.invoiceStatusUnavailable, 'Invoices did not load.', visits],
    [visits.data?.unbilledCompletedError, visits.data?.unbilledCompletedError, visits],
    [visits.data?.ambiguousChargesError, visits.data?.ambiguousChargesError, visits],
    [money.failed, money.data ? 'Missed bookings and quotes are not up to date.' : 'Missed bookings and quotes did not load.', money],
    [held.failed, held.data ? 'Visits on hold are not up to date.' : 'Visits on hold did not load.', held],
  ].filter(([failed]) => failed);
}

function useRelease(onReleased) {
  const [busyId, setBusyId] = useState(null);
  const [failed, setFailed] = useState(null);
  const release = async ({ id }) => {
    setBusyId(id);
    setFailed(null);
    try {
      await adminFetch(`/admin/schedule/${id}/hold/release`, { method: 'POST', body: JSON.stringify({}) });
      await onReleased();
    } catch (error) {
      setFailed({ id, message: error.status ? error.message : 'Check your connection and try again.' });
    } finally {
      setBusyId(null);
    }
  };
  return { busyId, failed, release };
}

function Lists({ visits, money, held, onMove, onChanged }) {
  const { busyId, failed, release } = useRelease(onChanged);
  const { recent, older } = openVisits(visits.data || {}, money.data || {});
  const { droppedBookings = [], forgottenQuotes = [] } = money.data || {};
  const { unbilledCompleted = [], ambiguousCharges = [] } = visits.data || {};
  const heldRows = held.data?.visits || [];
  const failures = notLoaded({ visits, money, held });
  const any = [recent, older, heldRows, droppedBookings, forgottenQuotes, unbilledCompleted, ambiguousCharges, failures].some((rows) => rows.length);
  if (!any) return <ActionFeedback>Nothing to follow up.</ActionFeedback>;
  return (
    <>
      {failures.map(([, text, list]) => <ActionFeedback key={text} error onRetry={list.read} className="mb-4">{text}</ActionFeedback>)}
      <div className="lg:columns-2 lg:gap-6">
        <VisitsToClose title="Not closed out" rows={recent} />
        <HeldVisits rows={heldRows} busyId={busyId} failed={failed} onMove={onMove} onRelease={release} />
        <MissedBookings rows={droppedBookings} />
        <QuotesToSend rows={forgottenQuotes} />
        <VisitsToBill rows={unbilledCompleted} />
        <StuckCharges rows={ambiguousCharges} />
        <VisitsToClose title="Older, not closed out" rows={older} />
      </div>
    </>
  );
}

export default function FollowUpsPage() {
  const lists = { visits: useOfficeList(askVisits), money: useOfficeList(askMoney), held: useOfficeList(askHeld) };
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
