/**
 * Channel-aware number, range, measurement, percent, date, and noon/midnight
 * formatting for Waves staff dictation (PR C1, $0, no gate).
 * SMS follows Microsoft Writing Style Guide; visit notes keep numeric shorthand.
 * Closed unit/count nouns only: identifiers, money, codes, and labels stay untouched.
 */
const ONES_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const TEENS_WORDS = ['ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS_WORDS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const WORD_TO_NUM = Object.freeze({
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
  thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
});
const ORDINAL_WORDS = Object.freeze({
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9,
  tenth: 10, eleventh: 11, twelfth: 12, thirteenth: 13, fourteenth: 14, fifteenth: 15,
  sixteenth: 16, seventeenth: 17, eighteenth: 18, nineteenth: 19, twentieth: 20,
  'twenty-first': 21, 'twenty first': 21, 'twenty-second': 22, 'twenty second': 22,
  'twenty-third': 23, 'twenty third': 23, 'twenty-fourth': 24, 'twenty fourth': 24,
  'twenty-fifth': 25, 'twenty fifth': 25, 'twenty-sixth': 26, 'twenty sixth': 26,
  'twenty-seventh': 27, 'twenty seventh': 27, 'twenty-eighth': 28, 'twenty eighth': 28,
  'twenty-ninth': 29, 'twenty ninth': 29, thirtieth: 30, 'thirty-first': 31, 'thirty first': 31,
});
const COUNT_TIME_UNITS = 'minutes?|mins?|hours?|hrs?|seconds?|days?|weeks?|months?|years?|visits?|stops?|treatments?|applications?|rooms?|bedrooms?|traps?|stations?|bags?|coats?|technicians?|techs?|roaches?|ants?|egg[ \\t]+cases?';
const MEASUREMENT_UNITS = 'square[ \\t]+feet|sq\\.?[ \\t]*ft\\.?|feet|ft|inches?|gallons?|gals?|ounces?|oz|pounds?|lbs?|acres?|mph';
const ALL_UNIT_NOUNS = `${MEASUREMENT_UNITS}|${COUNT_TIME_UNITS}`;
const MEASUREMENT_UNIT_RE = new RegExp(`^(?:${MEASUREMENT_UNITS})$`, 'i');
const COMPOUND_WORD_PAT = '(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[ \\t-](?:one|two|three|four|five|six|seven|eight|nine)';
const SIMPLE_WORD_PAT = '(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)';
const NUM_WORD_PAT = `(?:${COMPOUND_WORD_PAT}|${SIMPLE_WORD_PAT})`;
const NUM_TOK_PAT = `(?:\\d{1,2}|${NUM_WORD_PAT})`;
const LARGE_PREFIX_RE = /\b(?:hundred|thousand|million|billion)(?:[ \t]+and)?(?:[ \t]+(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[ \t-](?:one|two|three|four|five|six|seven|eight|nine))?|[ \t]+(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen))?(?:[ \t]+point(?:[ \t]+(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)){0,3})?[ \t-]*$/i;
const TENS_LEAD_RE = /\b(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[ \t-]*$/i;
const RANGE_LEAD_RE = new RegExp(`(?:\\b${NUM_TOK_PAT})[ \\t]+(?:to|or)[ \\t]+$`, 'i');
const SHARED_MAG_LEAD_RE = new RegExp(`(?:\\b${NUM_TOK_PAT})[ \\t]+(?:to|or|and)[ \\t]+$`, 'i');
const MONEY_OR_CODE_LEAD_RE = /(?:\$|#|no\.|i-|ph|\b(?:apt\.?|unit|suite|ste\.?|lot|box|building|bldg\.?|route|zone|room|floor|fl\.?|bay|dock|aisle|row|section|sec\.?|phase|station|step|reply|card|code|pin|lockbox|keypad|gate|door)(?:[ \t]*(?::|#|\b(?:is|was|are|now|currently|still|just|set|changed|updated|to|number|num|no\.?)\b))*)[ \t]*$|\b(?:gate|door|garage|lockbox|keypad|access|security|alarm)[ \t]+(?:code|pin)\b[^.!?,;\n\d]{0,28}$|\b(?:lockbox|keypad|pin|code)\b[^.!?,;\n\d]{0,24}$/i;
const NON_SENTENCE_ABBREV_RE = /\b(?:approx|a\.m|p\.m|no|sq|ft|st|ave|dr|rd|blvd|ln|ct|mr|mrs|ms|vs|etc)\.[ \t]*$/i;
const SPOKEN_HOUR_LEAD_RE = /\b(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)[ \t]*$/i;
const MONTH_LEAD_RE = /\b(?:January|February|March|April|May|June|July|August|September|October|November|December|Jan\.?|Feb\.?|Mar\.?|Apr\.?|Jun\.?|Jul\.?|Aug\.?|Sept?\.?|Oct\.?|Nov\.?|Dec\.?)[ \t]*$/i;
const PCT_POINT_LEAD_RE = /\bpoint(?:[ \t]+(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)){0,3}[ \t]*$/i;
const DECIMAL_POINT_BEFORE_RE = /(?:^|[.!?,\n][ \t]*|\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|\d+|a|an|apply|applied|use|used|using|mix|mixed|add|added|put|spray|sprayed|treat|treated|measure|measured|at|of|to|with|about|around|roughly|approximately|just|only|under|over|is|was|are|were|be|per|and|or|plus|minus|down|rate|solution|concentrate)[ \t]+)point(?:[ \t]+(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)){0,3}[ \t]*$/i;
const AT_ONE_POINT_RE = /\bat[ \t]+one[ \t]+point[ \t]*$/i;
const RATE_AT_ONE_POINT_RE = /\b(?:estimat(?:e|ed|ing)|measur(?:e|ed|ing)|spray(?:ed|ing)?|mix(?:ed|ing)?|appl(?:y|ied|ying)|treat(?:ed|ing)?|dilut(?:e|ed|ing)|us(?:e|ed|ing)|quot(?:e|ed|ing)|rat(?:e|ed|ing))[ \t]+at[ \t]+one[ \t]+point[ \t]*$/i;
const STREET_AFTER_RE = /^\.?[ \t]+(?:[A-Za-z.]+[ \t]+){0,2}(?:Road|Rd|Street|St|Avenue|Ave|Drive|Dr|Lane|Ln|Court|Ct|Boulevard|Blvd|Way|Place|Pl|Circle|Cir|Trail|Trl|Parkway|Pkwy|Terrace|Ter|Loop|Highway|Hwy)\.?\b/i;
const FORT_AFTER_RE = /^\.?[ \t]+[A-Z][a-z]+/;
const RANGE_RE = new RegExp(`(?<!\\$)(?<![\\d./-])\\b(${NUM_TOK_PAT})[ \\t]*(?:[ \\t]+(to|or)[ \\t]+|(-))[ \\t]*(${NUM_TOK_PAT})[ \\t]+(${ALL_UNIT_NOUNS})\\b(?![ \\t]+(?:hundred|thousand|million|billion)\\b)`, 'gi');
const UNIT_QTY_RE = new RegExp(`(?<!\\$)(?<![\\d.,/-])\\b(${NUM_TOK_PAT})[ \\t]+(${ALL_UNIT_NOUNS})\\b`, 'gi');
const LARGE_MEAS_WORDS_RE = new RegExp(`(?<![\\d./-])\\b(${NUM_WORD_PAT})[ \\t]+thousand(?:[ \\t]+(?:and[ \\t]+)?(${SIMPLE_WORD_PAT})[ \\t]+hundred)?(?:[ \\t]+(?:and[ \\t]+)?(${NUM_WORD_PAT}))?[ \\t]+(${MEASUREMENT_UNITS})\\b`, 'gi');
const HUNDREDS_MEAS_WORDS_RE = new RegExp(`(?<![\\d./-])\\b(${SIMPLE_WORD_PAT})[ \\t]+hundred(?:[ \\t]+(?:and[ \\t]+)?(${NUM_WORD_PAT}))?[ \\t]+(${MEASUREMENT_UNITS})\\b`, 'gi');
const DIGITS_COMMA_MEAS_RE = new RegExp(`(?<!\\$)(?<![\\d.,-])\\b(\\d{4,6})[ \\t]+(${MEASUREMENT_UNITS})\\b`, 'gi');
const SPOKEN_PCT_RE = new RegExp(`(?<!\\$)\\b(${NUM_WORD_PAT})[ \\t]+percent\\b`, 'gi');
const SIGN_PCT_SMS_RE = /(?<![A-Za-z0-9-])(\d+(?:\.\d+)?)%(?![A-Za-z0-9/_-])/g;
const PRODUCT_PCT_AFTER_RE = /^[ \t]+(?:Dust|SC|EC|WSG|WG|WP|WDG|SG|DF|EW|CS|ME|SL|Granular|Bait|Gel|Spray|Concentrate|Liquid|Active|AI|a\.i\.|w\/w|w\/v|v\/v)\b/i;
const ELEMENT_PCT_AFTER_RE = /^[ \t]+(?:Fe|Cu|Mn|Zn|Mg|Ca|Mo|Cl|B|S|N|P|K)\b/;
const NOON_RE = /(?<!\d[:.])\b(?:12(?::00)?|twelve)[ \t]*(?:p\.m\.|pm\b)/gi;
const MIDNIGHT_RE = /(?<!\d[:.])\b(?:12(?::00)?|twelve)[ \t]*(?:a\.m\.|am\b)/gi;
const UNAMBIGUOUS_MONTH_PAT = 'January|February|March|April|June|July|August|September|October|November|December';
const ORDINAL_PAT = Object.keys(ORDINAL_WORDS).sort((a, b) => b.length - a.length).join('|');
const NON_CALENDAR_ORDINAL_AFTER = '(?![ \\t]+(?:week|weeks|day|days|month|months|quarter|quarters|half|part|time|thing|attempt|attempts|round|rounds|floor|place|step|option|choice|try|one|two|three)\\b)';
const DATE_ORDINAL_WORD_RE = new RegExp(`\\b(${UNAMBIGUOUS_MONTH_PAT})[ \\t]+(${ORDINAL_PAT})\\b${NON_CALENDAR_ORDINAL_AFTER}`, 'gi');
const DATE_ORDINAL_NUM_RE = new RegExp(`\\b(${UNAMBIGUOUS_MONTH_PAT}|May)[ \\t]+(\\d{1,2})(?:st|nd|rd|th)\\b${NON_CALENDAR_ORDINAL_AFTER}`, 'gi');
const MAY_ORDINAL_WORD_RE = new RegExp(`\\b(May)[ \\t]+(${ORDINAL_PAT})\\b(?![ \\t]+(?:want|need|have|be|like|try|get|go|see|call|send|treat|spray|check|return|come|stop|take)\\b)${NON_CALENDAR_ORDINAL_AFTER}`, 'g');
const SENTENCE_START_COUNT_RE = new RegExp(`(^|[.!?][ \\t]+|\\n+)(\\d{1,2})[ \\t]+(${COUNT_TIME_UNITS})\\b`, 'gi');

function parseNum0to99(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (/^\d{1,2}$/.test(s)) return s.length > 1 && s.startsWith('0') ? null : Number(s);
  const parts = s.split(/[\s-]+/).filter(Boolean);
  if (parts.length === 1 && WORD_TO_NUM[parts[0]] != null) return WORD_TO_NUM[parts[0]];
  if (parts.length === 2 && WORD_TO_NUM[parts[0]] >= 20 && WORD_TO_NUM[parts[1]] > 0 && WORD_TO_NUM[parts[1]] < 10) {
    return WORD_TO_NUM[parts[0]] + WORD_TO_NUM[parts[1]];
  }
  return null;
}

function numberToWord0to99(n) {
  if (!Number.isInteger(n) || n < 0 || n > 99) return null;
  if (n < 10) return ONES_WORDS[n];
  if (n < 20) return TEENS_WORDS[n - 10];
  const ones = n % 10;
  return ones ? `${TENS_WORDS[Math.floor(n / 10)]}-${ONES_WORDS[ones]}` : TENS_WORDS[Math.floor(n / 10)];
}

const capitalize = (str) => (str ? str[0].toUpperCase() + str.slice(1) : str);
const addCommas = (n) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const isDecimalPointLead = (before) => DECIMAL_POINT_BEFORE_RE.test(before) && !(AT_ONE_POINT_RE.test(before) && !RATE_AT_ONE_POINT_RE.test(before));
const isAddressOrFort = (unit, after) => STREET_AFTER_RE.test(after) || (/^Ft\.?$/.test(unit) && FORT_AFTER_RE.test(after));

function isRangeBlocked(before, after, unit) {
  if (LARGE_PREFIX_RE.test(before) || isDecimalPointLead(before) || MONEY_OR_CODE_LEAD_RE.test(before) || MONTH_LEAD_RE.test(before)) return true;
  return /[\d./-][ \t]*$/.test(before) || /^[ \t]*[-/][ \t]*\d/.test(after) || isAddressOrFort(unit, after);
}

function formatNumberRanges(text, { sms = false } = {}) {
  return text.replace(RANGE_RE, (match, aRaw, wordSep, dashSep, bRaw, unit, offset, full) => {
    if (isRangeBlocked(full.slice(0, offset), full.slice(offset + match.length), unit)) return match;
    const a = parseNum0to99(aRaw);
    const b = parseNum0to99(bRaw);
    if (a == null || b == null || a >= b) return match;
    const sep = wordSep ? ` ${wordSep.toLowerCase()} ` : (sms ? ' to ' : '-');
    if (sms && !MEASUREMENT_UNIT_RE.test(unit) && a < 10 && b < 10) return `${numberToWord0to99(a)}${sep}${numberToWord0to99(b)} ${unit}`;
    return `${a}${sep}${b} ${unit}`;
  });
}

function isAtSentenceStart(before) {
  const trimmed = before.trimEnd();
  return !trimmed || (!NON_SENTENCE_ABBREV_RE.test(before) && /[.!?\n]$/.test(trimmed));
}

function hasBlockedQtyPrefix(before) {
  return LARGE_PREFIX_RE.test(before) || isDecimalPointLead(before) || RANGE_LEAD_RE.test(before)
    || MONEY_OR_CODE_LEAD_RE.test(before) || MONTH_LEAD_RE.test(before) || /(?:\b\d[ \t]+|[-/][ \t]*)$/.test(before);
}

function shouldSkipUnitQty(before, after, unit) {
  if (hasBlockedQtyPrefix(before) || /^[ \t]*[-/][ \t]*\d/.test(after) || isAddressOrFort(unit, after)) return true;
  if (/^second$/i.test(unit) && /\ba[ \t]*$/i.test(before)) return true;
  return /^[ \t]+of[ \t]+\d/i.test(after);
}

function renderUnitQty(match, numRaw, unit, before, sms) {
  const val = parseNum0to99(numRaw);
  if (val == null) return match;
  const isMeas = MEASUREMENT_UNIT_RE.test(unit);
  if (sms && !isMeas && !/^\d/.test(numRaw) && /^[A-Z]/.test(numRaw) && isAtSentenceStart(before)) return match;
  if (sms && !isMeas && val < 10) {
    const word = numberToWord0to99(val);
    return (/^[A-Z]/.test(numRaw) || isAtSentenceStart(before)) ? `${capitalize(word)} ${unit}` : `${word} ${unit}`;
  }
  if (!sms && !/^\d/.test(numRaw) && val === 1) return match;
  return `${val} ${unit}`;
}

function formatUnitQuantities(text, { sms = false } = {}) {
  return text.replace(UNIT_QTY_RE, (match, numRaw, unit, offset, full) => {
    const before = full.slice(0, offset);
    if (shouldSkipUnitQty(before, full.slice(offset + match.length), unit)) return match;
    return renderUnitQty(match, numRaw, unit, before, sms);
  });
}

function isLargeMeasBlocked(before, after, unit) {
  return LARGE_PREFIX_RE.test(before) || TENS_LEAD_RE.test(before) || PCT_POINT_LEAD_RE.test(before)
    || SHARED_MAG_LEAD_RE.test(before) || MONTH_LEAD_RE.test(before) || /[-/][ \t]*$/.test(before) || isAddressOrFort(unit, after);
}

function formatSpokenLargeMeasurements(text, { sms = false } = {}) {
  let out = text.replace(LARGE_MEAS_WORDS_RE, (match, th, hu, rem, unit, offset, full) => {
    if (isLargeMeasBlocked(full.slice(0, offset), full.slice(offset + match.length), unit)) return match;
    const tVal = parseNum0to99(th);
    if (tVal == null || tVal < 1 || tVal > 99) return match;
    const total = tVal * 1000 + (hu ? (WORD_TO_NUM[hu.toLowerCase()] || 0) * 100 : 0) + (rem ? (parseNum0to99(rem) || 0) : 0);
    return `${sms ? addCommas(total) : total} ${unit}`;
  });
  out = out.replace(HUNDREDS_MEAS_WORDS_RE, (match, hu, rem, unit, offset, full) => {
    if (isLargeMeasBlocked(full.slice(0, offset), full.slice(offset + match.length), unit)) return match;
    const hVal = WORD_TO_NUM[hu.toLowerCase()];
    if (hVal == null || hVal < 1 || hVal > 19) return match;
    const total = hVal * 100 + (rem ? (parseNum0to99(rem) || 0) : 0);
    return `${sms && total >= 1000 ? addCommas(total) : total} ${unit}`;
  });
  if (sms) {
    out = out.replace(DIGITS_COMMA_MEAS_RE, (match, digits, unit, offset, full) => (
      isAddressOrFort(unit, full.slice(offset + match.length)) ? match : `${addCommas(digits)} ${unit}`
    ));
  }
  return out;
}

const isClockNoonBlocked = (before) => SPOKEN_HOUR_LEAD_RE.test(before) || MONTH_LEAD_RE.test(before) || /(?:\d[.:]|[:\-–—/])[ \t]*$|\d[ \t]+$/.test(before);

function renderNoonOrMidnight(word, match, offset, full) {
  const before = full.slice(0, offset);
  if (isClockNoonBlocked(before)) return match;
  const prev = before.trimEnd();
  const cased = (!prev || /[.!?\n]$/.test(prev)) ? capitalize(word) : word;
  if (!match.endsWith('.')) return cased;
  const after = full.slice(offset + match.length);
  return (!after.trim() || /^[ \t]*\n/.test(after) || /^[ \t]+[A-Z]/.test(after)) ? `${cased}.` : cased;
}

function formatSmsDatesAndTimes(text) {
  let out = text.replace(NOON_RE, (m, offset, full) => renderNoonOrMidnight('noon', m, offset, full));
  out = out.replace(MIDNIGHT_RE, (m, offset, full) => renderNoonOrMidnight('midnight', m, offset, full));
  out = out.replace(DATE_ORDINAL_WORD_RE, (_, month, ord) => `${month} ${ORDINAL_WORDS[ord.toLowerCase().replace(/\s+/g, ' ')]}`);
  out = out.replace(MAY_ORDINAL_WORD_RE, (_, month, ord) => `${month} ${ORDINAL_WORDS[ord.toLowerCase().replace(/\s+/g, ' ')]}`);
  return out.replace(DATE_ORDINAL_NUM_RE, (match, month, day) => (Number(day) >= 1 && Number(day) <= 31 ? `${month} ${Number(day)}` : match));
}

function formatSmsSentenceStartCounts(text) {
  return text.replace(SENTENCE_START_COUNT_RE, (match, lead, numStr, unit, offset, full) => {
    const beforeLead = full.slice(0, offset + lead.length);
    if ((lead && NON_SENTENCE_ABBREV_RE.test(beforeLead)) || isAddressOrFort(unit, full.slice(offset + match.length))) return match;
    const val = parseNum0to99(numStr);
    return val == null ? match : `${lead}${capitalize(numberToWord0to99(val))} ${unit}`;
  });
}

function formatSmsNumbers(rawText) {
  let text = String(rawText || '');
  if (!text) return text;
  text = formatSpokenLargeMeasurements(text, { sms: true });
  text = formatSmsDatesAndTimes(text);
  text = text.replace(SPOKEN_PCT_RE, (m, nStr, offset, full) => {
    const before = full.slice(0, offset);
    if (LARGE_PREFIX_RE.test(before) || PCT_POINT_LEAD_RE.test(before)) return m;
    const val = parseNum0to99(nStr);
    return val != null ? `${val} percent` : m;
  });
  text = text.replace(SIGN_PCT_SMS_RE, (m, num, offset, full) => {
    const after = full.slice(offset + m.length);
    return (PRODUCT_PCT_AFTER_RE.test(after) || ELEMENT_PCT_AFTER_RE.test(after)) ? m : `${num} percent`;
  });
  text = formatNumberRanges(text, { sms: true });
  text = formatSmsSentenceStartCounts(text);
  return formatUnitQuantities(text, { sms: true });
}

function canonicalCountToken(tok) {
  const s = String(tok || '').toLowerCase();
  if (/^\d{1,2}$/.test(s)) return s.length > 1 && s.startsWith('0') ? null : s;
  return WORD_TO_NUM[s] != null && WORD_TO_NUM[s] <= 99 ? String(WORD_TO_NUM[s]) : null;
}

const COUNT_UNIT_WORD_SET = new Set([
  'minute', 'minutes', 'min', 'mins', 'hour', 'hours', 'hr', 'hrs', 'second', 'seconds',
  'day', 'days', 'week', 'weeks', 'month', 'months', 'year', 'years', 'visit', 'visits',
  'stop', 'stops', 'treatment', 'treatments', 'application', 'applications', 'room', 'rooms',
  'bedroom', 'bedrooms', 'trap', 'traps', 'station', 'stations', 'bag', 'bags', 'coat', 'coats',
  'technician', 'technicians', 'tech', 'techs', 'roach', 'roaches', 'ant', 'ants',
]);

module.exports = {
  formatNumberRanges,
  formatUnitQuantities,
  formatSpokenLargeMeasurements,
  formatSmsNumbers,
  parseNum0to99,
  numberToWord0to99,
  canonicalCountToken,
  COUNT_UNIT_WORD_SET,
};
