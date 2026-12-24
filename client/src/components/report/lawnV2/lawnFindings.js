// The lawn web report's plain-words story (owner 2026-12-24): what we found, what we did about it, the headline, the
// walk-on rule, the photo note and the water line. Fixed sentences (shared/lawn-report-story-copy.json) filled from the
// visit's saved data: no model call, no invented cause, and a treatment is named only when a product applied on this
// visit lists that finding as a target. Live lawn layout only; the PDF and the standard page never read this file.
import COPY from '../../../../../shared/lawn-report-story-copy.json';
import LIBRARY from '../../../../../shared/lawn-condition-findings.json';
import { isLawnFindingSelection } from '../../../lib/lawn-completion';
import { isProductApplication } from '../../../lib/product-application';
import { serviceCompletionChoicesFor } from '../../../lib/service-completion-choices';

export const STORY_COPY = COPY;

const isText = (value) => typeof value === 'string' && value.trim().length > 0;
const fill = (template, values) => template.replace(/\{(\w+)\}/g, (_, key) => values[key]);
const upperFirst = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const NAMES = /^(Virginia|Asiatic|Old World|Carolina|Cercospora)/;
const lowerFirst = (text) => (NAMES.test(text) ? text : text.charAt(0).toLowerCase() + text.slice(1));
const joinList = (items) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);
const singular = (text) => String(text || '').toLowerCase().trim().replace(/([^su])s$/, '$1');

// ── The findings a technician recorded ──────────────────────────────────────
const GROUP_KIND = {
  'Disease and fungus-like conditions': 'fungus', Sedges: 'weed', 'Broadleaf weeds': 'weed', 'Grassy weeds': 'weed', 'Insects and root-feeding pests': 'insect', 'Progress and monitoring': 'note',
};
const COLOR_FINDING = /yellowing|chlorosis|uneven color/i;
const groupNames = (label) => LIBRARY.groups.find((group) => group.label === label).findings.map((finding) => singular(finding.label.replace(/ — .*/, '')));
const SEDGES = ['sedge', ...groupNames('Sedges')];
// Routine form labels (shared/service-completion-observations.json) by id: the kind, and what a product target must name.
const ROUTINE = {
  'leaf-spots-unconfirmed': ['fungus', ['leaf spot']], 'circular-discoloration': ['fungus', ['patch', 'ring']],
  'sedge-growth': ['weed', SEDGES], 'grassy-weeds': ['weed', groupNames('Grassy weeds')], 'broadleaf-weeds': ['weed', groupNames('Broadleaf weeds')],
  'isolated-weeds': ['weed', null], 'scattered-weeds': ['weed', null],
  'yellowing-unknown': ['color', []], 'uneven-color': ['color', []], 'even-coverage': ['note', []], 'improved-condition': ['note', []],
};

const PLACE = { 'Front yard': 'in the front yard', 'Back yard': 'in the back yard', 'Left side yard': 'in the left side yard', 'Right side yard': 'in the right side yard' };
const EXTENT = { 'Isolated spot': 'An isolated spot', 'Scattered patches': 'Scattered patches', Widespread: 'Widespread' };
const where = (extent, place, fallback) => `${[EXTENT[extent] || fallback, PLACE[place]].filter(Boolean).join(' ')}.`;

function leafSpotSaw(extent, place) {
  const spots = { 'Isolated spot': 'An isolated spot', 'Scattered patches': 'Scattered patches', Widespread: 'Widespread spots' }[extent] || 'Spots';
  return `${[spots, PLACE[place]].filter(Boolean).join(' ')} that ${extent === 'Isolated spot' ? 'looks' : 'look'} like gray leaf spot, a lawn disease.`;
}

// 'Large patch — suspected' keeps its hedge as 'Possible large patch'; the other suffixes are form notes.
function plainName(label) {
  const base = label.replace(/ — .*/, '');
  return / — suspected$/.test(label) && !/^possible/i.test(base) ? `Possible ${lowerFirst(base)}` : base;
}

