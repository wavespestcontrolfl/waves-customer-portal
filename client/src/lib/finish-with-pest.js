// client/src/lib/finish-with-pest.js
//
// A pest visit and the same stop's rodent and termite bait station visits finished on one Complete service sheet
// (GATE_FINISH_PEST_AND_BAIT, owner 2026-12-24; GATE_FINISH_PEST_AND_TERMITE, owner 2026-12-26). They stay separate
// visits: each has its own completion, record, price and invoice. The pest visit is sent first; each bait station visit
// then names it (`finishedWith`), and the server puts its results on the pest report (services/finished-together.js).
import { fastCompleteSheetFor } from './dispatchCompletionRouting';
import { wrapUpSheetFields } from './completion-billing-facts';
import { isFastCompleteReportEligible, reportFlowFields } from './pest-fast-complete';
import { saysTrapWork } from './rodent-trapping-short-form';
import { stationStatusLabel } from './station-checks';
import { saysTermitesTreated } from './termite-short-form';
import { assessmentSheetService } from '../pages/tech/assessmentSheetService';
import { lawnSheetService } from '../pages/tech/lawnSheetService';
import { shortFormSheetService } from '../pages/tech/shortFormSheetService';
import { treeShrubSheetService } from '../pages/tech/treeShrubSheetService';

const pick = (row, ...keys) => keys.map((key) => row?.[key]).find((value) => value != null) ?? null;
const stopOf = (row) => [
  pick(row, 'customerId', 'customer_id'), pick(row, 'technicianId', 'technician_id'),
  pick(row, 'scheduledDate', 'scheduled_date')?.slice(0, 10), pick(row, 'propertyId'),
];
// The same customer, technician, day and address, each of the first three known.
function sameStop(a, b) {
  const [left, right] = [stopOf(a), stopOf(b)];
  return left.slice(0, 3).every(Boolean) && left.every((value, i) => value === right[i]);
}

// Each kind of station visit a pest visit's sheet also finishes: its word, and the products that are its own. Every other
// product is the pest visit's.
const categoryOf = (product) => String(product?.category || '').trim().toLowerCase();
const STATION_VISITS = {
  rodent_bait_station: { word: 'Rodent', takes: (product) => categoryOf(product) === 'rodenticide' },
  // A termiticide is also sprayed on a pest visit, so of those only bait counts.
  termite_bait_station: {
    word: 'Termite',
    takes: (product) => /^termite /.test(categoryOf(product)) || (categoryOf(product) === 'termiticide' && /\bbait\b/i.test(product.name || '')),
  },
};
export const STATION_VISIT_TYPES = Object.keys(STATION_VISITS);
/** A visit finished as its own sheet's form on a page of a stop's sheet (owner 2027-01-01): its own completion, record, price and invoice. */
export const LAWN = 'lawn';
export const TREE_SHRUB = 'tree_shrub';
// What says work was done today, where the word alone may be a sighting ("mosquitoes were bad") or a plan ("recommend a termite
// inspection"). `did`: a verb with its object, good from any part of the sentence. `job`: the work by its name, where nothing before
// it in the sentence denies, plans or dates it. `never`: words that make the whole sentence another visit's.
const LIST = "(?:(?:[\\w'’-]+(?: [\\w'’-]+)?, )*[\\w'’-]+(?: [\\w'’-]+)?,? (?:and|&) (?:the )?)?";
const NOT_TODAY = "\\b(?:no|not|never|without|unable|except|(?:all|everything) but|if|(?:did|could|was|is|has|had|have|does|do|were|ca|wo)n['’]?t|recommend\\w*|suggest\\w*|should|will|would|could|needs?|needed|wants?|wanted|ask\\w*|interested|too \\w+ for|out of time|offer\\w*|quot\\w*|schedul\\w*|declin\\w*|cancel\\w*|next|last|previous|prior|since|after|already|saw|found|customers?|homeowners?|owners?|neighbou?rs?|county|they)\\b";
const NOT_AFTER = "(?![^,;]*\\b(?:last|previous|yesterday|ago)\\b)(?! (?:(?:is|was|were|are|has|have|been) )*(?:bad|not|due|will|would|should|to be|needs?|needed|scheduled|rescheduled|postponed|cancell?ed|pushed|rained out|on hold|for next|recommended|next|tomorrow|later|stays?|still|(?:is|was|were|are|has|could|did)n['’]?t)\\b)";
const workSaid = ({ did, job, never = '(?!)' }) => new RegExp(
  `^(?!.*(?:${never}))(?:(?:.*(?:[,;:]|\\b(?:and|but|so|then)\\b))?(?:(?!${NOT_TODAY}|[,;]).)*\\b(?:${did})|(?:(?!${NOT_TODAY}).)*\\b(?:${job}))\\b${NOT_AFTER}`, 'i',
);
const MOSQUITOES = 'mosquito(?:e?s)?\\b(?! (?:was|were|are|is) (?!done|finished))';

