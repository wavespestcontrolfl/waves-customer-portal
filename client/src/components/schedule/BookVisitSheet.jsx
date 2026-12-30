// admin-ui-standard: v1
// A technician books a visit for the customer of a stop on their own route (owner 2026-12-26): the service, the day and the hour.
import { useEffect, useState } from 'react';
import { ActionFeedback, Button, Field, Input, Select, Textarea } from '../ui';
import { adminFetch } from '../../utils/admin-fetch';
import { addETDays, etDateString, formatETDateOnly } from '../../lib/timezone';
import { byName } from '../../lib/by-name';
import { fmtHour } from './AvailabilityStrip';
import { NewTime } from './RescheduleDialogView';
import { ToolSheet } from './StopToolSheets';
import { useBestTimes } from './useBestTimes';
import { useSlotConflicts } from './useSlotConflicts';

const DEFAULT_MINUTES = 60;
export const REPEATS = [
  ['', 'Once'], ['weekly', 'Every week'], ['biweekly', 'Every 2 weeks'], ['monthly', 'Every month'], ['every_6_weeks', 'Every 6 weeks'], ['bimonthly', 'Every 2 months'],
  ['quarterly', 'Every 3 months'], ['triannual', 'Every 4 months'], ['semiannual', 'Every 6 months'], ['annual', 'Every year'], ['seasonal_feb_oct', 'Every month, February to October'],
];
const priceText = (price) => (price == null ? 'No set price' : price.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: Number.isInteger(price) ? 0 : 2 }));

// What can be booked, starting on the stop's own service.
function useServices(stop) {
  const [services, setServices] = useState([]);
  const [serviceId, setServiceId] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    let left = false;
    adminFetch('/admin/schedule/services-dropdown').then(({ groups }) => {
      if (left) return;
      const items = (groups || []).flatMap((group) => group.items).filter((item) => item.id && !item.retiredForSale).sort(byName);
      setServices(items);
      setServiceId(items.find(({ name }) => name === stop.serviceType)?.id || '');
    }).catch(() => { if (!left) setError('The services did not load. Close this and try again.'); });
    return () => { left = true; };
  }, [stop.serviceType]);
  return { services, serviceId, setServiceId, service: services.find(({ id }) => id === serviceId), error };
}

// The server's price for this customer (undefined until it answers, null when the service has none), and the home the visit
// will be at, which does not change with the service. `plans` = this technician may also repeat the visit and type a price.
function usePrice(path, serviceId, repeat, asked) {
  const [answer, setAnswer] = useState({});
  const query = `serviceId=${encodeURIComponent(serviceId)}${repeat && `&repeat=${repeat}`}`;
  useEffect(() => {
    if (!serviceId) return undefined;
    let left = false;
    adminFetch(`${path}?${query}`)
      .then(({ price, place, plans, covered }) => { if (!left) setAnswer({ query, price, place, plans, covered }); })
      .catch((err) => { if (!left) setAnswer(({ place, plans }) => ({ query, place, plans, error: err.message || 'The price did not load.' })); });
    return () => { left = true; };
  }, [path, serviceId, query, asked]);
  return answer.query === query ? answer : { place: answer.place, plans: answer.plans };
}

// The price: the server's, or what the technician types over it. `own` is undefined until they change it, null when it is
// not a price.
function useOwnPrice(price, choice) {
  const [typed, setTyped] = useState({});
  const text = typed.choice === choice ? typed.text : String(price ?? '');
  const changed = text.trim() !== String(price ?? '');
  const valid = /^\d+(\.\d{1,2})?$/.test(text.trim());
  const typedPrice = valid ? Number(text) : null;
  return { text, setText: (next) => setTyped({ choice, text: next }), own: changed && typedPrice !== price ? typedPrice : undefined };
}

function PriceLine({ price, plans, covered, entry, disabled }) {
  if (price === undefined) return null;
  if (covered) return <p className="m-0 text-16 font-medium text-ink-primary">The monthly membership covers this plan.</p>;
  if (!plans) return <p className="m-0 text-16 font-medium text-ink-primary">{priceText(price)}</p>;
  return (
    <Field label="Price per visit ($)" error={entry.own === null ? 'Type a price, like 120 or 120.50.' : ''}>
      <Input autoComplete="off" inputMode="decimal" value={entry.text} disabled={disabled} onChange={(event) => entry.setText(event.target.value)} />
    </Field>
  );
}

