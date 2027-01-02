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
import { ownPartOf } from './shared-note';
import { DENIED_BEFORE, OTHER_DAY, clausesOf, namesStated, reportLines, sentencesOf } from './termite-short-form';

export const RODENT_TRAPPING_TYPE = 'rodent_trapping';
// A visit booked with sealing or cleanup records that work too, on its own fields.
export const isRodentTrappingShortFormKey = (key) => shortForm.serviceKeys.includes(String(key || ''));

// The rodents a note can name; one it does not name is on the record as not known.
const RODENTS = [
  ['Roof rat', /\broof\s+rats?\b/i],
  ['Norway rat', /\bnorway\s+rats?\b/i],
  ['House mouse', /\b(?:mouse|mice)\b(?!\s+(?:snap\s+)?traps?\b)/i],
];
const speciesFrom = (names) => (names.length > 1 ? 'Mixed' : names[0] || 'Unknown');
// The counts a check asks for when the map has no traps to count.
const CHECK_COUNTS = [{ key: 'checked', label: 'Traps checked' }, { key: 'caught', label: 'Caught' }];
const CHECK_KEYS = ['rodent_trapping_followup', 'rodent_trap_check_additional'];
/**
 * Whether traps go out today ('set') or are checked: a check when it is booked as one, when traps
 * are already on the property's map, or when an earlier visit left traps out (`trapsOut`, from the
 * server). An inspection only sets nothing, so it is never a setup, which has to count its traps. Traps
 * put back in inventory (`trapsUsed` below zero) were out before today, so that is a check too.
 */
export const trapVisitFor = ({ serviceKey, priorTraps, trapsOut, trapsUsed = 0 }) => (
  trapsOut || trapsUsed < 0 || priorTraps > 0 || CHECK_KEYS.includes(serviceKey) ? 'check' : 'set');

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
  ['All traps removed (final check)', /\b(?:removed|pulled|picked\s+up|collected|took\s+out|taken\s+out)\s+all\s+(?:of\s+)?(?:the\s+|our\s+)?(?:\w+\s+)?traps?\b|\b(?:took|pulled)\s+all\s+(?:of\s+)?(?:the\s+|our\s+)?(?:\w+\s+)?traps?\s+out\b|\ball\s+(?:of\s+)?(?:the\s+)?(?:\w+\s+)?traps?\s+(?:were\s+)?(?:removed|pulled|picked\s+up|collected|taken\s+out)\b/i],
  ['Exterior inspection completed', /\b(?:checked|inspected|walked)\s+(?:around\s+)?(?:the\s+)?(?:whole\s+)?(?:outside|exterior|perimeter)\b/i],
];
// "Reset the garage door" and "moved them" out of the way are not trap work: these two
// count only in a sentence about traps or a catch.
const NEEDS_TRAPS = ['Traps reset', 'Traps moved'];
const ABOUT_TRAPS = /\btraps?\b|\bcaught\b/i;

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

/** What the note plainly says: the rodents, signs, trap work, and the lines the report quotes. `off` holds what the tech tapped off. */
export function readTrappingNote(note) {
  const statementsIn = (sentences) => sentences.flatMap(clausesOf).flatMap(statementsOf);
  const sentences = sentencesOf(note);
  const statements = statementsIn(sentences);
  const onTraps = namesStated(statementsIn(sentences.filter((sentence) => ABOUT_TRAPS.test(sentence))), TRAP_WORK);
  const work = namesStated(statements, TRAP_WORK).filter((name) => !NEEDS_TRAPS.includes(name) || onTraps.includes(name));
  const { found, advice, refused } = reportLines(note, saysToday);
  return { rodents: namesStated(statements, RODENTS), evidence: namesStated(statements, EVIDENCE), work, found, advice, refused };
}

