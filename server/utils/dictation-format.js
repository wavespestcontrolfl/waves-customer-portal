/**
 * Deterministic ($0, 0ms) staff dictation formatting, voice commands, and
 * protected-fact validation.
 *
 * Runs BEFORE optional AI cleanup so staff always get clean breaks, numbers,
 * times, fractions, gate codes, and GSM-7 punctuation even if the AI provider
 * times out or is unavailable.
 */

const DIGIT_WORDS = {
  zero: '0', oh: '0', one: '1', two: '2', three: '3', four: '4',
  five: '5', six: '6', seven: '7', eight: '8', nine: '9',
  pound: '#', hash: '#', star: '*', asterisk: '*',
};

const HOUR_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6,
  seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
};

const MINUTE_WORDS = {
  fifteen: '15', thirty: '30', forty: '40', 'forty-five': '45', 'forty five': '45',
  ten: '10', twenty: '20', 'twenty-five': '25', 'twenty five': '25', fifty: '50',
  'oh five': '05', 'o five': '05',
};

const SMALL_NUM_WORDS = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
  sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
  thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};

const UNIT_NOUNS = 'minutes?|mins?|hours?|hrs?|seconds?|days?|weeks?|months?|years?|visits?|stops?|treatments?|applications?|gallons?|gals?|ounces?|oz|pounds?|lbs?|feet|ft|inches?|rooms?|bedrooms?|traps?|stations?|bags?|coats?';

