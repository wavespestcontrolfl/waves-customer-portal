// admin-ui-standard: v1
// How the office says an entrance on the map: what it is, which way it opens, whether routes may use it, and what its form holds and sends.
import { plural } from './gateWords';

export const PIN_KINDS = {
  guardhouse: 'Guardhouse', keypad: 'Keypad', vendor: 'Vendor gate', qr_pass: 'QR or pass', open_exit: 'Open exit', resident_only: 'Resident only', unknown: 'Other',
};

// What the office can say about one. Routes use only a verified entrance; Resident only comes with its kind.
export const PIN_STATES = { verified: 'Verified', observed: 'Not verified', disputed: 'Disputed', temp_closed: 'Closed for now' };

const WEEKDAYS = [1, 2, 3, 4, 5];
export const HOURS = {
  always: { label: 'Always', rule: null },
  weekdays_to_5: { label: 'Mon–Fri 7:00 AM – 5:00 PM', rule: { days: WEEKDAYS, openMin: 420, closeMin: 1020 } },
  weekdays_to_4: { label: 'Mon–Fri 7:00 AM – 4:00 PM', rule: { days: WEEKDAYS, openMin: 420, closeMin: 960 } },
  to_saturday: { label: 'Mon–Sat 7:00 AM – 5:00 PM', rule: { days: [...WEEKDAYS, 6], openMin: 420, closeMin: 1020 } },
};
const ruleText = (rule) => (rule ? [rule.days.join(), rule.openMin, rule.closeMin].join(' ') : '');
// Hours that are none of these stay as they are until others are picked.
const hoursOf = (rule) => Object.keys(HOURS).find((key) => ruleText(HOURS[key].rule) === ruleText(rule)) || 'other';

export const waitsForOffice = ({ accessKind, status }) => accessKind !== 'resident_only' && status !== 'verified';

function wayOf({ accessKind, entryOk, exitOk }) {
  if (accessKind === 'resident_only' || (entryOk && exitOk)) return null;
  if (entryOk) return 'Entry only';
  return exitOk ? 'Exit only' : 'Blocked';
}

// Under a minute in seconds: how long a van stands there, most days.
function waitOf(seconds) {
  if (!(seconds > 0)) return null;
  return seconds < 60 ? `${Math.round(seconds)} sec wait` : `${Math.round(seconds / 60)} min wait`;
}

/** What an entrance is, in a few words. The way it opens says an open exit already. */
export function pinNote(pin) {
  const way = wayOf(pin);
  const kind = pin.accessKind !== 'unknown' && !(pin.accessKind === 'open_exit' && way) && PIN_KINDS[pin.accessKind];
  return [kind, way, waitOf(pin.medianDwellSec)].filter(Boolean).join(', ');
}

/** Why routes do not use it yet, and how often the vans were seen there, or null. */
export function pinState(pin) {
  if (!waitsForOffice(pin)) return null;
  return [PIN_STATES[pin.status] || 'Resident only', pin.observedDays > 0 && `seen ${plural(pin.observedDays, 'day', 'days')}`].filter(Boolean).join(', ');
}

/** Whether a search finds it: by what its row says, or by its status, also Verified, which the row leaves out. */
export function pinFits(pin, asked) {
  const status = PIN_STATES[pin.status] || 'Resident only';
  return status.toLowerCase().startsWith(asked) || [pin.label, pinNote(pin), pin.laneNote].join(' ').toLowerCase().includes(asked);
}

/** "27.4512, -82.4112" as Google Maps copies it, or null. */
export function pointOf(text) {
  const numbers = text.split(',').map((part) => (part.trim() ? Number(part) : NaN));
  const [lat, lng] = numbers;
  const fits = numbers.length === 2 && Math.abs(lat) <= 90 && Math.abs(lng) <= 180;
  return fits && (Math.round(lat * 1e6) || Math.round(lng * 1e6)) ? { lat, lng } : null;
}
export const pointText = ({ lat, lng }) => `${Number(lat.toFixed(6))}, ${Number(lng.toFixed(6))}`;

const BLANK = { label: 'Main visitor gate', accessKind: 'guardhouse', status: 'verified', entryOk: true, exitOk: true };

/** What the form holds: of `pin`, or of a new entrance. */
export const pinForm = (pin = BLANK) => ({
  label: pin.label, accessKind: pin.accessKind, status: pin.status, entryOk: pin.entryOk, exitOk: pin.exitOk,
  point: pin.lat == null ? '' : pointText(pin), laneNote: pin.laneNote || '', hours: hoursOf(pin.hoursRule || null), hoursRule: pin.hoursRule || null,
});

const RESIDENTS = { accessKind: 'resident_only', status: 'restricted', entryOk: false, exitOk: false };
const WAY_OUT = { accessKind: 'open_exit', entryOk: false, exitOk: true };

/** The one-tap answers for an entrance that waits. */
export const ANSWERS = { Verify: { status: 'verified' }, 'Exit only': { ...WAY_OUT, status: 'verified' }, 'Resident only': RESIDENTS };

/** What picking another kind changes in the form: residents only is closed to us, and taking that back opens it both ways. */
export function ofKind(form, accessKind) {
  if (accessKind === 'resident_only') return RESIDENTS;
  const status = form.status === 'restricted' ? 'verified' : form.status;
  if (accessKind === 'open_exit') return { ...WAY_OUT, status };
  const wasResidents = form.accessKind === 'resident_only' && !form.entryOk && !form.exitOk;
  return { accessKind, status, ...(wasResidents && { entryOk: true, exitOk: true }) };
}

/** What Save sends. The point was checked before. */
export function pinBody({ label, accessKind, status, entryOk, exitOk, point, laneNote, hours, hoursRule }) {
  return {
    label, ...(accessKind === 'resident_only' ? RESIDENTS : { accessKind, status, entryOk, exitOk }), ...pointOf(point),
    laneNote: laneNote.trim() || null, hoursRule: hours === 'other' ? hoursRule : HOURS[hours].rule,
  };
}