function libraryFinding(text) {
  const [, statement, place, extent] = /^(.*?) Location: ([^.]+)\.(?: Extent: ([^.]+)\.)?$/.exec(text) || [];
  const group = LIBRARY.groups.find(({ findings }) => findings.some((finding) => finding.statement === statement));
  if (!group) return null;
  const { label } = group.findings.find((finding) => finding.statement === statement);
  const name = plainName(label);
  const kind = COLOR_FINDING.test(label) ? 'color' : GROUP_KIND[group.label] || 'other';
  const terms = [singular(label.replace(/ — .*/, ''))];
  if (/^Gray leaf spot/.test(label)) return { title: 'Leaf spots', noun: 'leaf spots', kind, terms, saw: leafSpotSaw(extent, place) };
  if (group.label === 'Sedges') {
    return { title: `${name}, a grass-like weed`, noun: lowerFirst(name), kind, terms: /^Sedge/.test(label) ? SEDGES : terms, saw: where(extent, place, 'Seen in the lawn') };
  }
  if (kind === 'weed') return { title: name, noun: lowerFirst(name), kind, terms, saw: where(extent, place, 'Seen in the lawn') };
  const spread = extent || PLACE[place] ? ` ${upperFirst(where(extent, place, 'Seen'))}` : '';
  return { title: name, noun: lowerFirst(name), kind, terms, saw: `${statement}${spread}` };
}

function routineFinding(choice) {
  const id = choice.id.replace('lawn-observation-', '');
  const [kind, terms] = ROUTINE[id] || ['other', []];
  const name = upperFirst(id.replace(/-(unknown|unconfirmed|visible)$/, '').replace(/-/g, ' '));
  return { title: name, noun: lowerFirst(name), kind, terms, saw: choice.label };
}

const NO_ISSUES = /^No lawn issues observed this visit$/i;

// Only proven form findings print. A stored row that is neither a library selection, a routine label nor part of the
// screened form snapshot is raw note text, which no customer surface shows.
function recordedFindings(data) {
  const routine = new Map(serviceCompletionChoicesFor('lawn', 'observations').map((choice) => [choice.label, choice]));
  const observations = (data.protocol?.structuredObservations || []).filter(isText);
  const snapshot = data.protocol?.structuredObservationsProvenance === 'completion_form_snapshot';
  const titles = (data.findings || []).map((finding) => finding?.title).filter(isText);
  const all = [...new Set([...titles, ...observations].map((text) => text.trim()))].filter((text) => !NO_ISSUES.test(text));
  const proven = all.filter((text) => isLawnFindingSelection(text) || routine.has(text) || (snapshot && observations.includes(text)));
  const cards = proven.map((text) => ({
    ...((routine.has(text) ? routineFinding(routine.get(text)) : libraryFinding(text)) || { title: 'From your technician', noun: null, kind: 'note', terms: [], saw: text }),
    place: / Location: ([^.]+)\./.exec(text)?.[1],
  }));
  return { cards, texts: proven, unproven: all.length > proven.length, clear: titles.some((title) => NO_ISSUES.test(title)) };
}

// ── The products ────────────────────────────────────────────────────────────
const PURPOSE_KIND = {
  'Fungus control application': 'fungus', 'Targeted weed treatment': 'weed', 'Weed prevention application': 'prevention', 'Lawn insect control': 'insect', 'Lawn nutrient application': 'feed',
};
const CONTROL = { fungus: 'fungus control', weed: 'weed control', prevention: 'weed prevention', insect: 'insect control' };

export const isSpotTreatment = (app) => String(app?.method || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '_') === 'spot_treatment';

