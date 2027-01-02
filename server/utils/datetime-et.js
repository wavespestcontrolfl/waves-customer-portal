// Eastern Time date helpers.
//
// Railway runs with TZ=UTC. A naive ISO string like "2026-04-17T12:30" passed to
// new Date() is interpreted as server-local (UTC), then formatTime converts it
// back to ET — shifting the displayed time by 4–5 hours. parseETDateTime treats
// naive strings as ET wall-clock and returns the correct absolute Date.

const TZ = 'America/New_York';

function parseETDateTime(input) {
  if (input instanceof Date) return input;
  if (typeof input !== 'string') return new Date(input);
  const naive = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(input);
  if (!naive) return new Date(input);
  const [, y, mo, d, h, mi, s] = naive;
  const wanted = Date.UTC(+y, +mo - 1, +d, +h, +mi, +(s || 0)); // the wall time, read as if it were UTC
  // the ET wall time of an instant, read as if it were UTC — so (instant − etAsUtc) is ET's offset AT that instant
  const etAsUtc = (ms) => {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).formatToParts(new Date(ms));
    const p = (t) => parseInt(parts.find(x => x.type === t).value, 10);
    let etH = p('hour'); if (etH === 24) etH = 0;
    return Date.UTC(p('year'), p('month') - 1, p('day'), etH, p('minute'), p('second'));
  };
  // the offset is resolved at the CANDIDATE instant, not at the naive guess: the guess sits hours earlier, and on the
  // fall-back Sunday it reads the pre-transition offset — 02:30 ET (which exists once, in EST) would resolve as
  // 01:30. One correction pass lands the offset in force at the target; a wall time that does not exist (the
  // spring-forward gap) verifies under neither and keeps the first candidate (03:30 EDT for 02:30), as before
  const first = wanted + (wanted - etAsUtc(wanted));
  if (etAsUtc(first) === wanted) return new Date(first);
  const second = wanted + (first - etAsUtc(first));
  return new Date(etAsUtc(second) === wanted ? second : first);
}

function formatETDay(dt) {
  return dt.toLocaleDateString('en-US', { weekday: 'long', timeZone: TZ });
}

function formatETDate(dt) {
  return dt.toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: TZ });
}

