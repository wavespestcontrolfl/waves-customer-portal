/**
 * Linked jobs on the reschedule page (owner 2026-12-30): a job that is one visit with others that day moves with them or alone.
 * The page names them all and asks. Two equal buttons, nothing chosen for the customer. `linked` is the page's `linkedJobs`:
 * { stamp, together, otherOnPlan, jobs: [{ service, start, opened }] }; `nameOf` is the page's own service label.
 */
import { useState } from 'react';
import { formatArrivalWindow2h } from '../../lib/arrivalWindowDisplay';

const minutes = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
const clock = (total) => `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
const listed = (names) => (names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0]);
const both = (jobs) => (jobs.length > 2 ? `all ${jobs.length}` : 'both');
const NOTE = { marginTop: 14, fontSize: 16, lineHeight: 1.55 };
const ROWS = { listStyle: 'none', margin: '8px 0 0', padding: 0, display: 'grid', gap: 4 };

// Where each job lands when the opened one takes `start`: the others keep their distance to it.
export function landings(jobs, start) {
  const shift = minutes(start) - minutes(jobs.find((job) => job.opened).start);
  return jobs.map((job) => ({ ...job, start: clock(minutes(job.start) + shift) }));
}

// What a plan visit's page says of the later visits. `copy` is what it says of this visit alone: with linked jobs, moving days
// depends on the answer.
export const OTHERS_STAY = 'Your other visits stay the same.';
// `placementDays` is the page's futurePlacementDays: with 3, that page's own disclosure stays.
export const laterVisitsCopy = (linked, copy, placementDays) => (linked?.together && copy !== OTHERS_STAY
  ? `This visit is part of your regular plan. Move ${both(linked.jobs)} and your later visits stay as they are. Move only this one to a different day and your later visits ${placementDays === 3
    ? 'will follow the new schedule, with each day and time arranged within 3 days of its due date. Existing appointment commitments will be reviewed separately.'
    : 'follow the new date.'}`
  : copy);

// The signed key of the day reminder's link (`?day=`), passed on to the server: it names the other jobs only for it.
export const linkProof = (searchParams) => (searchParams.get('day') ? `?day=${encodeURIComponent(searchParams.get('day'))}` : '');

// What the commit sends for the customer's answer.
export const linkedAnswer = (data, choice) => (choice ? { linked_choice: choice, ...(choice === 'both' ? { linked_stamp: data.linkedJobs.stamp } : {}) } : {});

function JobTimes({ jobs, nameOf }) {
  return (
    <ul style={ROWS}>
      {jobs.map((job) => <li key={`${job.service}-${job.start}`}><strong>{nameOf(job.service)}</strong>, {formatArrivalWindow2h(job.start)}</li>)}
    </ul>
  );
}

/** Under the page's heading: the other jobs of this visit. `onPlan`: the opened visit is on a plan, and the page's own note says what its later visits do. */
export function LinkedJobsNote({ linked, onPlan, nameOf, color }) {
  if (!linked) return null;
  const others = linked.jobs.filter((job) => !job.opened);
  const names = listed(others.map((job) => nameOf(job.service)));
  return (
    <div data-testid="linked-note" style={{ ...NOTE, color }}>
      {linked.together
        ? <>We&apos;re also doing your <strong>{names}</strong> that day. Pick a time, then choose whether {both(linked.jobs)} move.</>
        : <>We&apos;re also doing your <strong>{names}</strong> that day. {others.length > 1 ? 'They stay' : 'It stays'} where {others.length > 1 ? 'they are' : 'it is'} if you move this one here. To move {others.length > 1 ? 'them' : 'it'} too, text or call us.</>}
    {linked.otherOnPlan && !onPlan ? ' Only this day moves. Later visits stay as they are.' : ''}</div>
  );
}

/** In the picked time, in place of the page's own Confirm (`children`), which stays when there is nothing to choose. */
export function LinkedMoveChoice({ linked, start, nameOf, onChoose, moving, disabled, children }) {
  const [tapped, setTapped] = useState(null);
  if (!linked?.together) return children;
  const only = nameOf(linked.jobs.find((job) => job.opened).service);
  const button = (choice, text) => (
    <button type="button" data-glass-accent="" data-glass-size="primary" className="wpk-action-btn" style={{ flex: '1 1 0', minWidth: 0 }}
      disabled={disabled} onClick={() => { setTapped(choice); onChoose(choice); }}>
      {moving && tapped === choice ? 'Moving…' : text}
    </button>
  );
  return (
    <div className="wpk-linked" role="group" aria-label="Which jobs move" style={{ gridColumn: '1 / -1', fontSize: 16, lineHeight: 1.5 }}>
      <style>{'.wpk-has-action .wpk-slot-picked:has(.wpk-linked) { grid-template-columns: 1fr; }'}</style>
      <div>If {both(linked.jobs)} move:</div>
      <JobTimes jobs={landings(linked.jobs, start)} nameOf={nameOf} />
      <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
        {button('both', `Move ${both(linked.jobs)}`)}
        {button('one', `Only ${only}`)}
      </div>
    </div>
  );
}

/** The success card's words when they moved together. `texted`: a text with the new time went out. */
export function LinkedMoved({ jobs, day, nameOf, texted }) {
  return (
    <>
      {jobs.length > 2 ? `All ${jobs.length} jobs are` : 'Both jobs are'} now scheduled for <strong>{day}</strong>, with these arrival windows:
      <JobTimes jobs={jobs} nameOf={nameOf} />
      {texted ? <div style={{ marginTop: 12 }}>We&apos;ll text you a confirmation shortly.</div> : null}
    </>
  );
}

/** Before a note about the later visits: it is about moving this one alone. */
export const OnlyThisOne = ({ linked }) => (linked?.together ? <div style={{ marginBottom: 6 }}>If you move only this one:</div> : null);
