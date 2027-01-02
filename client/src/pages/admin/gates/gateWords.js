// admin-ui-standard: v1
// How the office says a gate: its kind, why its code waits for them, and what its form holds and sends.
import { dayLabel } from '../../../components/admin/customer360/activity';
import { etDateString } from '../../../lib/timezone';

export const KINDS = { keypad: 'Keypad', callbox: 'Call box', guard: 'Guard', pass: 'Pass or app', open: 'Open', instructions: 'Instructions' };

const dayOf = (time) => dayLabel(etDateString(new Date(time)));

export const NOT_CONFIRMED = 'Not confirmed';

/** Why a code waits for the office, or null. A second code on file matters only while one of the two is not confirmed. */
export function whyConfirm({ status, markedWrongAt, markedWrongBy, conflict, stale, lastConfirmedAt }) {
  if (markedWrongAt) return `Reported wrong by ${markedWrongBy}, ${dayOf(markedWrongAt)}`;
  if (status === 'needs_confirm') return conflict ? 'Not confirmed, and another code is on file' : NOT_CONFIRMED;
  if (stale) return lastConfirmedAt ? `Last confirmed ${dayOf(lastConfirmedAt)}` : 'Never confirmed';
  return null;
}

/** When a code last opened the gate, as staff said there (Worked), or null. An old code whose "Last confirmed" says that day says it once. */
export function workedOn({ lastWorkedAt, stale, lastConfirmedAt }) {
  if (!lastWorkedAt) return null;
  const day = dayOf(lastWorkedAt);
  if (stale && day === dayOf(lastConfirmedAt)) return null;
  return `Worked ${day.replace(/^(Today|Yesterday)$/, (word) => word.toLowerCase())}`;
}

// Where the gate stands, as the office typed it.
const pointText = (point) => (point ? `${point.lat}, ${point.lng}` : '');
export const mapHref = (point) => `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(`${point.lat},${point.lng}`)}`;

/** What the boxes of an entrance start from. `shown` is the code they are typed over, so a correction says which code it corrects. */
export const formOf = ({ gateLabel, accessType, code, instructions, gateLocation }) => ({
  gateLabel, accessType, code: code || '', instructions: instructions || '', gateLocation: pointText(gateLocation), shown: code,
});

/** What an add or an edit sends. A code goes only with a keypad: a pass or QR code is never stored. The map point always goes, so an
 *  empty box takes it off. */
export function bodyOf({ gateLabel, accessType, code, instructions, gateLocation, unconfirmed }) {
  return {
    gate_label: gateLabel, access_type: accessType, gate_location: gateLocation.trim() || null,
    ...(accessType === 'keypad' ? { code } : { instructions }),
    // An old code nobody has seen work waits for the office (owner 2026-10-26).
    ...(unconfirmed && { unconfirmed: true }),
  };
}

/** What a technician sends: a keypad code and its name. `shown` is the code they corrected. */
export const ownBodyOf = ({ gateLabel, code, shown, unconfirmed }) => ({ gateLabel, code, ...(shown && { shown }), ...(unconfirmed && { unconfirmed: true }) });

/** Whether something was typed: `form` as it is now, `had` as it opened. */
export const isChanged = (form, had) => Boolean(form) && JSON.stringify(bodyOf(form)) !== JSON.stringify(bodyOf(had));

// The directory, or only the neighborhoods on a technician's own route now (owner 2026-12-27).
export const gatesPath = (own) => `/admin/neighborhood-access${own ? '/mine' : ''}`;

export const reason = (error) => (error.status ? error.message : 'Check your connection and try again.');

export const plural = (count, one, many) => `${count} ${count === 1 ? one : many}`;

// How many homes a neighborhood has. None yet is not said.
export const homesOf = ({ propertyCount }) => propertyCount > 0 && plural(propertyCount, 'home', 'homes');