const SEND_NOW_BLOCKERS = /\b(?:can|could|will|would|should|shall|may|might|must|cannot|never|to|don['’]?t|not|won['’]?t|can['’]?t|i['’]?ll|we['’]?ll|they['’]?ll|he['’]?ll|she['’]?ll|let['’]?s)\s*$/i;
const TRAILING_SEND_NOW_RE = /(?:^|[\s,.;:!?-]+)send\s+now[.!?]*\s*$/i;

// Explicit multi-word break phrases (safe anywhere as standalone phrases; never eat leading decimal point like ".25").
const PARA_BREAK_PHRASE_RE = /\s*[,.;:!?-]*\s*\b(?:new\s+paragraph|paragraph\s+break|next\s+paragraph|space\s+or\s+break|space\s+break)\b\s*(?:[,;:!?-]|\.(?!\d))*\s*/gi;
// Bare "break" ONLY in command position: preceded by punctuation and followed by punctuation or end.
const BARE_BREAK_CMD_RE = /([,.;:!?])\s*\bbreak\b\s*(?:(?:[,;:!?-]|\.(?!\d))+\s*|$)/gi;
const NEW_LINE_BLOCKERS_RE = /\b(?:a|an|the|this|that|another|my|our|their|your|irrigation|sprinkler|water|main|drip|lateral|supply|pipe|hose|drain|sewer|fuel|gas|power|phone|fence|property|lot)\s*$/i;
const LINE_BREAK_PHRASE_RE = /\s*([.;!?])?([,:-]*)\s*\b(new\s+line|line\s+break)\b\s*(?:([;!?]|\.(?!\d))(?:[,:-]|\.(?!\d))*|([,:-]+))?\s*/gi;

function extractVoiceCommands(rawText) {
  let text = String(rawText || '').trim();
  const commands = { sendNow: false, breaks: 0 };
  if (!text) return { text: '', commands };

  // 1. Trailing "send now" command (never inside "I can send now").
  const sendMatch = TRAILING_SEND_NOW_RE.exec(text);
  if (sendMatch) {
    const before = text.slice(0, sendMatch.index).trim();
    if (!SEND_NOW_BLOCKERS.test(before)) {
      commands.sendNow = true;
      text = before.replace(/[,;:-]+\s*$/, '').trim();
    }
  }

  // 2. Spoken paragraph breaks -> \n\n (ensure preceding clause ends cleanly).
  const replacePara = (match, offset, full) => {
    commands.breaks += 1;
    const prev = full.slice(0, offset).trimEnd();
    const needsPeriod = prev.length > 0 && !/[.!?\n]$/.test(prev);
    return `${needsPeriod ? '.' : ''}\n\n`;
  };
  text = text.replace(PARA_BREAK_PHRASE_RE, replacePara);

  text = text.replace(BARE_BREAK_CMD_RE, (match, punct, offset, full) => {
    commands.breaks += 1;
    const endPunct = punct === ',' || punct === ';' || punct === ':' ? '.' : punct;
    const rest = full.slice(offset + match.length);
    return rest ? `${endPunct}\n\n` : endPunct;
  });

  // 3. Spoken line breaks -> \n (preserving stops, keeping ".25" intact, ignoring field nouns like "a line break" / "a new line").
  text = text.replace(LINE_BREAK_PHRASE_RE, (match, beforeStop, beforePause, phrase, afterStop, afterPause, offset, full) => {
    const before = full.slice(0, offset).trimEnd();
    const hasLeading = Boolean(beforeStop || beforePause || /[.,;:!?-]$/.test(before));
    if (!hasLeading && NEW_LINE_BLOCKERS_RE.test(before)) return match;
    const isLineBreak = /^line\s+break$/i.test(phrase);
    const hasTrailing = Boolean(afterStop || afterPause || !full.slice(offset + match.length).trim());
    if (isLineBreak && (!hasLeading || !hasTrailing)) return match;
    commands.breaks += 1;
    return `${beforeStop || afterStop || ''}\n`;
  });

  // Clean up spacing around newlines and capitalize start of new paragraph.
  text = text
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\n\n([a-z])/g, (_, ch) => `\n\n${ch.toUpperCase()}`)
    .trim();

  return { text, commands };
}

function parseSmallNumber(raw) {
  const parts = String(raw || '').toLowerCase().trim().split(/[\s-]+/).filter(Boolean);
  if (!parts.length) return null;
  if (parts.length === 1 && SMALL_NUM_WORDS[parts[0]] != null) return SMALL_NUM_WORDS[parts[0]];
  if (parts.length === 2 && SMALL_NUM_WORDS[parts[0]] >= 20 && SMALL_NUM_WORDS[parts[1]] < 10) {
    return SMALL_NUM_WORDS[parts[0]] + SMALL_NUM_WORDS[parts[1]];
  }
  return null;
}

const FRACTION_RULES = [
  [/\btwo[-\s]thirds\b/gi, '2/3'],
  [/\bone[-\s]third\b/gi, '1/3'],
  [/\bthree[-\s](?:quarters|fourths)\b/gi, '3/4'],
  [/\bone[-\s](?:quarter|fourth)\b/gi, '1/4'],
  [/\bone[-\s]half\b/gi, '1/2'],
];

const DECIMAL_DIGIT_TOKEN = '(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)';
const NUM_WORD_PAT = '(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:[-\\s](?:one|two|three|four|five|six|seven|eight|nine))?|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|two|three|four|five|six|seven|eight|nine)';
const COMPOUND_NUM_PREFIX_RE = /(?:\bpoint(?:[\s,-]+(?:zero|oh|one|two|three|four|five|six|seven|eight|nine))*|\b(?:hundred|thousand)(?:[\s,-]+and)?|\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety))[\s,-]*$/i;
const POINT_NOUN_PREFIX_RE = /\b(?:entry|access|exit|pinch|low|high|focal|starting|check|bait|water|nesting|trouble|problem|weak|pressure|turning|vantage|melting|freezing|dew|this|that|a|an|the)\s*$/i;
const BARE_DECIMAL_UNIT_RE = /^(?:percent|ounces?|oz|gallons?|gals?|pounds?|lbs?|grams?|ml|tsp)$/i;

function formatDecimalSpoken(intWord, seq) {
  let intPart = '0';
  if (intWord) {
    if (/^\d+$/.test(intWord)) intPart = intWord;
    else if (intWord.toLowerCase() === 'zero') intPart = '0';
    else {
      const parsed = parseSmallNumber(intWord);
      if (parsed == null) return '';
      intPart = String(parsed);
    }
  }
  const digits = seq.toLowerCase().split(/[\s-]+/).map((w) => DIGIT_WORDS[w] ?? '').join('');
  return digits ? `${intPart}.${digits}` : '';
}

