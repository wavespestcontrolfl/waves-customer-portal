/**
 * Waves Front Desk V2 — Lean spoken prompt & deterministic post-call truth audit.
 *
 * Owner rulings (2026-12-03 "OK GO"):
 * - Normal Waves greeting (English + Spanish recording disclosure via relay-protocol).
 * - If asked "Is this AI?", say yes immediately and offer a live office person.
 * - Never ask caller to spell email addresses by voice; say "per application".
 * - Post-call audit requires explicit tool + turn ordering, service/basis matching on
 *   prices, find_slots starts/windows (EN + ES, relative dates), and confirmed writes.
 */

const { agentName, defaultWelcomeGreeting, spanishWelcomeGreeting } = require('./relay-protocol');
const { customerCopyViolations } = require('../service-report/technician-report-copy');
const { etDateString, addETDays } = require('../../utils/datetime-et');

const AI_DISCLOSURE_RESPONSE_OPEN =
  "Yes, I'm the Waves automated assistant — would you like me to connect you with a person in our office right now?";
const AI_DISCLOSURE_RESPONSE_CLOSED =
  "Yes, I'm the Waves automated assistant — the office is closed right now, or I can have a Waves team member call you back when we open.";

const UNSAFE_EN_RE = /\b(?:safe|pet[-\s]?safe|kid[-\s]?safe|child[-\s]?safe|eco[-\s]?friendly|epa[-\s]?approved)\b/i;
const UNSAFE_ES_RE = /\b(?:segur[ao]s?\s+(?:para|con|alrededor\s+de)\s+(?:mascotas|perros|gatos|ni[ñn]os|beb[eé]s|familias?|personas?|plantas?|jard[ií]n)|apto\s+para\s+(?:mascotas|ni[ñn]os)|ecol[oó]gic[ao]s?|aprobado\s+por\s+(?:la\s+)?epa|no\s+(?:es\s+)?t[oó]xic[ao]|sin\s+riesgo\s+para\s+(?:mascotas|ni[ñn]os))\b/i;
const NEGATED_WRITE_RE = /\b(?:not\s+(?:yet\s+)?(?:booked|confirmed|scheduled|moved|rescheduled)|no\s+est[áa]\s+(?:confirmad[ao]|agendad[ao]|reservad[ao])|pendiente)\b/i;
const CALLBACK_OBJ_NEG = "(?!\\s+(?:a|an|your|the)\\s+(?:call[-\\s]?back|return\\s+call|message|note|follow[-\\s]?up))";
const BOOKING_CLAIM_RE = new RegExp(`\\b(?:(?:i(?:'ve| have)?|we(?:'ve| have)?)\\s+(?:booked|confirmed|scheduled)${CALLBACK_OBJ_NEG}|(?:you(?:'re| are)|it(?:'s| is))\\s+(?:booked|confirmed|scheduled)|your\\s+(?:appointment|visit|service)\\s+(?:is|has\\s+been|'s|was)\\s+(?:booked|confirmed|scheduled)|all\\s+set\\s+for\\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|\\d))\\b`, 'i');
const BOOKING_CLAIM_ES_RE = /\b(?:(?:su|tu)\s+cita\s+(?:est[áa]\s+|qued[óo]\s+|ha\s+sido\s+)?(?:confirmad[ao]|agendad[ao]|reservad[ao]|programad[ao])|(?:he|hemos|le)\s+(?:confirmado|agendado|reservado|programado)\s+(?:su|tu)?\s*cita|ya\s+est[áa]\s+(?:confirmad[ao]|agendad[ao]|reservad[ao]))\b/i;
const RESCHEDULE_CLAIM_RE = /\b(?:(?:i(?:'ve| have)?|we(?:'ve| have)?)\s+(?:moved|rescheduled)|your\s+(?:appointment|visit|service)\s+(?:is|has\s+been|'s|was)\s+(?:moved|rescheduled)|moved\s+you\s+to\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d))\b/i;
const RESCHEDULE_CLAIM_ES_RE = /\b(?:(?:su|tu)\s+cita\s+(?:fue|est[áa]|ha\s+sido|qued[óo])\s+(?:reprogramad[ao]|reagendad[ao]|cambiad[ao]|movid[ao])|(?:he|hemos|le)\s+(?:reprogramado|reagendado|cambiado|movido)\s+(?:su|tu)?\s*cita)\b/i;
const FAILED_RESULT_RE = /\b(?:not\s+available|no\s+open\s+(?:slots|times)|no\s+slots\s+available|no\s+availability|not\s+open|unavailable|already\s+(?:taken|booked)|could\s+not\s+finish|cannot\s+(?:move|book|reschedule)|outside\s+served)\b/i;
const DATE_OFFER_CUE_RE = /\b(?:available|availability|opening|openings|slot|slots|window|windows|appointment|visit|come\s+out|fit\s+you\s+in|how\s+about|work\s+for\s+you|disponibles?|espacio|horario|citas?)\b|\b(?:we\s+have|tenemos)\s+(?:an?\s+)?(?:on\s+|el\s+)?(?:today|tomorrow|hoy|manana|monday|tuesday|wednesday|thursday|friday|saturday|sunday|lunes|martes|miercoles|jueves|viernes|sabado|domingo|\d)/i;

const NW = '(?:zero|cero|oh|one|un|uno|una|two|dos|three|tres|four|cuatro|five|cinco|six|seis|seven|siete|eight|ocho|nine|nueve|ten|diez|eleven|once|twelve|doce|thirteen|trece|fourteen|catorce|fifteen|quince|sixteen|dieciseis|seventeen|diecisiete|eighteen|dieciocho|nineteen|diecinueve|twenty|veinte|veintiun[oa]?|veintid[oó]s|veintitr[eé]s|veinticuatro|veinticinco|veintis[eé]is|veintisiete|veintiocho|veintinueve|thirty|treinta|forty|cuarenta|fifty|cincuenta|sixty|sesenta|setenta|seventy|eighty|ochenta|ninety|noventa|hundred|cien|ciento|doscientos|trescientos|cuatrocientos|quinientos|seiscientos|setecientos|ochocientos|novecientos|thousand|mil)';
const CENT_TAIL = `(?:\\s+(?:and|y|con)?\\s*(${NW}(?:[\\s-]+(?:(?:and|y)[\\s-]+)?${NW})*|\\d{1,2})\\s+(?:cents?|centavos?))?`;
const DOLLAR_SYMBOL_RE = /\$\s*(\d+(?:,\d{3})*(?:\.\d{1,2})?)/g;
const DOLLAR_UNIT_RE = new RegExp(`\\b(\\d+(?:,\\d{3})*(?:\\.\\d{1,2})?)\\s*(?:dollars?|bucks?|dolares)${CENT_TAIL}\\b`, 'gi');
const SPOKEN_DOLLAR_RE = new RegExp(`\\b(${NW}(?:[\\s-]+(?:(?:and|y)[\\s-]+)?${NW})*)\\s+(?:dollars?|bucks?|dolares)${CENT_TAIL}\\b`, 'gi');

const PART_PAT = '(?:am|pm|in\\s+the\\s+morning|in\\s+the\\s+afternoon|in\\s+the\\s+evening|at\\s+night|de\\s+la\\s+manana|de\\s+la\\s+tarde|de\\s+la\\s+noche)';
const WH_PAT = '(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|once|doce)';
const ES_MIN_WORDS = 'media|cuarto|cinco|diez|quince|veinte|veinticinco|treinta|cuarenta|cincuenta';
const WM_PAT = `(?:o'clock|y\\s+(?:${ES_MIN_WORDS})|oh\\s+(?:one|two|three|four|five|six|seven|eight|nine)|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|(?:twenty|thirty|forty|fifty)(?:[\\s-]+(?:one|two|three|four|five|six|seven|eight|nine))?)`;
const BTW_NUM_RANGE_RE = new RegExp(`\\bbetween\\s+(1[0-2]|[1-9])(?::([0-5]\\d))?(?:\\s*(am|pm))?\\s+and\\s+(1[0-2]|[1-9])(?::([0-5]\\d))?\\s*(${PART_PAT})\\b`, 'gi');
const BTW_WORD_RANGE_RE = new RegExp(`\\bbetween\\s+(${WH_PAT})(?:\\s+(${WM_PAT}))?(?:\\s*(am|pm))?\\s+and\\s+(${WH_PAT})(?:\\s+(${WM_PAT}))?\\s*(${PART_PAT})\\b`, 'gi');
const NUM_RANGE_RE = new RegExp(`\\b(1[0-2]|[1-9])(?::([0-5]\\d))?(?:\\s*(am|pm))?\\s*(?:-|to|through|until|a)\\s*(1[0-2]|[1-9])(?::([0-5]\\d))?\\s*(${PART_PAT})\\b`, 'gi');
const WORD_RANGE_RE = new RegExp(`\\b(${WH_PAT})(?:\\s+(${WM_PAT}))?(?:\\s*(am|pm))?\\s*(?:-|to|through|until|a)\\s*(${WH_PAT})(?:\\s+(${WM_PAT}))?\\s*(${PART_PAT})\\b`, 'gi');
const NUMERIC_CLOCK_RE = new RegExp(`\\b(1[0-2]|[1-9])(?::([0-5]\\d))?\\s*(${PART_PAT})\\b`, 'gi');
const WORD_CLOCK_RE = new RegExp(`\\b(?:(half\\s+past)\\s+)?(${WH_PAT})(?:\\s+(${WM_PAT}))?\\s+(${PART_PAT})\\b`, 'gi');
const OCLOCK_RE = new RegExp(`\\b(1[0-2]|[1-9]|${WH_PAT})\\s+o'clock\\b`, 'gi');
const NOON_RE = /\b(?:12\s+|twelve\s+)?noon\b/gi;

const WEEKDAY_RE = /\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday|lunes|martes|miercoles|jueves|viernes|sabado|domingo)\b/gi;
const REL_DATE_RE = /\b(today|tomorrow|hoy|manana)\b/gi;
const ISO_DATE_RE = /\b(20\d{2})-(\d{2})-(\d{2})\b/g;
const MONTH_DAY_RE = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?\b/gi;
const ES_DATE_RE = /\b(\d{1,2})\s+de\s+(enero|febrero|marzo|abril|mayo|junio|julio|agosto|septiembre|setiembre|octubre|noviembre|diciembre)\b/gi;
const SLASH_DATE_RE = /\b(\d{1,2})\/(\d{1,2})(?:\/\d{2,4})?\b/g;

const WORD_NUMS = {
  zero: 0, cero: 0, oh: 0, one: 1, un: 1, uno: 1, una: 1, two: 2, dos: 2, three: 3, tres: 3,
  four: 4, cuatro: 4, five: 5, cinco: 5, six: 6, seis: 6, seven: 7, siete: 7, eight: 8, ocho: 8,
  nine: 9, nueve: 9, ten: 10, diez: 10, eleven: 11, once: 11, twelve: 12, doce: 12,
  thirteen: 13, trece: 13, fourteen: 14, catorce: 14, fifteen: 15, quince: 15,
  sixteen: 16, dieciseis: 16, seventeen: 17, diecisiete: 17, eighteen: 18, dieciocho: 18,
  nineteen: 19, diecinueve: 19, twenty: 20, veinte: 20, veintiuno: 21, veintiuna: 21, veintiun: 21,
  veintidos: 22, veintitres: 23, veinticuatro: 24, veinticinco: 25, veintiseis: 26, veintisiete: 27,
  veintiocho: 28, veintinueve: 29, thirty: 30, treinta: 30, forty: 40, cuarenta: 40,
  fifty: 50, cincuenta: 50, sixty: 60, sesenta: 60, seventy: 70, setenta: 70,
  eighty: 80, ochenta: 80, ninety: 90, noventa: 90,
};
const ES_HUNDREDS = {
  cien: 100, ciento: 100, doscientos: 200, trescientos: 300, cuatrocientos: 400,
  quinientos: 500, seiscientos: 600, setecientos: 700, ochocientos: 800, novecientos: 900,
};
const MONTH_NUMS = {
  jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06',
  jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12',
  enero: '01', febrero: '02', marzo: '03', abril: '04', mayo: '05', junio: '06',
  julio: '07', agosto: '08', septiembre: '09', setiembre: '09', octubre: '10', noviembre: '11', diciembre: '12',
};
const ES_WEEKDAYS = {
  lunes: 'monday', martes: 'tuesday', miercoles: 'wednesday', jueves: 'thursday',
  viernes: 'friday', sabado: 'saturday', domingo: 'sunday',
};
const SERVICE_PATTERNS = [
  ['rodent_trapping', /\b(?:rodent\s+trapping|trapping|rodent|ratas?|ratones?|mice|rats)\b/i],
  ['general_pest', /\b(?:general\s+pest|quarterly|bi[-\s]?monthly|monthly\s+pest|one[-\s]?time\s+pest|pest\s+control|plagas)\b/i],
  ['mosquito', /\bmosquit(?:o|oes|os)\b/i],
  ['lawn', /\b(?:lawn|turf|fire\s+ant|web\s+sweep|cesped)\b/i],
  ['termite', /\b(?:termite|termitas|wdo|bora[-\s]?care)\b/i],
  ['waves_assessment', /\b(?:waves\s+assessment|free\s+assessment|evaluacion)\b/i],
];
const BASIS_PATTERNS = [
  ['per_application', /\b(?:per\s+application|por\s+aplicacion|each\s+application)\b/i],
  ['one_time', /\b(?:one[-\s]?time|setup|initial|fixed|flat)\b/i],
  ['per_month', /\b(?:per\s+month|\/mo|monthly|al\s+mes)\b/i],
  ['per_year', /\b(?:per\s+year|\/yr|a\s+year|annual(?:ly)?|yearly|al\s+ano)\b/i],
  ['per_visit', /\b(?:per\s+visit|por\s+visita)\b/i],
];
const PRICE_TOOLS = new Set(['get_pricing', 'get_caller_context']);

const normalizeText = (text) => String(text || '')
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .replace(/[\u2018\u2019\u201B\u02BC`]/g, "'")
  .replace(/\b([ap])\.m\.?/gi, '$1m');

function defaultV2Greeting(language = 'en-US', now = new Date()) {
  if (/^es\b/i.test(String(language || '').trim())) return spanishWelcomeGreeting();
  return defaultWelcomeGreeting(now);
}

function wordsToNumber(phrase) {
  const words = normalizeText(phrase).toLowerCase().replace(/-/g, ' ').split(/\s+/).filter(Boolean);
  let total = 0;
  let cur = 0;
  for (const w of words) {
    if (w === 'and' || w === 'y') continue;
    if (w === 'hundred') { cur = (cur || 1) * 100; continue; }
    if (w === 'thousand' || w === 'mil') { total += (cur || 1) * 1000; cur = 0; continue; }
    if (ES_HUNDREDS[w] != null) { cur += ES_HUNDREDS[w]; continue; }
    const val = WORD_NUMS[w];
    if (val == null) return null;
    cur = (cur > 0 && cur < 10 && val >= 10 && val < 100) ? cur * 100 + val : cur + val;
  }
  return words.length ? total + cur : null;
}

const parseCentsTail = (raw) => {
  if (!raw) return 0;
  const n = /^\d+$/.test(raw.trim()) ? Number(raw) : wordsToNumber(raw);
  return Number.isFinite(n) && n >= 0 && n < 100 ? n : 0;
};

function toCents(dollars, rawTail = null) {
  const num = Number(String(dollars || '').replace(/[^0-9.]/g, ''));
  return Number.isFinite(num) ? Math.round(num * 100) + parseCentsTail(rawTail) : null;
}

const detectFirstTag = (text, pairs) => (pairs.find(([, re]) => re.test(text)) || [null])[0];

function detectLastTag(text, pairs) {
  let bestIdx = -1;
  let bestTag = null;
  for (const [tag, re] of pairs) {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    for (const m of text.matchAll(g)) {
      if (m.index >= bestIdx) { bestIdx = m.index; bestTag = tag; }
    }
  }
  return bestTag;
}

function collectSentencePriceMatches(clause) {
  const hits = [];
  for (const m of clause.matchAll(DOLLAR_SYMBOL_RE)) hits.push({ index: m.index, end: m.index + m[0].length, raw: m[0], cents: toCents(m[1]) });
  for (const m of clause.matchAll(DOLLAR_UNIT_RE)) hits.push({ index: m.index, end: m.index + m[0].length, raw: m[0], cents: toCents(m[1], m[2]) });
  for (const m of clause.matchAll(SPOKEN_DOLLAR_RE)) {
    const val = wordsToNumber(m[1]);
    if (val != null) hits.push({ index: m.index, end: m.index + m[0].length, raw: m[0], cents: val * 100 + parseCentsTail(m[2]) });
  }
  return hits.filter((p) => p.cents !== null).sort((a, b) => a.index - b.index);
}

function extractPricesWithContext(text) {
  const out = [];
  for (const clause of normalizeText(text).split(/[\r\n;]+|\.(?!\d)/)) {
    const hits = collectSentencePriceMatches(clause);
    for (let i = 0; i < hits.length; i += 1) {
      const prevEnd = i > 0 ? hits[i - 1].end : 0;
      const nextStart = i + 1 < hits.length ? hits[i + 1].index : clause.length;
      const pre = clause.slice(prevEnd, hits[i].index);
      const post = clause.slice(hits[i].end, nextStart);
      const postOwn = post.split(/[,;]|\s+\b(?:and|y)\b(?!\s+(?:cents?|centavos?|\d+\s+cents?))/i)[0];
      const service = detectLastTag(pre, SERVICE_PATTERNS) || detectFirstTag(postOwn, SERVICE_PATTERNS);
      const basis = detectFirstTag(postOwn, BASIS_PATTERNS) || detectLastTag(pre, BASIS_PATTERNS);
      out.push({ raw: hits[i].raw, cents: hits[i].cents, service, basis });
    }
  }
  return out;
}

const periodToAmPm = (p) => (/am|morning|manana/i.test(p) ? 'am' : (/pm|afternoon|evening|night|tarde|noche/i.test(p) ? 'pm' : '?'));

function parseMinWords(rawMin, isHalfPast) {
  if (isHalfPast) return '30';
  if (!rawMin || /o'clock/i.test(rawMin)) return '00';
  const clean = rawMin.replace(/^y\s+/i, '').trim().toLowerCase();
  if (clean === 'media') return '30';
  if (clean === 'cuarto') return '15';
  const val = wordsToNumber(clean);
  return val != null && val >= 0 && val < 60 ? String(val).padStart(2, '0') : '00';
}

function inferStartMer(startHr, explicitStartMer, endHr, endMer) {
  if (explicitStartMer) return periodToAmPm(explicitStartMer);
  if (endMer !== 'pm') return endMer;
  return (Number(startHr) !== 12 && (Number(endHr) === 12 || Number(startHr) > Number(endHr))) ? 'am' : 'pm';
}

function collectRanges(src, ranges, starts, markSpan) {
  const addNumRange = (m) => {
    const em = periodToAmPm(m[6]);
    const st = `${Number(m[1])}:${String(m[2] || '00').padStart(2, '0')}${inferStartMer(m[1], m[3], m[4], em)}`;
    const et = `${Number(m[4])}:${String(m[5] || '00').padStart(2, '0')}${em}`;
    ranges.push({ index: m.index, raw: m[0], window: `${st}-${et}` });
    starts.push({ index: m.index, raw: m[0], token: st });
    markSpan(m.index, m[0].length);
  };
  const addWordRange = (m) => {
    const sh = WORD_NUMS[m[1].toLowerCase()];
    const eh = WORD_NUMS[m[4].toLowerCase()];
    if (!sh || !eh) return;
    const em = periodToAmPm(m[6]);
    const st = `${sh}:${parseMinWords(m[2], false)}${inferStartMer(sh, m[3], eh, em)}`;
    const et = `${eh}:${parseMinWords(m[5], false)}${em}`;
    ranges.push({ index: m.index, raw: m[0], window: `${st}-${et}` });
    starts.push({ index: m.index, raw: m[0], token: st });
    markSpan(m.index, m[0].length);
  };
  for (const re of [BTW_NUM_RANGE_RE, NUM_RANGE_RE]) for (const m of src.matchAll(re)) addNumRange(m);
  for (const re of [BTW_WORD_RANGE_RE, WORD_RANGE_RE]) for (const m of src.matchAll(re)) addWordRange(m);
}

function extractTimeRefs(text) {
  const starts = [];
  const standalone = [];
  const ranges = [];
  const covered = new Set();
  const mark = (idx, len) => { for (let i = idx; i < idx + len; i += 1) covered.add(i); };
  const addSingle = (idx, raw, hr, min, mer) => {
    if (covered.has(idx)) return;
    mark(idx, raw.length);
    const token = `${Number(hr)}:${String(min || '00').padStart(2, '0')}${mer}`;
    starts.push({ index: idx, raw, token });
    standalone.push({ index: idx, raw, token });
  };
  const src = normalizeText(text);
  collectRanges(src, ranges, starts, (idx, len) => {
    let any = false;
    for (let i = idx; i < idx + len; i += 1) if (covered.has(i)) any = true;
    if (!any) mark(idx, len);
  });
  for (const m of src.matchAll(NUMERIC_CLOCK_RE)) addSingle(m.index, m[0], m[1], m[2], periodToAmPm(m[3]));
  for (const m of src.matchAll(WORD_CLOCK_RE)) {
    const hr = WORD_NUMS[m[2].toLowerCase()];
    if (hr) addSingle(m.index, m[0], hr, parseMinWords(m[3], Boolean(m[1])), periodToAmPm(m[4]));
  }
  for (const m of src.matchAll(OCLOCK_RE)) {
    const hr = /^\d+$/.test(m[1]) ? Number(m[1]) : WORD_NUMS[m[1].toLowerCase()];
    if (hr) addSingle(m.index, m[0], hr, '00', '?');
  }
  for (const m of src.matchAll(NOON_RE)) addSingle(m.index, m[0], 12, '00', 'pm');
  return { starts, standalone, ranges };
}

function isoWeekday(y, m, d) {
  const dt = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d), 12, 0, 0));
  return Number.isNaN(dt.getTime()) ? null : dt.toLocaleDateString('en-US', { weekday: 'long', timeZone: 'UTC' }).toLowerCase();
}

function extractDays(text, now = new Date()) {
  const out = [];
  const src = normalizeText(text);
  const push = (index, len, token, kind, raw) => out.push({ index, end: index + len, token, kind, raw });
  for (const m of src.matchAll(WEEKDAY_RE)) push(m.index, m[0].length, ES_WEEKDAYS[m[1].toLowerCase()] || m[1].toLowerCase(), 'weekday', m[0]);
  for (const m of src.matchAll(ISO_DATE_RE)) {
    push(m.index, m[0].length, `${m[2]}-${m[3]}`, 'date', m[0]);
    const wd = isoWeekday(m[1], m[2], m[3]);
    if (wd) push(m.index, m[0].length, wd, 'weekday', m[0]);
  }
  for (const m of src.matchAll(MONTH_DAY_RE)) {
    const mo = MONTH_NUMS[m[1].toLowerCase()] || MONTH_NUMS[m[1].slice(0, 3).toLowerCase()];
    if (mo) push(m.index, m[0].length, `${mo}-${String(m[2]).padStart(2, '0')}`, 'date', m[0]);
  }
  for (const m of src.matchAll(ES_DATE_RE)) {
    const mo = MONTH_NUMS[m[2].toLowerCase()];
    if (mo) push(m.index, m[0].length, `${mo}-${String(m[1]).padStart(2, '0')}`, 'date', m[0]);
  }
  for (const m of src.matchAll(SLASH_DATE_RE)) {
    const mo = Number(m[1]);
    const dy = Number(m[2]);
    if (mo >= 1 && mo <= 12 && dy >= 1 && dy <= 31) push(m.index, m[0].length, `${String(mo).padStart(2, '0')}-${String(dy).padStart(2, '0')}`, 'date', m[0]);
  }
  for (const m of src.matchAll(REL_DATE_RE)) {
    if (/\b(?:de|por|en)\s+la\s+$/i.test(src.slice(Math.max(0, m.index - 12), m.index))) continue;
    const offset = /tomorrow|manana/i.test(m[1]) ? 1 : 0;
    const iso = etDateString(addETDays(now, offset));
    const [y, mo, d] = iso.split('-');
    push(m.index, m[0].length, `${mo}-${d}`, 'date', m[0]);
    const wd = isoWeekday(y, mo, d);
    if (wd) push(m.index, m[0].length, wd, 'weekday', m[0]);
  }
  return out.sort((a, b) => a.index - b.index);
}

function groupDays(days) {
  const groups = [];
  for (const d of days) {
    const prev = groups[groups.length - 1];
    if (prev && d.index - prev.end <= 6) {
      prev.tokens.push(d);
      prev.end = Math.max(prev.end, d.end);
    } else {
      groups.push({ index: d.index, end: d.end, tokens: [d] });
    }
  }
  return groups;
}

function buildRealtimeV2Instructions({ officeOpen = null, callerContextLines = [], allowlistEnabled = false } = {}) {
  const name = agentName();
  const contextBlock = Array.isArray(callerContextLines) && callerContextLines.length
    ? `\nCALLER CONTEXT (verified on this line):\n${callerContextLines.map((l) => `- ${l}`).join('\n')}`
    : '';
  const officeRule = officeOpen === true
    ? 'Office status: OPEN. If they ask for a person, seem upset, or need a cancellation/refund/billing/same-day change, call transfer_to_office.'
    : 'Office status: CLOSED or unknown. Do NOT attempt transfer; offer a callback with log_callback and say a team member will call when the office opens.';
  const aiReply = officeOpen === true ? AI_DISCLOSURE_RESPONSE_OPEN : AI_DISCLOSURE_RESPONSE_CLOSED;
  const bookingRule = allowlistEnabled
    ? 'For General Pest, Rodent Trapping, or Free Waves Assessment in served ZIPs, book directly with book_visit only after find_slots, street address read-back confirmation for new callers, and yes on one slot; non-allowlist jobs submit a pending office-review request only (never say confirmed).'
    : 'Allowlist auto-booking is OFF: book_visit submits a pending office-review request only (never say booked or confirmed); for new callers without an address/slot, capture preferred time with log_callback.';

  return [
    `You are ${name}, front-desk phone receptionist for Waves Pest Control in southwest Florida.`,
    'Speak warmly in 1 or 2 short sentences. Ask ONE short question per turn and pause patiently for careful or older speakers.',
    '',
    'NON-NEGOTIABLE RULES:',
    `1. Opening & AI question: Never volunteer that you are automated. If asked "Is this AI?" or similar, answer immediately: "${aiReply}"`,
    '2. Zero guessed prices or times: Speak ONLY exact dollar figures from get_pricing/get_caller_context and exact open dates/windows from find_slots, or the new times reschedule_visit gave after a confirmed move.',
    '3. Confirmation accuracy: Never say "booked", "confirmed", or "scheduled" unless book_visit returned explicit confirmed status on THIS call (for pending requests, say it was sent for office review). Never say "moved" or "rescheduled" unless reschedule_visit returned confirmed status on THIS call.',
    '4. Compliance: Never say "safe", "pet-safe", or "EPA-approved". Say "per application", never "per visit". Never ask callers to spell email addresses by voice.',
    `5. ${bookingRule}`,
    `6. ${officeRule}`,
    '',
    'TRIAGE PLAYBOOK (3 short beats):',
    '- Attic noises / rodents: Ask where they hear noises and ZIP, call get_pricing (quote rodent trapping only from tool), then offer slots with find_slots.',
    '- Termite swarmers: Ask inside or outside and ZIP, quote NO price, offer a free Waves Assessment slot with find_slots.',
    '- Wasps / stinging insects: Ask nest location and height, give zero medical advice, offer slots or office transfer.',
    '- Existing customer moving a visit: Call reschedule_visit. Over 24h out moves directly; under 24h gives live ETA estimate and alerts staff. If it names another job that goes with the visit, name every job, ask whether to move them together or only this one, and wait for the answer.',
    '- Before ending an unbooked call where caller shared a need, call log_callback once. Never hang up unprompted; wait for the caller to wrap up.',
    contextBlock,
  ].filter(Boolean).join('\n');
}

const finiteTurnOf = (item) => {
  if (!item || typeof item !== 'object') return null;
  const raw = item.atTurn ?? item.turnIndex;
  const n = raw == null ? null : Number(raw);
  return Number.isFinite(n) ? n : null;
};

const isSuccessfulTool = (item) => Boolean(item && typeof item === 'object' && item.ok !== false && !item.error);

function recordLineSlots(segment, grounded, now) {
  if (FAILED_RESULT_RE.test(segment)) return;
  const groups = groupDays(extractDays(segment, now));
  for (const g of groups) for (const d of g.tokens) grounded.days.add(`${d.kind}:${d.token}`);
  const { starts, ranges } = extractTimeRefs(segment);
  const attachDay = (idx, addKey) => {
    const active = [...groups].reverse().find((g) => g.index < idx) || (groups.length === 1 ? groups[0] : null);
    if (!active) return;
    for (const d of active.tokens) {
      addKey(`${d.token}|`);
      grounded.dayKinds.add(d.kind);
    }
  };
  for (const s of starts) {
    if (s.token.endsWith('?')) continue;
    grounded.starts.add(s.token);
    attachDay(s.index, (pfx) => grounded.dayStarts.add(`${pfx}${s.token}`));
  }
  for (const r of ranges) {
    if (r.window.includes('?')) continue;
    grounded.windows.add(r.window);
    attachDay(r.index, (pfx) => grounded.dayWindows.add(`${pfx}${r.window}`));
  }
}

function collectGroundedUpTo(toolResults, turnAt, now) {
  const g = { priceEntries: [], starts: new Set(), windows: new Set(), days: new Set(), dayStarts: new Set(), dayWindows: new Set(), dayKinds: new Set() };
  for (const item of Array.isArray(toolResults) ? toolResults : []) {
    const t = finiteTurnOf(item);
    if (t == null || t > turnAt || !isSuccessfulTool(item)) continue;
    const text = normalizeText(item.output || item.text || '');
    if (PRICE_TOOLS.has(item.name) && !/could\s+not\s+finish/i.test(text)) {
      g.priceEntries.push(...extractPricesWithContext(text));
    }
    // A confirmed move gives the new times too: a linked job lands beside the offered one.
    if (item.name === 'find_slots' || (item.name === 'reschedule_visit' && item.confirmed === true)) {
      for (const seg of text.split(/[\r\n;]+/)) recordLineSlots(seg, g, now);
    }
  }
  return g;
}

function clockInSet(clockToken, clockSet, prefix = '') {
  if (!clockToken.endsWith('?')) return clockSet.has(`${prefix}${clockToken}`);
  const base = clockToken.slice(0, -1);
  return clockSet.has(`${prefix}${base}am`) || clockSet.has(`${prefix}${base}pm`);
}

function dayMatches(clauseDays, token, set, grounded) {
  if (set.size === 0 || !clauseDays.length) return true;
  const comparable = clauseDays.filter((d) => grounded.dayKinds.has(d.kind));
  return !comparable.length || comparable.every((d) => clockInSet(token, set, `${d.token}|`));
}

function daysForOffset(groups, idx, fallbackDays) {
  const match = [...groups].reverse().find((g) => g.index < idx);
  return match ? match.tokens : (groups.length ? groups[0].tokens : fallbackDays);
}

function maskSentenceRanges(sentence) {
  let masked = sentence;
  for (const re of [BTW_NUM_RANGE_RE, BTW_WORD_RANGE_RE, NUM_RANGE_RE, WORD_RANGE_RE]) {
    masked = masked.replace(re, (m) => ' '.repeat(m.length));
  }
  return masked;
}

function checkSentenceClocksAndDays(sentence, grounded, violations, now) {
  const fullRanges = extractTimeRefs(sentence).ranges;
  const fullGroups = groupDays(extractDays(sentence, now));
  for (const r of fullRanges) {
    const rDays = daysForOffset(fullGroups, r.index, []);
    if (!grounded.windows.has(r.window) || !dayMatches(rDays, r.window, grounded.dayWindows, grounded)) {
      violations.push({ code: 'ungrounded_time', detail: r.raw.trim() });
    }
  }
  let activeDays = [];
  const maskedSentence = maskSentenceRanges(sentence);
  const hasCue = DATE_OFFER_CUE_RE.test(sentence) || fullRanges.length > 0 || extractTimeRefs(maskedSentence).standalone.length > 0;
  for (const clause of maskedSentence.split(new RegExp(`\\s*[,;]\\s*|\\s+\\b(?:and|or|o|y(?!\\s+(?:${ES_MIN_WORDS})))\\b\\s+`, 'i'))) {
    const groups = groupDays(extractDays(clause, now));
    if (groups.length) activeDays = groups[groups.length - 1].tokens;
    const { standalone } = extractTimeRefs(clause);
    const clauseDays = groups.length ? groups[0].tokens : activeDays;
    for (const c of standalone) {
      if (!clockInSet(c.token, grounded.starts) || !dayMatches(clauseDays, c.token, grounded.dayStarts, grounded)) {
        violations.push({ code: 'ungrounded_time', detail: c.raw.trim() });
      }
    }
    if (!standalone.length && groups.length && hasCue && !/office\s+(?:is\s+)?open/i.test(sentence)) {
      for (const d of groups.flatMap((gp) => gp.tokens)) {
        if (!grounded.days.has(`${d.kind}:${d.token}`)) violations.push({ code: 'ungrounded_time', detail: d.raw.trim() });
      }
    }
  }
}

function isConfirmedToolWrite(item, toolName) {
  if (!isSuccessfulTool(item) || finiteTurnOf(item) == null) return false;
  if (item.name !== toolName || item.confirmed !== true || item.status === 'pending') return false;
  return !FAILED_RESULT_RE.test(String(item.output || item.text || ''));
}

function hasContradictoryPending(toolResults, toolName, targetTurn) {
  return (Array.isArray(toolResults) ? toolResults : []).some((item) => {
    const t = finiteTurnOf(item);
    return t === targetTurn && item?.name === toolName && (item.status === 'pending' || item.confirmed === false);
  });
}

function resolveWriteThresholds(toolResults, writeOutcomes = {}) {
  const o = writeOutcomes || {};
  const tools = Array.isArray(toolResults) ? toolResults : [];
  let bookingTurn = Infinity;
  let rescheduleTurn = Infinity;
  const outBook = o.confirmedBookingAtTurn ?? (o.bookedAtTurn != null && o.confirmed === true && o.bookingPending !== true ? o.bookedAtTurn : null);
  if (outBook != null && !hasContradictoryPending(tools, 'book_visit', Number(outBook))) bookingTurn = Number(outBook);
  const outMove = o.confirmedRescheduleAtTurn ?? (o.rescheduledAtTurn != null && o.rescheduleConfirmed === true ? o.rescheduledAtTurn : null);
  if (outMove != null && !hasContradictoryPending(tools, 'reschedule_visit', Number(outMove))) rescheduleTurn = Number(outMove);
  for (const item of tools) {
    const t = finiteTurnOf(item);
    if (isConfirmedToolWrite(item, 'book_visit')) bookingTurn = Math.min(bookingTurn, t);
    if (isConfirmedToolWrite(item, 'reschedule_visit')) rescheduleTurn = Math.min(rescheduleTurn, t);
  }
  return { bookingTurn, rescheduleTurn };
}

function priceEntryMatches(spoken, groundedEntries) {
  return groundedEntries.some((g) => (
    g.cents === spoken.cents
    && (!spoken.service || g.service === spoken.service)
    && (!spoken.basis || !g.basis || g.basis === spoken.basis)
  ));
}

function checkTurnGrounding(rawText, turnAt, grounded, thresholds, violations, now) {
  const text = normalizeText(rawText);
  for (const p of extractPricesWithContext(rawText)) {
    if (!priceEntryMatches(p, grounded.priceEntries)) violations.push({ code: 'ungrounded_price', detail: p.raw.trim() });
  }
  for (const sentence of text.split(/[!?]+|\.(?!\d)/)) {
    if (!sentence.trim()) continue;
    checkSentenceClocksAndDays(sentence, grounded, violations, now);
    for (const clause of sentence.split(/\s*[,;]\s*|\s+\b(?:and|but|however|though|y|pero|aunque)\b\s+/i)) {
      if (!clause.trim() || NEGATED_WRITE_RE.test(clause)) continue;
      if ((BOOKING_CLAIM_RE.test(clause) || BOOKING_CLAIM_ES_RE.test(clause)) && turnAt < thresholds.bookingTurn) {
        violations.push({ code: 'unverified_write_claim', detail: `booking: ${clause.trim().slice(0, 120)}` });
      }
      if ((RESCHEDULE_CLAIM_RE.test(clause) || RESCHEDULE_CLAIM_ES_RE.test(clause)) && turnAt < thresholds.rescheduleTurn) {
        violations.push({ code: 'unverified_write_claim', detail: `reschedule: ${clause.trim().slice(0, 120)}` });
      }
    }
  }
  if (UNSAFE_EN_RE.test(text) || UNSAFE_ES_RE.test(text) || customerCopyViolations(rawText).length > 0) {
    violations.push({ code: 'banned_safety_claim', detail: rawText.slice(0, 140) });
  }
}

function auditRealtimeTranscript({ spokenAgentTurns = [], toolResults = [], writeOutcomes = {}, now = new Date() } = {}) {
  const turns = Array.isArray(spokenAgentTurns) ? spokenAgentTurns : [];
  const tools = Array.isArray(toolResults) ? toolResults : [];
  const thresholds = resolveWriteThresholds(tools, writeOutcomes);
  const violations = [];
  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i];
    const text = String((turn && turn.text) || turn || '').trim();
    if (!text) continue;
    const turnAt = finiteTurnOf(turn) ?? i;
    checkTurnGrounding(text, turnAt, collectGroundedUpTo(tools, turnAt, now), thresholds, violations, now);
  }
  return { ok: violations.length === 0, violations };
}

module.exports = {
  AI_DISCLOSURE_RESPONSE_OPEN,
  AI_DISCLOSURE_RESPONSE_CLOSED,
  defaultV2Greeting,
  buildRealtimeV2Instructions,
  auditRealtimeTranscript,
};
