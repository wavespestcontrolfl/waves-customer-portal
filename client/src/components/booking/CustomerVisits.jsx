import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../Button';
import { isViewOnlyContact } from '../portal/ContactAccessControls';
import { COLORS } from '../../theme-brand';
import { WAVES_SUPPORT_PHONE_TEL, WAVES_SUPPORT_SMS_TEL } from '../../constants/business';
import { arrivalWindowLabel } from '../../lib/estimate-glass-slots';
import { api } from '../../utils/api';

// What a signed-in customer sees at a bare /book (owner 2026-12-26: "why would
// we be asking them what service they need to book?"): their next visit for
// each service and, when their plan covers it, the free re-service. Both open
// the existing /reschedule and /reservice pages.

// A visit can be booked a year out; the server's own ceiling is 365.
const LOOKAHEAD_DAYS = 365;

const RESERVICE_TITLES = {
  pest: 'Pests back between visits?',
  lawn: 'Lawn trouble between visits?',
  both: 'Pests or lawn trouble back between visits?',
};

// Plain white cards and navy outline buttons, as in the drawing the owner approved.
const cardStyle = {
  background: COLORS.white, border: `1px solid ${COLORS.slate200}`,
  borderRadius: 12, padding: 16, marginTop: 14,
};
const headingStyle = { color: COLORS.glassNavy, margin: 0 };
const buttonStyle = { borderRadius: 10, color: COLORS.glassNavy, borderColor: COLORS.glassNavy, fontSize: 14 };
const metaStyle = { fontSize: 14, color: COLORS.slate600, lineHeight: 1.5 };

// The server sends serviceDisplayName when a visit's old label names a different
// service than the one it is booked for.
const serviceName = (visit) => visit.serviceDisplayName || visit.serviceType;

// The list arrives soonest first, so the first row of a service is its next one.
function nextVisitPerService(visits) {
  const seen = new Set();
  return visits.filter((visit) => {
    if (seen.has(serviceName(visit))) return false;
    seen.add(serviceName(visit));
    return true;
  });
}

function visitDayLabel(date) {
  // Noon keeps a date-only value on its own calendar day in every timezone.
  return new Date(`${String(date).slice(0, 10)}T12:00:00`)
    .toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
}

function VisitWhen({ visit }) {
  // The office is waiting for this customer to choose; the stored date is not theirs yet.
  if (visit.customerPickBy) return <div style={metaStyle}>New day: your pick</div>;
  const window = arrivalWindowLabel(visit.windowStart);
  const arrival = window ? `Arriving ${window}` : visit.arrival_note || 'Time TBD';
  return (
    <>
      <div style={metaStyle}>{visitDayLabel(visit.date)}</div>
      <div style={metaStyle}>{arrival}</div>
    </>
  );
}

function VisitRow({ visit, readOnly, divided }) {
  const label = visit.customerPickBy ? 'Pick a time' : 'Reschedule';
  const target = visit.rescheduleUrl
    ? { as: Link, to: visit.rescheduleUrl }
    : { as: 'a', href: WAVES_SUPPORT_SMS_TEL };
  return (
    <div style={{
      display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
      padding: '12px 0', borderTop: divided ? `1px solid ${COLORS.slate200}` : 'none',
    }}>
      <div style={{ minWidth: 0 }}>
        <div style={{ fontSize: 16, color: COLORS.glassNavy, overflowWrap: 'anywhere' }}>{serviceName(visit)}</div>
        <VisitWhen visit={visit} />
      </div>
      {!readOnly && (
        <Button {...target} variant="secondary" aria-label={`${label}: ${serviceName(visit)}`} style={{ ...buttonStyle, flexShrink: 0 }}>{label}</Button>
      )}
    </div>
  );
}

function VisitsCard({ visits, readOnly }) {
  if (!visits.length) {
    return (
      <section style={cardStyle}>
        <h2 style={headingStyle}>No visits scheduled</h2>
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, marginTop: 14 }}>
          <Button as="a" href={WAVES_SUPPORT_PHONE_TEL} variant="secondary" style={buttonStyle}>Call</Button>
          <Button as="a" href={WAVES_SUPPORT_SMS_TEL} variant="secondary" style={buttonStyle}>Text</Button>
        </div>
      </section>
    );
  }
  return (
    <section style={{ ...cardStyle, paddingBottom: 4 }}>
      <h2 style={headingStyle}>{visits.length > 1 ? 'Next visits' : 'Next visit'}</h2>
      {visits.map((visit, index) => (
        <VisitRow key={visit.id} visit={visit} readOnly={readOnly} divided={index > 0} />
      ))}
    </section>
  );
}

function ReserviceCard({ reservice }) {
  if (!reservice?.url) return null;
  const lanes = reservice.lanes || [];
  const title = RESERVICE_TITLES[lanes.length > 1 ? 'both' : lanes[0]] || RESERVICE_TITLES.pest;
  return (
    <section style={cardStyle}>
      <h2 style={headingStyle}>{title}</h2>
      <div style={{ ...metaStyle, margin: '2px 0 12px' }}>Covered by your plan, no charge.</div>
      <Button as={Link} to={reservice.url} variant="secondary" style={{ ...buttonStyle, width: '100%' }}>Book a free re-service</Button>
    </section>
  );
}

export default function CustomerVisits({ customer }) {
  const [schedule, setSchedule] = useState(null);
  const [failed, setFailed] = useState(false);

  const load = useCallback(() => {
    setFailed(false);
    return api.getSchedule(LOOKAHEAD_DAYS).then(setSchedule).catch(() => setFailed(true));
  }, []);
  useEffect(() => { void load(); }, [load]);

  const readOnly = customer?.cancelled === true || isViewOnlyContact(customer);

  return (
    <div>
      <h1 style={{ color: COLORS.glassNavy, margin: 0 }}>Your visits</h1>
      {failed && (
        <section role="alert" style={cardStyle}>
          <h2 style={headingStyle}>We couldn&rsquo;t load your visits</h2>
          <Button type="button" variant="secondary" onClick={() => { void load(); }} style={{ ...buttonStyle, width: '100%', marginTop: 14 }}>Try again</Button>
        </section>
      )}
      {!failed && !schedule && <div role="status" style={{ ...metaStyle, padding: '24px 0' }}>Loading…</div>}
      {!failed && schedule && (
        <>
          <VisitsCard visits={nextVisitPerService(schedule.upcoming || [])} readOnly={readOnly} />
          <ReserviceCard reservice={schedule.reservice} />
        </>
      )}
    </div>
  );
}
