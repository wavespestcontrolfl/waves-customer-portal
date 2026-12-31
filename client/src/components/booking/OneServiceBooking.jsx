import { useState } from 'react';
import { Link } from 'react-router-dom';
import AddressAutocomplete, { sameAutocompleteAddress } from '../AddressAutocomplete';
import { Button } from '../Button';
import Icon from '../Icon';
import { COLORS } from '../../theme-brand';
import { WAVES_SUPPORT_PHONE_TEL, WAVES_SUPPORT_SMS_TEL } from '../../constants/business';
import { arrivalWindowLabel, firstVisitDayAndWindow } from '../../lib/estimate-glass-slots';
import { addETDays, etDateString } from '../../lib/timezone';
import { addDays, listRangeDates, pickerDayLabel, rangeLabel, rankBestTimes, sameSlot } from './SchedulePicker';

// A signed-in customer booking the one service their link names (owner 2026-12-28): the service, their saved address, the
// times and one Book button on a single screen. No service list, no chips, no contact form.

const cardStyle = { background: COLORS.white, border: `1px solid ${COLORS.slate200}`, borderRadius: 12, padding: '14px 16px', marginTop: 12 };
const titleStyle = { color: COLORS.glassNavy, margin: 0, fontSize: 26, letterSpacing: '-0.5px' };
const headingStyle = { color: COLORS.glassNavy, margin: 0, fontSize: 17, fontWeight: 700 };
const lineStyle = { fontSize: 16, color: COLORS.slate600, lineHeight: 1.5 };
const outlineStyle = { borderRadius: 10, color: COLORS.glassNavy, borderColor: COLORS.glassNavy, fontSize: 16 };
const bookStyle = { width: '100%', borderRadius: 10, marginTop: 16, color: COLORS.glassNavy, fontSize: 17 };
const plainButton = { border: 0, background: 'none', padding: 0, minWidth: 44, minHeight: 44, font: 'inherit', color: COLORS.glassNavy, cursor: 'pointer' };
const inputStyle = { width: '100%', boxSizing: 'border-box', padding: '12px 14px', borderRadius: 8, border: `1.5px solid ${COLORS.grayLight}`, fontSize: 16, color: COLORS.navy, background: COLORS.white };

// The glass theme sizes every h2/h3 as a page title; a card heading is smaller.
const Heading = ({ level = 2, size, children }) => (
  <div role="heading" aria-level={level} style={size ? { ...headingStyle, fontSize: size } : headingStyle}>{children}</div>
);

export const WINDOW_DAYS = 14;
const HORIZON_DAYS = 90;
// '9:00-11:00 AM' reads '9–11 AM' here, as drawn.
const short = (label) => label.replace(/:00/g, '').replace('-', '–');
const addressLine = ({ line1, line2, city }) => [line1, line2, city].filter(Boolean).join(', ');

export function CallOrText({ title }) {
  return (
    <section style={cardStyle}>
      <Heading>{title}</Heading>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginTop: 14 }}>
        <Button as="a" href={WAVES_SUPPORT_PHONE_TEL} variant="secondary" style={outlineStyle}>Call</Button>
        <Button as="a" href={WAVES_SUPPORT_SMS_TEL} variant="secondary" style={outlineStyle}>Text</Button>
      </div>
    </section>
  );
}

