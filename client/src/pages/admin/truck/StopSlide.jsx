// admin-ui-standard: v1
// Gas, or a store with an order waiting. The technician chooses whether it becomes a stop (owner 2026-12-24): the server puts it where
// it adds the least driving and nobody is reached later, a store's on the next day with room. Once added it says when, with Directions
// and Remove. An order the store said is ready opens on a tap, with its number for the counter and Picked up (owner 2026-12-30).
// One the store is still making opens too, to show its number and what is in it (owner 2027-01-01).
import { useCallback, useEffect, useRef, useState } from 'react';
import { Fuel } from 'lucide-react';
import { BrandLogo } from '../../../components/admin/BrandLogo';
import { Button, CloseButton, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, buttonStyles, useUiDensity } from '../../../components/ui';
import { CartRow } from '../../../components/schedule/CartParts';
import { Slide } from '../../../components/schedule/SlideRow';
import { useProductPhoto } from '../../../lib/productPhotos';
import { formatETDateOnly } from '../../../lib/timezone';
import { adminFetch } from '../../../utils/admin-fetch';

const post = (path, body) => adminFetch(path, { method: 'POST', body: JSON.stringify(body) });

function clockText(time) {
  const [hour, minute] = time.split(':').map(Number);
  return `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
}
const shortDay = (date) => formatETDateOnly(date, { weekday: 'short', month: 'short', day: 'numeric' });
// The day too when it is not the one on screen.
const addedNote = ({ date, time }, shown) => [date !== shown && shortDay(date), clockText(time)].filter(Boolean).join(', ');
const directions = ({ destination, placeId }) => `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(destination)}${placeId ? `&destination_place_id=${encodeURIComponent(placeId)}` : ''}`;

function errandName({ gas, store, title }) {
  if (gas != null) return `Get gas (${gas}% left)`;
  if (!store) return title;
  const branch = store.branch ? ` (${store.branch})` : '';
  return store.ready ? `${store.name} order ready${branch}` : `Stop at ${store.name}${branch}`;
}

function noteOf({ added, takenBy, store }, shown) {
  if (added) return addedNote(added, shown);
  if (takenBy) return `${takenBy} has it`;
  return store?.ready ? `Pick up by ${shortDay(store.ready.by)}` : null;
}

// One request at a time, and what went wrong with it.
function useStep() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const run = async (work) => {
    setBusy(true);
    setError('');
    try { await work(); } catch (err) { setError(err.message || 'Not saved. Try again.'); } finally { setBusy(false); }
  };
  return { busy, error, run };
}

function priceAge(pricedAt) {
  const days = Math.floor((Date.now() - Date.parse(pricedAt)) / 86400000);
  return days < 1 ? 'today' : `${days} ${days === 1 ? 'day' : 'days'} ago`;
}
const stationNote = ({ price, pricedAt, addedMin }) => [price ? `$${price.toFixed(2)} (${priceAge(pricedAt)})` : 'No price', `adds ${addedMin} min`].join(', ');

function GasDialog({ stations, step, onAdd, onClose }) {
  return (
    <Dialog open onClose={onClose}>
      <DialogHeader className="flex items-center justify-between gap-3">
        <DialogTitle>Gas</DialogTitle>
        <CloseButton onClick={onClose} />
      </DialogHeader>
      <DialogBody>
        <ul className="m-0 list-none p-0" aria-label="Gas stations">
          {stations.map((station) => (
            <li key={station.placeId} className="flex items-center justify-between gap-3 border-t border-hairline border-zinc-200 py-3 first:border-t-0">
              <div className="min-w-0">
                <div className="break-words text-16 font-medium text-zinc-900">{station.name}</div>
                <div className="text-ink-secondary u-nums">{stationNote(station)}</div>
              </div>
              <Button variant="primary" disabled={step.busy} aria-label={`Add ${station.name}`} onClick={() => onAdd(station)}>Add</Button>
            </li>
          ))}
        </ul>
        {step.error && <div role="alert" className="text-alert-fg">{step.error}</div>}
        {/* Google asks for its name beside its places and prices. */}
        <div className="mt-2 text-ink-secondary" translate="no">Google Maps</div>
      </DialogBody>
    </Dialog>
  );
}

function AddedActions({ added, name, step, onChange }) {
  const density = useUiDensity();
  const remove = () => step.run(async () => {
    await adminFetch(`/admin/schedule/reminders/${added.id}`, { method: 'PATCH', body: JSON.stringify({ status: 'dismissed' }) });
    await onChange();
  });
  return (
    <div className="flex gap-2">
      {added.destination && <a href={directions(added)} target="_blank" rel="noopener noreferrer" aria-label={`Directions: ${name}`} className={buttonStyles({ variant: 'primary', density, className: 'box-border flex-1 justify-center no-underline' })}>Directions</a>}
      <Button variant="ghost" loading={step.busy} aria-label={`Remove ${name}`} onClick={remove}>Remove</Button>
    </div>
  );
}

// One paid lookup for a truck's day, kept an hour while the page is open. Google lets its prices be shown, not stored.
const LOOKUP_MS = 60 * 60 * 1000;
const lookups = new Map();
function lookUpGas(day) {
  const key = `${day.technicianId}|${day.date}`;
  const had = lookups.get(key);
  if (had && Date.now() - had.at < LOOKUP_MS) return had.answer;
  const answer = post('/tech/truck-day/gas', day);
  lookups.set(key, { at: Date.now(), answer });
  answer.catch(() => lookups.delete(key));
  return answer;
}

// Asked again each time the day is read again (`read`), which reaches Google once the hour is up. After a failure it waits for a tap.
function useGas({ technicianId, date, read }) {
  const [gas, setGas] = useState({});
  const failed = useRef(false);
  const look = useCallback(async () => {
    failed.current = false;
    setGas((had) => (had.stations ? had : { busy: true }));
    try {
      setGas(await lookUpGas({ technicianId, date }));
    } catch (err) {
      failed.current = true;
      setGas({ error: err.message || 'Gas prices did not load. Try again.' });
    }
  }, [technicianId, date]);
  useEffect(() => { if (!failed.current) void look(); }, [look, read]);
  return { ...gas, look };
}

const fillNote = (gallons, price) => [`About ${gallons} gal`, price && `$${Math.round(gallons * price)}`].filter(Boolean).join(', ');

// The best station for the trip shows by itself (owner 2026-12-31). The others are one tap away.
function GasAction({ technicianId, plan, step, onAdd }) {
  const { busy, error, gallons, stations, look } = useGas({ technicianId, date: plan.date, read: plan.read });
  const [open, setOpen] = useState(false);
  if (!stations) {
    return (
      <>
        {error && <div role="alert" className="mb-2 text-alert-fg">{error}</div>}
        <Button variant="primary" loading={busy} onClick={look}>Find gas</Button>
      </>
    );
  }
  const [best] = stations;
  if (!best) return <div className="text-ink-secondary">No station fits the route.</div>;
  return (
    <>
      <div className="mb-2">
        <div className="break-words text-zinc-900">{best.name}</div>
        <div className="text-ink-secondary u-nums">{stationNote(best)}</div>
        <div className="text-ink-secondary u-nums">{fillNote(gallons, best.price)}</div>
        <div className="text-ink-secondary" translate="no">Google Maps</div>
      </div>
      <div className="flex gap-2">
        <Button variant="primary" loading={step.busy} aria-label={`Add ${best.name}`} onClick={() => onAdd(best)}>Add</Button>
        {stations.length > 1 && <Button variant="ghost" aria-label="More gas stations" onClick={() => setOpen(true)}>More</Button>}
      </div>
      {open && <GasDialog stations={stations} step={step} onAdd={onAdd} onClose={() => setOpen(false)} />}
    </>
  );
}

// Two orders at one branch have a card each and go in one stop, so they share one answer until the day is read again.
const previews = new WeakMap();
function previewOnce(read, body) {
  const ask = () => post('/tech/truck-day/stops/preview', body);
  if (!read) return ask();
  if (!previews.has(read)) previews.set(read, new Map());
  const asked = previews.get(read);
  const key = JSON.stringify(body);
  if (!asked.has(key)) asked.set(key, ask());
  return asked.get(key);
}

// Where a store's stop would go, before it is added, asked again each time the day is read again (`plan.read`). With no answer the card is as it was: Add stop says why it does not fit.
function StoreTime({ errand, technicianId, plan }) {
  const { stopKey, store } = errand;
  const { date, read } = plan;
  const number = store?.ready?.number;
  const [slot, setSlot] = useState(null);
  useEffect(() => {
    let current = true;
    const answer = (found) => { if (current) setSlot(found); };
    previewOnce(read, { technicianId, date, stopKey, number }).then(answer, () => answer(null));
    return () => { current = false; };
  }, [technicianId, date, stopKey, number, read]);
  return slot && <div className="mb-2 text-ink-secondary u-nums">{`${addedNote(slot, date)}, adds ${slot.addedMin} min`}</div>;
}

function AddAction({ errand, name, technicianId, plan, step }) {
  const add = (station) => step.run(async () => {
    await post('/tech/truck-day/stops', { technicianId, date: plan.date, stopKey: errand.stopKey, number: errand.store?.ready?.number, ...(station ? { station: { placeId: station.placeId, lat: station.lat, lng: station.lng } } : {}) });
    await plan.onChange();
  });
  if (errand.stopKey === 'gas') return <GasAction technicianId={technicianId} plan={plan} step={step} onAdd={add} />;
  return (
    <>
      <StoreTime errand={errand} technicianId={technicianId} plan={plan} />
      <Button variant="primary" loading={step.busy} aria-label={`Add stop: ${name}`} onClick={() => add()}>Add stop</Button>
    </>
  );
}

// What the store has or is making for us, when its number is known.
const orderOf = (store) => store?.ready || store?.order;

function PickupRow({ product }) {
  return <CartRow photoUrl={useProductPhoto(product.productId)} name={product.name} note={product.amountText} />;
}

// The number the counter asks for, and what to check before leaving. An order placed on the store's own site has its number alone.
function PickupDialog({ store, onPickedUp, onClose }) {
  const step = useStep();
  const { number, products } = orderOf(store);
  const pickedUp = () => step.run(async () => {
    await post('/tech/truck-day/picked-up', { number });
    onClose();
    await onPickedUp();
  });
  return (
    <Dialog open onClose={onClose} size="sm">
      <DialogHeader onClose={onClose} className={products.length ? '' : 'border-b-0'}><DialogTitle>{store.name} #{number}</DialogTitle></DialogHeader>
      {(products.length > 0 || step.error) && (
        <DialogBody className="py-2">
          <ul className="m-0 list-none p-0">{products.map((product, index) => <PickupRow key={index} product={product} />)}</ul>
          {step.error && <div role="alert" className="text-alert-fg">{step.error}</div>}
        </DialogBody>
      )}
      {store.ready && <DialogFooter><Button variant="primary" loading={step.busy} onClick={pickedUp}>Picked up</Button></DialogFooter>}
    </Dialog>
  );
}

export default function StopSlide({ errand, technicianId, plan }) {
  const step = useStep();
  const [open, setOpen] = useState(false);
  const name = errandName(errand);
  const { added, takenBy, stopKey, store } = errand;
  const canAdd = stopKey === 'gas' ? plan.gasPrices : Boolean(stopKey) && !takenBy;
  const picture = stopKey === 'gas' ? <Fuel size={44} aria-hidden="true" /> : <BrandLogo name={store?.name || 'SiteOne'} website={store?.website} size="lg" />;
  const hasOrder = Boolean(orderOf(store));
  return (
    <Slide picture={picture} name={hasOrder ? <span className="text-[color:var(--waves-ocean)]">{name}</span> : name} error={step.error} note={noteOf(errand, plan.date)} onOpen={hasOrder ? () => setOpen(true) : undefined}>
      {added && <AddedActions added={added} name={name} step={step} onChange={plan.onChange} />}
      {/* Another truck or day starts over, so an answer still on its way for the last one never lands here. */}
      {!added && canAdd && <AddAction key={`${technicianId}|${plan.date}`} errand={errand} name={name} technicianId={technicianId} plan={plan} step={step} />}
      {open && <PickupDialog store={store} onPickedUp={plan.onPickedUp} onClose={() => setOpen(false)} />}
    </Slide>
  );
}