function formatDictationNumbersLine(line) {
  let text = String(line || '');
  if (!text) return text;

  // 1. Mixed half quantities: "one and a half gallons" -> "1.5 gallons" (never split compound hundreds like "one hundred and five and a half")
  text = text.replace(
    /\b((?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[-\s])?(?:one|two|three|four|five|six|seven|eight|nine)|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\s+and\s+a\s+half\b/gi,
    (match, n, offset, full) => {
      const before = full.slice(Math.max(0, offset - 32), offset);
      if (COMPOUND_NUM_PREFIX_RE.test(before)) return match;
      const val = parseSmallNumber(n);
      return val != null ? `${val}.5` : match;
    },
  );

  // 2. Common fractions: "Two thirds" -> "2/3"
  for (const [re, out] of FRACTION_RULES) text = text.replace(re, out);

  // 3. Decimal percentages and explicit-unit quantities ("point zero six percent" -> "0.06%", "point two-five ounces" -> "0.25 ounces")
  text = text.replace(
    new RegExp(`\\b(?:(zero|one|${NUM_WORD_PAT}|\\d+)\\s+)?point\\s+(${DECIMAL_DIGIT_TOKEN}(?:[\\s-]+${DECIMAL_DIGIT_TOKEN}){0,3})\\s+(percent|${UNIT_NOUNS})\\b`, 'gi'),
    (match, intWord, seq, unit, offset, full) => {
      const before = full.slice(Math.max(0, offset - 32), offset);
      if (COMPOUND_NUM_PREFIX_RE.test(before)) return match;
      if (!intWord && (POINT_NOUN_PREFIX_RE.test(before) || !BARE_DECIMAL_UNIT_RE.test(unit))) return match;
      const num = formatDecimalSpoken(intWord, seq);
      if (!num) return match;
      return unit.toLowerCase() === 'percent' ? `${num}%` : `${num} ${unit}`;
    },
  );

  // 4. Gate / door / lockbox / keypad / access codes (preserves leading zeros + #/*)
  const codeToken = '(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|pound|hash|star|asterisk)';
  text = text.replace(
    new RegExp(`\\b((?:gate|door|garage|lockbox|keypad|access|security|alarm|pin)\\s+code(?:\\s+is)?\\s+)(${codeToken}(?:[\\s-]+${codeToken}){2,7})\\b`, 'gi'),
    (_, prefix, seq) => {
      const code = seq.toLowerCase().split(/[\s-]+/).map((w) => DIGIT_WORDS[w] ?? '').join('');
      return `${prefix}${code}`;
    },
  );

  // 5. Clock times with explicit AM/PM context (NEVER invent AM/PM when unstated or followed by a measurement/duration/compound-number word)
  const hourPat = '(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)';
  const minPat = '(?:fifteen|thirty|forty[-\\s]five|forty|ten|twenty[-\\s]five|twenty|fifty|oh\\s+five|o\\s+five)';
  const notUnitTrail = `(?!\\s+(?:point|hundred|thousand|half|quarter|third|and\\s+a\\s+half|${PROTECTED_UNIT_PAT}|acres?|percent|%)\\b)`;

  // "morning at seven [thirty]" / "afternoon at two [thirty]" / "evening at six"
  const compoundMinTrail = `(?![-\\s]+(?:one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|forty|fifty|a\\.?m\\.?|p\\.?m\\.?|o'clock))${notUnitTrail}`;
  text = text.replace(
    new RegExp(`\\b(morning|afternoon|evening)\\s+(at|around|by|before|after)\\s+(${hourPat})(?!\\s+(?:${minPat})\\s*(?:a\\.?m\\.?|p\\.?m\\.?|o'clock))(?:\\s+(${minPat}))?\\b${compoundMinTrail}`, 'gi'),
    (_, period, prep, hr, min) => {
      const h = HOUR_WORDS[hr.toLowerCase()];
      const m = min ? `:${MINUTE_WORDS[min.toLowerCase().replace(/\s+/g, ' ')] || MINUTE_WORDS[min.toLowerCase()]}` : '';
      const meridiem = period.toLowerCase() === 'morning' ? 'AM' : 'PM';
      return `${period} ${prep} ${h}${m} ${meridiem}`;
    },
  );

  // "at seven [thirty] in the morning/afternoon/evening"
  text = text.replace(
    new RegExp(`\\b(at|around|by|before|after)\\s+(${hourPat})(?:\\s+(${minPat}))?\\s+in\\s+the\\s+(morning|afternoon|evening)\\b`, 'gi'),
    (_, prep, hr, min, period) => {
      const h = HOUR_WORDS[hr.toLowerCase()];
      const m = min ? `:${MINUTE_WORDS[min.toLowerCase().replace(/\s+/g, ' ')] || MINUTE_WORDS[min.toLowerCase()]}` : '';
      const meridiem = period.toLowerCase() === 'morning' ? 'AM' : 'PM';
      return `${prep} ${h}${m} ${meridiem}`;
    },
  );

  // Time ranges with explicit period: "seven to nine tomorrow morning" -> "7-9 AM tomorrow morning"
  text = text.replace(
    new RegExp(`\\b(${hourPat})\\s+to\\s+(${hourPat})\\s+(tomorrow\\s+|this\\s+)?(morning|afternoon|evening)\\b`, 'gi'),
    (_, h1, h2, dayMod = '', period) => {
      const meridiem = period.toLowerCase() === 'morning' ? 'AM' : 'PM';
      return `${HOUR_WORDS[h1.toLowerCase()]}-${HOUR_WORDS[h2.toLowerCase()]} ${meridiem} ${dayMod}${period}`;
    },
  );

  // Explicit hour+minute without period: "at seven thirty" -> "at 7:30" (no AM/PM invented)
  text = text.replace(
    new RegExp(`\\b(at|around|by|before|after)\\s+(${hourPat})\\s+(${minPat})\\b${compoundMinTrail}`, 'gi'),
    (_, prep, hr, min) => {
      const h = HOUR_WORDS[hr.toLowerCase()];
      const m = MINUTE_WORDS[min.toLowerCase().replace(/\s+/g, ' ')] || MINUTE_WORDS[min.toLowerCase()];
      return m ? `${prep} ${h}:${m}` : _;
    },
  );

  // 6. Quantities with explicit units: "fifteen minutes" -> "15 minutes" (never split compound spoken decimals/hundreds)
  text = text.replace(
    new RegExp(`\\b(${NUM_WORD_PAT})\\s+(${UNIT_NOUNS})\\b`, 'gi'),
    (match, numStr, unit, offset, full) => {
      const before = full.slice(Math.max(0, offset - 32), offset);
      if (COMPOUND_NUM_PREFIX_RE.test(before)) return match;
      const val = parseSmallNumber(numStr);
      return val != null ? `${val} ${unit}` : match;
    },
  );

  return text;
}

function formatDictationNumbers(rawText) {
  return String(rawText || '').split('\n').map(formatDictationNumbersLine).join('\n');
}

/** Keep SMS punctuation GSM-7 safe (160 chars/segment) without stripping accented names like José. */
function normalizeSmsPunctuation(text) {
  return String(text || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u00A0/g, ' ');
}

const PROTECTED_UNIT_PAT = `fl\\.?\\s*oz|fluid\\s+ounces?|sq\\.?\\s*ft|square\\s+feet|tablespoons?|tbsp|teaspoons?|tsp|kilograms?|kg|milligrams?|mg|grams?|g|liters?|litres?|quarts?|qt|pints?|pt|ml|am|pm|${UNIT_NOUNS}`;
const RATE_DENOM_UNIT_PAT = `(?:${PROTECTED_UNIT_PAT}|acres?|1,?000|thousand)`;
const RATE_PREP_PAT = `(?:per|for\\s+(?:each|every|one|1\\b)|in\\s+(?:each|every)|an?|each|every)`;
const RATE_DENOM_PAT = `(?:\\s*/\\s*(?:\\d[\\d,]*\\s+)?${RATE_DENOM_UNIT_PAT}(?:\\.|\\b)|\\s+${RATE_PREP_PAT}\\s+(?:(?:each|every|one|an?|\\d[\\d,]*)\\s+)?${RATE_DENOM_UNIT_PAT}(?:\\.|\\b))`;
const PROTECTED_NUM_ATOM = '(?:\\$\\d[\\d,]*(?:\\.\\d+)?|(?<!\\d)\\.\\d+%?|\\b\\d+(?:[.:/]\\d+)*%?#?\\*?)';
const PROTECTED_TOKEN_WITH_UNIT = `${PROTECTED_NUM_ATOM}(?:\\s*(?:${PROTECTED_UNIT_PAT})(?:\\.|\\b))?`;
const PROTECTED_NUM_RE = new RegExp(`${PROTECTED_TOKEN_WITH_UNIT}(?:${RATE_DENOM_PAT})?`, 'gi');
const PROTECTED_NORM_RE = new RegExp(`^(${PROTECTED_NUM_ATOM})(?:\\s*(${PROTECTED_UNIT_PAT})\\.?)?(?:\\s*(?:/|${RATE_PREP_PAT}\\s+)(?:(?:each|every|an?)\\s+)?(one|\\d[\\d,]*)?\\s*(${RATE_DENOM_UNIT_PAT})\\.?)?$`, 'i');
const NEGATION_RE = /\b(?:not|never|no|none|don't|doesn't|didn't|won't|can't|couldn't|shouldn't|isn't|aren't|wasn't|weren't)\b/gi;

const SELF_CORRECTION_NO_RE = /\bno,?\s+(?:wait|actually|sorry|make\s+that|scratch\s+that)\b/gi;
const RATE_DENOM_START_RE = new RegExp(`^${RATE_DENOM_PAT}`, 'i');
const DISCARDED_NUM_BEFORE_CORRECTION_RE = new RegExp(`(${PROTECTED_TOKEN_WITH_UNIT})\\s*,?\\s*(?:no,?\\s+(?:wait|actually|sorry|make\\s+that|scratch\\s+that)|actually(?:,?\\s+(?:make\\s+that|let'?s\\s+do))?|scratch\\s+that)\\b\\s*(?:,\\s*)?(${PROTECTED_TOKEN_WITH_UNIT})`, 'gi');
const SPOKEN_QTY_WORD_RE = /\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|half|halves|quarter|quarters|third|thirds|fourth|fourths)\b/i;
const FLAT_SPOKEN_FACT_RE = new RegExp(`\\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|point|half|halves|quarter|quarters|third|thirds|fourth|fourths|acres?|fl\\.?\\s*oz|fluid\\s+ounces?|sq\\.?\\s*ft|square\\s+feet|tablespoons?|tbsp|teaspoons?|tsp|kilograms?|kg|milligrams?|mg|grams?|g|liters?|litres?|quarts?|qt|pints?|pt|ml|${UNIT_NOUNS})(?:\\.|\\b)`, 'gi');

const CANONICAL_PROTECTED_UNITS = {
  minute: 'min', minutes: 'min', min: 'min', mins: 'min',
  hour: 'hr', hours: 'hr', hr: 'hr', hrs: 'hr',
  second: 'sec', seconds: 'sec', day: 'day', days: 'day',
  week: 'wk', weeks: 'wk', month: 'mo', months: 'mo', year: 'yr', years: 'yr',
  visit: 'visit', visits: 'visit', stop: 'stop', stops: 'stop',
  treatment: 'treatment', treatments: 'treatment', application: 'application', applications: 'application',
  gallon: 'gal', gallons: 'gal', gal: 'gal', gals: 'gal',
  'fluid ounce': 'fl_oz', 'fluid ounces': 'fl_oz', 'fl oz': 'fl_oz', 'fl. oz': 'fl_oz', 'fl.oz': 'fl_oz', 'floz': 'fl_oz',
  ounce: 'oz', ounces: 'oz', oz: 'oz',
  pound: 'lb', pounds: 'lb', lb: 'lb', lbs: 'lb',
  feet: 'ft', ft: 'ft', 'sq ft': 'sq_ft', 'sq. ft': 'sq_ft', 'square feet': 'sq_ft', inch: 'in', inches: 'in',
  room: 'room', rooms: 'room', bedroom: 'bedroom', bedrooms: 'bedroom',
  trap: 'trap', traps: 'trap', station: 'station', stations: 'station',
  bag: 'bag', bags: 'bag', coat: 'coat', coats: 'coat',
  kilogram: 'kg', kilograms: 'kg', kg: 'kg',
  milligram: 'mg', milligrams: 'mg', mg: 'mg',
  gram: 'g', grams: 'g', g: 'g',
  liter: 'l', liters: 'l', litre: 'l', litres: 'l',
  quart: 'qt', quarts: 'qt', qt: 'qt', pint: 'pt', pints: 'pt', pt: 'pt',
  ml: 'ml', tsp: 'tsp', teaspoon: 'tsp', teaspoons: 'tsp',
  tbsp: 'tbsp', tablespoon: 'tbsp', tablespoons: 'tbsp',
  acre: 'acre', acres: 'acre',
  am: 'am', pm: 'pm',
};

function canonicalUnit(raw) {
  const key = raw ? raw.toLowerCase().replace(/\.$/, '').replace(/\s+/g, ' ').trim() : '';
  if (!key) return '';
  if (key === '1,000' || key === '1000' || key === 'thousand') return '1000';
  return CANONICAL_PROTECTED_UNITS[key] || key;
}

function parseProtectedToken(tok) {
  const m = PROTECTED_NORM_RE.exec(String(tok || '').trim());
  if (!m) return { num: String(tok || '').toLowerCase(), unit: '', denomQty: '', denom: '' };
  let num = m[1].toLowerCase().trim();
  if (num.startsWith('.')) num = `0${num}`;
  const denomQty = m[3] ? (m[3].toLowerCase() === 'one' ? '1' : m[3].replace(/,/g, '')) : '';
  return { num, unit: canonicalUnit(m[2]), denomQty, denom: canonicalUnit(m[4]) };
}

function normalizeProtectedToken(tok) {
  const { num, unit, denomQty, denom } = parseProtectedToken(tok);
  const base = unit ? `${num} ${unit}` : num;
  if (!denom) return base;
  return denomQty && denomQty !== '1' ? `${base}/${denomQty} ${denom}` : `${base}/${denom}`;
}

const DURATION_PROTECTED_UNITS = new Set(['min', 'hr', 'sec', 'day', 'wk', 'mo', 'yr']);
const CLOCK_PROTECTED_UNITS = new Set(['am', 'pm']);
const DOSE_PROTECTED_UNITS = new Set(['gal', 'fl_oz', 'oz', 'lb', 'g', 'kg', 'mg', 'l', 'qt', 'pt', 'ml', 'tsp', 'tbsp']);
const DISTANCE_PROTECTED_UNITS = new Set(['ft', 'in']);
const AREA_PROTECTED_UNITS = new Set(['sq_ft']);

function protectedTokenFamily(rawTok) {
  const { num, unit } = parseProtectedToken(rawTok);
  if (num.startsWith('$')) return 'money';
  if (num.endsWith('%')) return 'percent';
  if (/[#*]/.test(num)) return 'code';
  if (/^\d+:\d+/.test(num)) return 'clock';
  if (!unit) return 'bare';
  if (CLOCK_PROTECTED_UNITS.has(unit)) return 'clock';
  if (DURATION_PROTECTED_UNITS.has(unit)) return 'duration';
  if (DOSE_PROTECTED_UNITS.has(unit)) return 'dose';
  if (DISTANCE_PROTECTED_UNITS.has(unit)) return 'distance';
  if (AREA_PROTECTED_UNITS.has(unit)) return 'area';
  return `count:${unit}`;
}

function stripDiscardedCorrectedNums(text) {
  return String(text || '').replace(DISCARDED_NUM_BEFORE_CORRECTION_RE, (match, oldTok, newTok, offset, full) => {
    if (RATE_DENOM_START_RE.test(full.slice(offset + match.length))) return match;
    return protectedTokenFamily(oldTok) === protectedTokenFamily(newTok) ? newTok : match;
  });
}

function extractProtectedNums(text) {
  return (String(text || '').match(PROTECTED_NUM_RE) || []).map(normalizeProtectedToken);
}

function countFactualNegations(text) {
  return (String(text || '').replace(SELF_CORRECTION_NO_RE, '').match(NEGATION_RE) || []).length;
}

function numbersMatchProtected(beforeNums, afterNums) {
  return afterNums.length === beforeNums.length && beforeNums.every((tok, i) => tok === afterNums[i]);
}

function extractFlatSpokenFacts(text) {
  return (String(text || '').match(FLAT_SPOKEN_FACT_RE) || []).map((t) => canonicalUnit(t) || t.toLowerCase());
}

function validateProtectedFacts(before, after) {
  const b = String(before || '');
  const a = String(after || '');
  if (!a.trim()) return false;
  const cleanedBefore = stripDiscardedCorrectedNums(b);
  if (!numbersMatchProtected(extractProtectedNums(cleanedBefore), extractProtectedNums(a))) return false;
  if (SPOKEN_QTY_WORD_RE.test(cleanedBefore) && !numbersMatchProtected(extractFlatSpokenFacts(cleanedBefore), extractFlatSpokenFacts(a))) return false;
  return countFactualNegations(a) >= countFactualNegations(b);
}

/** Formats only dose-safe gate codes + explicit paragraph breaks for visit notes (leaves spoken quantities/times raw for product parsing). */
function formatVisitNoteSafe(rawText) {
  let text = String(rawText || '').trim();
  if (!text) return '';
  text = text.replace(PARA_BREAK_PHRASE_RE, (match, offset, full) => {
    const prev = full.slice(0, offset).trimEnd();
    const needsPeriod = prev.length > 0 && !/[.!?\n]$/.test(prev);
    return `${needsPeriod ? '.' : ''}\n\n`;
  });
  const codeToken = '(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|pound|hash|star|asterisk)';
  text = text.replace(
    new RegExp(`\\b((?:gate|door|garage|lockbox|keypad|access|security|alarm|pin)\\s+code(?:\\s+is)?\\s+)(${codeToken}(?:[\\s-]+${codeToken}){2,7})\\b`, 'gi'),
    (_, prefix, seq) => `${prefix}${seq.toLowerCase().split(/[\s-]+/).map((w) => DIGIT_WORDS[w] ?? '').join('')}`,
  );
  return text.replace(/[ \t]+\n/g, '\n').replace(/\n[ \t]+/g, '\n').replace(/\n\n([a-z])/g, (_, ch) => `\n\n${ch.toUpperCase()}`).trim();
}

function formatDictationDeterministic(rawText, { channel = 'general' } = {}) {
  if (channel === 'tech_note') return { text: formatVisitNoteSafe(rawText), commands: { sendNow: false, breaks: 0 } };
  const { text: afterCmds, commands } = extractVoiceCommands(rawText);
  let text = formatDictationNumbers(afterCmds);
  if (channel === 'sms') text = normalizeSmsPunctuation(text);
  return { text, commands };
}

module.exports = {
  extractVoiceCommands,
  formatDictationNumbers,
  normalizeSmsPunctuation,
  validateProtectedFacts,
  formatDictationDeterministic,
};
