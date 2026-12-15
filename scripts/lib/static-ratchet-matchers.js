'use strict';
/**
 * Shared pure source-scan matchers for static ratchets enforced in both Jest
 * CI suites and the plain-Node pre-push check (scripts/check-static-ratchets.js).
 */
const ADMIN_ALERT_SKIP_DIRS = new Set(['node_modules', 'tests', '__tests__', 'migrations', 'coverage', 'dist']);
const ADMIN_ALERT_EXCLUDED = new Set(['services/notification-service.js', 'services/admin-alert-compose.js']);
const ADMIN_ALERT_RAW_CALL = /\bnotifyAdmin\s*\(/g;

const countRawNotifyCalls = (source) => source.split('\n')
  .filter((line) => !/^\s*(?:\/\/|\/?\*)/.test(line))
  .reduce((n, line) => n + (line.match(ADMIN_ALERT_RAW_CALL) || []).length, 0);

const DATE_SKIP_DIRS = new Set([
  'node_modules', 'tests', '__tests__', '__mocks__', 'fixtures', 'contract-tests',
  'migrations', 'seeds', 'coverage', 'dist',
]);
const DATE_HOMES = [
  'utils/datetime-et.js',
  'utils/staff-time-work-date.js',
  'utils/date-only.js',
];
// Runtime-verified in server/tests/date-arithmetic-home-ratchet.test.js so
// plain-Node pre-push scans stay zero-execution and in lockstep with Jest.
const DATE_SINK_NAMES = [
  'addDateOnlyDays', 'addETBusinessDays', 'addETDays', 'addETDaysAtWallClock', 'addETMonthsByWeekday',
  'addMonthsSameDay', 'addStaffWorkDays', 'dateOnlyAtNoonUtc', 'dateOnlyString', 'dateOnlyWeekday',
  'diffDateOnlyDays', 'etCalendarDayOf', 'etCalendarDaysUntil', 'etDateString', 'etNthWeekdayOfMonth',
  'expandWeekdayAbbreviations', 'formatDateOnly', 'formatDisplayDate', 'formatETDate', 'formatETDay',
  'formatETDayDate', 'parseETDateTime', 'parseQuotedETDay', 'sameDayWindowElapsed',
  'staffWeekStartForWorkDate', 'staffWorkDate', 'staffWorkDateSql', 'validCalendarDate',
  'validDateOnly', 'validScheduleDate', 'validateWorkDate',
];
const DATE_NON_FN_EXPORTS = new Set(['STAFF_DAILY_WORK_SQL', 'STAFF_TIME_ZONE', 'STAFF_WORK_DATE_SQL', 'TZ']);
const REQUIRED_DATE_EXPORTS = {
  'server/utils/datetime-et.js': ['addETDays', 'etDateString', 'formatETDate', 'etCalendarDaysUntil', 'validCalendarDate'],
  'server/utils/date-only.js': ['dateOnlyString', 'validDateOnly'],
  'server/utils/staff-time-work-date.js': ['addStaffWorkDays', 'staffWorkDate'],
};
const DATE_USE = [
  'Use addETDays / etDateString / etCalendarDaysUntil / validCalendarDate (server/utils/datetime-et.js),',
  'addStaffWorkDays (server/utils/staff-time-work-date.js)',
  'or dateOnlyString / validDateOnly (server/utils/date-only.js).',
].join(' ');
const ONE_DAY_MS = '(?:86400000|86_400_000|864e5|8\\.64e7|24 *\\* *60 *\\* *60 *\\* *1000|60 *\\* *60 *\\* *24 *\\* *1000|1000 *\\* *60 *\\* *60 *\\* *24|60 *\\* *24 *\\* *60 *\\* *1000|24 *\\* *3600 *\\* *1000|3600 *\\* *24 *\\* *1000|1000 *\\* *3600 *\\* *24|86400 *\\* *1000|1000 *\\* *86400)';
const ANY_DAY_MS = new RegExp(`(?<![\\w.])${ONE_DAY_MS}(?![\\w.])`, 'g');
const DAY_MS_NAME = /\b(?:(?:[A-Z][A-Z0-9_]*_)?DAY_?(?:MS|MILLIS|MILLISECONDS)|(?:MS|MILLIS)_(?:PER|IN)_DAY|ONE_DAY\w*|dayMs|DAY_IN_MS)\b\b/g;
const DAY_STEP_NAME = '(?:add|plus)(?:[A-Z]\\w*)?Days(?:[A-Z]\\w*)?';
const ADD_DAYS_DEFINITION = new RegExp([
  `\\bfunction\\s+(${DAY_STEP_NAME})\\b`,
  `\\b(?:const|let|var)\\s+(${DAY_STEP_NAME})\\b(?!\\s*=\\s*require)`,
  `\\.(${DAY_STEP_NAME})\\s*=\\s*(?:async\\s+)?(?:function\\b|\\(|\\w+\\s*=>)`,
  `^\\s*(${DAY_STEP_NAME})\\s*:\\s*(?:async\\s+)?(?:function\\b|\\(|\\w+\\s*=>)`,
  `^\\s*(?:async\\s+)?(${DAY_STEP_NAME})\\s*\\([^)]*\\)\\s*\\{`,
].join('|'), 'g');
const DATE_ONLY_LITERAL = /\/\^\(?(?:\\d|\[0-9\])\{4\}\)?-\(?(?:\\d|\[0-9\])\{2\}\)?-\(?(?:\\d|\[0-9\])\{2\}\)?\$?\/[a-z]*/g;
const DATE_ONLY_STRING = /RegExp\(\s*['"`]\^\(?(?:\\\\d|\[0-9\])\{4\}\)?-\(?(?:\\\\d|\[0-9\])\{2\}\)?-\(?(?:\\\\d|\[0-9\])\{2\}\)?\$?['"`]/g;
const DATE_ONLY_REGEX = new RegExp(`${DATE_ONLY_LITERAL.source}|${DATE_ONLY_STRING.source}`, 'g');

function stripDateComments(source) {
  const out = [];
  let inBlock = false;
  for (const raw of source.split('\n')) {
    let line = raw;
    if (inBlock) {
      const end = line.indexOf('*/');
      if (end < 0) continue;
      line = line.slice(end + 2);
      inBlock = false;
    }
    line = line.replace(/\/\*.*?\*\//g, ' ');
    if (/^\s*\/\*/.test(line)) { inBlock = true; continue; }
    if (/^\s*\/\//.test(line)) continue;
    out.push(line.replace(/\s\/\/\s.*$/, ''));
  }
  return out;
}

function buildDateRules(sinkNames) {
  const escaped = [...new Set(sinkNames)].map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const sinkPart = escaped.length ? `\\b(?:${escaped.join('|')})\\(|` : '';
  const calendarDaySink = new RegExp(
    `${sinkPart}\\.toISOString\\(\\)\\s*\\.(?:slice|substring|split)\\(|\\.slice\\(\\s*0\\s*,\\s*10\\s*\\)`,
  );
  return [
    {
      id: 'add-days-function',
      countLine: (_rel, line) => [...line.matchAll(ADD_DAYS_DEFINITION)].length,
      use: `Do not write your own addDays, even one named addETDays. ${DATE_USE}`,
    },
    {
      id: 'calendar-day-mutation',
      signature: /\bset(?:UTC)?Date\((?:(?!\bset(?:UTC)?Date\()[^;])*?\bget(?:UTC)?Date\(\)\s*[+-]/g,
      use: `Do not step a Date a day at a time with setDate(getDate() + n). ${DATE_USE}`,
    },
    {
      id: 'day-ms-math',
      countLine: (_rel, line) => (calendarDaySink.test(line)
        ? (line.match(ANY_DAY_MS) || []).length + (line.match(DAY_MS_NAME) || []).length
        : 0),
      use: `Do not add or subtract n * 86400000 (24 * 60 * 60 * 1000) to move a calendar day; a day is 23 or 25 hours across a DST seam. ${DATE_USE}`,
    },
    {
      id: 'date-only-regex',
      signature: DATE_ONLY_REGEX,
      use: 'Do not write your own YYYY-MM-DD regex. To validate strictly, use validDateOnly (server/utils/date-only.js) or validCalendarDate (server/utils/datetime-et.js). To extract the YYYY-MM-DD prefix of a value, use dateOnlyString (server/utils/date-only.js).',
    },
  ];
}

const countDateRuleLines = (rule, rel, lines) => {
  const countLine = rule.countLine || ((_r, line) => (line.match(rule.signature) || []).length);
  return lines.reduce((sum, line) => sum + countLine(rel, line), 0);
};

module.exports = {
  ADMIN_ALERT_SKIP_DIRS,
  ADMIN_ALERT_EXCLUDED,
  countRawNotifyCalls,
  DATE_SKIP_DIRS,
  DATE_HOMES,
  DATE_SINK_NAMES,
  DATE_NON_FN_EXPORTS,
  REQUIRED_DATE_EXPORTS,
  stripDateComments,
  buildDateRules,
  countDateRuleLines,
};
