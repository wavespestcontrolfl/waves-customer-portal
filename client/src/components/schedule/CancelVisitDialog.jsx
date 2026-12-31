// admin-ui-standard: v1
// The one cancel window (owner 2026-12-26), opened from the visit panel, the phone visit sheet and Edit appointment: which
// visits, whether the customer gets a text, what the saved card is charged, and the skip choice where the opener offers it.
// A visit linked with others that day offers two equal buttons, all of them or only this one (owner 2026-12-30).
import { useEffect, useRef, useState } from 'react';
import { Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, UiSurface } from '../ui';
import { adminFetch } from '../../lib/adminFetch';
import { confirmCardHoldFeeChoice } from '../../lib/cardHoldCancel';
import { formatETDateOnly } from '../../lib/timezone';
import ChoiceButtons, { TEXT_CHOICES } from './ChoiceButtons';
import CancelFeeNotice from './CancelFeeNotice';
import SkipVisitOption from './SkipVisitOption';
import { showScheduleSaveNotice } from './ScheduleSaveNotice';
import { formatTimeWindow } from './timeWindow';
import { requestReason } from '../../lib/requestReason';

const SCOPES = [
  ['this_only', 'This visit'],
  ['following', 'This and later visits'],
  ['series', 'Whole series'],
];
// How long the controls stay off after the phone stop menu opened this window, so a second tap on the menu row cannot land on
// Cancel appointment (its default is to text the customer).
const ARM_MS = 400;

const usd = (value) => Number(value).toLocaleString('en-US', { style: 'currency', currency: 'USD' });

// The words on "only this one": lawn or pest, else the service's name, else its start when two jobs would read the same.
const startOf = ({ start }) => formatTimeWindow(start).replace(':00', '');
function onlyLabel({ jobs }, serviceId) {
  const nameOf = ({ service }) => {
    if (/\blawn\b/i.test(service)) return 'lawn';
    return /\bpest control\b/i.test(service) && !/rodent|termite/i.test(service) ? 'pest' : service;
  };
  const opened = jobs.find((job) => job.id === serviceId) || {};
  const own = [nameOf, startOf].find((wordsOf) => wordsOf(opened) && jobs.filter((job) => wordsOf(job) === wordsOf(opened)).length === 1);
  return own ? `Cancel ${own(opened)} only` : 'Cancel only this one';
}
const jobName = ({ service, place }) => [service, place].filter(Boolean).join(', ');
const allLabel = ({ jobs }) => (jobs.length === 2 ? 'Cancel both' : `Cancel all ${jobs.length}`);

// The jobs linked with this visit that may cancel with it. `checking` until the server answered: nothing cancels before the
// window can say there is another job. `recheck` after a refused cancel, when the list was no longer true.
function useLinkedJobs(serviceId) {
  const [turn, setTurn] = useState(0);
  const [found, setFound] = useState({ checking: true });
  useEffect(() => {
    let live = true;
    setFound({ checking: true });
    adminFetch(`/admin/dispatch/${serviceId}/cancel-together`)
      .then(async (r) => { if (!r.ok) throw new Error('failed'); return (await r.json()).together || null; })
      .then((together) => { if (live) setFound({ together }); }, () => { if (live) setFound({ failed: true }); });
    return () => { live = false; };
  }, [serviceId, turn]);
  return { ...found, recheck: () => setTurn((n) => n + 1) };
}