// The visit's zones may list only the areas serviced, so "whole lawn" needs the front, the back and both sides named.
function zonesCoverLawn(zones) {
  const labels = zones.map((zone) => String(zone?.label || '').toLowerCase()).filter((label) => !label.includes('perimeter')).join('|');
  return /front/.test(labels) && /back|rear/.test(labels) && (/\bsides\b|\bside yards\b/.test(labels) || (/left/.test(labels) && /right/.test(labels)));
}

function visitProducts(data, purposeOf) {
  const zones = data.zones || [];
  const wholeLawn = zonesCoverLawn(zones);
  return (data.applications || []).filter(isProductApplication).map((app) => ({
    app,
    kind: PURPOSE_KIND[purposeOf(app, 'lawn')] || 'other',
    targets: (app.targets || []).filter(isText).map(singular),
    areas: zones.filter((zone) => (app.zone_ids || []).includes(zone.id)).map((zone) => zone.label),
    spot: isSpotTreatment(app),
    whole: app.methodInferred !== true && !isSpotTreatment(app) && wholeLawn && new Set(app.zone_ids || []).size >= zones.length,
  }));
}

// A null term list (weeds with no name) is met by any weed product; otherwise a recorded target must name the finding.
const targetsFinding = ({ targets }, terms) => terms === null
  || targets.some((target) => terms.some((term) => target.includes(term) || (target.length > 3 && term.includes(target))));
const feedsColor = ({ kind, targets }) => kind === 'feed' && targets.some((target) => /color|chlorosis|\biron\b/.test(target));
const isMicros = ({ app }) => /micro|chelat|iron/i.test(`${app.product?.name} ${app.product?.category}`);

function colorTreatment(products) {
  const feed = products.filter(({ kind }) => kind === 'feed');
  const used = feed.filter(feedsColor);
  if (!used.length) return null;
  const full = used.some(isMicros) && feed.some((product) => product.whole && !isMicros(product));
  return full ? COPY.didFed : COPY.didFedPlain;
}

// A finding in one named yard is treated only by a product recorded in that yard.
const reachesPlace = ({ areas }, place) => !PLACE[place] || areas.includes(place) || (/side yard/.test(place) && areas.includes('Side yards'));

// Only a treatment this visit's products support is named; with no matching product the card claims nothing.
function treatmentFor(finding, products) {
  if (finding.kind === 'color') return colorTreatment(products);
  const used = CONTROL[finding.kind] ? products.filter((product) => product.kind === finding.kind && targetsFinding(product, finding.terms) && reachesPlace(product, finding.place)) : [];
  if (!used.length) return null;
  let line = COPY.didPlain;
  if (used.some(({ whole }) => whole)) line = COPY.didWhole;
  else if (used.every(({ spot }) => spot)) line = COPY.didSpot;
  return fill(line, { control: CONTROL[finding.kind], it: /[^su]s$/.test(finding.noun) ? 'them' : 'it' });
}

// ── The photo note ──────────────────────────────────────────────────────────
// "St. Augustine" is one name, not a sentence end.
const sentencesOf = (text) => String(text || '').replace(/\bSt\. (?=[A-Z])/g, 'St.\u0001').replace(/([.!?])\s+/g, '$1\u0000').split('\u0000')
  .map((sentence) => sentence.replace(/\u0001/g, ' ')).filter(isText);