// Typing here changes nothing until Save, so times are looked up once, for a whole address.
function AddressEditor({ address, onSave, onCancel }) {
  const [draft, setDraft] = useState({ ...address, coords: null });
  const set = (patch) => setDraft((current) => ({ ...current, ...patch }));
  return (
    <section style={cardStyle}>
      <div style={{ display: 'grid', gap: 10 }}>
        <AddressAutocomplete
          autoFocus
          aria-label="Street address"
          placeholder="Street address"
          value={draft.line1}
          geocodeOnBlur={draft.line1 !== address.line1}
          onChange={(line1) => set({ line1, line2: '', formatted: '', city: '', state: 'FL', zip: '', coords: null })}
          onSelect={(parts) => set({
            line1: parts.line1 || parts.formatted, line2: parts.line2 || (sameAutocompleteAddress(draft, parts) ? draft.line2 : ''),
            formatted: parts.formatted || '', city: parts.city || '', state: parts.state || 'FL', zip: parts.zip || '',
            coords: parts.lat && parts.lng ? { lat: parts.lat, lng: parts.lng } : null,
          })}
          className="waves-focus-ring"
          style={inputStyle}
        />
        <input aria-label="Apartment or unit (optional)" placeholder="Apt / Unit # (optional)" value={draft.line2}
          onChange={(event) => set({ line2: event.target.value })} className="waves-focus-ring" style={inputStyle} />
        <div style={{ display: 'flex', gap: 10 }}>
          {address.line1 && <Button variant="secondary" onClick={onCancel} style={outlineStyle}>Cancel</Button>}
          <Button variant="primary" disabled={!draft.line1.trim()} onClick={() => onSave(draft)} style={{ flex: 1, color: COLORS.glassNavy }}>Save</Button>
        </div>
      </div>
    </section>
  );
}

function TimeRow({ slot, showDay, picked, onPick }) {
  const arriving = `Arriving ${short(arrivalWindowLabel(slot.start_time))}`;
  return (
    <button type="button" aria-pressed={picked} aria-label={`${pickerDayLabel(slot.date)}, ${arriving}`} onClick={onPick} className="waves-focus-ring"
      style={{
        ...plainButton, width: '100%', textAlign: 'left', padding: '10px 0', display: 'flex', alignItems: 'center',
        justifyContent: 'space-between', gap: 12,
      }}>
      <span>
        {showDay && <span style={{ display: 'block', fontSize: 16, fontWeight: 600 }}>{pickerDayLabel(slot.date)}</span>}
        <span style={lineStyle}>{arriving}</span>
      </span>
      <span aria-hidden="true" style={{
        width: 26, height: 26, flexShrink: 0, borderRadius: '50%', display: 'grid', placeItems: 'center', color: COLORS.white,
        border: `1.5px solid ${picked ? COLORS.glassNavy : COLORS.slate400}`, background: picked ? COLORS.glassNavy : 'transparent',
      }}>{picked && <Icon name="check" size={15} strokeWidth={3} />}</span>
    </button>
  );
}

function TimeRows({ slots, showDay = false, selectedSlot, onPick }) {
  return slots.map((slot, index) => (
    <div key={`${slot.date}|${slot.start_time}|${slot.slotId || ''}`} style={{ borderTop: index ? `1px solid ${COLORS.slate200}` : 0 }}>
      <TimeRow slot={slot} showDay={showDay} picked={sameSlot(slot, selectedSlot)} onPick={() => onPick(slot)} />
    </div>
  ));
}

const dayButton = (open, chosen) => ({
  ...plainButton, fontSize: 16, borderRadius: 10, fontWeight: open ? 700 : 400, cursor: open ? 'pointer' : 'default',
  color: chosen ? COLORS.white : open ? COLORS.glassNavy : COLORS.slate400, background: chosen ? COLORS.glassNavy : 'none',
});