// A YYYY-MM-DD calendar day as screens print it: "Jul 1, 2026".
function formatETDateWithYear(ymd) {
  return parseETDateTime(`${ymd}T12:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: TZ });
}

// "Mon, Nov 2": a day an office alert names, short enough for a 110-character line.
function formatETDayDate(dt) {
  return dt.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric', timeZone: TZ });
}

function formatETTime(dt) {
  return dt.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', hour12: true, timeZone: TZ });
}

// Returns the ET wall-clock parts for a given absolute Date.
// Server runs UTC, so getHours/getDay/etc read UTC — use this instead.
// The formatter is built once: building it took 30 times as long as using it, and the 13-week cash forecast asks
// thousands of times in a row.
const ET_PARTS_FORMAT = new Intl.DateTimeFormat('en-US', {
  timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  weekday: 'short',
});
function etParts(date = new Date()) {
  const parts = ET_PARTS_FORMAT.formatToParts(date);
  const get = (t) => parts.find(x => x.type === t)?.value;
  let hour = parseInt(get('hour'), 10);
  if (hour === 24) hour = 0; // Intl quirk: midnight reports as 24
  const dowMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: parseInt(get('year'), 10),
    month: parseInt(get('month'), 10),
    day: parseInt(get('day'), 10),
    hour,
    minute: parseInt(get('minute'), 10),
    second: parseInt(get('second'), 10),
    dayOfWeek: dowMap[get('weekday')],
  };
}

// ET calendar date as 'YYYY-MM-DD' — safe replacement for .toISOString().split('T')[0].
function etDateString(date = new Date()) {
  const { year, month, day } = etParts(date);
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// ISO-8601 instant with the Eastern offset in force at that instant
// ("2026-10-06T16:00:00-04:00"), the NWS startTime format. Built from etParts,
// so midnight and DST follow the one ET implementation.
function etOffsetIso(date) {
  const at = date instanceof Date ? date : new Date(date);
  const ms = at.getTime();
  if (!Number.isFinite(ms)) return null;
  const p = etParts(at);
  const pad = (n) => String(n).padStart(2, '0');
  const local = `${p.year}-${pad(p.month)}-${pad(p.day)}T${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
  const wholeSecondMs = Math.floor(ms / 1000) * 1000;
  const offsetMin = Math.round((Date.parse(`${local}Z`) - wholeSecondMs) / 60000);
  const abs = Math.abs(offsetMin);
  return `${local}${offsetMin < 0 ? '-' : '+'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

// How many times the ET wall clock of `date` (year..minute) occurs on its
// calendar day: 1 normally, 2 inside the fall-back fold (1:00-1:59 AM on the
// November transition, once in EDT and once in EST). parseETDateTime keeps
// the FIRST occurrence for a repeated wall time, so a caller storing an
// operator-entered clock must reject a 2 rather than guess which one was
// meant. A nonexistent (spring-forward) wall time never reaches here as its
// own clock — parseETDateTime already rolled it forward — so callers check
// existence with a round trip through etParts first.
function etWallClockOccurrences(date) {
  const at = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(at.getTime())) return 0;
  const wall = (d) => { const p = etParts(d); return [p.year, p.month, p.day, p.hour, p.minute].join(':'); };
  const expected = wall(at);
  return [-3600000, 0, 3600000].filter((offset) => wall(new Date(at.getTime() + offset)) === expected).length;
}

// Returns a Date N ET-calendar-days away from `date`. Handles month/year rollover
// via Date.UTC overflow. Anchors at noon UTC to stay clear of DST seams.
function addETDays(date, days) {
  const et = etParts(date);
  return new Date(Date.UTC(et.year, et.month - 1, et.day + days, 12, 0, 0));
}

// Advances `from` by `businessDays` ET weekdays (Mon-Fri), skipping Saturday
// and Sunday entirely — the shared "N business days out" primitive for
// every caller needing a business-day horizon or deadline (routes/booking.js's
// re-service latency guard, routes/stripe-webhook.js's ACH "expected to
// clear" date). One implementation so a weekday/ET-shift bug gets fixed
// once. Counts from the NEXT calendar day, never `from` itself. Returns a
// Date; a caller that needs a calendar-date string wraps it in
// etDateString.
function addETBusinessDays(from, businessDays) {
  let cursor = from;
  let added = 0;
  while (added < businessDays) {
    cursor = addETDays(cursor, 1);
    const dow = etParts(cursor).dayOfWeek; // 0=Sun..6=Sat
    if (dow !== 0 && dow !== 6) added += 1;
  }
  return cursor;
}

const QUOTED_WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const QUOTED_MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];
// The explicit day forms both quoted resolvers read: today / tomorrow, a
// weekday (its next occurrence, today included), an ISO date, M/D(/YYYY)
// and "Month D(, YYYY)". { year, month, day } (unvalidated) or null.
function quotedDayParts(dayText, reference) {
  const base = etParts(reference);
  const formats = [
    [/^(today|tomorrow)$/i, (m) => etParts(addETDays(reference, m[1].toLowerCase() === 'tomorrow' ? 1 : 0))],
    [/^(sunday|monday|tuesday|wednesday|thursday|friday|saturday)$/i,
      (m) => etParts(addETDays(reference, (QUOTED_WEEKDAYS.indexOf(m[1].toLowerCase()) - base.dayOfWeek + 7) % 7))],
    [/^(\d{4})-(\d{2})-(\d{2})$/, (m) => ({ year: Number(m[1]), month: Number(m[2]), day: Number(m[3]) })],
    [/^(\d{1,2})\/(\d{1,2})(?:\/(\d{4}))?$/,
      (m) => ({ year: Number(m[3] || base.year), month: Number(m[1]), day: Number(m[2]), yearless: !m[3] })],
    [/^([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?$/i,
      (m) => ({ year: Number(m[3] || base.year), day: Number(m[2]), yearless: !m[3],
        month: QUOTED_MONTHS.findIndex((name) => [name, name.slice(0, 3)].includes(m[1].toLowerCase())) + 1 })],
  ];
  return formats.map(([pattern, resolve]) => {
    const found = pattern.exec(dayText);
    return found ? resolve(found) : null;
  }).find(Boolean) || null;
}

// Resolve a quoted day with no clock to its ET calendar date 'YYYY-MM-DD':
// the explicit forms above, same-day wording ("tonight", "this afternoon",
// "end of day"), a weekday or "tomorrow" with a part of the day ("tomorrow
// morning"), and the two spans the SMS staff-promise plan rules on (owner
// ruling 2026-09-28): "this weekend" is its Sunday and "next week" is next
// week's Friday. Common weekday abbreviations read as the day ("Wed",
// "Thurs"). A leading "by / on / until / to / for" is read through;
// "before" is exclusive, so "before Wednesday" is Tuesday (Codex #5248 r2).
// A yearless date is its next occurrence. Anything else ("next Wednesday",
// "in two weeks", a clock), a past dated day or a date that does not exist is
// null.
const WEEKDAY_ABBREVIATIONS = { mon: 'monday', tue: 'tuesday', tues: 'tuesday', wed: 'wednesday', weds: 'wednesday',
  thu: 'thursday', thur: 'thursday', thurs: 'thursday', fri: 'friday', sat: 'saturday', sun: 'sunday' };
// Spell out weekday abbreviations in a short quoted timing phrase ("Wed at
// 3pm" → "wednesday at 3pm"), for callers that hand quoted SMS timing to the
// resolvers here. parseQuotedETDeadline itself stays full-name only for its
// other callers.
function expandWeekdayAbbreviations(text) {
  return String(text == null ? '' : text)
    .replace(/\b(mon|tues?|weds?|thu(?:rs?)?|fri|sat|sun)\.?(?=\s|$|,)/gi, (_, abbr) => WEEKDAY_ABBREVIATIONS[abbr.toLowerCase()]);
}
// The first day of a span phrase: Saturday for the weekend (today once it
// has begun), Monday for next week. Null for any other phrase.
function spanStartETDay(phrase, reference) {
  const dow = etParts(reference).dayOfWeek;
  const offset = (days) => etDateString(addETDays(reference, days));
  if (/^(?:this |the |over the )?weekend$/.test(phrase)) return offset(dow === 0 ? -1 : (6 - dow) % 7);
  if (phrase === 'next week') return offset((8 - dow) % 7 || 7);
  return null;
}
function parseQuotedETDay(text, reference) {
  if (!text || !(reference instanceof Date) || Number.isNaN(reference.getTime())) return null;
  const quoted = String(text).trim().toLowerCase().replace(/[.!]+$/, '');
  const before = /^before\s+/.test(quoted);
  if (before) {
    // A span's boundary is its first day, not the day it is due by: "before
    // this weekend" is Friday, "before next week" is Sunday (Codex #5248 r4).
    const rest = quoted.replace(/^before\s+/, '').replace(/^(?:by|on|until|till|to|for)\s+/, '');
    const boundary = spanStartETDay(rest, reference) || parseQuotedETDay(rest, reference);
    const dayBefore = boundary && etDateString(addETDays(parseETDateTime(`${boundary}T12:00`), -1));
    return dayBefore && dayBefore >= etDateString(reference) ? dayBefore : null;
  }
  const phrase = expandWeekdayAbbreviations(quoted.replace(/^(?:by|on|until|till|to|for)\s+/, ''));
  const offset = (days) => etDateString(addETDays(reference, days));
  const dow = etParts(reference).dayOfWeek;
  if (/^(?:tonight|this (?:morning|afternoon|evening)|later today|end of (?:the )?day|eod)$/.test(phrase)) return offset(0);
  if (/^(?:this |the |over the )?weekend$/.test(phrase)) return offset((7 - dow) % 7);
  if (phrase === 'next week') return offset(((8 - dow) % 7 || 7) + 4);
  const core = phrase.replace(/^this\s+(?=(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b)/, '')
    .replace(/^tmrw\b/, 'tomorrow')
    .replace(/^((?:today|tomorrow|sunday|monday|tuesday|wednesday|thursday|friday|saturday))\s+(?:morning|afternoon|evening|night)$/, '$1');
  const parts = quotedDayParts(core, reference);
  if (!parts) return null;
  const pad = (n) => String(n).padStart(2, '0');
  const today = etDateString(reference);
  const dated = (year) => validCalendarDate(`${year}-${pad(parts.month)}-${pad(parts.day)}`);
  const day = dated(parts.year);
  // A yearless date already past this year is its next occurrence ("Jan 2"
  // said on Dec 28 is next January), never a past day (Codex #5248 r3).
  const upcoming = day && day < today && parts.yearless ? dated(parts.year + 1) : day;
  return upcoming && upcoming >= today ? upcoming : null;
}

// Resolve only explicit, unambiguous quoted day + clock expressions. This
// does not assign business defaults to "tomorrow morning" or bare times.
// Unknown wording, past yearless dates and DST gaps/folds require review.
function parseQuotedETDeadline(text, reference) {
  if (!text || !(reference instanceof Date) || Number.isNaN(reference.getTime())) return null;
  const explicitClock = text.trim().replace(/\b(noon|midnight)\b/gi,
    (clock) => ({ noon: '12:00pm', midnight: '12:00am' }[clock.toLowerCase()]));
  const match = /^(?:(?:by|on|before)\s+)?(.+?)\s+(?:(?:at|by)\s+)?(\d{1,2})(?::(\d{2}))?\s*(a\.?m\.?|p\.?m\.?)?(?:\s+(?:ET|Eastern(?: time)?))?[.!]?$/i.exec(explicitClock);
  if (!match) return null;
  const [, dayText, hourText, minuteText, meridiem] = match;
  const rawHour = Number(hourText);
  const minute = Number(minuteText || 0);
  if (minute > 59 || (meridiem ? rawHour < 1 || rawHour > 12 : rawHour > 23 || !minuteText || hourText.length !== 2)) return null;
  const hour = meridiem ? rawHour % 12 + (meridiem.toLowerCase().startsWith('p') ? 12 : 0) : rawHour;
  const date = quotedDayParts(dayText, reference);
  if (!date) return null;
  const pad = (n) => String(n).padStart(2, '0');
  const due = parseETDateTime(`${date.year}-${pad(date.month)}-${pad(date.day)}T${pad(hour)}:${pad(minute)}`);
  if (Number.isNaN(due.getTime()) || due < reference) return null;
  const expected = [date.year, date.month, date.day, hour, minute].join(':');
  const wallClocks = [-3600000, 0, 3600000].map((offset) => {
    const p = etParts(new Date(due.getTime() + offset));
    return [p.year, p.month, p.day, p.hour, p.minute].join(':');
  });
  // Reject rolled calendar values and nonexistent or repeated ET clocks.
  if (wallClocks[1] !== expected || wallClocks.filter((wall) => wall === expected).length !== 1) return null;
  return due;
}

// Returns the instant N ET-calendar-days away from `date` at the SAME ET wall-clock
// time (hour:minute:second.ms) — across a DST seam the elapsed time is 23 or 25 hours,
// never a fixed 24×N. Use for "N days after this event" deadlines; addETDays anchors
// at noon for calendar-day arithmetic.
function addETDaysAtWallClock(date, days) {
  const at = date instanceof Date ? date : new Date(date);
  const t = etParts(at);
  const pad = (n) => String(n).padStart(2, '0');
  const then = parseETDateTime(`${etDateString(addETDays(at, days))}T${pad(t.hour)}:${pad(t.minute)}:${pad(t.second || 0)}`);
  return new Date(then.getTime() + at.getUTCMilliseconds());
}

// Returns a Date N ET-calendar-months away from `date`, preserving the
// same ordinal weekday by default. Example: first Monday + 3 months lands
// on the first Monday of the target month. If the target month does not
// have that ordinal weekday, it falls back to the last matching weekday.
function addETMonthsByWeekday(date, months, opts = {}) {
  const et = etParts(date);
  const nth = (opts.nth != null && opts.nth !== '' && !isNaN(parseInt(opts.nth)))
    ? parseInt(opts.nth)
    : Math.ceil(et.day / 7);
  const weekday = (opts.weekday != null && opts.weekday !== '' && !isNaN(parseInt(opts.weekday)))
    ? parseInt(opts.weekday)
    : et.dayOfWeek;
  return etNthWeekdayOfMonth(et.year, et.month + months, nth, weekday);
}

// Month is 1-based and may overflow. nth values beyond what a target
// month contains fall back to the last matching weekday.
function etNthWeekdayOfMonth(year, month, nth, weekday) {
  const first = new Date(Date.UTC(year, month - 1, 1, 12, 0, 0));
  const targetYear = first.getUTCFullYear();
  const targetMonth = first.getUTCMonth();
  const firstW = etParts(first).dayOfWeek;
  const offset = (weekday - firstW + 7) % 7;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  let day = 1 + offset + (Math.max(1, nth) - 1) * 7;
  if (day > lastDay) day -= 7;
  return new Date(Date.UTC(targetYear, targetMonth, day, 12, 0, 0));
}

// Midnight ET on the first day of `date`'s ET month — use for month-to-date WHERE bounds.
function startOfETMonth(date = new Date()) {
  const { year, month } = etParts(date);
  return parseETDateTime(`${year}-${String(month).padStart(2, '0')}-01T00:00`);
}

// ET-calendar period helpers — every helper below returns a YYYY-MM-DD string
// (the same shape as toISOString().split('T')[0]). These replace the
// `new Date(d.getFullYear(), d.getMonth(), 1).toISOString().split('T')[0]`
// idiom, which reads UTC from the Date and is off-by-one after 8 PM ET.
//
// Month offset: 0 = this month, -1 = last month, +1 = next month.
function etMonthStart(date = new Date(), offset = 0) {
  const { year, month } = etParts(date);
  // month is 1-12; JS Date.UTC handles overflow cleanly.
  const d = new Date(Date.UTC(year, month - 1 + offset, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-01`;
}

// Last day of the ET calendar month (offset = 0 this month, -1 last, etc.).
function etMonthEnd(date = new Date(), offset = 0) {
  const { year, month } = etParts(date);
  // Day 0 of next month = last day of target month.
  const d = new Date(Date.UTC(year, month + offset, 0));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

// First day of the ET calendar quarter containing `date`.
function etQuarterStart(date = new Date()) {
  const { year, month } = etParts(date);
  const qMonth = Math.floor((month - 1) / 3) * 3 + 1; // 1, 4, 7, 10
  return `${year}-${String(qMonth).padStart(2, '0')}-01`;
}

// First day of the ET calendar year containing `date`.
function etYearStart(date = new Date()) {
  return `${etParts(date).year}-01-01`;
}

// Monday (ISO week start) of the ET week containing `date`, as YYYY-MM-DD.
function etWeekStart(date = new Date()) {
  const { dayOfWeek } = etParts(date);
  // Sun=0, Mon=1, ... Sat=6. Monday is the anchor; Sunday wraps back 6.
  const offsetToMonday = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
  return etDateString(addETDays(date, offsetToMonday));
}

// Strict calendar-date validator for scheduled_date (a plain DATE column
// holding ET calendar dates). A plain regex + `new Date(...)` is not enough:
// JS silently normalizes impossible dates (2099-02-31 → 2099-03-03), and a
// shape-only regex lets 2099-99-99 reach the DATE update as a raw PG cast
// error. We parse Y/M/D, construct a UTC date, and reject the value unless
// every component reproduces exactly — then reject past-ET dates too. Returns
// the normalized YYYY-MM-DD string, or null for garbage / impossible / past
// input so callers surface a clear tool error instead of a Postgres failure
// or a visit no "upcoming" query ever finds.
// Strict calendar-date check shared by validScheduleDate and tax-period:
// accepts 'YYYY-MM-DD' exactly, round-trips Y/M/D through Date.UTC so
// impossible dates (2026-02-31, 2023-02-29) are rejected. With
// `allowTimeSuffix` (validScheduleDate's historical behavior) an ISO 'T…'
// tail is dropped before the check; by default ANY tail rejects, so a caller
// persisting the result to a DATE column never hands Postgres '…T99:99'.
// Returns the normalized 'YYYY-MM-DD' string or null.
function validCalendarDate(value, { allowTimeSuffix = false } = {}) {
  const raw = String(value == null ? '' : value);
  const dateStr = allowTimeSuffix ? raw.split('T')[0] : raw;
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    return null;
  }
  return dateStr;
}

function validScheduleDate(value) {
  const dateStr = validCalendarDate(value, { allowTimeSuffix: true });
  if (!dateStr) return null;
  if (dateStr < etDateString()) return null;
  return dateStr;
}

// Same-day elapsed-window guard, extracted from SmartRebooker.reschedule so
// every mover (bulk admin reschedule, IB create/reschedule/move) rejects a
// move into an already-past window with the identical ET cutoff logic.
// Returns true when `dateStr` (YYYY-MM-DD, or an ISO string we split on 'T')
// is TODAY in ET AND `cutoff` — the effective window time, HH:MM[:SS], the
// caller resolves as window_end || window_start (new value preferred, else the
// stored one) — is at or before the current ET wall-clock minute. A missing
// cutoff or a non-today date returns false (still movable), matching the
// rebooker's `if (cutoff)` guard: a same-day target with a still-future window
// (or no window at all) is not elapsed.
function sameDayWindowElapsed(dateStr, cutoff) {
  const day = String(dateStr == null ? '' : dateStr).split('T')[0];
  if (day !== etDateString()) return false;
  if (!cutoff) return false;
  const [ch, cm] = String(cutoff).split(':').map(Number);
  if (Number.isNaN(ch)) return false;
  const nowEt = etParts(new Date());
  return ch * 60 + (cm || 0) <= nowEt.hour * 60 + nowEt.minute;
}

// Window-derivation helpers shared by every mover that builds a complete
// window from a new start (bulk admin reschedule, IB create/reschedule) —
// extracted here alongside sameDayWindowElapsed so the movers stay in
// lockstep on how ends are derived, not just on how elapsed-ness is judged.

// Minutes spanned by an HH:MM[:SS] window, defaulting to the flat-60
// admin-schedule convention when either bound is missing or the stored span
// is non-positive — so preserving a window's length across a move never
// collapses it to zero.
// Minutes a visit occupies: the stored span when valid, else the row's
// estimated_duration_minutes (`fallbackMinutes`), else the flat-60
// convention — the same precedence the occupancy predicate and the dispatch
// reschedule derivation use, so a start-only edit on an end-less 120-minute
// row derives a 2-hour end, not a 1-hour one.
function windowDurationMinutes(start, end, fallbackMinutes) {
  const fb = parseInt(fallbackMinutes, 10);
  const fallback = Number.isInteger(fb) && fb > 0 ? fb : 60;
  if (!start || !end) return fallback;
  const [sh, sm] = String(start).split(':').map(Number);
  const [eh, em] = String(end).split(':').map(Number);
  const diff = (eh * 60 + em) - (sh * 60 + sm);
  return diff > 0 ? diff : fallback;
}

// 'HH:MM' end for a window starting at `start` (HH:MM[:SS]) and lasting
// `durationMin` minutes — or null when the end would land at or past
// midnight. A modulo-24h wrap (23:30 + 60 → 00:30) yields a same-day block
// that sorts at or before its own start: a non-positive span the overlap
// predicates can't see and the elapsed guard misreads. Callers must treat
// null as a validation failure ("pick an earlier start"), never as a
// windowless visit.
function deriveWindowEnd(start, durationMin) {
  const [h, m] = String(start == null ? '' : start).split(':').map(Number);
  if (!Number.isFinite(h)) return null;
  const total = h * 60 + (m || 0) + durationMin;
  if (!Number.isFinite(total) || total >= 24 * 60) return null;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

// A DATE-ONLY value read literally as its ET calendar day. pg date columns
// deserialize as 'YYYY-MM-DD' strings or UTC-midnight Dates; running those
// through etDateString would shift them to the PREVIOUS Eastern day (UTC
// midnight = 7-8 PM ET the night before). Only real timestamps convert
// through the ET wall clock. Canonical home of the helper the review
// drafter pioneered (codex #3105 r2; promoted here on #3235 r12).
function etCalendarDayOf(value) {
  if (typeof value === 'string') {
    const m = value.match(/^(\d{4}-\d{2}-\d{2})(?:$|T00:00:00(?:\.0+)?(?:Z)?$)/);
    if (m) return m[1];
  }
  if (value instanceof Date
    && value.getUTCHours() === 0 && value.getUTCMinutes() === 0
    && value.getUTCSeconds() === 0 && value.getUTCMilliseconds() === 0) {
    return value.toISOString().slice(0, 10);
  }
  return etDateString(value instanceof Date ? value : new Date(value));
}


/**
 * The most recent COMPLETED Sunday→Saturday-style week ending (the Sunday on
 * or before `now`, exclusive of a Sunday `now` itself), as an ET calendar
 * date. Keys the Monday irrigation sweep and its per-week plan snapshot.
 */
function lastCompletedWeekEndingET(now = new Date()) {
  const { dayOfWeek } = etParts(now); // Sun=0 … Sat=6
  const back = dayOfWeek === 0 ? 7 : dayOfWeek;
  return etDateString(addETDays(now, -back));
}

/**
 * Normalize a Postgres DATE value read back through pg (a JS Date at UTC
 * midnight) — or a string already in YYYY-MM-DD / ISO form — to YYYY-MM-DD.
 * Null/undefined pass through. The ONE normalizer for technician_absences
 * .absence_date (tech-out sweep keys and technician-eligibility slot keys
 * are the two halves of one invariant and must never disagree — Codex r6
 * P1 on #4678).
 */
// Whole ET calendar days from `now`'s Eastern date to a DATE-ONLY value (a pg
// date column: 'YYYY-MM-DD' or a UTC-midnight Date): 0 on that day, negative
// after it. Never a fraction: subtracting the current instant from UTC
// midnight flips the day early, from 8 PM ET the evening before.
function etCalendarDaysUntil(value, now = new Date()) {
  return Math.round((Date.parse(etCalendarDayOf(value)) - Date.parse(etDateString(now))) / 86400000);
}

// Start (00:00:00) and end (23:59:59) of an Eastern calendar day, DST-safe.
// Accepts a 'YYYY-MM-DD' date string (read literally as that ET day) or a Date
// / timestamp string (resolved to its America/New_York calendar day).
function resolveETDayString(input = new Date()) {
  if (typeof input === 'string') {
    const literal = validCalendarDate(input);
    if (literal) return literal;
  }
  const at = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(at.getTime())) return null;
  return etDateString(at);
}

function startOfETDay(input = new Date()) {
  const day = resolveETDayString(input);
  return day ? parseETDateTime(`${day}T00:00:00`) : new Date(NaN);
}

function endOfETDay(input = new Date()) {
  const day = resolveETDayString(input);
  return day ? parseETDateTime(`${day}T23:59:59`) : new Date(NaN);
}

// End of the Eastern calendar day (23:59:59 America/New_York) N ET calendar
// days after `base`. Uses ET calendar arithmetic (never a fixed -4/-5 offset
// or raw +N*86400s) so DST transitions and late-night UTC dates always land at
// 23:59:59 America/New_York of the date the customer page prints.
function endOfETDayAfterDays(base = new Date(), days = 0) {
  const day = resolveETDayString(base);
  if (!day) return new Date(NaN);
  const offset = Number.isFinite(Number(days)) ? Number(days) : 0;
  const targetDay = etDateString(addETDays(parseETDateTime(`${day}T12:00:00`), offset));
  return parseETDateTime(`${targetDay}T23:59:59`);
}

function dateOnlyString(value) {
  if (!value) return value;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).slice(0, 10);
}

module.exports = {
  dateOnlyString,
  lastCompletedWeekEndingET,
  TZ, parseETDateTime, parseQuotedETDeadline, parseQuotedETDay, expandWeekdayAbbreviations, etWallClockOccurrences, formatETDay, formatETDate, formatETDateWithYear, formatETDayDate, formatETTime, etCalendarDayOf, etCalendarDaysUntil,
  etParts, etDateString, etOffsetIso, addETDays, addETBusinessDays, addETDaysAtWallClock, addETMonthsByWeekday, etNthWeekdayOfMonth, startOfETMonth,
  startOfETDay, endOfETDay, endOfETDayAfterDays,
  etMonthStart, etMonthEnd, etQuarterStart, etYearStart, etWeekStart, validCalendarDate, validScheduleDate,
  sameDayWindowElapsed, windowDurationMinutes, deriveWindowEnd,
};
