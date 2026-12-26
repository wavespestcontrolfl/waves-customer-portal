// client/src/dev-preview/roach-visits.js
//
// Made-up cockroach, flea, bed bug, tick, fire ant, and bee and wasp visits for the preview page and the sheet's tests: the products each visit card sends
// (server/services/completion-product-defaults.js) and a short form.
const insecticide = (id, name, rate, unit, more) => ({ id, name, category: 'Insecticide', default_rate: rate, default_unit: unit, inventory_on_hand: 5000, ...more });

export const ROACH_CATALOG = [
  insecticide('antapex', 'Atticus Antapex WSG', '10-30', 'g/gal', { formulation: 'WSG', inventory_unit: 'g' }),
  insecticide('gentrol', 'Gentrol Complete EC3', null, 'fl_oz/gal', { category: 'IGR', inventory_unit: 'fl_oz' }),
  insecticide('tekko', 'Tekko Pro IGR', '1', 'fl_oz/gal', { category: 'IGR', inventory_unit: 'fl_oz' }),
  insecticide('gel', 'Advion Evolution Cockroach Gel Bait', '0.5', 'g', { category: 'Bait', formulation: 'gel bait', inventory_unit: 'g' }),
  insecticide('crosscheck', 'LESCO Crosscheck Plus', '0.33-1', 'fl_oz/gal', { inventory_unit: 'fl_oz' }),
  insecticide('granule', 'Advion Insect Granule', null, 'lb', { category: 'Bait', formulation: 'granular', default_rate_per_1000: 2.3, rate_unit: 'lb/1000sf', inventory_unit: 'lb' }),
  insecticide('crossfire', 'MGK Crossfire Bed Bug Concentrate', '13', 'fl_oz/gal', { inventory_unit: 'fl_oz' }),
  insecticide('taurus', 'Taurus SC', '0.2-0.8', 'fl_oz/gal', { inventory_unit: 'fl_oz' }),
  insecticide('dust', 'Delta Dust', null, 'lb', { formulation: 'dust', default_rate_per_1000: 0.5, rate_unit: 'lb', inventory_unit: 'lb' }),
  insecticide('topchoice', 'Topchoice Granular Insecticide', null, 'lb', { formulation: 'granular', default_rate_per_1000: 2, rate_unit: 'lb', inventory_unit: 'lb', epa_reg_number: '432-1217' }),
  insecticide('onslaught', 'Onslaught Fastcap', '0.5-1', 'fl_oz/gal', { inventory_unit: 'fl_oz' }),
];

const line = (id, completionApplicationMethod = 'spot_treatment', labelRate = null) => ({
  id, completionApplicationMethod, ...(labelRate && { defaultRate: labelRate, defaultUnit: 'fl_oz/gal', labelUseRate: true }),
});
const card = (visit, reason, products, programKey = 'cockroach') => ({
  programKey, matchedVisit: { visit, reason, matched: true }, source: products.length ? 'protocol_visit' : 'none', products,
});
// The cards whose strengths come with the products (cardRates), and bee and wasp's products to pick from.
const rated = (rates) => Object.entries(rates).map(([id, cardStartRate]) => ({ id, cardStartRate, completionApplicationMethod: 'spot_treatment' }));
const nestCard = (visit, reason, ids) => ({
  ...card(visit, reason, [], 'bee_wasp'), cardRates: rated({ antapex: 30, crosscheck: 1, taurus: 0.8 }), pickerProducts: ids.map((id) => ({ id, completionApplicationMethod: 'spot_treatment' })),
});
const LEVELS = ['None observed', 'Low', 'Moderate', 'Heavy', 'Severe'];
const visit = (serviceType, serviceKey, typedType, defaults, label = 'Cockroach Treatment') => ({
  serviceType, serviceKey, typedType, defaults,
  schema: {
    type: typedType,
    label,
    fields: [
      { key: 'activity_level', label: 'Activity level', type: 'select', required: true, options: LEVELS },
      { key: 'areas_treated', label: 'Areas treated', type: 'chips', options: ['Kitchen', 'Bathrooms', 'Exterior perimeter'] },
    ],
  },
});

// A visit with no form of its own.
const laneVisit = (serviceType, serviceKey, defaults) => ({ serviceType, serviceKey, defaults, laneKey: serviceKey });

export const ROACH_VISITS = {
  german: visit('German Roach Cleanout Service', 'german_roach', 'german_roach_knockdown', card(1, 'german_roach_cleanout', [line('antapex'), line('gentrol', 'spot_treatment', '1.3-5.2')])),
  palmetto: visit('Palmetto Roach Knockdown Service', 'pest_initial_palmetto_knockdown', 'palmetto_roach_knockdown', card(2, 'american_roach_exterior', [line('crosscheck'), line('granule', 'granular_broadcast')])),
  followup: visit('Cockroach Follow-Up', 'cockroach_control', 'cockroach', card(3, 'cockroach_followup', [])),
  vehicle: visit('Vehicle German Roach Treatment', 'vehicle_german_roach', 'cockroach', card(4, 'vehicle_roach', [line('antapex'), line('tekko', 'spot_treatment', '2')])),
  flea: visit('Flea Control Service', 'flea_tick', 'flea', card(1, 'flea_service', [line('antapex'), line('tekko', 'spot_treatment', '0.66')], 'flea'), 'Flea Service'),
  flea2: visit('Flea Control Follow-Up', 'flea_tick', 'flea', card(2, 'flea_followup', [], 'flea'), 'Flea Service'),
  bedbug: visit('Bed Bug Treatment', 'bed_bug_treatment', 'bed_bug', card(2, 'bed_bug_treatment', [line('crossfire'), line('antapex')], 'bed_bug'), 'Bed Bug'),
  bedbug2: visit('Bed Bug Follow-Up', 'bed_bug_treatment', 'bed_bug', card(3, 'bed_bug_followup', [], 'bed_bug'), 'Bed Bug'),
  tick: laneVisit('Tick Control Service', 'tick_control', { ...card(4, 'tick_service', [line('crosscheck'), line('tekko')], 'pest'), cardRates: rated({ crosscheck: 1, tekko: 1 }) }),
  fireant: laneVisit('Fire Ant Control Service', 'fire_ant', card(5, 'fire_ant_service', [line('topchoice', 'granular_broadcast')], 'pest')),
  wasp: laneVisit('Bee & Wasp Nest Removal', 'bee_wasp_removal', nestCard(1, 'bee_wasp_removal', ['dust', 'antapex', 'crosscheck', 'taurus'])),
  wasp2: laneVisit('Bee & Wasp Follow-Up', 'bee_wasp_removal', nestCard(2, 'bee_wasp_followup', ['crosscheck', 'dust', 'antapex'])),
};
