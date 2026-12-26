/**
 * The mix calculator's rates by target, Low / Medium / High (owner 2026-12-26, five products). Written as the owner's sheet has them,
 * in a 4 gal FlowZone, and kept per 1,000 sq ft. A dash (null) is a setting the target does not have; one setting means no slider.
 */
const LABELS = ['Low', 'Medium', 'High'];
const LAWN = { serviceLines: ['lawn'], basis: 'per_1000' };
const FOUR_GAL_SQFT = { 2: 2000, 1.5: 2667 };
const slug = (name) => name.toLowerCase().replace(/[^a-z]+/g, '_').replace(/_$/, '');
const round = (value) => Number(value.toFixed(4));

// One target: `shape` is its unit, water and lines; `rates` are per 1,000 sq ft.
function target(siteLabel, rates, { highNote, ...shape }) {
  const steps = rates.map((rate, i) => rate && { label: LABELS[i], rate, ...(i === 2 && highNote && { note: highNote }) }).filter(Boolean);
  const only = steps.length === 1;
  return { site: slug(siteLabel), siteLabel, ...shape, rateMin: steps[0].rate, defaultRate: steps[0].rate, rateMax: steps[steps.length - 1].rate,
    ...(only ? { note: [steps[0].note, shape.note].filter(Boolean).join(' ') || undefined } : { steps }) };
}
const each = (names, rates, shape) => names.map((name) => target(name, rates, shape));
const inFlowZone = (names, amounts, shape) => each(names, amounts.map((amount) => amount && round((amount / FOUR_GAL_SQFT[shape.carrierGalPer1000]) * 1000)), shape);

const PRODIAMINE = { ...LAWN, unit: 'g', carrierGalPer1000: 2, way: 'lawn', note: 'Before the weeds come up only. At most 23.5 g per 1,000 sq ft a year, all prodiamine together.' };
const ADVION = { ...LAWN, unit: 'lb', highNote: 'This is the whole year\'s Advion for this lawn.', note: 'Not for fire, carpenter, harvester or Pharaoh ants. At most 4.6 lb per 1,000 sq ft a year. A bag named Granular Bait has other rates.' };
const DEMAND = { serviceLines: ['pest'], basis: 'per_1000', unit: 'fl oz', carrierGalPer1000: 1.5, highNote: 'Heavy infestations only.', note: 'Around the home, never on the lawn. At most 1.2 fl oz per 1,000 sq ft a year.' };
const TALSTAR_HOME = { serviceLines: ['pest'], basis: 'per_1000', unit: 'fl oz', carrierGalPer1000: 1.5 };
const TALSTAR_LAWN = { ...LAWN, unit: 'fl oz', carrierGalPer1000: 2 };
// Label p.10: from a backpack, at most 0.62 fl oz in a gallon, so spots take 5 gal per 1,000 sq ft; a rig sprays the lawn at 2.
const STROBE = { ...LAWN, unit: 'fl oz', carrierGalPer1000: 2, spotGalPer1000: 5, note: 'At most 23.75 fl oz per 1,000 sq ft a year.' };
const lawnOf = (names) => names.map((name) => `${name}, lawn`);
const outside = (names) => names.map((name) => `${name}, outside`);

module.exports = {
  'Prodiamine 65 WDG': [
    ...inFlowZone(['Crabgrass'], [15.9, 22.7, 31.1], PRODIAMINE),
    ...inFlowZone(['Goosegrass'], [21, 22.7, 31.1], PRODIAMINE),
    ...inFlowZone(['Annual bluegrass (Poa annua)', 'Prostrate spurge', 'Florida pusley', 'Chickweed', 'Yellow woodsorrel from seed'], [15.9, 22.7, 31.1], PRODIAMINE),
  ],
  'Advion Insect Granule': [
    ...each(['Mole crickets', 'Tawny crazy ants', 'Other nuisance ants', 'House crickets', 'Field crickets', 'Earwigs', 'Silverfish'], [1.15, 2.3, 4.6], ADVION),
    ...each(['Cockroaches'], [2.3, 3.45, 4.6], ADVION),
  ],
  'Demand CS': [
    ...each(['Ants'], [0.2, 0.4, null], DEMAND),
    ...each(['Cockroaches', 'Spiders', 'Crickets', 'Ticks'], [0.2, 0.4, 0.8], DEMAND),
    ...each(['Earwigs', 'Silverfish', 'Centipedes', 'Millipedes', 'Sowbugs'], [0.2, 0.4, null], DEMAND),
    ...each(['Pillbugs', 'Scorpions'], [null, null, 0.8], DEMAND),
    ...each(['Fleas outdoors'], [null, 0.4, null], DEMAND),
    ...each(['Flies'], [0.2, 0.4, 0.8], DEMAND),
  ],
  'Talstar P': [
    ...each(outside(['Cockroaches', 'Spiders', 'Earwigs', 'Centipedes', 'Millipedes', 'Silverfish', 'Crickets', 'Scorpions', 'Springtails']), [0.33, 0.5, 1], TALSTAR_HOME),
    ...each(outside(['Ants and carpenter ants']), [0.5, 0.75, 1], { ...TALSTAR_HOME, note: 'Use the label\'s water for the surface.' }),
    ...inFlowZone(lawnOf(['Armyworms', 'Sod webworms', 'Cutworms']), [0.36, 0.44, 0.5], TALSTAR_LAWN),
    ...inFlowZone(lawnOf(['Adult fleas', 'Adult billbugs', 'Mites']), [0.5, 0.75, 1], TALSTAR_LAWN),
    ...inFlowZone(lawnOf(['Chinch bugs', 'Mole crickets', 'Ants', 'Fire ants', 'Flea larvae', 'Ticks']), [1, 1.5, 2], TALSTAR_LAWN),
  ],
  'Quali-Pro Strobe Pro SC': [
    ...inFlowZone(['Brown patch, high-cut St. Augustine'], [1.5, 2.25, 3], { ...STROBE, note: `Every 14 days. ${STROBE.note}` }),
    ...inFlowZone(['Large patch', 'Zoysia patch', 'Gray leaf spot', 'Dollar spot', 'Fairy ring', 'Anthracnose', 'Rust', 'Southern blight', 'Summer patch', 'Leaf spot'], [3, 4.5, 6], STROBE),
    ...inFlowZone(['Pythium blight', 'Pythium root rot'], [null, null, 6], { ...STROBE, note: `Before the disease shows only. ${STROBE.note}` }),
    ...inFlowZone(['Take-all patch'], [null, null, 6], { ...STROBE, note: `Not take-all root rot. ${STROBE.note}` }),
    ...inFlowZone(['Spring dead spot', 'Necrotic ring spot'], [null, null, 6], STROBE),
  ],
};