// Two weeks at a time, as far out as the schedule books.
function DayCalendar({ days, from, openDay, busy, onOpenDay, onWindow }) {
  const today = etDateString(new Date());
  const last = etDateString(addETDays(new Date(), HORIZON_DAYS));
  const to = addDays(from, WINDOW_DAYS - 1);
  const open = new Set(days.filter((day) => day.slots?.length).map((day) => day.date));
  const lead = (new Date(`${from}T12:00:00Z`).getUTCDay() + 6) % 7;
  const arrow = (label, turn, target, disabled) => (
    <button type="button" aria-label={label} disabled={disabled || busy} onClick={() => onWindow(target, addDays(target, WINDOW_DAYS - 1))}
      style={{ ...plainButton, display: 'grid', placeItems: 'center', opacity: disabled || busy ? 0.35 : 1 }}><Icon name="chevronRight" size={20} style={{ transform: turn }} /></button>
  );
  return (
    <>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
        <Heading>Another day</Heading>
        <div style={{ display: 'flex', alignItems: 'center', whiteSpace: 'nowrap', fontSize: 14, color: COLORS.slate600 }}>
          {arrow('Earlier days', 'rotate(180deg)', addDays(from, -WINDOW_DAYS), from <= today)}
          {rangeLabel(from, to)}
          {arrow('Later days', 'none', addDays(from, WINDOW_DAYS), addDays(to, 1) > last)}
        </div>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(7, 1fr)', textAlign: 'center' }}>
        {['M', 'T', 'W', 'T', 'F', 'S', 'S'].map((letter, index) => (
          <span key={index} aria-hidden="true" style={{ fontSize: 14, fontWeight: 700, color: COLORS.slate600 }}>{letter}</span>
        ))}
        {listRangeDates(from, to).map((date, index) => (
          <button key={date} type="button" disabled={!open.has(date)} aria-pressed={date === openDay}
            aria-label={open.has(date) ? pickerDayLabel(date) : `${pickerDayLabel(date)}, no open times`} onClick={() => onOpenDay(date)}
            style={{ ...dayButton(open.has(date), date === openDay), gridColumnStart: index ? undefined : lead + 1 }}>
            {Number(date.slice(8))}
          </button>
        ))}
      </div>
    </>
  );
}

function Times({ booking }) {
  const { days, rankedSlots, windowDays, firstDay, selectedSlot, loading, windowLoading, windowError, onPick, onWindow } = booking;
  const [tappedDay, setTappedDay] = useState(null);
  const best = rankBestTimes(rankedSlots, days).slice(0, 3).map(({ s, day }) => ({ ...s, date: day.date, fullDate: day.fullDate }))
    .sort((a, b) => `${a.date} ${a.start_time}`.localeCompare(`${b.date} ${b.start_time}`));
  const windowFrom = booking.windowFrom || firstDay;
  const shown = windowDays || days;
  // A time restored from a link is not one of the best three: its day opens so the pick can be seen.
  const pickedElsewhere = selectedSlot && !best.some((slot) => sameSlot(slot, selectedSlot)) ? selectedSlot.date : null;
  const openDay = shown.find((day) => day.date === (tappedDay || pickedElsewhere));
  if (loading && !days.length) return <p role="status" style={{ ...lineStyle, textAlign: 'center', padding: 40 }}>Finding times…</p>;
  if (!days.length && !windowDays) return null;
  return (
    <>
      {best.length > 0 && (
        <section style={cardStyle}>
          <Heading>Best times</Heading>
          <TimeRows slots={best} showDay selectedSlot={selectedSlot} onPick={(slot) => { setTappedDay(null); onPick(slot); }} />
        </section>
      )}
      <section style={cardStyle}>
        <DayCalendar days={shown} from={windowFrom} openDay={openDay?.date} busy={windowLoading} onOpenDay={setTappedDay}
          onWindow={(from, to) => { setTappedDay(null); onWindow(from <= firstDay ? '' : from, to); }} />
        {windowError && <p role="alert" style={{ fontSize: 14, color: COLORS.red, margin: '8px 0 0' }}>{windowError}</p>}
        {openDay && (
          <div style={{ borderTop: `1px solid ${COLORS.slate200}`, marginTop: 8, paddingTop: 10 }}>
            <Heading level={3} size={16}>{pickerDayLabel(openDay.date)}</Heading>
            <TimeRows slots={openDay.slots.map((slot) => ({ ...slot, date: openDay.date, fullDate: openDay.fullDate }))}
              selectedSlot={selectedSlot} onPick={onPick} />
          </div>
        )}
      </section>
    </>
  );
}