function LinkedLines({ service, jobs, day }) {
  return (
    <div className="space-y-2 text-ink-primary">
      <div className="break-words">
        <p className="text-16 font-medium">{service.customerName}</p>
        <p className="text-14 text-ink-secondary">{formatETDateOnly(day, { weekday: 'short', month: 'short', day: 'numeric' })}</p>
      </div>
      <ul>
        {jobs.map((job) => (
          <li key={job.id} className="flex items-baseline justify-between gap-3 border-t border-hairline border-zinc-200 py-2 text-16">
            <span className="min-w-0 break-words">
              {[startOf(job), job.service].filter(Boolean).join(' · ')}
              {job.place && <span className="block text-14 text-ink-secondary">{job.place}</span>}
            </span>
            {job.price != null && <span className="shrink-0 text-14 text-ink-secondary">{usd(job.price)}</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}

function VisitLines({ service }) {
  const day = service.scheduledDate
    && formatETDateOnly(String(service.scheduledDate).slice(0, 10), { weekday: 'short', month: 'short', day: 'numeric' });
  const when = [day, formatTimeWindow(service.windowStart, service.windowEnd) || service.windowDisplay].filter(Boolean).join(', ');
  return (
    <div className="space-y-1 break-words text-14 text-ink-secondary">
      <p className="text-16 font-medium text-ink-primary">{service.customerName}</p>
      <p>{service.serviceTypeDisplay || service.serviceType}</p>
      {when && <p>{when}</p>}
    </div>
  );
}

function useArmed(waitToArm) {
  const [armed, setArmed] = useState(!waitToArm);
  useEffect(() => {
    if (armed) return undefined;
    const timer = setTimeout(() => setArmed(true), ARM_MS);
    return () => clearTimeout(timer);
  }, [armed]);
  return armed;
}

// A cancel that charges a saved card asks first: waive or charge, once for each card it could charge. Answers the visits whose
// fee is waived, or null when the person backed out: the visits stay.
async function askFees(visitIds, scope, jobs = []) {
  const waived = [];
  for (const id of visitIds) {
    const about = visitIds.length > 1 ? jobName(jobs.find((job) => job.id === id)) : undefined;
    const { proceed, waiveCardHoldFee } = await confirmCardHoldFeeChoice(id, about ? { scope, about } : { scope });
    if (!proceed) return null;
    if (waiveCardHoldFee) waived.push(id);
  }
  return waived;
}

// `stamp`: cancel every job the window listed. Without it, this visit in its scope.
async function sendCancel(serviceId, { scope, stamp, waiveFeeFor, ...body }) {
  const r = stamp
    ? await adminFetch(`/admin/dispatch/${serviceId}/cancel-together`, { method: 'POST', body: { stamp, waiveFeeFor, ...body } })
    : await adminFetch(`/admin/dispatch/${serviceId}/status`, { method: 'PUT', body: { status: 'cancelled', scope, ...body } });
  const json = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(requestReason(json?.error, r.status, 'PUT')), { code: json?.code });
  if (body.notifyCustomer && json?.notificationSent === false) {
    showScheduleSaveNotice(`Appointment cancelled, but the text failed: ${json.notificationError || 'customer was not notified'}`);
  }
}

// This visit's own verdict, and the other job's when its card decides a fee for "both". No label when both buttons agree.
function FeeNotices({ service, scope, together }) {
  if (!together) return <CancelFeeNotice serviceId={service.id} scope={scope} />;
  const carriers = together.feeVisitIds;
  const about = (id, alone) => (carriers.length > 1 && carriers.includes(id) ? jobName(together.jobs.find((job) => job.id === id)) : alone);
  return (
    <>
      {carriers.filter((id) => id !== service.id).map((id) => <CancelFeeNotice key={id} serviceId={id} action={about(id, allLabel(together))} />)}
      <CancelFeeNotice serviceId={service.id} action={about(service.id, carriers.includes(service.id) ? '' : onlyLabel(together, service.id))} />
    </>
  );
}

// Two equal buttons for linked jobs, with no default; the usual one otherwise.
function CancelButtons({ service, together, scope, sending, waiting, onCancel, onClose }) {
  if (together) {
    return (
      <DialogFooter className="!grid grid-cols-1">
        <Button onClick={() => onCancel(together)} disabled={waiting}>{allLabel(together)}</Button>
        <Button onClick={() => onCancel()} disabled={waiting}>{onlyLabel(together, service.id)}</Button>
        <Button variant="ghost" onClick={onClose} disabled={sending}>Keep appointments</Button>
      </DialogFooter>
    );
  }
  const verb = scope === 'this_only' ? 'Cancel appointment' : 'Cancel appointments';
  return (
    <DialogFooter>
      <Button variant="ghost" onClick={onClose} disabled={sending}>Keep appointment</Button>
      <Button onClick={() => onCancel()} disabled={waiting}>{sending ? 'Cancelling…' : verb}</Button>
    </DialogFooter>
  );
}

/**
 * @param {object} props.service      the visit
 * @param {boolean} props.series      the visit belongs to a recurring plan: offer the three scopes
 * @param {boolean} [props.offerSkip] show "Skip this visit" when the server allows it
 * @param {string} props.origin       the opener, for the status history note
 * @param {boolean} [props.waitToArm] opened by a menu row: controls stay off for a moment
 * @param {Function} props.onDone     called with `service` once the cancel or the skip is saved
 */
export default function CancelVisitDialog({ service, series, offerSkip = false, origin, waitToArm = false, onClose, onDone }) {
  const [scope, setScope] = useState('this_only');
  const [notifyCustomer, setNotifyCustomer] = useState(true);
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const sendingRef = useRef(false);
  const answered = useRef({});
  const armed = useArmed(waitToArm);
  const disabled = sending || !armed;
  const linked = useLinkedJobs(service.id);
  // Later visits and the whole series are this plan's own: the other job never goes with them.
  const together = scope === 'this_only' ? linked.together : null;

  // `all`: every linked job. A home's one late fee is asked about on the job that carries it.
  const cancelVisit = async (all = null) => {
    // Busy before the fee check, so a slow check leaves nothing to press twice.
    if (sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    setError('');
    try {
      // A lost answer keeps the list and the fee choice: pressing "both" again repeats the same request.
      const waiveFeeFor = (all && answered.current[all.stamp]) || await askFees(all ? all.feeVisitIds : [service.id], scope, all?.jobs);
      if (!waiveFeeFor) return;
      if (all) answered.current = { [all.stamp]: waiveFeeFor };
      await sendCancel(service.id, { scope, notifyCustomer, waiveCardHoldFee: waiveFeeFor.length > 0, waiveFeeFor, notes: `Cancelled from ${origin}`, stamp: all?.stamp });
      onDone(service);
    } catch (err) {
      setError(`Failed to cancel appointment: ${err.message}`);
      if (err.code === 'jobs_changed') linked.recheck();
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  const waiting = disabled || (scope === 'this_only' && Boolean(linked.checking));
  return (
    <UiSurface density="comfortable">
      <Dialog open className="admin-shell-v2 staff-visit-move" onClose={sending ? undefined : onClose} layer={1100} aria-label="Cancel appointment">
        <DialogHeader><DialogTitle>Cancel appointment</DialogTitle></DialogHeader>
        <DialogBody className="space-y-4">
          {together ? <LinkedLines service={service} jobs={together.jobs} day={together.day} /> : <VisitLines service={service} />}
          {series && <ChoiceButtons label="Which visits to cancel" choices={SCOPES} value={scope} onChange={setScope} disabled={disabled} className="grid-cols-1" />}
          <ChoiceButtons label="Text the customer about this cancellation" choices={TEXT_CHOICES} value={notifyCustomer} onChange={setNotifyCustomer} disabled={disabled} className="grid-cols-2" />
          <FeeNotices service={service} scope={scope} together={together} />
          {linked.failed && scope === 'this_only' && <p role="status" className="text-14 text-ink-secondary">Couldn’t check for linked jobs. This cancels only this one.</p>}
          {error && <p role="alert" className="text-14 text-alert-fg">{error}</p>}
          {offerSkip && <SkipVisitOption service={service} enabled disabled={disabled} origin={origin} onSkipped={onDone} />}
        </DialogBody>
        <CancelButtons service={service} together={together} scope={scope} sending={sending} waiting={waiting} onCancel={cancelVisit} onClose={onClose} />
      </Dialog>
    </UiSurface>
  );
}
