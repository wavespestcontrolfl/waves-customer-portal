/**
 * DEV HARNESS — the real ScheduleFlowPage with fictional availability.
 * /preview-schedule-flow.html supports picking, searching, and confirming
 * entirely in memory. ?flow=reservice renders the same picker for a callback;
 * ?scenario=collective shows the recurring-series disclosure; ?scenario=linked names the
 * lawn job of the same visit and asks (&stays=1: it cannot go along; &nofit=1: refused).
 * No backend, booking, AI provider, or customer message is involved. This
 * entry point is not imported by the production app or Vite build.
 */
import React from 'react';
import ReactDOM from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import '../index.css';
import '../styles/brand-tokens.css';
import ScheduleFlowPage from '../pages/ScheduleFlowPage';
import { landings } from '../components/booking/LinkedJobs';
import OpenTimesBox from '../components/schedule/OpenTimesBox';
import '../styles/admin-waves.css';
import { addETDays, etDateString, formatETDateOnly } from '../lib/timezone';

const TOKEN = 'a'.repeat(64);
const params = new URLSearchParams(window.location.search);
const view = params.get('view');
const flow = params.get('flow') === 'reservice' ? 'reservice' : 'reschedule';
const linked = params.get('scenario') === 'linked';
const collective = linked || params.get('scenario') === 'collective';
const now = new Date();
const today = etDateString(now);
const days = [2, 3, 5, 6, 8, 9, 10].map((offset, index) => {
  const date = etDateString(addETDays(now, offset));
  const nearby = index === 0 || index === 2;
  return {
    date,
    fullDate: formatETDateOnly(date, { weekday: 'long', month: 'long', day: 'numeric' }),
    nearby,
    rainChance: index === 1 ? 55 : 20,
    slots: [
      { date, start_time: '09:00', end_time: '10:30', start_label: '9:00 AM', end_label: '10:30 AM', technician_id: 'tech-preview', nearby, rank: index * 2 + 1 },
      { date, start_time: '13:00', end_time: '14:30', start_label: '1:00 PM', end_label: '2:30 PM', technician_id: 'tech-preview', nearby: false, rank: index * 2 + 2 },
    ],
  };
});
const availability = {
  days,
  slots: [days[0].slots[0], days[2].slots[0], days[0].slots[1]],
  rangeFrom: today,
  rangeTo: etDateString(addETDays(now, 13)),
};
const payload = {
  state: flow === 'reservice' ? 'bookable' : 'reschedulable',
  customerFirstName: 'Jordan',
  service: { type: 'Quarterly Pest Control' },
  isRecurring: true,
  collectiveAnchor: collective,
  futurePlacementDays: collective ? 3 : null,
  current: { date: etDateString(addETDays(now, 5)), windowStart: '09:00', windowEnd: '10:30' },
  lanes: [{ key: 'pest', label: 'Pest control', alreadyBooked: null }],
  availability,
  ...(linked ? { linkedJobs: { stamp: 'preview', together: !params.has('stays'), jobs: [
    { service: 'Quarterly Pest Control', start: '09:00', opened: true }, { service: 'Lawn Care', start: '10:00', opened: false },
  ] } } : {}),
};
const endpoint = `/api/public/${flow}/${TOKEN}`;
const realFetch = window.fetch.bind(window);
const respond = (body, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json' },
});

// "Move both" in the preview: refused with &nofit=1, else every job lands.
const linkedAnswerFor = ({ linked_choice: choice, start_time: start }) => (choice === 'both'
  ? {
    ...(params.has('nofit') ? { success: false, status: 409, error: "That time doesn't fit both jobs, so nothing moved. Pick another time, or move only one.", code: 'LINKED_NO_FIT' } : {}),
    linkedJobs: landings(payload.linkedJobs.jobs, start), texted: true, seriesShifted: false,
  }
  : {});

window.fetch = async (input, options = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url, window.location.origin);
  const method = options.method || input.method || 'GET';
  if (url.pathname === `${endpoint}/find-slots` && method === 'POST') {
    // One deterministic afternoon result; this exercises the real search UI,
    // without pretending the fixture interprets arbitrary natural language.
    return respond({
      summary: 'Afternoon openings from the preview calendar.',
      availability: { ...availability, slots: [], days: days.slice(0, 3).map((day) => ({ ...day, slots: [day.slots[1]] })) },
    });
  }
  if (url.pathname === endpoint && method === 'POST') {
    const selected = JSON.parse(options.body || '{}');
    const slot = days.find((day) => day.date === selected.date)?.slots.find((item) => item.start_time === selected.start_time);
    if (!slot) return respond({ error: 'Choose an available preview time.', code: 'SLOT_TAKEN', availability }, 409);
    const together = linkedAnswerFor(selected);
    return respond({
      success: true,
      seriesShifted: collective && selected.date !== payload.current.date,
      ...together,
      newDate: selected.date,
      date: selected.date,
      window: { start: slot.start_time, end: slot.end_time },
      startLabel: slot.start_label,
      futurePlacementDays: payload.futurePlacementDays,
      serviceType: 'Pest control re-service',
      rescheduleUrl: '/preview-schedule-flow.html',
    }, together.status);
  }
  if (url.pathname === endpoint && method === 'GET') return respond(payload);
  if (url.pathname.startsWith('/api/') || url.origin !== window.location.origin) {
    return respond({ error: 'Preview endpoint not mocked' }, 404);
  }
  return realFetch(input, options);
};

