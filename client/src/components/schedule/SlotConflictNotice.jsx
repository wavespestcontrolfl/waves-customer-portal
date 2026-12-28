// Amber advisory rendered under a date/time picker when the chosen slot
// already has occupants (useSlotConflicts). Same hairline card and dot as
// the AvailabilityStrip verdict it sits beside, with warn-only copy: unlike
// Quick Move, none of these surfaces block saving — the notice says so
// instead of "the schedule will block this move". Renders nothing when there are no conflicts (including
// while the server gate is off).
//
// `shiftWarning` (GATE_TECH_SHIFT_HOURS): the server's line when the technician's shift does not hold
// the picked slot (useSlotConflicts). It is its own card, under the overlap card when both show: it is
// not a double booking, and it does not block saving either.

import { noticeCardStyle, noticeDotStyle } from './AvailabilityStrip';

function fmtTime(hhmm) {
  const m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})/);
  if (!m) return hhmm || '';
  const h = parseInt(m[1], 10);
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${m[2]} ${h >= 12 ? 'PM' : 'AM'}`;
}

// Same labeling rules as RainOutSheet's conflictLabel: name the customer
// when the server let this caller see it, call out estimate-slot holds,
// fall back to "another appointment".
export function conflictLabel(c) {
  const who = c.customerName || (c.isHold ? 'An estimate-slot hold' : 'Another appointment');
  const what = c.serviceType ? ` (${c.serviceType.toLowerCase()})` : '';
  return `${who}${what}`;
}

const cardStyle = { ...noticeCardStyle, display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: 14, color: 'var(--waves-tint-warn-ink)' };
const redCardStyle = {
  ...noticeCardStyle,
  display: 'flex',
  alignItems: 'flex-start',
  gap: 8,
  fontSize: 14,
  color: 'var(--waves-ring-alert)',
  background: 'var(--waves-tint-alert-bg)',
  border: '1px solid var(--waves-tint-alert-border)',
};

function BadPairCard({ warning, style }) {
  return (
    <div role="alert" data-testid="slot-bad-pair-warning" style={{ ...redCardStyle, ...style }}>
      <span aria-hidden="true" style={{ ...noticeDotStyle, background: 'var(--waves-ring-alert)' }} />
      <div style={{ minWidth: 0, overflowWrap: 'break-word' }}>
        <div style={{ fontWeight: 600 }}>{warning.title}</div>
        <div style={{ color: 'var(--text-secondary)', marginTop: 2 }}>{warning.detail}</div>
      </div>
    </div>
  );
}

function ShiftCard({ warning, style }) {
  return (
    <div data-testid="slot-shift-warning" style={{ ...cardStyle, ...style }}>
      <span aria-hidden="true" style={{ ...noticeDotStyle, background: 'var(--waves-tint-warn-ink)' }} />
      <div>
        <div style={{ fontWeight: 500 }}>{warning}</div>
        <div style={{ color: 'var(--text-secondary)' }}>Shift hours do not block saving.</div>
      </div>
    </div>
  );
}

function resolveSlotWarnings(conflicts, badPairWarning) {
  const list = Array.isArray(conflicts) ? conflicts : [];
  const activeBadPair = badPairWarning || list.find((c) => c?.badPair) || null;
  const nonBadPair = list.filter((c) => !c?.badPair);
  const visibleConflicts = activeBadPair
    ? nonBadPair.filter((c) => Boolean(c?.warning))
    : nonBadPair;
  return { activeBadPair, visibleConflicts };
}

function AmberConflictCard({ conflicts, style }) {
  const first = conflicts[0];
  const span = first.windowStart
    ? ` ${fmtTime(first.windowStart)}${first.windowEnd ? `–${fmtTime(first.windowEnd)}` : ''}`
    : '';
  return (
    <div style={{ ...cardStyle, ...style }}>
      <span aria-hidden="true" style={{ ...noticeDotStyle, background: 'var(--waves-tint-warn-ink)' }} />
      {first.warning ? <div>{first.warning}</div> : (
        <div>
          <div style={{ fontWeight: 500 }}>
            {`${conflictLabel(first)} is already booked${span} on this date`}
            {conflicts.length > 1 ? `, and ${conflicts.length - 1} more.` : '.'}
          </div>
          <div style={{ color: 'var(--text-secondary)' }}>Saving will double-book this time slot.</div>
        </div>
      )}
    </div>
  );
}

export default function SlotConflictNotice({ conflicts, shiftWarning, badPairWarning, style }) {
  // When the red Bad Pair card is shown, hide redundant generic double-booking
  // copy while keeping any distinct route-timing warning or shift warning.
  const { activeBadPair, visibleConflicts } = resolveSlotWarnings(conflicts, badPairWarning);
  const cards = [];
  if (activeBadPair) cards.push((s) => <BadPairCard key="bad-pair" warning={activeBadPair} style={s} />);
  if (visibleConflicts.length) cards.push((s) => <AmberConflictCard key="conflict" conflicts={visibleConflicts} style={s} />);
  if (shiftWarning) cards.push((s) => <ShiftCard key="shift" warning={shiftWarning} style={s} />);
  if (!cards.length) return null;
  if (cards.length === 1) return cards[0](style);
  return (
    <>
      {cards.map((renderCard, i) => renderCard({
        ...style,
        ...(i > 0 ? { marginTop: 0 } : {}),
        ...(i < cards.length - 1 ? { marginBottom: 8 } : {}),
      }))}
    </>
  );
}
