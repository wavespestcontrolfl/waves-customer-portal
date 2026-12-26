// client/src/dev-preview/roach-visits.js
//
// Made-up cockroach visits for the preview page and the sheet's tests: the products each visit card sends
// (server/services/completion-product-defaults.js) and a short form.
const insecticide = (id, name, rate, unit, more) => ({ id, name, category: 'Insecticide', default_rate: rate, default_unit: unit, inventory_on_hand: 5000, ...more });

export const ROACH_CATALOG = [
  insecticide('antapex', 'Atticus Antapex WSG', '10-30', 'g/gal', { formulation: 'WSG', inventory_unit: 'g' }),
  insecticide('gentrol', 'Gentrol Complete EC3', null, 'fl_oz/gal', { category: 'IGR', inventory_unit: 'fl_oz' }),
  insecticide('tekko', 'Tekko Pro IGR', '1', 'fl_oz/gal', { category: 'IGR', inventory_unit: 'fl_oz' }),
  insecticide('gel', 'Advion Evolution Cockroach Gel Bait', '0.5', 'g', { category: 'Bait', formulation: 'gel bait', inventory_unit: 'g' }),
  insecticide('crosscheck', 'LESCO Crosscheck Plus', '0.33-1', 'fl_oz/gal', { inventory_unit: 'fl_oz' }),
  insecticide('granule', 'Advion Insect Granule', null, 'lb', { category: 'Bait', formulation: 'granular', default_rate_per_1000: 2.3, rate_unit: 'lb/1000sf', inventory_unit: 'lb' }),
];

const PALM_CATALOG = [
  { id: 'arborotc', name: 'Arborjet Arbor OTC Fungicide 5 oz', category: 'fungicide', formulation: 'injectable', default_rate: '0.28', default_unit: 'g/inch dbh', inventory_unit: 'g', inventory_on_hand: 5000 },
  { id: 'palmjet', name: 'Arborjet Palm-Jet Palm Nutrition', category: 'micronutrient', formulation: 'liquid', inventory_unit: 'fl_oz', inventory_on_hand: 5000 },
  { id: 'phosphojet', name: 'Arborjet PHOSPHO-Jet Systemic Fungicide', category: 'fungicide', formulation: 'liquid', inventory_unit: 'fl_oz', inventory_on_hand: 5000 },
  { id: 'imajet', name: 'Arborjet Ima-Jet 10', category: 'insecticide', formulation: 'liquid', inventory_unit: 'fl_oz', inventory_on_hand: 5000 },
  { id: 'treeage', name: 'Arborjet Tree-Age G-4 Injectable Insecticide', category: 'insecticide', formulation: 'liquid', inventory_unit: 'fl_oz', inventory_on_hand: 5000 },
];

const line = (id, completionApplicationMethod = 'spot_treatment', labelRate = null) => ({
  id, completionApplicationMethod, ...(labelRate && { defaultRate: labelRate, defaultUnit: 'fl_oz/gal', labelUseRate: true }),
});
const card = (visit, reason, products) => ({
  programKey: 'cockroach', matchedVisit: { visit, reason, matched: true }, source: products.length ? 'protocol_visit' : 'none', products,
});
const LEVELS = ['None observed', 'Low', 'Moderate', 'Heavy', 'Severe'];
const visit = (serviceType, serviceKey, typedType, defaults) => ({
  serviceType, serviceKey, typedType, defaults,
  schema: {
    type: typedType,
    label: 'Cockroach Treatment',
    fields: [
      { key: 'activity_level', label: 'Activity level', type: 'select', required: true, options: LEVELS },
      { key: 'areas_treated', label: 'Areas treated', type: 'chips', options: ['Kitchen', 'Bathrooms', 'Exterior perimeter'] },
    ],
  },
});

// ?sold=lethalBronzing: what the accepted estimate sold.
const SOLD_PALMS = { treatmentType: new URLSearchParams(window.location.search).get('sold'), palmCount: 5 };

export const ROACH_VISITS = {
  german: visit('German Roach Cleanout Service', 'german_roach', 'german_roach_knockdown', card(1, 'german_roach_cleanout', [line('antapex'), line('gentrol', 'spot_treatment', '1.3-5.2')])),
  palmetto: visit('Palmetto Roach Knockdown Service', 'pest_initial_palmetto_knockdown', 'palmetto_roach_knockdown', card(2, 'american_roach_exterior', [line('crosscheck'), line('granule', 'granular_broadcast')])),
  followup: visit('Cockroach Follow-Up', 'cockroach_control', 'cockroach', card(3, 'cockroach_followup', [])),
  vehicle: visit('Vehicle German Roach Treatment', 'vehicle_german_roach', 'cockroach', card(4, 'vehicle_roach', [line('antapex'), line('tekko', 'spot_treatment', '2')])),
  // ?visit=palm: a palm injection visit, with the server's own fields (server/services/project-types.js palm_injection).
  palm: {
    serviceType: 'Palm Injection Service', serviceKey: 'palm_injection', typedType: 'palm_injection', defaults: { ...card(4, 'palm_injection', []), programKey: 'palm_injection' }, catalog: PALM_CATALOG, hints: SOLD_PALMS.treatmentType ? { palm: SOLD_PALMS } : {},
    schema: {
      type: 'palm_injection', label: 'Palm Injection',
      fields: [
        { key: 'palms_serviced', label: 'Palms serviced', type: 'count' },
        { key: 'areas_treated', label: 'Palms treated', type: 'chips', options: ['Front landscape palms', 'Back landscape palms', 'Side landscape palms', 'Entry palms', 'Pool / lanai palms', 'Driveway palms', 'Individual tagged palms', 'Other'] },
        { key: 'palm_condition', label: 'Overall palm condition', type: 'select', required: true, options: ['Good', 'Fair', 'Poor', 'Declining'] },
        { key: 'work_completed', label: 'Work completed today', type: 'chips', options: ['Palm fertilizer applied', 'Liquid micronutrient treatment', 'Soil drench', 'Insect treatment', 'Disease treatment', 'Palm injection completed', 'Soil acidifier applied', 'Canopy / crown inspection', 'Photos taken', 'Palm flagged for monitoring'] },
      ],
    },
  },
};