export const LAWN_RESERVICE = 'lawn_reservice';
export const ASSESSMENT = 'assessment';
// In page order. The lawn is last: its Confirm photos takes the place of Done. Each kind's key is the sheet it opens
// (fastCompleteSheetFor). `named`: what a technician says of it. `sentAs`: as its own sheet sends it, which a saved copy is opened and refused by.
const FORM_VISITS = {
  rodent_trapping: {
    word: 'Trapping', serviceOf: shortFormSheetService, sentAs: { serviceLine: 'rodent' },
    named: { test: saysTrapWork },
  },
  termite_treatment: {
    word: 'Termite treatment', serviceOf: shortFormSheetService, sentAs: { serviceLine: 'termite' },
    // A pest visit also foams a void, so the words alone are not enough.
    named: { test: saysTermitesTreated },
  },
  termite_inspection: {
    word: 'Termite inspection', serviceOf: shortFormSheetService, sentAs: { serviceLine: 'termite' },
    named: workSaid({
      did: `inspected (?:[\\w'’-]+ ){0,7}for (?:[\\w'’-]+ ){0,3}termites?|(?:did|finished|completed) (?:the )?${LIST}termite inspection`,
      job: 'termite inspections?',
      // A bait station check is that visit's.
      never: '\\b(?:stations?|bait\\w*|trelona)\\b',
    }),
  },
  mosquito: {
    word: 'Mosquito', serviceOf: shortFormSheetService, sentAs: { sheet: 'mosquito', serviceLine: 'mosquito' },
    named: workSaid({
      did: [
        `(?:sprayed|treated|fogged|misted) (?:(?!for )[\\w'’-]+ ){0,7}for (?:the )?${LIST}${MOSQUITOES}`,
        `(?:sprayed|treated|fogged|misted) (?:the )?${MOSQUITOES}`,
        `(?:did|finished|completed) (?:with )?(?:the )?${LIST}${MOSQUITOES}`,
        "(?:put|dropped|added|placed|used|tossed|applied|threw) (?:(?!and )[\\w'’-]+ ){0,6}(?:dunks?|larvicide)",
      ].join('|'),
      job: 'mosquito (?:spray(?:ing)?|treatment|service|visit|barrier|fogging|misting|application)|mosquito(?:e?s)? (?:and \\w+ )?(?:(?:is|are|was|were|all) )*(?:done|finished)|larvicid\\w*|dunks?',
    }),
  },
  [TREE_SHRUB]: {
    word: 'Tree & shrub', serviceOf: treeShrubSheetService, sentAs: { serviceLine: 'tree_shrub' },
    // "Ants on the palm" is the pest visit's, so a plant counts only as what was fed or drenched.
    named: /\btrees?\s*(?:and|&|\+)\s*shrubs?\b|\b(?:fed|fertili[sz]\w*|drench\w*)\s+(?:\w+\s+){0,2}(?:trees?|shrubs?|palms?|hedges?|ornamentals?)\b/i,
  },
  // Internal: the customer gets no text for it, so it takes none of the stop's text, pay link or card choices (`noText`).
  [ASSESSMENT]: {
    word: 'Assessment', serviceOf: assessmentSheetService, sentAs: { sheet: 'assessment' }, noText: true,
    named: /\bassess(?:ed|ments?)\b/i,
  },
  // Free, so its text carries no pay link, whatever the stop's other visits send (`noPayLink`).
  [LAWN_RESERVICE]: {
    word: 'Lawn re-service', serviceOf: shortFormSheetService, sentAs: { serviceLine: 'lawn' }, noPayLink: true,
    named: /\b(?:lawn|turf|weeds?)\s+(?:re-?\s?service|call-?\s?back)\b|\b(?:re-?\s?serviced?|call-?\s?back)\s+(?:(?:on|for|of)\s+)?(?:the\s+)?(?:lawn|turf|weeds?)\b/i,
  },
  [LAWN]: {
    word: 'Lawn', serviceOf: lawnSheetService, sentAs: { sheet: 'lawn_visit', serviceLine: 'lawn' },
    named: /\b(?:lawn|turf|sedge|weeds?|fertili[sz]\w*)\b/i,
  },
};
export const FORM_VISIT_TYPES = Object.keys(FORM_VISITS);
export const isFormVisit = (type) => FORM_VISIT_TYPES.includes(type);
/** Such a visit's name on its page of the sheet. */
export const formWord = (type) => FORM_VISITS[type].word;
/** How such a visit's completion is sent and saved on the device. */
export const sentAsOf = (type) => FORM_VISITS[type]?.sentAs;
/** A station visit's name on its page of the sheet. */
export const stationWord = (type) => STATION_VISITS[type].word;