function useWhen(stop, place, service, durationMinutes) {
  const [date, setDate] = useState(() => etDateString(addETDays(new Date(), 1)));
  const [time, setTime] = useState('08:00');
  const shared = { date, customerId: stop.customerId, technicianId: stop.technicianId, durationMinutes, propertyId: place?.propertyId };
  // A home with no map point has no open times: the customer's own address would be the wrong place.
  const located = Boolean(place) && (!place.propertyId || place.lat != null);
  const { conflicts, shiftWarning } = useSlotConflicts({ ...shared, windowStart: time, enabled: Boolean(date) });
  const { availability } = useBestTimes({ ...shared, lat: place?.lat, lng: place?.lng, serviceTypes: [service?.name], serviceKeys: [service?.serviceKey], arrivalWindows: true, enabled: Boolean(date) && located });
  return { date, setDate, time, setTime, conflicts, shiftWarning, availability };
}

export default function BookVisitSheet({ service: stop, onChanged, onClose }) {
  // A customer the technician just added has no stop: the visit is booked from the customer.
  const path = `/admin/schedule/${stop.id ? encodeURIComponent(stop.id) : `new-customer/${encodeURIComponent(stop.customerId)}`}/next-visit`;
  const { services, serviceId, setServiceId, service, error: servicesError } = useServices(stop);
  const [asked, setAsked] = useState(0);
  const [repeat, setRepeat] = useState('');
  const { price, place, plans, covered, error: priceError } = usePrice(path, serviceId, repeat, asked);
  const entry = useOwnPrice(price, `${serviceId} ${repeat}`);
  const durationMinutes = service?.duration || DEFAULT_MINUTES;
  const when = useWhen(stop, place, service, durationMinutes);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [booked, setBooked] = useState('');
  const [error, setError] = useState('');
  const book = async () => {
    setBusy(true);
    setError('');
    try {
      const { warnings } = await adminFetch(path, { method: 'POST', body: JSON.stringify({ serviceId, date: when.date, start: when.time, note, price, ...(repeat ? { repeat } : {}), ...(entry.own === undefined ? {} : { ownPrice: entry.own }) }) });
      setBooked([`Booked ${formatETDateOnly(when.date, { weekday: 'short', month: 'short', day: 'numeric' })}, ${fmtHour(when.time)}.`, ...(warnings || [])].join(' '));
      onChanged?.();
    } catch (err) {
      setError(err.message || 'That did not book. Try again.');
      setAsked((count) => count + 1);
    } finally {
      setBusy(false);
    }
  };
  const problem = error || servicesError || priceError;
  return (
    <ToolSheet label="Book" service={stop} busy={busy} onClose={onClose}>
      {booked ? <ActionFeedback>{booked}</ActionFeedback> : (
        <div className="space-y-4">
          <Field label="Service">
            <Select value={serviceId} disabled={busy} onChange={(event) => setServiceId(event.target.value)}>
              <option value="">Choose</option>
              {services.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </Select>
          </Field>
          {plans && (
            <Field label="How often">
              <Select value={repeat} disabled={busy} onChange={(event) => setRepeat(event.target.value)}>
                {REPEATS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </Select>
            </Field>
          )}
          <PriceLine price={price} plans={plans} covered={covered} entry={entry} disabled={busy} />
          <NewTime service={stop} durationMinutes={durationMinutes} {...when} />
          <Field label="Note for the visit"><Textarea rows={2} maxLength={2000} value={note} disabled={busy} onChange={(event) => setNote(event.target.value)} /></Field>
          <Button variant="primary" className="w-full !min-h-12" loading={busy} disabled={busy || !service || !when.date || price === undefined || entry.own === null} onClick={book}>Book</Button>
        </div>
      )}
      {problem && <ActionFeedback error className="mt-4">{problem}</ActionFeedback>}
    </ToolSheet>
  );
}