// ── a note the stop's visits share ──────────────────────────────────────────
// A pest visit's monitors and a plumber's trap are not rodent traps.
const NOT_RODENT = 'glue|glue\\s?boards?|sticky|(?:cock)?roach(?:es)?|ants?|(?:fruit\\s)?fly|flies|gnats?|insects?|(?:bed\\s?)?bugs?|spiders?|moths?|pheromone|monitor(?:ing)?|mosquito(?:es)?|wasps?|fleas?|ticks?|light|p|drain|grease|sink|lint';
const TRAPS = new RegExp([
  `(?<!\\b(?:${NOT_RODENT})[\\s-]+)\\b(?:snap\\s?)?traps?\\b(?!\\s+for\\s+(?:the\\s+)?(?:\\w+\\s+)?(?:${NOT_RODENT})\\b)`,
  '\\btrapp(?:ed|ing)\\b(?!\\s+(?:moisture|water|air|heat|debris))',
].join('|'), 'i');
const NO_TRAP_WORK = /\b(?:(?:did|could|was|were)\s?n[o'’]?t|unable\s+to|no\s+time\s+(?:to|for))\b|\bnot\s+(?:checked|set|reset|placed|done)\b|\bno\s+(?:\w+\s+)?traps?\s+(?:set|placed|out|needed|checked)\b/i;
const NOT_TODAY_BEFORE = /\b(?:recommend\w*|suggest\w*|should|will|plan(?:s|ned|ning)?|needs?|wants?|asked|quot\w*|discuss\w*|no\s+access|out\s+of\s+time|too\s+\w+\s+for|follow[-\s]?up|return(?:ing)?|com(?:e|ing)\s+back|declin\w*|offer\w*|next\s+(?:visit|time|week)|(?:customer|homeowner|owner|tenant)s?\s+(?:has|had|have|set|put|bought|uses?))\b/i;

const ANOTHER_DAY = "(?:next|last)\\s+(?:week|visit|time|month|year|\\w+day)(?!['’]s)|yesterday|tomorrow";
const ANOTHER_DAY_BEFORE = new RegExp(`\\b(?:${ANOTHER_DAY}|going\\s+to|gonna|would|could|if|previously|earlier)\\b`, 'i');
// "Next week, check the traps": the day belongs to what follows it.
const DAY_FIRST = new RegExp(`\\b(${ANOTHER_DAY}),`, 'gi');
const WORKED_ON = /\b(?:(?:re-?)?(?:checked|set|placed|baited)|put|installed|added|moved|relocated|replaced|inspected|serviced|removed|pulled|collected|emptied|cleaned)\b/i;
// "Checked the traps we set last week" checked them today.
const SET_EARLIER = /\b(?:from|since)\s+(?:the\s+|our\s+|my\s+)?last\s+\w+|(?:\b(?:that|which)\s+(?:(?:we|i|were|was)\s+)*|^\s*(?:(?:we|i)\s+)?)(?:set|placed|put\s+out|installed|left)\b.*?\b(?:last\s+\w+|yesterday|ago)\b/i;
// What follows the traps puts the work on another day: "traps will be checked", "traps were checked last week". After work
// that was done ("set traps to be checked next week") only a day of its own does.
function onAnotherDay(before, after) {
  const [about] = after.split(/\b(?:and|then|so|while)\b/i);
  if (!WORKED_ON.test(before)) return OTHER_DAY.test(about);
  return /^\s*(?:next|tomorrow|later)\b|\b(?:last|yesterday|ago)\b/i.test(about.replace(SET_EARLIER, ' '));
}

/** Whether the sentence says this visit's traps were worked on today: not ones skipped, planned, done before or the customer's own, nor an insect's. */
export const saysTrapWork = (sentence) => sentence.replace(DAY_FIRST, '$1').split(/,|\bbut\b/i).some((clause) => {
  const match = TRAPS.exec(clause);
  if (!match || NO_TRAP_WORK.test(clause)) return false;
  const before = clause.slice(0, match.index);
  return ![NOT_TODAY_BEFORE, ANOTHER_DAY_BEFORE].some((phrase) => phrase.test(before)) && !onAnotherDay(before, clause.slice(match.index + match[0].length));
});

// The stop's other visits: a roach's droppings are not a rodent's, and the trapping report does not quote them.
const OTHER_VISITS = /\b(?:ants?|(?:cock)?roach(?:es)?|spiders?|webs?|wasps?|bees?|fleas?|ticks?|silverfish|earwigs?|millipedes?|insects?|bugs?|mosquito(?:e?s)?|termites?|stations?|lawn|turf|grass|weeds?|sedge|palms?|trees?|shrubs?|hedges?|(?:glue|sticky)\s+(?:traps?|boards?))\b/i;
const RODENT = /\b(?:rats?|mouse|mice|rodents?)\b/i;

const THIS_VISIT = new RegExp(`${RODENT.source}|${TRAPS.source}`, 'i');

/** readTrappingNote for a note that is also about the stop's other visits: what is about them is left out. */
export const readTrappingStopNote = (note) => readTrappingNote(ownPartOf(note, { own: THIS_VISIT, others: OTHER_VISITS }));

/** The trap work this visit can record: traps going out today cannot have been reset or moved. */
export const workFor = (visit, work) => (visit === 'set' ? work.filter((name) => !SETUP_INCOMPATIBLE_TRAP_ACTIONS.includes(name)) : work);

// ── the traps on the map ────────────────────────────────────────────────────
// `traps` is hooks/useTrapMap.js. Marks are for traps being checked: ones going out today have none yet.
const marksOf = (visit, traps) => (visit === 'set' ? {} : traps.statuses);

/**
 * The visit's counts: the map's when it has traps, else what the tech typed. Every trap on
 * the map was set or checked unless marked No access, as on the full form.
 */
export function countsWithMap(typed, visit, traps) {
  if (!traps.pinned.length) return { ...typed, set: typed.used };
  const { traps_checked: count } = stationAutoCounts({
    program: 'trapping', activeKeys: traps.pinned.map((trap) => trap.id), statuses: marksOf(visit, traps),
  });
  return { [visit === 'set' ? 'set' : 'checked']: count };
}

/** The counts a check asks for: none once the map has traps, or while it loads. */
export const countsAsked = (visit, traps) => (visit === 'set' || traps.pinned.length || traps.state === 'loading' ? [] : CHECK_COUNTS);

/**
 * The label of the one box for the Victor traps this visit took from inventory, below zero when it put some back; ''
 * for no box. A setup counts its traps on the map once they are placed there.
 */
export function trapsUsedLabel(visit, traps) {
  if (traps.state === 'loading') return '';
  if (visit === 'check') return 'Victor traps';
  return traps.pinned.length ? '' : 'Traps set';
}

/** The completion's `termiteStations` (the one registry holds stations and traps): every trap. */
export function trapEntries(visit, traps) {
  const statuses = marksOf(visit, traps);
  return traps.pinned.map((trap) => stationCheckEntry(trap.id, statuses));
}

// ── the record ──────────────────────────────────────────────────────────────
/** Digits only, as the server takes a count. */
export const countText = (value) => String(value || '').replace(/\D/g, '').slice(0, 4);

/** What was typed in the traps box: up to two digits, with a minus for traps put back. */
export const trapsUsedText = (value) => (/^\s*[-−–]/.test(value) ? '-' : '') + countText(value).slice(0, 2);
export const trapsUsedOf = (text) => Number(text) || 0;

/** The typed rodent_trapping record. Anything the tech did not say is left out. `heard` is readTrappingNote's. */
export function trappingFindings({ visit, counts, heard }) {
  const values = {
    species: speciesFrom(heard.rodents),
    evidence_observed: heard.evidence.join(', '),
    trap_visit_type: visit === 'set' ? 'Initial setup' : 'Follow-up check',
    traps_checked: (visit === 'set' ? counts.set : counts.checked) || '',
    captures: (visit === 'check' && counts.caught) || '',
    trap_actions: workFor(visit, heard.work).join(', '),
    trap_activity_locations: heard.found.join(' '),
  };
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== ''));
}
