/**
 * Deterministic ($0, 0ms) staff dictation formatting, voice commands, and
 * protected-fact validation.
 *
 * Runs BEFORE optional AI cleanup so staff always get clean breaks, numbers,
 * times, fractions, gate codes, and GSM-7 punctuation even if the AI provider
 * times out or is unavailable.
 */

const { editDistance } = require('./dictation-suggestions');
const {
  formatNumberRanges,
  formatUnitQuantities,
  formatSpokenLargeMeasurements,
  formatSmsNumbers,
  canonicalCountToken,
  COUNT_UNIT_WORD_SET,
} = require('./dictation-sms-numbers');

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

// Explicit multi-word break phrases (safe anywhere as standalone phrases).
const PARA_BREAK_PHRASE_RE = /\s*[,.;:!?-]*\s*\b(?:new\s+paragraph|paragraph\s+break|next\s+paragraph|space\s+or\s+break|space\s+break)\b\s*[,.;:!?-]*\s*/gi;
// Bare "break" ONLY in command position: preceded by punctuation and followed by punctuation or end.
const BARE_BREAK_CMD_RE = /([,.;:!?])\s*\bbreak\b\s*(?:[.!?,;:]+\s*|$)/gi;
// Line break commands.
const LINE_BREAK_PHRASE_RE = /\s*[,.;:!?-]*\s*\b(?:new\s+line|line\s+break)\b\s*[,.;:!?-]*\s*/gi;