const PHOTO_QUALITY = /\b(views?|photos?|images?)\b[^.]*\b(assessment|evaluation|reading)\b/i;
const JARGON = /stand density|canopy|weed pressure|color stress|captured area|turf displays/i;
const PALE = /\bpale (yellow-green|yellow|green)\b/i;
const FACTS = {
  thick: /\b(?:solid|good|strong|dense|thick|excellent)(?:\s+\w+){0,2}\s+(?:density|stand|coverage)\b|\b(?:is|looks|stays) (?:dense|thick)\b/i,
  pale: PALE,
  goodColor: /\b(?:good|strong|healthy) (?:\w+ )?color\b/i,
  blades: /\b(?:shredded|frayed|ragged)\b[^,.;]*\b(?:tips|blades)\b/i,
};
// What a photo sentence may not say beside a recorded finding of that kind.
const CONTRADICTS = {
  weed: /\b(?:minimal|few|fewer|low|little|no|limited|excellent|good|strong|clean)\b[^,.;]*\bweeds?\b|\bweeds?\b[^,.;]*\b(?:in check|under control|minimal|low)\b|\bweed-free\b/i,
  fungus: /\b(?:no|without|free of|minimal)\b[^,.;]*\b(?:disease|fung\w+|spots?|lesions?)\b/i,
  insect: /\b(?:no|without|free of|minimal)\b[^,.;]*\b(?:insects?|pests?|bugs?)\b/i,
  color: FACTS.goodColor,
  thin: FACTS.thick,
};

function says(text, fact) {
  const found = FACTS[fact].exec(text);
  return Boolean(found) && !/\b(?:no|not|without|never|less)\b[^,.;]{0,25}$/i.test(text.slice(0, found.index));
}

function plainFacts(text, { grass, kinds }) {
  const pale = says(text, 'pale') ? `pale ${PALE.exec(text)[1].toLowerCase()}` : null;
  const blades = says(text, 'blades');
  const lines = [];
  if (says(text, 'thick') && !kinds.has('thin')) lines.push(fill(COPY.thick, { grass }));
  if (pale) lines.push(fill(blades ? COPY.paleBlades : COPY.pale, { color: pale }));
  else if (says(text, 'goodColor') && !kinds.has('color')) lines.push(COPY.goodColor);
  if (blades && !pale) lines.push(COPY.blades);
  return lines;
}

// Technical or contradicting sentences become the plain facts they hold; every other sentence stays as saved.
function photoNote(summary, facts) {
  const contradicts = (text) => [...facts.kinds].some((kind) => CONTRADICTS[kind]?.test(text));
  const all = sentencesOf(summary).filter((text) => !PHOTO_QUALITY.test(text));
  const rewrite = all.filter((text) => JARGON.test(text) || contradicts(text));
  const lines = plainFacts(rewrite.join(' '), facts);
  const kept = all.filter((text) => !rewrite.includes(text) || (!lines.length && !contradicts(text)));
  return [...lines, ...kept].join(' ') || null;
}

// ── The headline ────────────────────────────────────────────────────────────
function treatedHeadline(cards, products) {
  const treated = cards.filter((card) => card.did && card.kind !== 'color');
  const tied = new Set(treated.map((card) => card.kind));
  const extra = ['weed', 'prevention', 'fungus', 'insect'].filter((kind) => !tied.has(kind) && products.some((product) => product.kind === kind));
  const fed = products.some(({ kind }) => kind === 'feed');
  const parts = [];
  if (treated.length) parts.push(`treated your lawn for ${joinList([...new Set(treated.map((card) => card.noun))])}`);
  if (extra.length) parts.push(`applied ${joinList(extra.map((kind) => CONTROL[kind]))}${parts.length ? '' : ' to your lawn'}`);
  if (fed) parts.push(`fed ${parts.length ? 'it' : 'your lawn'}${products.some(feedsColor) ? ' for better color' : ''}`);
  if (!parts.length) return null;
  const last = parts.pop();
  if (!parts.length) return `We ${last}.`;
  return `We ${parts.join(', ')}${treated.length ? ',' : ''} and ${last}.`;
}

function headlineFor(data, cards, products) {
  if (data.visitOutcome === 'customer_declined' || data.reserviceReport) return null;
  if (products.length) return treatedHeadline(cards, products);
  if (data.applicationMade !== false) return null;
  const found = [...new Set(cards.map((card) => card.noun).filter(Boolean))];
  return found.length ? fill(COPY.noTreatmentFound, { found: joinList(found) }) : COPY.noTreatment;
}

