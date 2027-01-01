'use strict';

/**
 * Bid Desk rules. PURE: no database, no clock of its own, NO LLM.
 *
 *   attachPatch(bid, parsed, kind)  what a later email changes on an existing bid
 *   reminderDue(bid, now)           which due-date reminder (if any) is owed right now
 *   datesDue(bid, now)              the questions and job-walk reminders owed right now
 *   daysLeft(dueAt, now)            whole ET calendar days until the due date
 *   lapsedBid(bid, now)             a bid that closes itself
 *
 * The date rule: an email never overwrites a due date. A date the operator confirmed is final; a date that was read
 * from an earlier email stays as it was and the bid is flagged `needs_date_confirmation` so a person looks.
 * A later email may fill a due date that was never read, and that date is still unconfirmed.
 */
const { etDateString, etParts, etWallClockOccurrences, parseETDateTime, validCalendarDate } = require('../../utils/datetime-et');

const DAY_MS = 24 * 60 * 60 * 1000;
const OPEN_STATUSES = ['new', 'bid'];

const sameInstant = (a, b) => new Date(a).getTime() === new Date(b).getTime();

// Columns an attached email may fill, only where the bid has nothing yet.
const FILL_FIELDS = ['gc_or_agency', 'project_title', 'package_name', 'solicitation_number', 'location', 'buyer_name', 'buyer_email', 'job_walk_at'];

/**
 * @returns {{ patch: object, notifyAddendum: boolean }} `patch` holds only columns that change.
 */
function attachPatch(bid, parsed, kind) {
  const patch = {};
  for (const field of FILL_FIELDS) {
    if (bid[field] == null && parsed[field] != null) patch[field] = parsed[field];
  }
  let needsConfirmation = kind === 'addendum';
  if (parsed.due_at) {
    if (bid.due_at == null) {
      // Fills a due date that was never read; it stays unconfirmed (due_confirmed is untouched, false for a null date)
      // and is flagged, so the office hears about a date that appeared after the first email (an unconfirmed date
      // reminds only a bid marked Bid).
      patch.due_at = parsed.due_at;
      patch.due_source_line = parsed.due_source_line;
      needsConfirmation = true;
    } else if (!sameInstant(bid.due_at, parsed.due_at)) {
      needsConfirmation = true;
    }
  }
  if (needsConfirmation && !bid.needs_date_confirmation) patch.needs_date_confirmation = true;
  const open = OPEN_STATUSES.includes(bid.status) && !bid.historical;
  // Ring for every addendum, and for any email that newly flags the date (a provider "Reminder" carrying a
  // different Bid Due line flags it too, and a flag pauses the reminders of a bid not marked Bid, so the office must hear about it).
  return { patch, notifyAddendum: open && (kind === 'addendum' || patch.needs_date_confirmation === true) };
}

// The due date is confirmed and no later email or notice has questioned it.
const dueDateSettled = (bid) => bid.due_confirmed === true && !bid.needs_date_confirmation;

/**
 * '14d' | '7d' | '2d' | null. A reminder needs a due date the operator confirmed (a bid marked Bid is reminded on the date
 * we have, and the words say it is not confirmed), an open status, a bid that is not historical, and (a SAM.gov bid) a notice still open on SAM.gov. Each
 * fires once: a bid already inside 2 days that never had the 7-day reminder gets the 2-day one only, and the 14-day
 * reminder is only for a date still more than 7 days away.
 */
function reminderDue(bid, now = new Date()) {
  if (!bid || bid.historical || !bid.due_at) return null;
  if (!{ new: dueDateSettled(bid), bid: true }[bid.status]) return null;
  // A notice SAM.gov lists as closed (archived, awarded, gone) never reminds, even after the date is confirmed.
  if (bid.source_active === false) return null;
  const left = new Date(bid.due_at).getTime() - new Date(now).getTime();
  if (!(left > 0)) return null;
  if (left <= 2 * DAY_MS) return bid.reminder_2d_sent_at ? null : '2d';
  if (left <= 7 * DAY_MS) return bid.reminder_7d_sent_at ? null : '7d';
  if (left <= 14 * DAY_MS) return bid.reminder_14d_sent_at ? null : '14d';
  return null;
}

