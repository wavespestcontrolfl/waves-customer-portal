// client/src/lib/rodent-trapping-short-form.js
//
// What the rodent trapping short form works out for the technician: the typed
// record it sends, and what it reads from the note (signs seen, trap work, and the
// sentences the report quotes). The note is read on the phone with plain phrases,
// never a paid AI call, by the same rules as the termite forms (termite-short-form.js):
// a denied, doubtful or planned mention stays blank, and everything read is shown
// and can be tapped off.
import shortForm from '../../../shared/rodent-trapping-short-form.json';
import { SETUP_INCOMPATIBLE_TRAP_ACTIONS } from './typed-findings-rules';
import { stationAutoCounts, stationCheckEntry } from './station-checks';
import { DENIED_BEFORE, OTHER_DAY, clausesOf, namesStated, reportLines, sentencesOf } from './termite-short-form';

export const RODENT_TRAPPING_TYPE = 'rodent_trapping';
// A visit booked with sealing or cleanup records that work too, on its own fields.
export const isRodentTrappingShortFormKey = (key) => shortForm.serviceKeys.includes(String(key || ''));

export const TRAP_VISITS = [
  { value: 'set', label: 'Setting traps' },
  { value: 'check', label: 'Checking traps' },
  { value: 'out', label: 'Taking traps out' },
];
export const RODENTS = [
  { value: 'Roof rat', label: 'Roof rat' },
  { value: 'Norway rat', label: 'Norway rat' },
  { value: 'House mouse', label: 'House mouse' },
  { value: 'Mixed', label: 'More than one' },
  { value: 'Unknown', label: 'Not sure' },
];
// The report's 0-5 activity score.
export const ACTIVITY_LEVELS = [
  { value: 0, label: 'None' },
  { value: 2, label: 'Low' },
  { value: 3, label: 'Medium' },
  { value: 4, label: 'High' },
];
// The counts each kind of visit asks, by the form's answer.
export const TRAP_COUNTS = {
  set: [{ key: 'set', label: 'Traps set' }],
  check: [{ key: 'checked', label: 'Traps checked' }, { key: 'caught', label: 'Caught' }],
  out: [{ key: 'out', label: 'Traps taken out' }, { key: 'caught', label: 'Caught' }],
};
const CHECK_KEYS = ['rodent_trapping_followup', 'rodent_trap_check_additional'];
/** The visit the sheet opens on: a check when it is booked as one or traps are on the property's map. */
export const expectedTrapVisit = (serviceKey, priorTraps) => (CHECK_KEYS.includes(serviceKey) || priorTraps > 0 ? 'check' : '');

