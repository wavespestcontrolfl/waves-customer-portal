/**
 * A lawn product beside this lawn's grass, in one short line for the mix sheet and the calculator (owner 2026-12-26: one program for
 * every grass, with warnings and what to use instead). A warning, never a block. Which grass a product stays off comes from the rules
 * the finish screen reads (services/lawn-product-grass-warnings.js); here are only the short words.
 */
const { speedzoneOnStAugustine } = require('./speedzone-varieties');
const { PRODUCT_GRASS_RULES } = require('../services/lawn-product-grass-warnings');

const GRASSES = { st_augustine: 'St. Augustine', bermuda: 'Bermuda', zoysia: 'Zoysia', bahia: 'Bahia', carpetgrass: 'carpetgrass' };
// A lawn's patches of another grass, as the turf profile names them.
const PATCHES = { bermudagrass: 'bermuda', bahiagrass: 'bahia', zoysiagrass: 'zoysia', carpetgrass: 'carpetgrass' };

// What the label lists for that grass and Waves already uses. Celsius is not for Bahia; Three-Way and Certainty are.
const CELSIUS = 'Use the Celsius mix.';
const WEEDS = { st_augustine: CELSIUS, bermuda: CELSIUS, zoysia: CELSIUS, bahia: 'Use Three-Way for broadleaf weeds, Certainty for sedge.' };
const INSTEAD = {
  ...Object.fromEntries(['celsius_wg', 'blindside', 'atrazine', 'speedzone_southern', 'speedzone_other', 'three_way', 'torocity', 'monument', 'tribute_total', 'msm_manor'].map((key) => [key, WEEDS])),
  drive_xlr8: { st_augustine: CELSIUS, bahia: 'No crabgrass spray is safe on Bahia.' },
};

const VARIETIES = 'Not on ProVista, Captiva or Seville St. Augustine.';
const STRONG_ON_BERMUDA = { bermuda: 'At most 3 fl oz per 1,000 sq ft every 30 days on Bermuda.' };
const CARE = {
  certainty: { bahia: 'On Bahia, do not mix it with Celsius.' },
  blindside: { zoysia: 'Can yellow Zoysia during spring green-up.' },
  speedzone_southern: { zoysia: 'Check the Zoysia variety on the label first.' },
  recognition: { st_augustine: VARIETIES, bermuda: 'Kills Bermuda when mixed with Fusilade II.' },
  fusilade_ii: { st_augustine: `Only mixed with Recognition. ${VARIETIES}`, zoysia: 'On Zoysia, only mixed with Recognition.' },
  msm_manor: { st_augustine: 'Check the St. Augustine variety on the label first.' },
  headway: STRONG_ON_BERMUDA,
  headway_g: { bermuda: 'At most 3 lb per 1,000 sq ft every 30 days on Bermuda.' },
  dismiss: Object.fromEntries(['st_augustine', 'zoysia', 'bahia'].map((grass) => [grass, `Can yellow ${GRASSES[grass]} for a while.`])),
};
// Not on the label for that grass, though the finish screen calls it a caution.
const ALSO_NOT_ON = { torocity: ['bahia'] };

// A Waves rule its label does not have: the lawn protocol keeps Anuew EZ on Bermuda.
const PLAN_RULES = [{ key: 'anuew', pattern: '\\banuew\\b', restrictOn: ['st_augustine', 'zoysia', 'bahia'] }];

const ruleFor = (name) => [...PRODUCT_GRASS_RULES, ...PLAN_RULES].find(({ pattern }) => new RegExp(pattern, 'i').test(name || ''));
const keepsOff = ({ key, restrictOn }) => [...restrictOn, ...(ALSO_NOT_ON[key] || [])];

/** Every grass a product has something to say about: { bahia: { stop: true, text } }, or null. */
function grassNotes(name) {
  const rule = ruleFor(name);
  if (!rule) return null;
  const stops = keepsOff(rule).map((grass) => [grass, { stop: true, text: [`Not on ${GRASSES[grass]}.`, INSTEAD[rule.key]?.[grass]].filter(Boolean).join(' ') }]);
  const notes = { ...Object.fromEntries(Object.entries(CARE[rule.key] || {}).map(([grass, text]) => [grass, { stop: false, text }])), ...Object.fromEntries(stops) };
  return Object.keys(notes).length ? notes : null;
}

const isSouthern = (name) => ruleFor(name)?.key === 'speedzone_southern';
/** Why this lawn gets no amount of a product at all, or null. Only SpeedZone Southern holds (owner 2026-12-26); the rest warn. */
function lawnHold(name, { grassType, cultivar } = {}) {
  if (!isSouthern(name) || (grassType || 'st_augustine') !== 'st_augustine') return null;
  const { hold, note } = speedzoneOnStAugustine(cultivar);
  return hold ? note : null;
}

/** The same for one lawn: its own grass, and the patches of another that the product has to stay off. Null with nothing to say. */
function lawnGrassNote(name, { grassType, otherGrasses = [], cultivar } = {}) {
  const notes = grassNotes(name);
  if (!notes) return null;
  const patches = otherGrasses.map((grass) => PATCHES[grass]).filter((grass) => grass && grass !== grassType && notes[grass]?.stop);
  const own = isSouthern(name) && grassType === 'st_augustine' ? speedzoneOnStAugustine(cultivar).note : notes[grassType]?.text;
  const lines = [own, patches.length && `Keep it off the ${patches.map((grass) => GRASSES[grass]).join(' and ')} patches.`].filter(Boolean);
  return lines.length ? lines.join(' ') : null;
}

const withGrassNotes = (products, lawnGrass) => (lawnGrass ? products.map((product) => {
  const grassNote = lawnGrassNote(product.name, lawnGrass);
  return grassNote ? { ...product, grassNote } : product;
}) : products);

/** The shared lawn program for a lawn of this grass. Every grass reads it as it is but Bahia, whose copy is headed Bahia, with what stays off it as the first safety rule. */
const programForGrass = (grass, program) => (grass !== 'bahia' ? program : {
  ...program,
  name: program.name.replace(/\([^)]*\)$/, '(Bahia)'),
  safety_rules: [`Celsius WG and Blindside: ${grassNotes('Celsius WG').bahia.text}`, ...(program.safety_rules || [])],
});

module.exports = { programForGrass, lawnHold, grassNotes, lawnGrassNote, withGrassNotes };