/**
 * The questions and job-walk date reminders: ['questions'] and / or ['job_walk'], each owed once, 2 days before its date.
 * The same eligibility as the due-date reminders: an open bid that is not historical, a
 * notice still open on SAM.gov, and no date waiting on an addendum check (an addendum may move these dates too). A
 * questions date is never read from mail, so a value there was typed by the operator and counts as confirmed. A
 * job-walk date can be read from an invite, so it reminds only once `job_walk_confirmed` is true (the operator typed it
 * or confirmed it as read). Changing a date clears its sent stamp (the route), so each fires once for the date it was
 * computed for.
 */
function datesDue(bid, now = new Date()) {
  if (!bid || bid.historical || bid.needs_date_confirmation || bid.source_active === false) return [];
  if (!OPEN_STATUSES.includes(bid.status)) return [];
  const within = (value) => {
    if (!value) return false;
    const left = new Date(value).getTime() - new Date(now).getTime();
    return left > 0 && left <= 2 * DAY_MS;
  };
  const due = [];
  if (within(bid.questions_due_at) && !bid.questions_reminder_sent_at) due.push('questions');
  if (bid.job_walk_confirmed === true && within(bid.job_walk_at) && !bid.job_walk_reminder_sent_at) due.push('job_walk');
  return due;
}

// The note a bid carries after it closed itself. A bid with this note never closes itself again, so one the owner
// sets back to 'new' stays open.
const AUTO_CLOSE_NOTE = 'Closed by itself';
const LAPSED_AFTER_MS = DAY_MS;
// A date still waiting on an addendum check (needs_date_confirmation) is given this long before the bid closes.
const LAPSED_FLAGGED_AFTER_MS = 30 * DAY_MS;
// A Check bid (trade_unclear) with no due date closes after this long.
const UNCLEAR_AFTER_MS = 14 * DAY_MS;

/**
 * True when an open bid should close itself as 'no_bid': still 'new' (never marked 'bid'), a due date more than 1 day
 * past (more than 30 days past when the date is flagged for confirmation), no submission recorded, and not closed by
 * itself before. With no date only a Check bid (trade_unclear) closes, 14 days after it came. Pure.
 */
function lapsedBid(bid, now = new Date()) {
  if (!bid || bid.status !== 'new' || bid.submitted_at) return false;
  if (String(bid.decision_note || '').startsWith(AUTO_CLOSE_NOTE)) return false;
  if (!bid.due_at) return bid.trade_unclear === true && new Date(now).getTime() - new Date(bid.created_at).getTime() > UNCLEAR_AFTER_MS;
  const past = new Date(now).getTime() - new Date(bid.due_at).getTime();
  return past > (bid.needs_date_confirmation ? LAPSED_FLAGGED_AFTER_MS : LAPSED_AFTER_MS);
}