// What a technician says of each kind, and of a visit that was not done.
const NAMED = {
  rodent_bait_station: /\b(?:rodents?|rats?|mice|mouse|contrac|bait (?:box(?:es)?|blocks?))\b/i,
  termite_bait_station: /\b(?:termites?|trelona)\b/i,
  ...Object.fromEntries(Object.entries(FORM_VISITS).map(([type, { named }]) => [type, named])),
};
const STATIONS = /\bstations?\b/i;
const TRAP_TALK = /traps?\b|\btrapp(?:ed|ing)\b|\bcaught\b/i;
// "Trenched for termites" and a rat in a trap name no station.
function saidFor(type, sentence) {
  if (type === 'termite_bait_station' && NAMED.termite_inspection.test(sentence)) return '';
  if (type === 'rodent_bait_station' && TRAP_TALK.test(sentence)) return sentence.replace(/\b(?:rodents?|rats?|mice|mouse)\b/gi, '');
  return type === 'termite_bait_station' && !STATIONS.test(sentence) && saysTermitesTreated(sentence) ? sentence.replace(/\btermites?\b/gi, '') : sentence;
}
// "Recommend an assessment" and "no lawn re-service today" are not work done. What comes before is read back to the last comma.
const PLANNED = /\b(?:no|not|never|without|unable|if|recommend\w*|suggest\w*|should|will|would|could|needs?|needed|wants?|wanted|ask\w*|interested|offer\w*|quot\w*|schedul\w*|book\w*|declin\w*|cancel\w*|next|last|previous|since|after|before)\b|n['’]t\b/i;
const LATER = /\b(?:next|last|previous|yesterday|tomorrow|later|ago|due|needs?|needed|wants?|not|recommended|scheduled|rescheduled|postponed|pushed|rained out|on hold|declined|cancell?ed)\b|n['’]t\b/i;
function saysDone(named, sentence) {
  const said = named.exec(sentence);
  if (!said) return false;
  const before = sentence.slice(0, said.index).split(/[,;]|\b(?:but|then)\b/).pop();
  return !PLANNED.test(before) && !LATER.test(sentence.slice(said.index).split(/[,;]/)[0]);
}
// "Fertilized the palms" names no lawn. Nor does "did the lawn re-service" or "assessed the lawn", with that visit there too.
// With no other lawn visit there, any lawn work is the re-service's.
function namesForm(type, sentence, beside) {
  const assessed = beside.includes(ASSESSMENT) && NAMED[ASSESSMENT].test(sentence);
  const others = type === LAWN && beside.includes(LAWN_RESERVICE) ? [TREE_SHRUB, LAWN_RESERVICE] : [TREE_SHRUB];
  const lawn = assessed ? '' : others.reduce((said, other) => said.replace(NAMED[other], ''), sentence);
  if (type === LAWN) return NAMED[LAWN].test(lawn);
  if (![ASSESSMENT, LAWN_RESERVICE, TREE_SHRUB].includes(type)) return NAMED[type].test(saidFor(type, sentence));
  return saysDone(NAMED[type], sentence) || (type === LAWN_RESERVICE && !beside.includes(LAWN) && saysDone(NAMED[LAWN], lawn));
}
const NOT_DONE = /\b(?:did ?n[o'’]?t|could ?n[o'’]?t|could not)\s+(?:do|get to|finish|service)\b|\bskip(?:ped|ping)?\b|\bnot done\b/i;

/** Whether the note says this visit was done. "Station 3" with no kind named is about every station visit there. `beside`: the kinds at the stop. */
export function noteNamesVisit(type, note, beside = []) {
  const others = STATION_VISIT_TYPES.filter((other) => other !== type);
  return String(note || '').split(/[.!?\n]+/).some((sentence) => !NOT_DONE.test(sentence)
    && (namesForm(type, sentence, beside) || (!isFormVisit(type) && STATIONS.test(sentence) && !others.some((other) => NAMED[other].test(sentence)))));
}

/** Rodent bait goes on the rodent bait station visit, termite bait on the termite one. */
export const isStationProduct = (type, product) => STATION_VISITS[type].takes(product);

/** The open bait station visits a pest visit's sheet also finishes: one of each kind (two of a kind: neither). */
export function baitVisitsFor(row, rows, options) {
  if (!isFastCompleteReportEligible(row)) return [];
  const found = (rows || []).filter((other) => other.id !== row.id && other.finishWithPestEnabled === true
    && sameStop(row, other) && !other.activeStagedHold
    && fastCompleteSheetFor(other, options) === 'pest');
  return STATION_VISIT_TYPES.map((type) => found.filter((other) => other.completionProfile.findingsType === type))
    .filter((ofKind) => ofKind.length === 1).map(([bait]) => bait);
}

const openBeside = (row, rows) => (rows || []).filter((other) => other.id !== row.id && sameStop(row, other) && !other.activeStagedHold);
// One visit of each kind that has a page (two of a kind: neither).
const oneOfEach = (rows, options) => FORM_VISIT_TYPES.map((type) => ({ type, ofKind: rows.filter((other) => fastCompleteSheetFor(other, options) === type) }))
  .filter(({ ofKind }) => ofKind.length === 1).map(({ type, ofKind }) => ({ type, visit: ofKind[0] }));
const formService = ({ type, visit }) => ({ ...FORM_VISITS[type].serviceOf(visit), typedType: type });

// Who leads a stop: a plain pest visit (the bait station visits join its report), then any other visit that opens the pest
// sheet (it has no page to be), then these. The lawn never does: it is the last page.
const LEADS = [TREE_SHRUB, 'termite_treatment', 'rodent_trapping', 'mosquito', 'termite_inspection'];
function leadPlace(row, options) {
  const kind = fastCompleteSheetFor(row, options);
  if (kind === 'pest') return isFastCompleteReportEligible(row) ? 0 : 1;
  return LEADS.includes(kind) ? LEADS.indexOf(kind) + 2 : Infinity;
}

// Of two that open the pest sheet, the first on the schedule leads. Two of another kind: neither.
function leadsStop(row, rows, options) {
  const place = leadPlace(row, options);
  const at = (visit) => rows.findIndex(({ id }) => id === visit.id);
  return place !== Infinity && openBeside(row, rows).every((other) => {
    const theirs = leadPlace(other, options);
    return theirs > place || (theirs === place && place < 2 && at(row) < at(other));
  });
}

/** The other open visits with a page that this visit's sheet also finishes: none unless it leads its stop. */
export const formVisitsFor = (row, rows, options) => (leadsStop(row, rows, options) ? oneOfEach(openBeside(row, rows), options) : []);

// What the sheet's cards call this visit's own: by its kind only when both kinds are on the sheet.
function titlesOf(type, several) {
  if (!several) return {};
  const { word } = STATION_VISITS[type];
  return { stationsTitle: `${word} bait stations`, baitTitle: `${word} bait used` };
}

/** `alsoFinish` for a sheet of its own that leads a stop: one of each other kind there. A visit that does not lead its stop opens alone. */
export function visitsBeside(row, rows, options) {
  const forms = formVisitsFor(row, rows, options);
  return forms.length ? { alsoFinish: forms.map(formService) } : {};
}

/** `alsoFinish` for the pest sheet: each other visit of the stop as its own sheet is given it, or nothing. Only a plain pest visit takes the bait stations. */
export function alsoFinishFields(row, rows, options) {
  if (!leadsStop(row, rows, options)) return {};
  const visits = baitVisitsFor(row, rows, options);
  const forms = formVisitsFor(row, rows, options);
  if (!visits.length && !forms.length) return {};
  return {
    alsoFinish: [...visits.map((bait) => ({
      ...wrapUpSheetFields(bait),
      ...reportFlowFields(bait, options),
      id: bait.id,
      serviceType: pick(bait, 'service_type', 'serviceType'),
      // Its map is open on its own page.
      mapInPage: true,
      ...titlesOf(bait.completionProfile.findingsType, visits.length > 1),
      // Checked against the live visit, as the pest visit is: a row that moved must not be finished here.
      routedCustomerId: pick(bait, 'customerId', 'customer_id'),
      routedScheduledDate: pick(bait, 'scheduledDate', 'scheduled_date'),
      routedPropertyId: bait.propertyId,
      routedAddress: typeof bait.address === 'string' ? bait.address : null,
      routedServiceType: bait.serviceTypeRaw ?? null,
      routedServiceKey: bait.completionProfile.serviceKey || null,
      completionInvoiceAlreadySent: !!bait.completionInvoiceAlreadySent,
    })), ...forms.map(formService)],
  };
}

/** What the technician marked on the stations, for the report writer. */
export function stationObservations(checks, total, installed = false, program = 'rodent') {
  if (!checks) return [];
  // Put in on this visit from the plan (server/services/station-plan.js): the bait visit's own section says so once it is saved.
  if (installed) return [];
  const flagged = checks.filter((check) => check.status !== 'ok')
    .map((check) => `${program === 'termite' ? 'Termite' : 'Rodent'} bait station ${check.number}: ${stationStatusLabel(check.status, program).toLowerCase()}`);
  const rest = total - flagged.length;
  return [...flagged, ...(rest > 0 ? [`${rest} ${flagged.length ? 'other ' : ''}${program} bait station${rest === 1 ? '' : 's'} checked and OK`] : [])];
}

// The customer's text and pay link choices are made once, for every visit.
const SHARED_FIELDS = ['backfill', 'sendCompletionSms', 'includePayLink', 'customerInteraction', 'visitOutcome'];

/** The own body of a visit with a page, with who was home and the text, pay link and card choices made once for the stop. The review ask and the tip are the pest visit's. */
function formBodyOf(type, own, { canSkipCard, body }, skip) {
  const { reviewTiming: _timing, techTips: _tips, ...kept } = body;
  const { noText, noPayLink } = FORM_VISITS[type];
  const taken = noText ? ['backfill'] : ['backfill', 'sendCompletionSms', 'includePayLink', 'customerInteraction'];
  const shared = Object.fromEntries(taken.filter((key) => key in own).map((key) => [key, own[key]]));
  return { ...kept, ...shared, ...(noPayLink ? { includePayLink: false } : {}), ...skip(canSkipCard), requestReview: false };
}

/**
 * The one body the sheet builds, as those the server takes: `own` the pest visit's, `baits` one for each bait station
 * visit, `forms` the visits' with a page of their own, by kind. `alsoFinish` is what the sheet recorded for them; a sheet with none sends its body unchanged.
 */
export function splitBothBodies({ alsoFinish, ...own }) {
  if (!alsoFinish) return { own, baits: [], forms: {} };
  const { hostId, canSkipCard, hostPayLinkOff, visits, forms = {} } = alsoFinish;
  const isOf = (ids) => (product) => ids.includes(String(product.productId));
  const isBait = isOf(visits.flatMap(({ baitIds }) => baitIds));
  const text = own.reportNote?.text || own.technicianNotes;
  // The one saved-card choice goes to each visit that would charge a card; the server refuses it on one that would not.
  const { skipCardCharge, ...rest } = own;
  const skip = (can) => (can && skipCardCharge ? { skipCardCharge } : {});
  return {
    own: { ...rest, ...(hostPayLinkOff ? { includePayLink: false } : {}), ...skip(canSkipCard), products: own.products.filter((product) => !isBait(product)) },
    baits: visits.map(({ canSkipCard: baitCanSkip, visitIdentity, baitIds, noPesticide, fields }) => ({
      ...Object.fromEntries(SHARED_FIELDS.filter((key) => key in own).map((key) => [key, own[key]])),
      ...skip(baitCanSkip),
      ...(visitIdentity ? { expectedVisit: visitIdentity } : {}),
      products: own.products.filter(isOf(baitIds)),
      areasServiced: [],
      technicianNotes: text,
      reportDraftBase: text,
      requestReview: false,
      ...noPesticide,
      ...fields,
      finishedWith: hostId,
    })),
    forms: Object.fromEntries(Object.entries(forms).map(([type, form]) => [type, formBodyOf(type, own, form, skip)])),
  };
}