// ── the note ────────────────────────────────────────────────────────────────
const EVIDENCE = [
  ['Droppings', /\bdroppings?\b|\bfeces\b/i],
  ['Urine staining', /\burine\b/i],
  ['Gnaw marks', /\bgnaw(?:ed|ing|s)?\b|\bchew(?:ed|ing)?\s+marks?\b/i],
  ['Rub marks / grease trails', /\brub\s+marks?\b|\bgrease\s+(?:marks?|trails?)\b/i],
  ['Nesting material', /\bnest(?:s|ing)?\b/i],
  ['Odor', /\bodou?rs?\b|\bsmells?\b/i],
  ['Burrows / runways', /\bburrows?\b|\brunways?\b/i],
  ['Damaged insulation / wiring / stored items', /\b(?:damaged|chewed|torn)\s+(?:up\s+)?(?:the\s+)?(?:insulation|wir(?:es?|ing))\b|\b(?:insulation|wir(?:es?|ing))\s+(?:(?:is|was|were)\s+)?(?:damaged|chewed|torn)\b/i],
];
const COUNT_WORD = '(?:\\d+|an?|one|two|three|four|five|six|some|another)';
const TRAP_WORK = [
  ['Traps reset', new RegExp(`\\bre-?set\\b[^,]*\\btraps?\\b|\\btraps?\\s+(?:(?:was|were)\\s+)?re-?set\\b|^\\s*re-?set(?:\\s+(?:and|then|all|them|it|both|${COUNT_WORD}))*\\s*$`, 'i')],
  ['Traps moved', new RegExp(`\\b(?:moved|relocated|repositioned)\\b[^,]*\\btraps?\\b|\\b(?:moved|relocated|repositioned)\\s+(?:them|${COUNT_WORD})\\b(?!\\s+(?!traps?\\b|to\\b|from\\b|into\\b|over\\b)\\w)|\\btraps?\\s+(?:were\\s+)?(?:moved|relocated|repositioned)\\b`, 'i')],
  ['Traps replaced', /\breplaced\s+(?!(?:the\s+|all\s+(?:the\s+)?)?(?:baits?|lures?|peanut))[^,]*\btraps?\b|\btraps?\s+(?:were\s+)?replaced\b/i],
  ['New traps added', new RegExp(`\\b(?:added|set|put\\s+out|placed|installed)\\s+(?:${COUNT_WORD}\\s+)?(?:more|new|extra|additional)\\s+(?:\\w+\\s+)?traps?\\b|\\badded\\s+${COUNT_WORD}\\s+(?:\\w+\\s+)?traps?\\b`, 'i')],
  ['Bait/lure refreshed', /\bre-?baited\b|\b(?:refreshed|replaced|changed|freshened|added)\s+(?:the\s+|all\s+(?:the\s+)?|some\s+)?(?:new\s+|fresh\s+)?(?:baits?|lures?|peanut\s+butter)\b/i],
  ['Damaged or missing traps found', /\b(?:damaged|broken|missing)\s+(?:snap\s+)?traps?\b|\btraps?\s+(?:(?:is|are|was|were)\s+)?(?:damaged|broken|missing)\b/i],
  ['Exterior inspection completed', /\b(?:checked|inspected|walked)\s+(?:around\s+)?(?:the\s+)?(?:whole\s+)?(?:outside|exterior|perimeter)\b/i],
];
// "Reset the garage door" and "moved them" out of the way are not trap work: these two
// count only in a sentence about traps or a catch.
const NEEDS_TRAPS = ['Traps reset', 'Traps moved'];
const ABOUT_TRAPS = /\btraps?\b|\bcaught\b/i;
const ALL_REMOVED = 'All traps removed (final check)';

// "Checked the attic and found droppings" finds them: the search ends where a finding
// or a piece of work starts. What was denied or planned before it still counts.
const NEW_WORK = /(?<!\btraps?\s)(?<!\b(?:was|were)\s)(?=\b(?:found|saw|noticed|noted|caught|re-?set|re-?baited|refreshed|moved|replaced|added)\b)/i;
function statementsOf(clause) {
  let held = false;
  return clause.split(NEW_WORK).map((part) => {
    const statement = held ? `no ${part}` : part;
    held = held || DENIED_BEFORE.test(part) || OTHER_DAY.test(part);
    return statement;
  });
}

// A sentence the report quotes about the traps or the rodents: one that says plainly
// what was seen, caught or set today.
const SEEN = new RegExp([
  ...EVIDENCE.map(([, phrase]) => phrase.source),
  '\\b(?:caught|captured?|captures|activity)\\b', '\\bdead\\s+(?:rats?|mouse|mice|rodents?)\\b',
  '\\b(?:set|placed|put|installed|added|moved)\\b.*\\btraps?\\b', '\\btraps?\\s+(?:are|were|set|placed)\\b',
  '\\b(?:gaps?|holes?|entry\\s+points?|openings?)\\b',
].join('|'), 'i');
const saysToday = (sentence) => !OTHER_DAY.test(sentence) && clausesOf(sentence).some((clause) => {
  const match = SEEN.exec(clause);
  if (!match) return false;
  const before = clause.slice(0, match.index);
  return !DENIED_BEFORE.test(before) && !/\bnothing\b/i.test(before);
});