// ── Walking on the lawn ─────────────────────────────────────────────────────
const labelText = ({ product = {} }) => `${product.reentry_summary || ''} ${product.precaution_summary || ''}`;
const needsWaterIn = (app) => app.product?.irrigation_required === true
  || /granul/i.test(`${app.method} ${app.product?.product_type} ${app.product?.category} ${app.product?.name}`) || /\bwatered[- ]in\b/i.test(labelText(app));
// A label with its own waiting time, or one that names no drying rule, keeps the report's saved re-entry line.
const hasOwnWait = (app) => Number(app.product?.reentry_hours) > 0
  || /\b\d+\s*-?\s*(?:minutes?|hours?|hrs?|days?)\b/i.test(labelText(app))
  || (app.product?.reentry_hours == null && !/\b(?:dry|dried)\b/i.test(labelText(app)));

function walkOnFor(data, products) {
  const context = data.dynamicContext?.reentry;
  if (!context || !products.length || data.treatmentPerformed === false || data.reserviceReport) return null;
  const rule = context.condition?.rule;
  if (context.condition && !['dry', 'watered_in_and_dry'].includes(rule)) return null;
  // 30 minutes is the program's standard clock; any other figure was corrected by a person or set by a label, and stands.
  const ownClock = (context.targets || []).some((target) => Number(target?.durationMin) !== 30);
  if (!rule && (ownClock || products.some(({ app }) => hasOwnWait(app)))) return null;
  // The condition saved with the visit decides (the server already took the strictest label, and a granule its label says
  // to hold stays "dry"); with none saved, the strictest product does.
  const wateredIn = rule ? rule === 'watered_in_and_dry' : products.some(({ app }) => needsWaterIn(app));
  return wateredIn
    ? { badge: COPY.wateredBadge, text: COPY.wateredText } : { badge: COPY.dryBadge, text: COPY.dryText };
}