// ET calendar days from today to the due date (0 = due today, negative = past). null without a date.
function daysLeft(dueAt, now = new Date()) {
  if (!dueAt) return null;
  const toUtcDay = (value) => {
    const [y, m, d] = etDateString(new Date(value)).split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((toUtcDay(dueAt) - toUtcDay(now)) / DAY_MS);
}

// An ET wall time (typed by the operator, or read from the bid's files) must be exactly one real Eastern clock
// reading: hours 00-23, minutes 00-59, a real calendar day, not inside the spring-forward gap (parseETDateTime would roll it forward) and not the
// repeated fall-back hour (two instants; the operator must pick another time).
function toInstant(value) {
  if (value === null) return { ok: true, at: null };
  const [day, clock] = value.split('T');
  const [hour, minute] = clock.split(':').map(Number);
  if (!validCalendarDate(day) || !(hour >= 0 && hour <= 23) || !(minute >= 0 && minute <= 59)) return { ok: false };
  const at = parseETDateTime(value);
  if (Number.isNaN(at.getTime())) return { ok: false };
  const p = etParts(at);
  const pad = (n) => String(n).padStart(2, '0');
  const roundTrip = `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}`;
  if (roundTrip !== value || etWallClockOccurrences(at) !== 1) return { ok: false };
  return { ok: true, at };
}

/**
 * What a read of the bid's files (draft-reader.js) fills: the agency and the due date, only where the bid has none. Like a
 * date read from the first email, it waits for a person to confirm it. Pure; an empty object when there is nothing to fill.
 */
function readPatch(bid, { scope, due }) {
  const patch = {};
  if (!bid.gc_or_agency && scope?.client_name) patch.gc_or_agency = scope.client_name;
  if (!bid.due_at && due) Object.assign(patch, { due_at: toInstant(due.at).at, due_source_line: due.quote });
  return patch;
}

// ---------- work we do not do ----------

// Not our work (owner 2026-10-29): "we are a lawn care, as in herbicide, micronutrients, fertilizer, lawn pest
// control, we dont mow". Waves never bids grounds upkeep. A title that names upkeep and none of our work is not our work;
// a title that names neither is filed as always.
const UPKEEP_WORDS = new RegExp(`\\b(?:${[
  'mow(?:s|ing|ed|ers?)?', 'edg(?:e|es|ing)', 'trim(?:s|ming|med|mers?)?', 'weed[\\s-]*eat(?:ing|er|ers)?', 'blow(?:ing)?',
  'litter(?:\\s+(?:pick[\\s-]*up|removal))?', 'debris\\s+removal', 'pressure[\\s-]*wash(?:ing)?', 'prun(?:e|es|ing)', 'mulch(?:ing)?',
  'sod', 'planting', 'hedges?', 'tree\\s+(?:trim\\w*|removal|work|services?)', 'grounds[\\s-]*maintenance', 'grounds[\\s-]*keeping',
  'groundskeeping', 'landscap(?:e|ing)\\s+(?:maintenance|management)', 'lawn\\s+maintenance', 'lot\\s+(?:maintenance|clearing)',
  'right[\\s-]*of[\\s-]*way\\s+maintenance', 'row\\s+maintenance', 'janitorial', 'irrigation\\s+(?:repair|maintenance)',
].join('|')})\\b`, 'i');
// Two-word names allow a space or a hyphen ("Weed-Control", "Fire-Ant"): a hyphenated name of our work must keep the bid.
const OUR_WORK_WORDS = new RegExp(`\\b(?:${[
  'herbicides?', 'pesticides?', 'insecticides?', 'fungicides?', 'weed[\\s-]+control', 'weed[\\s-]+spraying', 'spray(?:ing)?', 'chemical',
  'fertiliz\\w*', 'micro[\\s-]*nutrients?', 'nutrients?', 'pests?', 'pest[\\s-]+control', 'termites?', 'mosquito(?:es)?', 'rodents?', 'rats?',
  'exterminat\\w*', 'fumigat\\w*', 'insects?', 'fire[\\s-]+ants?', 'chinch', 'grubs?', 'mole[\\s-]+crickets?', 'ipm', 'integrated[\\s-]+pest',
  'vegetation[\\s-]+control', 'aquatic[\\s-]+weed', 'turf[\\s-]+treatment', 'lawn[\\s-]+treatment',
].join('|')})\\b`, 'i');
const NOT_OUR_WORK_NOTE = 'Not our work: mowing, edging or trimming (owner 2026-10-29).';

/**
 * True when the title names grounds-upkeep work and none of our work. Pure; empty or non-string input is false.
 * The caller never applies it to a bid a person marked by hand.
 */
function notOurWork(title) {
  const t = typeof title === 'string' ? title : '';
  return UPKEEP_WORDS.test(t) && !OUR_WORK_WORDS.test(t);
}

module.exports = {
  attachPatch, readPatch, toInstant, reminderDue, dueDateSettled, datesDue, daysLeft, lapsedBid, OPEN_STATUSES, FILL_FIELDS, AUTO_CLOSE_NOTE, LAPSED_AFTER_MS, LAPSED_FLAGGED_AFTER_MS, UNCLEAR_AFTER_MS,
  notOurWork, NOT_OUR_WORK_NOTE,
};
