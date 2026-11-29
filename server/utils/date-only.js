const { TZ } = require('./datetime-et');

function dateOnlyString(value) {
  if (!value) return null;

  if (typeof value === 'string') {
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(value);
    return match ? match[1] : null;
  }

  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return [
      value.getUTCFullYear(),
      String(value.getUTCMonth() + 1).padStart(2, '0'),
      String(value.getUTCDate()).padStart(2, '0'),
    ].join('-');
  }

  return null;
}

// Calendar-exact "+ N months" on a date-only value, clamped to the target
// month's last day (Jan 31 + 1 → Feb 28/29). Returns the YYYY-MM-DD string or
// null for an unparseable input. Shared by the prepay renewal schedule and the
// termite annual agreement's coverage end date so the clamping rule can't
// drift between them.
function addMonthsSameDay(value, months) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateOnlyString(value) || '');
  if (!match) return null;
  const year = Number(match[1]);
  const day = Number(match[3]);
  const monthIndex = Number(match[2]) - 1 + Number(months || 0);
  const targetYear = year + Math.floor(monthIndex / 12);
  const targetMonth = (((monthIndex % 12) + 12) % 12) + 1;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0, 12, 0, 0)).getUTCDate();
  const targetDay = Math.min(day, lastDay);
  return `${targetYear}-${String(targetMonth).padStart(2, '0')}-${String(targetDay).padStart(2, '0')}`;
}

// Calendar-exact "+ N days" on a pure YYYY-MM-DD date-only value using UTC
// calendar rollover (identical to ET calendar dates because pure dates have
// no wall-clock hour or DST offset). Returns YYYY-MM-DD or null for invalid input.
function addDateOnlyDays(value, days) {
  const ymd = dateOnlyString(value);
  if (!validDateOnly(ymd)) return null;
  const offset = days === undefined ? 0 : Number(days);
  if (!Number.isInteger(offset)) return null;
  const [year, month, day] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(year, month - 1, day + offset));
  if (Number.isNaN(dt.getTime())) return null;
  return `${String(dt.getUTCFullYear()).padStart(4, '0')}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

// Day of week (0 = Sunday .. 6 = Saturday) for a pure YYYY-MM-DD calendar date.
function dateOnlyWeekday(value) {
  const ymd = dateOnlyString(value);
  if (!validDateOnly(ymd)) return null;
  const [year, month, day] = ymd.split('-').map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

// Whole calendar days from `fromValue` to `toValue` (`to - from`) for pure
// YYYY-MM-DD calendar dates.
function diffDateOnlyDays(fromValue, toValue) {
  const fromYmd = dateOnlyString(fromValue);
  const toYmd = dateOnlyString(toValue);
  if (!validDateOnly(fromYmd) || !validDateOnly(toYmd)) return null;
  const [fy, fm, fd] = fromYmd.split('-').map(Number);
  const [ty, tm, td] = toYmd.split('-').map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86400000);
}

function dateOnlyAtNoonUtc(value) {
  const ymd = dateOnlyString(value);
  return ymd ? new Date(`${ymd}T12:00:00Z`) : null;
}

function formatDateOnly(value, options = {}) {
  const { fallback = '', ...intlOptions } = options;
  const dt = dateOnlyAtNoonUtc(value);
  if (!dt) return fallback;
  return dt.toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: TZ,
    ...intlOptions,
  });
}

function formatDisplayDate(value, options = {}) {
  const { fallback = '', ...intlOptions } = options;
  if (!value) return fallback;

  if (
    typeof value === 'string' &&
    /^(\d{4}-\d{2}-\d{2})(?:T00:00(?::00(?:\.000)?)?(?:Z|[+-]00:00)?)?$/.test(value)
  ) {
    return formatDateOnly(value, options);
  }

  if (
    value instanceof Date &&
    !Number.isNaN(value.getTime()) &&
    value.getUTCHours() === 0 &&
    value.getUTCMinutes() === 0 &&
    value.getUTCSeconds() === 0 &&
    value.getUTCMilliseconds() === 0
  ) {
    return formatDateOnly(value, options);
  }

  const dt = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(dt.getTime())) return fallback;
  return dt.toLocaleDateString('en-US', {
    month: 'long',
    day: 'numeric',
    year: 'numeric',
    timeZone: TZ,
    ...intlOptions,
  });
}

// Strict YYYY-MM-DD validator for date-only INPUT (calendar round-trip via
// Date.UTC; rejects shapes an ISO parse would accept but PostgreSQL `date`
// cannot store, e.g. year 0000). Shared by the compliance licensing surface
// and staff registration so the two routes can never disagree on what a
// valid license_expiry is.
function validDateOnly(value) {
  if (typeof value !== 'string') return false;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  if (year < 1) return false;
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return parsed.getUTCFullYear() === year
    && parsed.getUTCMonth() === month - 1
    && parsed.getUTCDate() === day;
}

module.exports = {
  addDateOnlyDays,
  addMonthsSameDay,
  dateOnlyString,
  dateOnlyAtNoonUtc,
  dateOnlyWeekday,
  diffDateOnlyDays,
  formatDateOnly,
  formatDisplayDate,
  validDateOnly,
};