function extractVoiceCommands(rawText) {
  let text = String(rawText || '').trim();
  const commands = { breaks: 0 };
  if (!text) return { text: '', commands };

  // 1. Spoken paragraph breaks -> \n\n (ensure preceding clause ends cleanly).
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

  // 2. Spoken line breaks -> \n.
  text = text.replace(LINE_BREAK_PHRASE_RE, () => {
    commands.breaks += 1;
    return '\n';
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

const FRACTION_RULES_NUM = [
  [/\btwo[-\s]thirds\b/gi, '2/3'],
  [/\bone[-\s]third\b/gi, '1/3'],
  [/\bthree[-\s]fourths\b/gi, '3/4'],
  [/\bthree[-\s]quarters\b(?!\s+(?:left|remaining|on|of\s+the\s+plan)\b)/gi, '3/4'],
  [/\bone[-\s](?:quarter|fourth)\b(?!\s+(?:left|remaining|on|of\s+the\s+plan)\b)/gi, '1/4'],
  [/\bone[-\s]half\b/gi, '1/2'],
];

const FRACTION_RULES_SMS = [
  [/\b(two)\s+(thirds)\b/gi, '$1-$2'],
  [/\b(one)\s+(third)\b/gi, '$1-$2'],
  [/\b(three)\s+(fourths)\b/gi, '$1-$2'],
  [/\b(three)\s+(quarters)\b(?!\s+(?:left|remaining|on|of\s+the\s+plan)\b)/gi, '$1-$2'],
  [/\b(one)\s+(fourth)\b/gi, '$1-$2'],
  [/\b(one)\s+(half)\b/gi, '$1-$2'],
];

const DECIMAL_UNIT_NOUNS = 'percent|gallons?|gals?|ounces?|oz|pounds?|lbs?|feet|ft|inches?';
const DIGIT_TOKEN_PAT = '(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)';
const COMPOUND_TENS_PAT = '(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[\\s-]+(?:one|two|three|four|five|six|seven|eight|nine)';
const PREV_WORD_PAT = `(?:${COMPOUND_TENS_PAT}|[a-z]+(?:-[a-z]+)?|\\d+)`;
const DECIMAL_UNIT_RE = new RegExp(`(?:\\b(${PREV_WORD_PAT})\\s+)?\\bpoint\\s+(${DIGIT_TOKEN_PAT}(?:\\s+${DIGIT_TOKEN_PAT}){0,3})\\s+(${DECIMAL_UNIT_NOUNS})\\b`, 'gi');
const LARGE_PREFIX_RE = /\b(?:hundred|thousand|million|billion)(?:\s+and)?(?:\s+(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety))?[-\s]*$/i;
const BARE_DECIMAL_LEAD_IN_RE = /^(?:apply|applied|use|used|using|mix|mixed|add|added|put|spray|sprayed|treat|treated|measure|measured|at|of|to|with|about|around|roughly|approximately|just|only|under|over|is|was|are|were|be|per|and|or|plus|minus|down|rate|solution|concentrate)$/;

const RATE_VERB_AT_RE = /\b(?:spray(?:ed|ing)?|mix(?:ed|ing)?|appl(?:y|ied|ying)|treat(?:ed|ing)?|dilut(?:e|ed|ing)|us(?:e|ed|ing))\s+at\s+$/i;

const isBareDecimalLead = (lowerPrev, unit) => BARE_DECIMAL_LEAD_IN_RE.test(lowerPrev) || (unit.toLowerCase() === 'percent' && /^(?:a|an)$/.test(lowerPrev));

function replaceSpokenDecimals(text, { sms = false } = {}) {
  return text.replace(DECIMAL_UNIT_RE, (match, prevWord, seq, unit, offset, full) => {
    const before = full.slice(0, offset);
    if (LARGE_PREFIX_RE.test(before) || (/\bat\s+$/i.test(before) && /^one$/i.test(prevWord || '') && !RATE_VERB_AT_RE.test(before))) return match;
    const digits = seq.toLowerCase().split(/\s+/).map((w) => DIGIT_WORDS[w] ?? '').join('');
    if (!digits) return match;
    const suffix = unit.toLowerCase() === 'percent' ? (sms ? ' percent' : '%') : ` ${unit}`;
    if (!prevWord) return `0.${digits}${suffix}`;
    const lowerPrev = prevWord.toLowerCase();
    if (/^\d+$/.test(prevWord)) return `${prevWord}.${digits}${suffix}`;
    if (lowerPrev === 'zero') return `0.${digits}${suffix}`;
    const parsedInt = parseSmallNumber(prevWord);
    if (parsedInt != null) return `${parsedInt}.${digits}${suffix}`;
    return isBareDecimalLead(lowerPrev, unit) ? `${prevWord} 0.${digits}${suffix}` : match;
  });
}

function formatDictationNumbers(rawText, { channel = 'general' } = {}) {
  let text = String(rawText || '');
  if (!text) return text;
  const sms = channel === 'sms';

  // 1. Mixed half quantities: "one and a half gallons" -> "1.5 gallons", "twenty-one and a half" -> "21.5"
  text = text.replace(
    /\b((?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)[-\s])?(?:one|two|three|four|five|six|seven|eight|nine)|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)\s+and\s+a\s+half\b/gi,
    (match, n) => {
      const val = parseSmallNumber(n);
      return val != null ? `${val}.5` : match;
    },
  );

  // 2. Common fractions (SMS keeps hyphenated words; notes/general use numeric fractions).
  for (const [re, out] of (sms ? FRACTION_RULES_SMS : FRACTION_RULES_NUM)) text = text.replace(re, out);

  // 3. Spoken decimals before percent or continuous measurement units ("point five ounces" -> "0.5 ounces")
  text = replaceSpokenDecimals(text, { sms });

  // 4. Gate / door / lockbox / keypad / access codes (preserves leading zeros + #/*)
  const codeToken = '(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|pound|hash|star|asterisk)';
  text = text.replace(
    new RegExp(`\\b((?:gate|door|garage|lockbox|keypad|access|security|alarm|pin)\\s+code(?:\\s+is)?\\s+)(${codeToken}(?:[\\s-]+${codeToken}){2,7})\\b`, 'gi'),
    (_, prefix, seq) => {
      const code = seq.toLowerCase().split(/[\s-]+/).map((w) => DIGIT_WORDS[w] ?? '').join('');
      return `${prefix}${code}`;
    },
  );

  // 5. Clock times with explicit AM/PM context (NEVER invent AM/PM when unstated)
  const hourPat = '(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)';
  const minPat = '(?:fifteen|thirty|forty[-\\s]five|forty|ten|twenty[-\\s]five|twenty|fifty|oh\\s+five|o\\s+five)';

  // "morning at seven [thirty]" / "afternoon at two [thirty]" / "evening at six"
  const compoundMinTrail = '(?![-\\s]+(?:one|two|three|four|five|six|seven|eight|nine|ten|fifteen|twenty|thirty|forty|fifty|a\\.?m\\.?|p\\.?m\\.?|o\'clock))';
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

  // 6. Spoken ranges and quantities with explicit closed units (both ends of ranges formatted consistently).
  if (sms) {
    text = formatSmsNumbers(text);
  } else {
    text = formatSpokenLargeMeasurements(text, { sms: false });
    text = formatNumberRanges(text, { sms: false });
    text = formatUnitQuantities(text, { sms: false });
  }

  return text;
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

const PROTECTED_NUM_RE = /(?:[-−]?\$[-−]?(?:\d[\d,]*(?:\.\d+)?|\.\d+)|(?<!\w)[-−]?\.\d+%?|(?<!\w)[-−]\d+(?:[.:/]\d+)*%?#?\*?|\b\d+(?:[.:/]\d+)*%?#?\*?)/g;
const NEGATION_WORD_LIST = "not|never|no|none|cannot|nothing|neither|nor|without|don't|doesn't|didn't|won't|can't|couldn't|shouldn't|wouldn't|isn't|aren't|wasn't|weren't|hasn't|haven't|hadn't|mustn't|ain't|dont|doesnt|didnt|wont|cant|couldnt|shouldnt|wouldnt|isnt|arent|wasnt|werent";
const SINGLE_NEGATION_RE = new RegExp(`^(?:${NEGATION_WORD_LIST})$`, 'i');
const COMMITMENT_WORD_RE = /^(?:may|might|could|should|would|can|will|shall|must|did|do|does|was|were|is|are|been|have|has|had|treat|spray|charge|refund|cancel|promise|guarantee)$/i;
const NAME_LEAD_IN_RE = /^(?:hi|hey|hello|dear|thanks|thank|mr|mrs|ms|miss|dr|named)$/i;
const PROTECTED_NON_NAME_RE = /^(?:january|february|march|april|may|june|july|august|september|october|november|december|monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|yesterday|morning|afternoon|evening|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion)$/i;
const DAY_VALUE_RE = /^(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow)$/;
const FILLER_WORDS = new Set(['um', 'uh', 'er', 'erm', 'ah', 'uhh', 'umm', 'hmm']);
const NUMERIC_TOKEN_RE = /^(?:-?\$?-?(?:\d[\d,]*(?:\.\d+)?|\.\d+)(?:[.:/]\d+)*%?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)$/;
const SELF_CORRECTION_MARKERS = [['no', 'wait'], ['no', 'actually'], ['no', 'sorry'], ['no', 'make', 'that'], ['no', 'scratch', 'that'], ['scratch', 'that']];

const normalizeSigns = (text) => String(text || '').replace(/\u2212/g, '-').replace(/(^|[\s(\["'])-\s+(?=\$|\d|\.\d)/g, '$1-');
const cleanWordToken = (tok) => tok.replace(/^[^A-Za-z0-9$#*.-]+/, '').replace(/^-+(?![$\d]|\.\d)/, '').replace(/^\.+(?=\D|$)/, '').replace(/[^A-Za-z0-9%#*]+$/, '');

function tokenizeWithBreaks(text, keepCase = false) {
  const rawParts = normalizeSigns(keepCase ? text : String(text || '').toLowerCase())
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\r?\n+/g, ' \n ')
    .split(/[ \t—–]+/);
  const tokens = [];
  const sentenceBreakBefore = new Set();
  const commaAfter = new Set();
  const hyphenPart = new Set();
  let endedSentence = false;
  for (const rawPart of rawParts) {
    if (!rawPart) continue;
    if (rawPart === '\n') { endedSentence = tokens.length > 0; continue; }
    const subParts = rawPart.split(/(?<=[A-Za-z0-9])-(?=[A-Za-z0-9])/);
    const isDigitHyphenGroup = subParts.length > 1 && subParts.some((p) => /\d/.test(p));
    for (const part of subParts) {
      const clean = cleanWordToken(part);
      if (!clean) continue;
      if (endedSentence) sentenceBreakBefore.add(tokens.length);
      if (/,$/.test(part)) commaAfter.add(tokens.length);
      if (isDigitHyphenGroup) hyphenPart.add(tokens.length);
      tokens.push(clean);
      endedSentence = /[.!?]["')\]]*$/.test(part);
    }
  }
  return { tokens, sentenceBreakBefore, commaAfter, hyphenPart };
}

const tokenizeWords = (text) => tokenizeWithBreaks(text, false).tokens;

const UNIT_KIND = { am: 'time', pm: 'time', percent: 'pct', gallon: 'vol', gallons: 'vol', gal: 'vol', gals: 'vol', ounce: 'vol', ounces: 'vol', oz: 'vol', pound: 'mass', pounds: 'mass', lb: 'mass', lbs: 'mass', minute: 'dur', minutes: 'dur', min: 'dur', mins: 'dur', hour: 'dur', hours: 'dur', hr: 'dur', hrs: 'dur', day: 'dur', days: 'dur', week: 'dur', weeks: 'dur', month: 'dur', months: 'dur', dollar: 'money', dollars: 'money' };

function correctionValueKind(tokens, idx, dir) {
  const tok = tokens[idx];
  if (!tok) return null;
  if (DAY_VALUE_RE.test(tok)) return 'day';
  if (UNIT_KIND[tok]) return UNIT_KIND[tok];
  if (!NUMERIC_TOKEN_RE.test(tok)) return null;
  const unitTok = dir > 0 ? tokens[idx + 1] : null;
  return unitTok && UNIT_KIND[unitTok] ? UNIT_KIND[unitTok] : 'num';
}

const TENS_WORD_SET = new Set(['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']);
const ONES_WORD_SET = new Set(['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine']);
const MAGNITUDE_WORD_SET = new Set(['hundred', 'thousand', 'million', 'billion']);
const FRACTION_DENOM_SET = new Set(['half', 'halves', 'third', 'thirds', 'quarter', 'quarters', 'fourth', 'fourths']);
const SMALL_NUM_WORD_RE = /^(?:\d{1,3}|zero|oh|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)$/;
const CORRECTION_NUM_WORD_RE = /^(?:-?\$?-?(?:\d[\d,]*(?:\.\d+)?|\.\d+)(?:[.:/]\d+)*%?|zero|oh|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion|half|halves|third|thirds|quarter|quarters|fourth|fourths)$/;

const isMagnitudePair = (prev, curr) => (MAGNITUDE_WORD_SET.has(curr) && (SMALL_NUM_WORD_RE.test(prev) || MAGNITUDE_WORD_SET.has(prev)))
  || (MAGNITUDE_WORD_SET.has(prev) && SMALL_NUM_WORD_RE.test(curr));

function rewindFractionStep(tokens, start, canStep) {
  const prev = tokens[start - 1];
  if (!FRACTION_DENOM_SET.has(tokens[start])) return 0;
  if (ONES_WORD_SET.has(prev)) {
    return (canStep(start - 2) && tokens[start - 2] === 'and' && SMALL_NUM_WORD_RE.test(tokens[start - 3])) ? 3 : 1;
  }
  return (prev === 'a' && canStep(start - 2) && tokens[start - 2] === 'and' && SMALL_NUM_WORD_RE.test(tokens[start - 3])) ? 3 : 0;
}

const RATE_VERB_TOKEN_RE = /^(?:spray(?:ed|ing)?|mix(?:ed|ing)?|appl(?:y|ied|ying)|treat(?:ed|ing)?|dilut(?:e|ed|ing)|us(?:e|ed|ing)|estimat(?:e|ed|ing)|measur(?:e|ed|ing))$/;

function rewindDecimalStep(tokens, start, canStep) {
  if (tokens[start - 1] !== 'point' || !SMALL_NUM_WORD_RE.test(tokens[start])) return 0;
  if (!canStep(start - 1)) return 1;
  const beforePoint = tokens[start - 2];
  if (beforePoint === 'one' && canStep(start - 2) && tokens[start - 3] === 'at') {
    const isRate = canStep(start - 3) && RATE_VERB_TOKEN_RE.test(tokens[start - 4]);
    return isRate ? 2 : 0;
  }
  if (SMALL_NUM_WORD_RE.test(beforePoint)) return 2;
  return BARE_DECIMAL_LEAD_IN_RE.test(beforePoint) ? 1 : 0;
}

function rewindNumberStart(tokens, endIdx, sentenceBreakBefore, commaAfter) {
  const canStep = (idx) => idx > 0 && !sentenceBreakBefore.has(idx) && !commaAfter.has(idx - 1);
  let start = endIdx;
  while (canStep(start)) {
    const prev = tokens[start - 1];
    const curr = tokens[start];
    if ((TENS_WORD_SET.has(prev) && ONES_WORD_SET.has(curr)) || isMagnitudePair(prev, curr)) { start -= 1; continue; }
    if (prev === 'and' && canStep(start - 1) && MAGNITUDE_WORD_SET.has(tokens[start - 2]) && SMALL_NUM_WORD_RE.test(curr)) { start -= 2; continue; }
    const special = rewindFractionStep(tokens, start, canStep) || rewindDecimalStep(tokens, start, canStep);
    if (special) { start -= special; continue; }
    break;
  }
  return start;
}

function findSelfCorrectionSpans(tokens, sentenceBreakBefore, commaAfter = new Set()) {
  const spans = [];
  const crossesSentence = (from, to) => {
    for (let idx = from; idx <= to; idx += 1) if (sentenceBreakBefore.has(idx)) return true;
    return false;
  };
  for (let i = 1; i < tokens.length; i += 1) {
    const marker = SELF_CORRECTION_MARKERS.find((seq) => seq.every((w, k) => tokens[i + k] === w));
    if (!marker) continue;
    const markerEnd = i + marker.length;
    if (markerEnd >= tokens.length || crossesSentence(i, markerEnd)) continue;
    const prevKind = correctionValueKind(tokens, i - 1, -1);
    if (!prevKind || correctionValueKind(tokens, markerEnd, 1) !== prevKind) continue;
    const hasPairUnit = i >= 2 && Boolean(UNIT_KIND[tokens[i - 1]]) && CORRECTION_NUM_WORD_RE.test(tokens[i - 2]);
    const numEnd = hasPairUnit ? i - 2 : (CORRECTION_NUM_WORD_RE.test(tokens[i - 1]) ? i - 1 : -1);
    const start = numEnd >= 0 ? rewindNumberStart(tokens, numEnd, sentenceBreakBefore, commaAfter) : i - 1;
    spans.push({ start, end: markerEnd, markerStart: i });
  }
  return spans;
}

function countFactualNegations(tokens, correctionSpans = []) {
  const markerIndices = new Set();
  for (const s of correctionSpans) for (let idx = s.markerStart; idx < s.end; idx += 1) markerIndices.add(idx);
  return tokens.filter((tok, i) => !markerIndices.has(i) && SINGLE_NEGATION_RE.test(tok)).length;
}

function buildNameSet(verifiedNames) {
  return new Set((Array.isArray(verifiedNames) ? verifiedNames : []).flatMap((raw) => tokenizeWords(raw)).filter((tok) => /^[a-z']{2,}$/.test(tok)));
}

function isVerifiedNameReplacement(lowerTokens, idx, afterTok, nameSet) {
  const beforeTok = lowerTokens[idx];
  if (idx === 0 || !NAME_LEAD_IN_RE.test(lowerTokens[idx - 1])) return false;
  if (!nameSet.has(afterTok) || nameSet.has(beforeTok) || !/^[a-z']{2,}$/.test(beforeTok)) return false;
  if (SINGLE_NEGATION_RE.test(beforeTok) || COMMITMENT_WORD_RE.test(beforeTok) || PROTECTED_NON_NAME_RE.test(beforeTok) || FILLER_WORDS.has(beforeTok)) return false;
  const maxDist = Math.min(2, Math.max(1, Math.floor(Math.max(beforeTok.length, afterTok.length) / 3)));
  return editDistance(beforeTok, afterTok) <= maxDist;
}

/**
 * Enforces strict word-order preservation: cleanup may only adjust punctuation,
 * capitalization, verified customer/staff name spellings (after a greeting/title
 * with close spelling distance), explicit filler words, and explicit typed
 * self-corrections. Any reordered or substituted content word is rejected.
 */
const IDENTIFIER_LEAD_TOKEN_RE = /^(?:unit|apt|suite|ste|station|step|reply|lot|gate|pin|code|card|no|route|zone|building|bldg|room|visit|box|lockbox|hundred|thousand|million|billion|point|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)$/i;

const CODE_CLAUSE_TOKEN_RE = /^(?:code|pin|lockbox|keypad)$/i;

function inCodeClause(tokens, idx, sentenceBreakBefore) {
  for (let i = idx - 1; i >= Math.max(0, idx - 6); i -= 1) {
    if (sentenceBreakBefore.has(i + 1)) break;
    if (CODE_CLAUSE_TOKEN_RE.test(tokens[i])) return true;
  }
  return false;
}

function isPhraseCountToken(tokens, idx, meta) {
  if (meta.hyphenPart.has(idx) || meta.commaAfter.has(idx) || meta.sentenceBreakBefore.has(idx + 1)) return false;
  if (idx > 0 && (IDENTIFIER_LEAD_TOKEN_RE.test(tokens[idx - 1]) || /^\d+$/.test(tokens[idx - 1]))) return false;
  if (inCodeClause(tokens, idx, meta.sentenceBreakBefore)) return false;
  if (idx > 0 && TENS_WORD_SET.has(tokens[idx - 1]) && ONES_WORD_SET.has(tokens[idx])) return false;
  if (TENS_WORD_SET.has(tokens[idx]) && ONES_WORD_SET.has(tokens[idx + 1])) return false;
  return COUNT_UNIT_WORD_SET.has(tokens[idx + 1]);
}

function isCountEquivalence(b, bi, a, ai, bMeta, aMeta) {
  if (!isPhraseCountToken(b, bi, bMeta) || !isPhraseCountToken(a, ai, aMeta)) return false;
  if (b[bi + 1] !== a[ai + 1]) return false;
  const bNum = canonicalCountToken(b[bi]);
  const aNum = canonicalCountToken(a[ai]);
  return bNum !== null && aNum !== null && bNum === aNum;
}

function preservesWordOrder(b, a, spans, verifiedNames, bMeta, aMeta) {
  if (!a.length) return false;
  const correctionByStart = new Map(spans.map((s) => [s.start, s.end]));
  const nameSet = buildNameSet(verifiedNames);
  const failed = new Set();
  const tokenMatches = (bi, ai) => b[bi] === a[ai]
    || isCountEquivalence(b, bi, a, ai, bMeta, aMeta)
    || isVerifiedNameReplacement(b, bi, a[ai], nameSet);
  const skipTarget = (bi) => {
    if (FILLER_WORDS.has(b[bi])) return bi + 1;
    if (b[bi] === 'you' && b[bi + 1] === 'know' && bMeta.commaAfter.has(bi - 1) && bMeta.commaAfter.has(bi + 1)) return bi + 2;
    return -1;
  };
  const match = (ai, bi) => {
    if (ai === a.length && bi === b.length) return true;
    const key = ai * (b.length + 1) + bi;
    if (bi >= b.length || failed.has(key)) return false;
    const spanEnd = correctionByStart.get(bi);
    if (spanEnd != null && match(ai, spanEnd)) return true;
    const nextSkip = skipTarget(bi);
    if (nextSkip >= 0 && match(ai, nextSkip)) return true;
    if (ai < a.length && tokenMatches(bi, ai) && match(ai + 1, bi + 1)) return true;
    failed.add(key);
    return false;
  };
  return match(0, 0);
}

function extractProtectedNums(tokens, skipSpans = [], meta = { hyphenPart: new Set(), commaAfter: new Set(), sentenceBreakBefore: new Set() }) {
  const skipped = new Set();
  for (const s of skipSpans) for (let idx = s.start; idx < s.end; idx += 1) skipped.add(idx);
  return tokens.flatMap((tok, i) => {
    if (skipped.has(i)) return [];
    if (isPhraseCountToken(tokens, i, meta)) {
      const canon = canonicalCountToken(tok);
      if (canon !== null) return [canon];
    }
    return tok.match(PROTECTED_NUM_RE) || [];
  });
}

/** Rejects LLM cleanup if numbers, signs, negations, or non-filler word order changed. */
function validateProtectedFacts(before, after, { verifiedNames = [] } = {}) {
  const b = normalizeSigns(before);
  const a = normalizeSigns(after);
  if (!a.trim()) return false;
  const bMeta = tokenizeWithBreaks(b, false);
  const aMeta = tokenizeWithBreaks(a, false);
  const correctionSpans = findSelfCorrectionSpans(bMeta.tokens, bMeta.sentenceBreakBefore, bMeta.commaAfter);
  const afterCounts = new Map();
  for (const tok of extractProtectedNums(aMeta.tokens, [], aMeta)) afterCounts.set(tok, (afterCounts.get(tok) || 0) + 1);
  for (const tok of extractProtectedNums(bMeta.tokens, correctionSpans, bMeta)) {
    const n = afterCounts.get(tok) || 0;
    if (n <= 0) return false;
    afterCounts.set(tok, n - 1);
  }
  if (countFactualNegations(aMeta.tokens) < countFactualNegations(bMeta.tokens, correctionSpans)) return false;
  return preservesWordOrder(bMeta.tokens, aMeta.tokens, correctionSpans, verifiedNames, bMeta, aMeta);
}

function formatDictationDeterministic(rawText, { channel = 'general' } = {}) {
  const { text: afterCmds, commands } = extractVoiceCommands(rawText);
  const preNormalized = channel === 'sms' ? normalizeSmsPunctuation(afterCmds) : afterCmds;
  let text = formatDictationNumbers(preNormalized, { channel });
  if (channel === 'sms') text = normalizeSmsPunctuation(text);
  return { text, commands };
}

module.exports = {
  extractVoiceCommands,
  formatDictationNumbers,
  formatSmsNumbers,
  normalizeSmsPunctuation,
  validateProtectedFacts,
  formatDictationDeterministic,
};
