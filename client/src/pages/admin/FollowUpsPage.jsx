// admin-ui-standard: v1
// What is still to settle, as the Follow-ups tab of Schedule: the office's (owner 2026-12-26) or a technician's own (owner 2026-12-27), every
// list open, one card each. It changes no visit by itself. The calendar stays unmounted here, so a visit's link starts on its own day.
import { Suspense, useState } from 'react';
import { lazyPanel } from '../../components/LazyPanel';
import { withOfficeFields } from '../../components/schedule/useHydratedOfficeService';
import { ActionFeedback, UiSurface } from '../../components/ui';
import {
  AlertsToCheck, FollowUpsToBook, HeldVisits, MissedBookings, QuotesToSend, StuckCharges, VisitsToBill, VisitsToClose,
} from './followUps/FollowUpLists';
import useRowActions from './followUps/useRowActions';

const RescheduleModal = withOfficeFields(lazyPanel(
  () => import('./SchedulePage').then((m) => ({ default: m.RescheduleModal })),
  { dialog: 'Reschedule appointment' },
), { block: true });

const toMove = (row) => ({
  id: row.id, customerId: row.customerId, customerName: row.customerName || row.name, serviceType: row.serviceType || row.service,
  scheduledDate: row.scheduledDate || row.day, windowStart: row.windowStart, windowEnd: row.windowEnd,
  technicianId: row.technicianId, estimatedDuration: row.estimatedDuration, heldAt: row.heldAt,
});

// What did not load, each with the list to ask again.
function notLoaded({ own, visits, alerts, money, held }) {
  if (own) return own.failed ? [[true, own.data ? 'This may be out of date.' : 'Follow-ups did not load.', own]] : [];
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

function Lists({ lists, rows, count, onMove, onChanged }) {
  const act = { ...useRowActions(onChanged), own: Boolean(lists.own) };
  const failures = notLoaded(lists);
  if (!count && !failures.length) return <ActionFeedback>Nothing to follow up.</ActionFeedback>;
  return (
    <>
      {failures.map(([, text, list]) => <ActionFeedback key={text} error onRetry={list.read} className="mb-4">{text}</ActionFeedback>)}
      <div className="lg:columns-2 lg:gap-6">
        <VisitsToClose title="Not closed out" rows={rows.recent} act={act} onMove={onMove} />
        <VisitsToClose title="No arrival on record" rows={rows.noArrival} act={act} onMove={onMove} />
        <FollowUpsToBook rows={rows.toBook} act={act} />
        <HeldVisits rows={rows.held} act={act} onMove={onMove} />
        <AlertsToCheck rows={rows.toCheck} act={act} />
        <MissedBookings rows={rows.droppedBookings} />
        <QuotesToSend rows={rows.forgottenQuotes} />
        <VisitsToBill rows={rows.unbilledCompleted} />
        <StuckCharges rows={rows.ambiguousCharges} />
        <VisitsToClose title="Older, not closed out" rows={rows.older} act={act} onMove={onMove} />
      </div>
    </>
  );
}

export default function FollowUpsPage({ followUps: { lists, rows, settled, count, refresh } }) {
  const [moving, setMoving] = useState(null);
  return (
    <UiSurface density="comfortable" className="min-h-full text-14 text-zinc-900 pb-36 md:pb-6">
      {settled ? <Lists lists={lists} rows={rows} count={count} onMove={setMoving} onChanged={refresh} /> : <ActionFeedback>Loading</ActionFeedback>}
      {moving && (
        <Suspense fallback={null}>
          <RescheduleModal service={toMove(moving)} onClose={() => setMoving(null)} onRescheduled={() => { setMoving(null); void refresh(); }} />
        </Suspense>
      )}
    </UiSurface>
  );
}