// ── The visit's story ───────────────────────────────────────────────────────
const WEED_EXPECT = /Treated weeds stop growing within hours, then yellow or redden and die back over about 1 to 4 weeks[^.]*\.\s*/;
const COUNT = ['Zero', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten'];

function productsIntro(cards, products) {
  const reasons = new Set(cards.filter((card) => card.did).map((card) => card.kind));
  const tied = products.length > 1 && reasons.size > 0 && products.every(({ kind }) => kind === 'feed' || reasons.has(kind));
  return tied ? fill(COPY.productsTied, { count: COUNT[products.length] || products.length }) : COPY.productsPlain;
}

function nextVisitLine(cards, data) {
  const found = [...new Set(cards.filter((card) => card.noun && card.kind !== 'note').map((card) => `the ${card.nextNoun || card.noun}`))];
  if (!found.length) return null;
  const photos = data.reportV2.photos?.length || data.reportV2.photoSet?.length;
  if (!photos) return fill(COPY.next, { found: joinList(found) });
  return fill(found.length > 1 ? COPY.nextManyWithPhotos : COPY.nextWithPhotos, { found: joinList(found) });
}

function buildStory(data, purposeOf) {
  const v2 = data.reportV2;
  const products = visitProducts(data, purposeOf);
  const recorded = recordedFindings(data);
  const found = [...recorded.cards];
  const pale = says(String(v2.photoSummary || ''), 'pale');
  if (pale && !found.some(({ kind }) => kind === 'color')) found.push({ title: COPY.paleTitle, noun: 'pale color', nextNoun: 'color', kind: 'color', terms: [], saw: COPY.paleSaw });
  const cards = found.map((finding) => ({ ...finding, did: treatmentFor(finding, products) }));
  const weedCard = cards.find((card) => card.kind === 'weed' && card.did);
  const expect = String(v2.lead?.whatToExpect || '');
  if (weedCard && WEED_EXPECT.test(expect)) weedCard.expect = COPY.weedExpect;
  const kinds = new Set(cards.map((card) => (/\b(thin|bare)/i.test(card.title) ? 'thin' : card.kind)));
  return {
    cards,
    recordedTexts: recorded.texts,
    clear: recorded.clear && !cards.length,
    unproven: recorded.unproven,
    headline: headlineFor(data, cards, products),
    walkOn: walkOnFor(data, products),
    photoNote: photoNote(v2.photoSummary, { grass: data.lawnLayout?.mowingRange?.grassLabel || 'lawn', kinds }),
    next: nextVisitLine(cards, data),
    expect: (weedCard?.expect ? expect.replace(WEED_EXPECT, '').trim() : expect) || null,
    productsIntro: productsIntro(cards, products),
  };
}

const stories = new WeakMap();

/** The story of one payload (built once). `purposeOf` is the page's own product classifier (applicationPurpose). */
export function lawnStory(data, purposeOf) {
  if (!stories.has(data)) stories.set(data, buildStory(data, purposeOf));
  return stories.get(data);
}

// The photo model's general cards ("A few stress patterns to monitor"). One that carries a step for the customer stays.
const isVague = (card) => !isText(card.customerAction)
  && (/^Moisture balance is/.test(card.headline || '') || (['damage', 'coverage', 'weeds'].includes(card.category) && card.confidence === 'ai_supported'));

/** The report's other cards (water, mowing, your question), less the vague ones once there is a real answer. */
export function otherCards(insights, story) {
  const answered = story.cards.length > 0 || story.clear;
  return insights.filter((card) => card && card.category !== 'overall' && !(answered && isVague(card)));
}

// ── The visit summary ───────────────────────────────────────────────────────
// Stock sentences whose facts the page already prints (service, areas, findings, how to reach us).
const STOCK = [
  /^(?:Today )?we completed (?:your|the) [^.]*?(?:service|visit|program)(?: visit)?(?: in [^.]*)?$/i,
  /^We treated (?:(?:Front|Back|Rear|Side|Left|Right)(?: side)? (?:yards?|perimeter)(?:, and |, | and )?)+$/i,
  /^The technician documented the work performed and the areas addressed during the visit$/,
  /^The technician noted\W*$/,
  /^You may continue to see normal activity for a short period as the service takes effect$/,
  /^Reply to this message if anything needs attention before your next visit$/,
  /^Your routine service is complete$/, /^Today.s inspection (?:and treatment are|is) complete$/,
  /^The diagnostics, findings, and treatment record below document [^.]*$/, /^The findings below show what we saw at your property on this visit$/,
];

/** True when the saved summary says nothing the page does not already print. Any other sentence keeps it. */
export function summaryAddsNothing(text, story) {
  const rest = story.recordedTexts.reduce((left, finding) => left.split(finding).join(''), String(text || ''));
  return sentencesOf(rest).map((sentence) => sentence.trim().replace(/[.\s;]+$/, '')).filter((sentence) => /\w/.test(sentence))
    .every((sentence) => STOCK.some((stock) => stock.test(sentence)));
}

// ── The week's water ────────────────────────────────────────────────────────
const number = (value) => (value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value));
const inches = (value) => (value > 0 ? `${Number(value.toFixed(2))} ${value === 1 ? 'inch' : 'inches'}` : 'no measurable amount');

/** One sentence comparing the week's water with the target range the card prints (target ± a quarter inch). */
export function waterLine(water) {
  const rain = number(water?.rainInches);
  const target = number(water?.targetInches);
  if (rain == null || target == null || water.rainCard === true) return null;
  const total = water.scheduleOnFile !== false && number(water.irrigationInches) > 0 ? number(water.totalInches) : null;
  const amount = total ?? rain;
  let compare = 'about what';
  if (amount > target + 0.25) compare = 'more than';
  else if (amount < target - 0.25) compare = 'less than';
  return fill(total == null ? COPY.rainLine : COPY.totalLine, { amount: inches(amount), compare });
}