/** What the note plainly says: signs, trap work, and the lines the report quotes. `off` holds what the tech tapped off. */
export function readTrappingNote(note, off = new Set()) {
  const statementsIn = (sentences) => sentences.flatMap(clausesOf).flatMap(statementsOf);
  const sentences = sentencesOf(note);
  const statements = statementsIn(sentences);
  const onTraps = namesStated(statementsIn(sentences.filter((sentence) => ABOUT_TRAPS.test(sentence))), TRAP_WORK);
  const work = namesStated(statements, TRAP_WORK).filter((name) => !NEEDS_TRAPS.includes(name) || onTraps.includes(name));
  const kept = (names) => names.filter((name) => !off.has(name));
  const { found, advice, refused } = reportLines(note, saysToday);
  return { evidence: kept(namesStated(statements, EVIDENCE)), work: kept(work), found: kept(found), advice: kept(advice), refused };
}

/** The trap work this visit can record: traps going out today cannot have been reset or moved. */
export const workFor = (visit, work) => (visit === 'set' ? work.filter((name) => !SETUP_INCOMPATIBLE_TRAP_ACTIONS.includes(name)) : work);

// ── the traps on the map ────────────────────────────────────────────────────
// `traps` is hooks/useTrapMap.js. Marks are for traps being checked: ones going out today have none yet.
const marksCount = (visit, traps) => visit !== 'set' && !traps.declined;
const someTapped = (traps) => traps.inspectionOnly && traps.checkedCount > 0;

/**
 * The counts the map gives, under what the tech typed. On a finished visit every trap on the map
 * was set or checked unless marked No access, as on the full form. An inspection only counts just
 * the traps tapped, which is also all the server keeps, so there the map's count stands.
 */
export function countsWithMap(counts, visit, traps) {
  if (!traps.pinned.length || traps.declined) return counts;
  if (traps.inspectionOnly && (visit !== 'check' || !someTapped(traps))) return counts;
  const { traps_checked: checked } = stationAutoCounts({
    program: 'trapping', activeKeys: traps.pinned.map((trap) => trap.id), statuses: marksCount(visit, traps) ? traps.statuses : {},
    visitOutcome: traps.inspectionOnly ? 'inspection_only' : 'completed', isExplicit: (id) => Object.hasOwn(traps.statuses, id),
  });
  if (someTapped(traps)) return { ...counts, checked };
  return { set: checked, checked, ...counts };
}

/** The counts to ask for: not the one the tapped traps give. */
export const countsAsked = (visit, traps) => (TRAP_COUNTS[visit] || []).filter((item) => !(item.key === 'checked' && someTapped(traps)));

/**
 * The completion's `termiteStations` (the one registry holds stations and traps). Every trap goes
 * only when the tech's count is the map's own; any other count says nothing of which traps, so
 * only the ones tapped go.
 */
export function trapEntries(counts, visit, traps) {
  const statuses = marksCount(visit, traps) ? traps.statuses : {};
  const key = { set: 'set', check: 'checked' }[visit];
  const whole = !traps.inspectionOnly && !traps.declined && !!key
    && countsWithMap(counts, visit, traps)[key] === countsWithMap({}, visit, traps)[key];
  return traps.pinned.filter((trap) => whole || Object.hasOwn(statuses, trap.id)).map((trap) => stationCheckEntry(trap.id, statuses));
}

// ── the record ──────────────────────────────────────────────────────────────
/** Digits only, as the server takes a count. */
export const countText = (value) => String(value || '').replace(/\D/g, '').slice(0, 4);

/** The typed rodent_trapping record. Anything the tech did not say is left out. `heard` is readTrappingNote's. */
export function trappingFindings({ visit, counts, rodent, heard, priorTraps = null }) {
  const count = (key) => (TRAP_COUNTS[visit].some((item) => item.key === key) ? counts[key] || '' : '');
  // Traps known to be left behind: not all of them came out.
  const allOut = visit === 'out' && !(count('out') && priorTraps > Number(count('out')));
  const work = [...workFor(visit, heard.work), ...(allOut ? [ALL_REMOVED] : [])];
  const values = {
    species: rodent,
    evidence_observed: heard.evidence.join(', '),
    trap_visit_type: visit === 'set' ? 'Initial setup' : 'Follow-up check',
    traps_checked: count('set') || count('checked'),
    captures: count('caught'),
    traps_removed: count('out'),
    trap_actions: work.join(', '),
    trap_activity_locations: heard.found.join(' '),
  };
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== ''));
}