function Booked({ service, address, slot, secureCardUrl }) {
  return (
    <div>
      <h1 style={titleStyle}>You&rsquo;re booked</h1>
      <section style={cardStyle}>
        <Heading>{service.label}</Heading>
        <div style={lineStyle}>{pickerDayLabel(slot.date)}</div>
        <div style={lineStyle}>Arriving {short(arrivalWindowLabel(slot.start_time))}</div>
        <div style={lineStyle}>{addressLine(address)}</div>
        <Button as={Link} to="/book" reloadDocument variant="secondary" style={{ ...outlineStyle, width: '100%', marginTop: 14 }}>Reschedule</Button>
      </section>
      {secureCardUrl && (
        <section style={cardStyle}>
          <Heading>Add a card on file to secure your visit</Heading>
          <div style={lineStyle}>Nothing is charged today. Your card is only charged after your service is completed.</div>
          {/* _top: the secure page refuses to load inside a frame. */}
          <Button as="a" href={secureCardUrl} target="_top" rel="noopener" variant="secondary" style={{ ...outlineStyle, width: '100%', marginTop: 14 }}>Add card</Button>
        </section>
      )}
      <Button as={Link} to="/" variant="primary" style={bookStyle}>Done</Button>
    </div>
  );
}

export default function OneServiceBooking({ service, address, booked, booking, secureCardUrl, error, refusal, onSaveAddress, onBook }) {
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [taken, setTaken] = useState('');
  const { selectedSlot } = booking;
  if (booked) return <Booked service={service} address={address} slot={selectedSlot} secureCardUrl={secureCardUrl} />;
  const message = [error, taken, refusal?.message, booking.movedNotice].find(Boolean);
  const editor = editing || !address.line1;
  // A recovered link can open a later day while the first two weeks have none.
  const hasTimes = [booking.days, booking.windowDays].some((days) => days?.length);
  const book = async () => {
    setBusy(true);
    setTaken('');
    // 409: someone else took the time, so show fresh ones under the message.
    const failure = await onBook();
    if (failure?.status === 409) {
      setTaken(failure.message);
      const from = booking.windowFrom;
      booking.onWindow(from, from && addDays(from, WINDOW_DAYS - 1));
      booking.onTaken();
    }
    setBusy(false);
  };
  return (
    <div>
      <h1 style={titleStyle}>{service.label}</h1>
      {editor ? (
        <AddressEditor address={address} onCancel={() => setEditing(false)}
          onSave={(next) => { setEditing(false); onSaveAddress(next); }} />
      ) : (
        // Nothing can change while the booking is being sent, so the next screen shows what was booked.
        <fieldset disabled={busy} style={{ border: 0, margin: 0, padding: 0, minWidth: 0 }}>
          <div style={{ ...lineStyle, display: 'flex', alignItems: 'center', flexWrap: 'wrap', columnGap: 10 }}>
            <span className="ph-mask">{addressLine(address)}</span>
            <button type="button" onClick={() => setEditing(true)} style={{ ...plainButton, fontWeight: 600, textDecoration: 'underline' }}>Change</button>
          </div>
          {message && <p role="alert" style={{ ...cardStyle, fontSize: 16, color: COLORS.red, marginBottom: 0 }}>{message}</p>}
          <Times key={addressLine(address)} booking={booking} />
          {message && !hasTimes && <CallOrText title="Book with the office" />}
          {hasTimes && (
            <Button variant="primary" disabled={!selectedSlot || booking.windowLoading} onClick={book} style={bookStyle}>
              {busy ? 'Booking…' : selectedSlot ? `Book ${short(firstVisitDayAndWindow(selectedSlot.date, selectedSlot.start_time))}` : 'Book'}
            </Button>
          )}
        </fieldset>
      )}
    </div>
  );
}
