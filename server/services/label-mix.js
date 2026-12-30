'use strict';

// What two products' own labels say about one tank (owner 2026-12-30), for a pair the office wrote no rule for. "Yes" needs both labels
// to allow it, a place both may go, and watering that agrees; what one label does not say stays "No rule". A warning only, like every
// mix rule: it never blocks a visit.
const { labelFacts } = require('../config/product-label-facts');

const lower = (value) => String(value || '').toLowerCase();
const entry = (verdict, reason, more = {}) => ({ kind: 'label', ruleId: null, verdict, reason, source: 'label', jarTestRequired: false, ...more });

// The kinds a label names. A growth regulator is an insecticide, but not the adult killer an IGR label asks for.
const IGR = /\bigr\b|growth regulator/;
const KINDS = {
  any: () => true,
  adulticide: (p) => KINDS.insecticide(p) && !IGR.test(lower(p.category)),
  insecticide: (p) => /insecticide|miticide|\bigr\b/.test(lower(p.category).replace(/_/g, ' ')),
  herbicide: (p) => /herbicide/.test(lower(p.category)),
  fungicide: (p) => /fungicide/.test(lower(p.category)),
};
const letsIn = (facts, other) => (facts.mixes || []).some((kind) => KINDS[kind](other));

// How soon each use must be watered in, or how long it must stay off the water. Once dry is the 4 hours of the lawn rain check.
const DRY_HOURS = 4;
const SOON_HOURS = 24;
const usesOf = ({ post_application_watering: rule }) => [rule, ...(rule?.by_target || [])].filter((use) => use?.mode);
const PLURAL = /(grub|worm|caterpillar|looper)$/;
// A product watered in for one pest and kept dry for another (Acelepryn) says which.
function pestsOf(product, mode) {
  const uses = usesOf(product);
  if (uses.every((use) => use.mode === mode)) return '';
  const [first] = uses.filter((use) => use.mode === mode).flatMap(({ match }) => match || []);
  return first ? ` for ${first.replace(PLURAL, '$1s')}` : '';
}
const span = (hours) => (hours <= DRY_HOURS ? 'until it dries' : `for ${hours} hours`);
function wateringClash(wet, dry) {
  const waterIn = usesOf(wet).filter(({ mode }) => mode === 'water_in').map((use) => use.water_in_by_hours || SOON_HOURS);
  const hold = usesOf(dry).filter(({ mode }) => mode === 'hold').map((use) => use.hold_hours || DRY_HOURS);
  if (!waterIn.length || !hold.length || Math.min(...waterIn) > Math.max(...hold)) return null;
  return entry('caution', `Watering clash: water in ${wet.name}${pestsOf(wet, 'water_in')}, but keep ${dry.name}${pestsOf(dry, 'hold')} dry ${span(Math.max(...hold))}.`.replace('dry until it dries', 'off the water until it dries'));
}

const isEc = (product) => /\bec\b|emulsifiable/.test(lower(product.formulation)) || Boolean(labelFacts(product.epa_reg_number)?.ec);
const names = (active, other) => active === 'any' || (active === 'ec' ? isEc(other) : lower(other.active_ingredient).includes(active));
const namedIn = (actives, other) => Object.entries(actives || {}).filter(([active]) => names(active, other)).map(([, why]) => why);
const nevers = (facts, other) => namedIn(facts?.never, other).map((why) => entry('never', why));

const NO_SILICONE = 'no silicone';
const nonionic = ({ name }) => /non-?ionic/i.test(name) && !/silicone/i.test(name);
function said(word, other) {
  const allowed = word === 'ok' || (word === NO_SILICONE && nonionic(other));
  if (allowed) return entry('ok', 'The label allows it.', { jarTestRequired: true });
  return entry('caution', word === NO_SILICONE ? 'Label: no silicone surfactant.' : word, { jarTestRequired: true });
}

// A surfactant or a sprayed fertilizer has no label facts of its own: the other product's label is the one that says.
function withHelper(facts, other, is) {
  return [is.surfactant && facts.surfactant, is.fertilizer && facts.fertilizer].filter(Boolean).map((word) => said(word, other));
}

function bothLabels(x, y, xFacts, yFacts) {
  if (!letsIn(xFacts, y) || !letsIn(yFacts, x)) return [];
  if (!xFacts.sites.some((site) => yFacts.sites.includes(site))) return [entry('caution', 'They go in different places. Use two tanks.')];
  const cautions = [...namedIn(xFacts.careful, y), ...namedIn(yFacts.careful, x)].map((why) => entry('caution', why, { jarTestRequired: true }));
  return [...cautions, entry('ok', 'Both labels allow it.', { jarTestRequired: true })];
}

// One of each kind is enough in a tank: the same active ingredient, two pyrethroids (the pest program: "never two in one tank") or two
// neonics (their yearly limits count together).
const actives = (product) => lower(product.active_ingredient).match(/[a-z]{8,}/g) || [];
function sameKind(x, y, inGroup) {
  const same = actives(x).some((active) => actives(y).includes(active)) || ['pyrethroid', 'neonic'].some((group) => inGroup(x, group) && inGroup(y, group));
  return same ? [entry('caution', 'Same kind of product. Use one.')] : [];
}

/**
 * @param {(product: object, group: string) => boolean} inGroup services/product-mix-rules.js's groups.
 * @param {boolean} ruled the office wrote a rule for this very pair: only what a label forbids is added to it.
 */
function labelEntries(x, y, inGroup, ruled) {
  const [xFacts, yFacts] = [x, y].map((product) => labelFacts(product.epa_reg_number));
  const forbidden = [...nevers(xFacts, y), ...nevers(yFacts, x)];
  if (ruled) return forbidden;
  const clash = [wateringClash(x, y), wateringClash(y, x)].filter(Boolean).slice(0, 1);
  const found = [...forbidden, ...sameKind(x, y, inGroup), ...clash];
  if (xFacts && yFacts) return [...found, ...bothLabels(x, y, xFacts, yFacts)];
  const [known, other] = xFacts ? [xFacts, y] : [yFacts, x];
  const is = { surfactant: inGroup(other, 'surfactant'), fertilizer: inGroup(other, 'spray_fertilizer') };
  return [...found, ...(known ? withHelper(known, other, is) : [])];
}

module.exports = { labelEntries };