function OpenTimesPreview() {
  const sampleDays = [
    { date: etDateString(addETDays(now, 2)), status: 'open', hours: [{ date: etDateString(addETDays(now, 2)), start: '09:00', end: '10:00', detourMinutes: 7, driveSource: 'google', rainTier: 0, technicianId: 't1', technicianName: 'Sam Tech' }] },
    { date: etDateString(addETDays(now, 3)), status: 'open', mow: 'before', hours: [{ date: etDateString(addETDays(now, 3)), start: '09:00', end: '10:00', detourMinutes: 4, driveSource: 'google', rainTier: 0, mow: 'before', technicianId: 't1', technicianName: 'Sam Tech' }] },
    { date: etDateString(addETDays(now, 4)), status: 'open', mow: 'day', hours: [{ date: etDateString(addETDays(now, 4)), start: '10:00', end: '11:00', detourMinutes: 3, driveSource: 'google', rainTier: 0, mow: 'day', technicianId: 't1', technicianName: 'Sam Tech' }] },
    { date: etDateString(addETDays(now, 5)), status: 'open', hours: [{ date: etDateString(addETDays(now, 5)), start: '11:00', end: '12:00', detourMinutes: 11, driveSource: 'google', rainTier: 0, technicianId: 't2', technicianName: 'Alex Tech' }] },
    { date: etDateString(addETDays(now, 6)), status: 'open', hours: [{ date: etDateString(addETDays(now, 6)), start: '13:00', end: '14:00', detourMinutes: 14, driveSource: 'model', rainTier: 1, estimatedArrival: '14:40', technicianId: 't1', technicianName: 'Sam Tech' }] },
  ];
  // Later days, on estimates, so the calendar shows its four weeks.
  for (const [offset, start, detourMinutes, estimatedArrival] of [[8, '14:00', 8, '15:40'], [12, '08:00', 17], [15, '13:00', 8, '14:45'], [22, '10:00', 11]]) {
    const date = etDateString(addETDays(now, offset));
    const base = { date, driveSource: 'model', rainTier: 0, technicianId: 't1', technicianName: 'Sam Tech' };
    sampleDays.push({ date, status: 'open', hours: [
      { ...base, start, end: '15:00', detourMinutes, estimatedArrival },
      { ...base, start: '16:00', end: '17:00', detourMinutes: detourMinutes + 9 },
      { ...base, start: '11:00', end: '12:00', detourMinutes: detourMinutes + 5, technicianId: 't2', technicianName: 'Alex Tech' },
    ] });
  }
  // A long day of equal drive times whose first hour is reached late.
  const longDate = etDateString(addETDays(now, 1));
  sampleDays.push({ date: longDate, status: 'open', hours: [15, 16, 17, 18, 19].map((h) => ({
    date: longDate, start: `${h}:00`, end: `${h + 1}:00`, detourMinutes: 34, driveSource: 'google', rainTier: 0,
    estimatedArrival: h === 15 ? '16:33' : null, technicianId: 't1', technicianName: 'Sam Tech',
  })) });
  const [picked, setPicked] = React.useState({ date: sampleDays[0].date, start: '09:00', technicianId: 't1' });
  const openTimesAvailability = {
    openTimes: { from: etDateString(now), to: etDateString(addETDays(now, 27)) },
    days: sampleDays,
  };
  const mowWeekday = formatETDateOnly(sampleDays[2].date, { weekday: 'long' });
  return (
    <main className="admin-shell-v2" style={{ maxWidth: 640, margin: '0 auto', padding: '16px 12px 160px', fontFamily: 'Roboto, system-ui, sans-serif' }}>
      <h1 style={{ fontSize: 18, fontWeight: 700, color: '#1b2c5b', margin: '0 0 4px' }}>Open times — Lawn Care Service</h1>
      <p style={{ fontSize: 13, color: '#475569', margin: '0 0 12px' }}>{`Jordan Sample · Mows ${mowWeekday} (mow day and day before are suggested last)`}</p>
      <OpenTimesBox
        availability={openTimesAvailability}
        currentDate={picked.date}
        currentStart={picked.start}
        currentTechnicianId={picked.technicianId}
        visit={{ scheduledDate: sampleDays[0].date, windowStart: '09:00' }}
        techPick
        onPick={(slot) => setPicked({ date: slot.date, start: slot.start, technicianId: slot.technicianId })}
      />
    </main>
  );
}

if (view === 'open-times') {
  document.documentElement.classList.add('admin-app');
  document.body.style.margin = '0';
  document.body.style.background = '#f3f7fa';
  ReactDOM.createRoot(document.getElementById('root')).render(<OpenTimesPreview />);
} else {
  ReactDOM.createRoot(document.getElementById('root')).render(
    <MemoryRouter initialEntries={[`/${flow}/${TOKEN}`]}>
      <Routes>
        <Route path={`/${flow}/:token`} element={<ScheduleFlowPage flow={flow} />} />
      </Routes>
    </MemoryRouter>,
  );
}
