const { CARD_KEYS } = require('./reservice-pest-card');
const { NATIVE_CARD_KEY } = require('./roach-kind');
const { BED_BUG_HEAT_SERVICE_KEY } = require('../utils/bed-bug-heat-service');
const { isMistingDesignConsultation, isMistingSystemServiceUnconfigured } = require('../utils/mosquito-misting-system');
const { isBedWeedPlan } = require('../utils/bed-weed-plan-identity');

// A rule's `serviceKeys` are the catalog service keys it claims: a booking
// that carries one (service_key_snapshot) resolves to that rule's visit
// regardless of its display name — "Termite Spot Treatment Service" names no
// foam term but IS the foam / drill visit, and the bait-station services
// ("Termite Installation Setup", "… Cartridge Replacement") are station work,
// not the inspection their names fall to.
const MATCH_RULES = [
  // Bed bug cards (2026-11-25): 1 inspection, 2 treatment 1, 3 the follow-up card for every later visit (treatment 2
  // at day 14, each clearance check, the third treatment on a heavy job). The stage of a later visit is never read
  // from its name: one card covers them all. There is no heat card yet, so a booking that says heat or hybrid anywhere
  // gets the inspection / scope card (no product prefilled), which says to call the office before any treatment.
  // `explicitStage`: the name states the stage, so the rule outranks the booking's catalog service key.
  {
    programKey: 'bed_bug',
    visit: 1,
    reason: 'bed_bug_heat_scope_review',
    explicitStage: true,
    serviceKeys: [BED_BUG_HEAT_SERVICE_KEY],
    terms: ['heat', 'hybrid'],
  },
  {
    programKey: 'bed_bug',
    visit: 3,
    reason: 'bed_bug_followup',
    explicitStage: true,
    followupOf: ['bed_bug_treatment'],
    terms: [
      'bed bug follow', 'bed bug recheck', 'bed bug clearance', 'post treatment inspection',
      // "Treatment 2" / "Treatment 3" are read by NUMBERED_STAGE_RE below, which tells a visit number from a count ("2 bedrooms").
      'bed bug second treatment', 'second bed bug',
      'bed bug third treatment', 'third bed bug',
    ],
  },
  {
    programKey: 'bed_bug',
    visit: 1,
    reason: 'bed_bug_inspection',
    explicitStage: true,
    terms: ['inspection', 'scope'],
  },
  {
    programKey: 'bed_bug',
    visit: 2,
    reason: 'bed_bug_treatment',
    serviceKeys: ['bed_bug_treatment'],
    terms: ['chemical bed bug', 'bed bug chemical', 'bed bug treatment'],
  },
  {
    programKey: 'bed_bug',
    visit: 1,
    reason: 'bed_bug_inspection',
    terms: ['bed bug', 'bedbug', 'bed bugs', 'mattress', 'box spring', 'fecal spotting'],
  },
  // Flea: treatment 1, then treatment 2 at day 14 (no third, owner 2026-11-23). A booked follow-up of a flea
  // visit resolves to treatment 2 through the `_followup` rule, so the growth regulator is never prefilled twice.
  {
    programKey: 'flea',
    visit: 2,
    reason: 'flea_followup',
    explicitStage: true,
    followupOf: ['flea_service'],
    terms: ['flea follow', 'flea recheck', 'flea second treatment', 'second flea'],
  },
  {
    programKey: 'flea',
    visit: 1,
    reason: 'flea_service',
    serviceKeys: ['flea_tick'],
    terms: ['flea', 'fleas'],
  },
  // Bee & Wasp (owner pick D14, 2026-11-25): visit 1 covers species identification, paper wasps, yellowjackets,
  // honey bee referral/eradication (FL R. 5E-14.151), and carpenter bees; visit 2 covers 48 h+ follow-up and mandatory
  // honey bee comb removal. Mud daubers stay separate (no_protocol until their own card ships).
  {
    programKey: 'bee_wasp',
    visit: 2,
    reason: 'bee_wasp_followup',
    explicitStage: true,
    followupOf: ['bee_wasp_removal', 'honey_bee_removal'],
    terms: [
      'bee follow', 'wasp follow', 'bee recheck', 'wasp recheck',
      'stinging insect follow', 'stinging insect recheck',
      'comb removal', 'honeycomb removal', 'comb out', 'comb-out',
      'callback', 'call back', 're service', 'reservice',
    ],
  },
  {
    programKey: 'bee_wasp',
    visit: 1,
    reason: 'bee_wasp_removal',
    serviceKeys: ['bee_wasp_removal', 'honey_bee_removal'],
    terms: [
      'bee', 'bees', 'beehive', 'wasp', 'wasps', 'hornet', 'hornets',
      'yellowjacket', 'yellowjackets', 'yellow jacket', 'yellow jackets',
      'stinging insect', 'stinging insects', 'carpenter bee', 'honey bee', 'honeybee',
    ],
  },
  // A car, truck or van job has its own cards: the house card's kitchens and appliance motors do not apply, and the
  // labels' limits inside a vehicle do. The catalog key routes it whatever the visit is named. The add-on (the rider on
  // a home German roach job) is gel bait and growth regulator only; the vehicle job adds the non-repellent treatment.
  // Both sit before the German roach rule, whose terms their names also carry.
  {
    programKey: 'cockroach',
    visit: 5,
    reason: 'vehicle_roach_addon',
    serviceKeys: ['vehicle_roach_addon'],
    terms: ['vehicle roach add on', 'vehicle roach addon', 'vehicle german roach add on'],
  },
  {
    programKey: 'cockroach',
    visit: 4,
    reason: 'vehicle_roach',
    serviceKeys: ['vehicle_german_roach'],
    terms: ['vehicle german roach', 'vehicle roach', 'vehicle cockroach', 'cockroach treatment service vehicle'],
  },
  {
    programKey: 'cockroach',
    visit: 1,
    reason: 'german_roach_cleanout',
    serviceKeys: ['german_roach'],
    terms: ['german roach', 'german cockroach', 'roach cleanout'],
  },
  {
    programKey: 'cockroach',
    visit: 2,
    reason: 'american_roach_exterior',
    // The catalog names the exterior-species knockdown "Initial Native Roach
    // Knockdown Service" (pest_initial_palmetto_knockdown); without these it
    // fell through to the generic cockroach rule and the German interior
    // cleanout visit (Codex/pre-push audit on #5049).
    // Native, as picked on the visit's screen (roach-kind.js), is a card key, never a booked service.
    serviceKeys: ['pest_initial_palmetto_knockdown', NATIVE_CARD_KEY],
    terms: [
      'native roach',
      'american roach',
      'large roach',
      'large roach knockdown',
      'palmetto bug',
      'palmetto roach',
      'palmetto roach knockdown',
      'smokybrown roach',
      'smoky brown roach',
      'sewer roach',
      'native cockroach',
      'american cockroach',
      'large cockroach',
      'smokybrown cockroach',
      'smoky brown cockroach',
      'australian roach',
      'australian cockroach',
      'oriental roach',
      'oriental cockroach',
      'florida woods roach',
      'florida woods cockroach',
      'asian roach',
      'asian cockroach',
      'surinam roach',
      'surinam cockroach',
    ],
  },
  {
    programKey: 'cockroach',
    visit: 3,
    reason: 'cockroach_followup',
    terms: ['roach follow', 'cockroach follow', 'roach recheck', 'cockroach recheck'],
  },
  {
    programKey: 'cockroach',
    visit: 1,
    reason: 'cockroach_control',
    terms: ['cockroach', 'roach'],
  },
  // A trap check (owner 2026-11-23: only on the customer's report of a sound or a smell): every follow-up, an added check, and each
  // trap-only retainer visit (the numbered 8-trap check with the catch map). The catalog key routes a retainer whose name says no rodent.
  {
    programKey: 'rodent',
    visit: 4,
    reason: 'rodent_followup',
    explicitStage: true,
    // A visit booked as a follow-up (it carries the source visit's name) gets this card only after a trapping visit: a follow-up of a
    // bait-station service or an exclusion keeps its own card (no attic traps to reset).
    followupOf: ['rodent_trapping_baiting', 'rodent_exclusion_trapping', 'rodent_trapping_sanitation', 'rodent_followup'],
    serviceKeys: [
      'rodent_trapping_followup', 'rodent_trapping_followup_3pack', 'rodent_trap_check_additional',
      'trap_only_retainer_standard', 'trap_only_retainer_plus', 'trap_only_retainer_monthly',
    ],
    terms: [
      'trap check',
      'trap only retainer',
      'rodent trapping follow up',
      'rodent trapping followup',
      'rodent follow up',
      'rodent followup',
    ],
  },
  // An exclusion follow-up: a re-inspection of the sealed entries, only when one is booked. Traps left in come out
  // on this card once it is quiet. Not named *_followup: followupVisitMatch takes the program's one *_followup rule.
  {
    programKey: 'rodent',
    visit: 7,
    reason: 'rodent_exclusion_recheck',
    // A follow-up booked from an exclusion visit carries its name: the re-inspection, never the sealing card again.
    followupOf: ['rodent_exclusion'],
    terms: ['rodent exclusion follow up', 'rodent exclusion followup', 'exclusion follow up', 'exclusion followup'],
  },
  // Combined trapping + sanitation (and exclusion + sanitation): gets visit 11 with full biohazard PPE/bleach steps.
  {
    programKey: 'rodent',
    visit: 11,
    reason: 'rodent_trapping_sanitation',
    serviceKeys: ['rodent_trapping_exclusion_sanitation', 'rodent_trapping_sanitation'],
    terms: ['trapping & sanitation', 'trapping and sanitation', 'exclusion & sanitation', 'exclusion and sanitation'],
  },
  {
    programKey: 'rodent',
    visit: 12,
    reason: 'rodent_dead_animal_sanitation',
    serviceKeys: ['rodent_dead_animal_sanitation'],
    terms: ['dead rodent removal & sanitation', 'dead rodent removal and sanitation'],
  },
  {
    programKey: 'rodent',
    visit: 8,
    reason: 'rodent_sanitation',
    serviceKeys: ['rodent_sanitation_light', 'rodent_sanitation_medium', 'rodent_sanitation_standard', 'rodent_sanitation_heavy'],
    terms: ['rodent sanitation', 'attic sanitation', 'rodent cleanup'],
  },
  {
    programKey: 'rodent',
    visit: 9,
    reason: 'rodent_dead_animal_removal',
    serviceKeys: ['rodent_dead_animal_removal'],
    terms: ['dead rodent', 'dead animal', 'odor treatment'],
  },
  {
    programKey: 'rodent',
    visit: 10,
    reason: 'rodent_bird_box',
    serviceKeys: ['rodent_bird_box'],
    terms: ['bird box', 'roof entry cover', 'roof-entry cover'],
  },
  // The combined service ("Rodent Exclusion & Trapping Service", key rodent_exclusion) seals, then traps the rats left inside: its
  // own card, and a follow-up of it is a trap check (above), never the exclusion re-inspection.
  {
    programKey: 'rodent',
    visit: 6,
    reason: 'rodent_exclusion_trapping',
    serviceKeys: ['rodent_exclusion', 'rodent_trapping_exclusion'],
    terms: ['exclusion & trapping', 'exclusion and trapping', 'trapping & exclusion', 'trapping and exclusion', 'trapping + exclusion'],
  },
  {
    programKey: 'rodent',
    visit: 3,
    reason: 'rodent_exclusion',
    serviceKeys: ['rodent_exclusion_only', 'rodent_wire_mesh'],
    terms: ['exclusion', 'seal up', 'seal-up', 'entry point', 'entry points', 'wire mesh'],
  },
  // Outdoor bait stations: their own card (Tomcat Bromethalin at homes, Contrac at commercial sites; owner 2026-11-25, D15b), never the
  // attic trapping card and its Victor trap default.
  {
    programKey: 'rodent',
    visit: 5,
    reason: 'rodent_bait_station',
    serviceKeys: ['rodent_bait_quarterly', 'rodent_bait_setup'],
    terms: ['rodent bait', 'rat bait', 'mouse bait', 'bait station', 'rodent station', 'rodent monitoring'],
  },
  {
    programKey: 'rodent',
    visit: 2,
    reason: 'rodent_trapping_baiting',
    serviceKeys: ['rodent_trapping'],
    terms: ['rodent trap', 'rat trap', 'mouse trap'],
  },
  {
    programKey: 'rodent',
    visit: 1,
    reason: 'rodent_inspection',
    serviceKeys: ['rodent_inspection', 'rodent_general_one_time'],
    terms: ['rodent', 'rat', 'mouse', 'mice', 'droppings'],
  },
  // The mosquito plans' rotation, claimed only by the card key mosquito-rotation.js returns from the home's logged products.
  { programKey: 'mosquito', visit: 6, reason: 'mosquito_plan_bifenthrin', serviceKeys: ['mosquito_plan_bifenthrin'], terms: [] },
  { programKey: 'mosquito', visit: 7, reason: 'mosquito_plan_polyzone', serviceKeys: ['mosquito_plan_polyzone'], terms: [] },
  { programKey: 'mosquito', visit: 8, reason: 'mosquito_plan_no_spray', serviceKeys: ['mosquito_plan_no_spray'], terms: [] },
  // A mosquito callback (a re-service booked from a finished visit, or named so): inspection and larvicide; the only spray is
  // low-rate CrossCheck Plus, picked by the tech, so the card prefills nothing (owner 2026-11-25, D7). Only mosquito rules are read for a
  // mosquito name, so the bare callback words anywhere in it ("Mosquito Control Re-Service") are enough.
  {
    programKey: 'mosquito',
    visit: 4,
    reason: 'mosquito_followup',
    serviceKeys: ['mosquito_plan_callback'],
    explicitStage: true,
    followupOf: ['mosquito_barrier', 'mosquito_event_service', 'mosquito_source_reduction'],
    terms: ['callback', 'call back', 'follow up', 'followup', 'recheck', 're service', 'reservice'],
  },
  // A booked In2Care station service: its own card and default, never the larvicide visit's Bti dunk.
  {
    programKey: 'mosquito',
    visit: 5,
    reason: 'mosquito_stations',
    terms: ['mosquito station', 'mosquito stations', 'mosquito treatment station', 'mosquito treatment stations'],
  },
  {
    programKey: 'mosquito',
    visit: 3,
    reason: 'mosquito_event_service',
    terms: ['event mosquito', 'mosquito event', 'mosquito event spray', 'event spray', 'party mosquito', 'one-time mosquito', 'one time mosquito'],
  },
  {
    programKey: 'mosquito',
    visit: 2,
    reason: 'mosquito_source_reduction',
    terms: [
      'larvicide',
      'bti',
      'dunk',
      'dunks',
      'standing water',
      'breeding',
    ],
  },
  {
    programKey: 'mosquito',
    visit: 1,
    reason: 'mosquito_barrier',
    terms: ['mosquito', 'misting', 'barrier', 'no-see-um', 'no see um'],
  },
  {
    programKey: 'palm_injection',
    visit: 3,
    reason: 'palm_followup',
    explicitStage: true,
    // Only palm rules are read for a palm name, so the bare stage words are enough ("Lethal Bronzing Follow Up").
    terms: ['palm injection follow', 'palm injection follow up', 'palm injection recheck', 'palm follow', 'palm recheck', 'injection follow', 'follow up', 'followup', 'follow-up', 'recheck'],
  },
  {
    programKey: 'palm_injection',
    visit: 1,
    reason: 'palm_diagnosis',
    explicitStage: true,
    terms: ['palm injection assessment', 'palm injection diagnosis', 'manganese injection', 'magnesium injection', 'assessment', 'diagnosis', 'sample', 'sampling', 'test', 'testing', 'inspection', 'inspect', 'evaluation'],
  },
  // Lethal bronzing prevention, the main palm service (owner 2026-11-25, D8): its own Arbor-OTC card when the booking names it. After the
  // assessment and follow-up rules: a booking that names both a stage and the disease keeps its stage card.
  {
    programKey: 'palm_injection',
    visit: 4,
    reason: 'palm_lethal_bronzing',
    explicitStage: true,
    terms: ['lethal bronzing', 'bronzing', 'arbor otc', 'arbor-otc', 'oxytetracycline'],
  },
  {
    programKey: 'palm_injection',
    visit: 2,
    reason: 'palm_injection_application',
    serviceKeys: ['palm_injection', 'palm_injection_semiannual'],
    terms: ['palm injection', 'palm tree injection', 'palm tree injections', 'palm-jet', 'palm jet', 'mn-jet', 'mn jet', 'ima-jet', 'ima jet'],
  },
  {
    programKey: 'termite',
    visit: 4,
    reason: 'foam_drill',
    serviceKeys: ['termite_spot_treatment', 'foam_drill', 'foam_recurring'],
    terms: ['foam', 'drill', 'void', 'localized'],
  },
  {
    programKey: 'termite',
    visit: 5,
    reason: 'wood_treatment',
    serviceKeys: ['bora_care'],
    terms: ['bora', 'boracare', 'bora-care', 'wood treatment', 'borate'],
  },
  {
    programKey: 'termite',
    visit: 7,
    reason: 'slab_pretreatment',
    serviceKeys: ['termite_slab_pretreat', 'termite_pretreatment'],
    terms: ['pre-slab', 'preslab', 'pre slab', 'slab pretreat', 'slab pre-treat', 'preconstruction', 'pre-construction'],
  },
  {
    programKey: 'termite',
    visit: 3,
    reason: 'liquid_perimeter',
    serviceKeys: ['termite_liquid', 'termite_trenching'],
    terms: ['liquid', 'trench', 'trenching', 'rod', 'rodding', 'termidor', 'perimeter'],
  },
  {
    programKey: 'termite',
    visit: 2,
    reason: 'bait_monitoring',
    serviceKeys: ['termite_bait', 'termite_monitoring', 'termite_installation_setup', 'termite_active_annual', 'termite_active_bait_quarterly', 'termite_cartridge_replacement', 'pest_termite_bait_quarterly'],
    terms: ['bait', 'baiting', 'bait station', 'bait stations', 'station', 'stations', 'monitoring', 'monitor', 'monitors'],
  },
  {
    programKey: 'termite',
    visit: 6,
    reason: 'renewal_inspection',
    serviceKeys: ['termite_renewal', 'termite_bond_1yr', 'termite_bond_5yr', 'termite_bond_10yr'],
    terms: ['renewal', 'warranty', 'annual'],
  },
  {
    programKey: 'termite',
    visit: 8,
    reason: 'member_termite_inspection',
    serviceKeys: ['termite_inspection'],
    terms: ['annual termite inspection', 'member termite inspection', 'waveguard termite inspection'],
  },
  {
    programKey: 'termite',
    visit: 1,
    reason: 'termite_inspection',
    serviceKeys: ['wdo_inspection'],
    terms: ['termite', 'wdo', 'wood destroying', 'swarmer', 'swarm'],
  },
  // The Waves Assessment (catalog key lawn_inspection since its 2026-06 rename): a free walk of the property, no product.
  // By its key only: every booked assessment carries it (production read 2026-11-26), and a row with no key has no card.
  {
    programKey: 'assessment',
    visit: 1,
    reason: 'waves_assessment',
    serviceKeys: ['lawn_inspection'],
    terms: ['waves assessment'],
  },
  {
    programKey: 'pest',
    visit: 5,
    reason: 'fire_ant_service',
    serviceKeys: ['fire_ant'],
    terms: ['fire ant', 'fire ants'],
  },
  {
    programKey: 'pest',
    visit: 3,
    reason: 'ant_service',
    terms: ['ant', 'ants', 'ghost ant', 'ghost ants', 'carpenter ant', 'carpenter ants'],
  },
  // Ticks keep the pest visit-4 card. Flea has its own program (below, 2026-11-25); flea_tick is the
  // flea-only "Flea Control Service" since the 2026-07 rebrand and ticks are tick_control, so their match
  // reasons stay split and downstream labeling never calls a tick request a flea service.
  {
    programKey: 'pest',
    visit: 4,
    reason: 'tick_service',
    serviceKeys: ['tick_control'],
    terms: ['tick', 'ticks'],
  },
  // A pest re-service whose booking names the pest (reservice-pest-card.js): by card key only, never by name.
  { programKey: 'cockroach', visit: 1, reason: 'reservice_german_roach', serviceKeys: [CARD_KEYS.german_roach], terms: [] },
  { programKey: 'pest', visit: 7, reason: 'reservice_spiders', serviceKeys: [CARD_KEYS.spiders], terms: [] },
  { programKey: 'pest', visit: 8, reason: 'reservice_ants', serviceKeys: [CARD_KEYS.ants], terms: [] },
  {
    programKey: 'pest',
    visit: 1,
    reason: 'general_pest',
    // The general-pest catalog rows: "Initial Pest Cleanout" is a general
    // active-infestation treatment, not the German-roach cleanout its name
    // would otherwise match.
    // The other general pest rows keep this card under any name (a booking named "Re-Service" with the one-time key): the
    // close-out already reads these keys as regular pest work, and a service no rule claims gets no card (below).
    serviceKeys: ['pest_general_quarterly', 'pest_general_monthly', 'pest_initial_cleanout',
      'pest_general_bimonthly', 'pest_general_semiannual', 'one_time_pest_control', 'pest_re_service', 'pest_rodent_quarterly'],
    terms: ['pest', 'quarterly', 'bimonthly', 'bi-monthly', 'monthly', 'perimeter'],
    // A bare "Re-Service", "Callback", "Semi-Annual" or "Recurring" (with "Service" or "Visit" after it at most): names the
    // close-out reads as regular pest work with the house mix (client lib/pest-default-mix.js). The WHOLE name must be one of
    // them, and only on a visit with no catalog key: a longer name ("Wildlife Trapping Re-Service", "Bee / Wasp Nest Removal
    // Callback") or a keyed service no rule claims keeps no card.
    keylessNames: /^(re service|reservice|callback|semi annual|semiannual|recurring)( service| visit)?$/,
  },
  {
    programKey: 'tree_shrub',
    visit: 1,
    reason: 'tree_shrub',
    terms: ['tree', 'shrub', 'palm', 'ornamental'],
  },
  // Area add-on treatments (GATE_AREA_ADDONS, migration 20261008200000): one-time
  // treatments sold on an estimate, routed by catalog service key ONLY. No terms:
  // their display names ("Fire Ant Yard Treatment", "Yearly Lawn Insect Preventive")
  // read as pest or lawn jobs, and a name must never send them to those programs'
  // visits (nor another service to these). The web sweep applies no product and has
  // no visit.
  { programKey: 'area_addon', visit: 1, reason: 'area_addon_bed_pre_emergent', serviceKeys: ['area_addon_bed_pre_emergent'], terms: [] },
  { programKey: 'area_addon', visit: 2, reason: 'area_addon_lawn_insect_spot', serviceKeys: ['area_addon_lawn_insect_spot'], terms: [] },
  { programKey: 'area_addon', visit: 3, reason: 'area_addon_fire_ant_yard', serviceKeys: ['area_addon_fire_ant_yard'], terms: [] },
  { programKey: 'area_addon', visit: 4, reason: 'area_addon_lawn_insect_preventive', serviceKeys: ['area_addon_lawn_insect_preventive'], terms: [] },
  { programKey: 'area_addon', visit: 5, reason: 'area_addon_hardscape_weed', serviceKeys: ['area_addon_hardscape_weed'], terms: [] },
  // The bed weed plan (GATE_BED_WEEDS): one step a month, so the visit's month picks it.
  { programKey: 'bed_weeds', visit: 1, reason: 'bed_weed_control', serviceKeys: ['bed_weed_control'], terms: ['bed weed control'] },
  // Non-chemical field procedures (steps-only, zero chemical products prefilled).
  { programKey: 'field_nonchemical', visit: 1, reason: 'mud_dauber_removal', serviceKeys: ['mud_dauber_removal'], terms: ['mud dauber', 'mud daubers'] },
  { programKey: 'field_nonchemical', visit: 2, reason: 'area_addon_web_sweep', serviceKeys: ['area_addon_web_sweep'], terms: ['web sweep', 'cobweb sweep'] },
  { programKey: 'field_nonchemical', visit: 3, reason: 'wildlife_trapping', serviceKeys: ['wildlife_trapping'], terms: ['wildlife trapping', 'wildlife removal', 'wildlife'] },
  // Lawn jobs that put no product down, by catalog key only: their names read as lawn care, whose visits spray.
  { programKey: 'lawn_jobs', visit: 1, reason: 'plugging', serviceKeys: ['plugging'], terms: [] },
  { programKey: 'lawn_jobs', visit: 2, reason: 'lawn_soil_test', serviceKeys: ['lawn_soil_test'], terms: [] },
  // The converted mosquito misting system (misting PR 2a): routed by catalog service key, and by the system's own plan phrase
  // for a keyless row. Bare "misting" (the barrier program's 21-day cycle wording) never reaches these.
  { programKey: 'mosquito_misting', visit: 1, reason: 'misting_system_service', serviceKeys: ['mosquito_misting_service'], terms: ['misting service plan'] },
  { programKey: 'mosquito_misting', visit: 2, reason: 'misting_system_install', serviceKeys: ['mosquito_misting_install'], terms: [] },
  { programKey: 'mosquito_misting', visit: 3, reason: 'misting_system_refill', serviceKeys: ['mosquito_misting_refill'], terms: [] },
];

// The automatic mosquito misting SYSTEM's DESIGN-VISIT identity
// (mosquito_misting_system — see wiki/protocols/mosquito-misting-
// systems.md) is a consultation/equipment service with no chemical
// application protocol of its own, but its name and catalog category both
// share "mosquito"/"misting" with the barrier PROGRAM's mosquito_barrier
// rule (visit 1, terms include 'misting' for the barrier program's own
// "21-day misting" cycle-length copy) — left alone, a scheduled
// misting-system visit would resolve the barrier program's
// foliage/backpack spray steps. isMistingDesignConsultation (server/utils)
// is the shared, KEY-FIRST predicate every caller of this identity check
// uses — bare "misting" and the plain word "mosquito" keep routing to the
// barrier program exactly as before, and a future distinct catalog key
// (install/maintenance) is never swept in by name matching.
//
// A KEYLESS row whose name reads as a different, not-yet-built phase of the
// product (install/maintenance/refill — isMistingSystemServiceUnconfigured)
// is neither this consultation nor a barrier match: there is no live
// protocols.json program for it, so it gets its own explicit "no match"
// reason below instead of falling through to the barrier program.
function normalize(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function hasToken(normalized, token) {
  return normalized.split(/\s+/).includes(token);
}

function matchesTerm(normalized, term) {
  const normalizedTerm = normalize(term);
  if (!normalizedTerm) return false;
  if (normalizedTerm.includes(' ')) return normalized.includes(normalizedTerm);
  return hasToken(normalized, normalizedTerm);
}

// NOTE: deliberately rodent-only. A pest + TERMITE bait combination keeps the
// termite-bait PROTOCOL (the tech needs the station steps — codified in
// protocol-matcher.test.js "keeps pest and termite bait station combinations
// on termite bait protocol") even though the service LINE classifies pest for
// reporting. Protocol follows the work; line follows the report.
function isPestPrimaryCompanion(normalized) {
  return /\bpest\b.*\brodent\b/.test(normalized) && !/\b(lawn|turf|grass|weed|fertil|mosquito)\b/.test(normalized);
}

// Names decided before the rodent, mosquito, palm and termite words are read: a pest visit that names a companion service stays pest, and
// a flea job has its own card. "Flea & Tick" names a tick request too, and ticks stay on the pest tick card. Null: no decision here.
function pestOrFleaProgram(normalized) {
  if (isPestPrimaryCompanion(normalized)) return 'pest';
  const names = (token) => hasToken(normalized, token);
  return (names('flea') || names('fleas')) && !names('tick') && !names('ticks') ? 'flea' : null;
}

const BEE_WASP_TOKENS = [
  'bee', 'bees', 'beehive', 'wasp', 'wasps', 'hornet', 'hornets',
  'yellowjacket', 'yellowjackets', 'honeybee', 'honeybees', 'honeycomb',
];
const BEE_WASP_PHRASES = ['yellow jacket', 'stinging insect', 'comb removal', 'comb out'];
const FIELD_NONCHEMICAL_PHRASES = ['mud dauber', 'web sweep', 'cobweb sweep'];
const RODENT_TOKENS = ['rodent', 'rat', 'rats', 'mouse', 'mice', 'exclusion'];
// A keyless trap-only retainer ("Standard Trap-Only Retainer Service") names no rodent.
const RODENT_PHRASES = ['seal up', 'entry point', 'bird box', 'roof entry cover', 'dead animal', 'trap only retainer'];

function defaultPestProgram(normalized) {
  if (FIELD_NONCHEMICAL_PHRASES.some((phrase) => normalized.includes(phrase)) || hasToken(normalized, 'wildlife')) {
    return 'field_nonchemical';
  }
  const isBeeWasp = BEE_WASP_TOKENS.some((token) => hasToken(normalized, token))
    || BEE_WASP_PHRASES.some((phrase) => normalized.includes(phrase));
  return isBeeWasp ? 'bee_wasp' : 'pest';
}

function programKeyForService(serviceType) {
  const normalized = normalize(serviceType);
  if (isBedWeedPlan(serviceType)) return 'bed_weeds';
  // The misting SYSTEM's plan phrase is its own program (a keyless row); bare "misting" below stays the barrier program.
  if (normalized.includes('misting service plan')) return 'mosquito_misting';
  // 'turf' is the commercial turf-treatment synonym for the lawn program
  // ("Commercial Turf Treatment Program") — must route to the lawn protocol,
  // not fall through to pest.
  if (normalized.includes('lawn') || normalized.includes('turf')) return 'lawn';
  if (normalized.includes('bed bug') || normalized.includes('bedbug')) return 'bed_bug';
  if (normalized.includes('cockroach') || normalized.includes('roach') || normalized.includes('palmetto bug')) return 'cockroach';
  const named = pestOrFleaProgram(normalized);
  if (named) return named;
  if (
    RODENT_TOKENS.some((token) => hasToken(normalized, token)) ||
    RODENT_PHRASES.some((phrase) => normalized.includes(phrase))
  ) return 'rodent';
  if (normalized.includes('mosquito') || normalized.includes('misting') || normalized.includes('no see um')) return 'mosquito';
  if (
    normalized.includes('palm injection') ||
    normalized.includes('palm tree injection') ||
    normalized.includes('palm jet') ||
    normalized.includes('mn jet') ||
    normalized.includes('ima jet') ||
    normalized.includes('propizol') ||
    normalized.includes('manganese injection') ||
    normalized.includes('magnesium injection') ||
    normalized.includes('injection follow') ||
    normalized.includes('palm follow') ||
    normalized.includes('palm recheck') ||
    // Lethal bronzing prevention (D8): its own palm card.
    normalized.includes('lethal bronzing') ||
    normalized.includes('bronzing prevention') ||
    normalized.includes('arbor otc') ||
    normalized.includes('oxytetracycline')
  ) return 'palm_injection';
  if (
    normalized.includes('termite') ||
    normalized.includes('termiticide') ||
    normalized.includes('wdo') ||
    normalized.includes('wood destroying') ||
    normalized.includes('bora') ||
    normalized.includes('borate') ||
    normalized.includes('termidor') ||
    // Termite-bait product aliases the normalizer maps to termite labels —
    // the matcher must agree ("Trelona Installation", "Advance Monitoring").
    normalized.includes('trelona') ||
    hasToken(normalized, 'advance') ||
    normalized.includes('pre slab') ||
    normalized.includes('preslab') ||
    normalized.includes('foam drill') ||
    normalized.includes('wood treatment') ||
    normalized.includes('liquid perimeter') ||
    normalized.includes('trench')
  ) return 'termite';
  if (normalized.includes('tree') || normalized.includes('shrub') || normalized.includes('palm') || normalized.includes('ornamental') || normalized.includes('arborjet')) return 'tree_shrub';
  return defaultPestProgram(normalized);
}

function findVisit(program, visitNumber) {
  return (program?.visits || []).find((visit) => Number(visit.visit) === Number(visitNumber)) || null;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

// Month-keyed programs (tree & shrub: one visit per calendar month) resolve
// by the appointment's month, not the matcher rule's fixed visit — the
// tree_shrub rule's `visit: 1` is only the no-month fallback, so without a
// month every T&S appointment would show the January protocol. Programs
// whose visits are 'Any' (pest, termite, …) return null and keep their
// rule-picked visit.
// Shared with job-card.js seasonalVisit so every protocol surface agrees.
// `month` is "Apr"/"april"/4; anything else resolves no month (null).
function monthVisit(program, month) {
  const n = /^\d{1,2}$/.test(String(month ?? '').trim()) ? Number(month) : NaN;
  const abbr = String(month || '').slice(0, 3).toLowerCase();
  const key = n >= 1 && n <= 12 ? MONTHS[n - 1] : MONTHS.find((m) => m.toLowerCase() === abbr);
  if (!key) return null;
  return (program?.visits || []).find((visit) => visit?.month === key) || null;
}

// Consultation/equipment service, not a treatment — no program, no visit,
// by design. Every caller already treats a null program as "no protocol"
// (admin-protocols.js's /match and /completion-actions 404; job-card.js's
// resolveProtocolLines only when it does not itself force a programKey). A
// keyless row that names a different, not-yet-built phase of the product
// (install/maintenance/refill) is neither this consultation nor a barrier
// match — no live program exists for it (pricing and the install product
// set are owner-pending), so it gets its own explicit "no match" reason
// instead of falling through to the barrier program. Returns null when
// neither applies, so the caller proceeds with ordinary matching.
function mistingSystemMatchOverride(serviceType, serviceKey) {
  if (isMistingDesignConsultation({ serviceKey, name: serviceType })) {
    return {
      programKey: null,
      program: null,
      matchedVisit: null,
      matched: false,
      reason: 'misting_system_consultation',
    };
  }
  if (isMistingSystemServiceUnconfigured({ serviceKey, name: serviceType })) {
    return {
      programKey: null,
      program: null,
      matchedVisit: null,
      matched: false,
      reason: 'misting_system_service_unconfigured',
    };
  }
  return null;
}

// Package programs whose later visit has its own card. A name that states a later stage anywhere ("Flea Control Service
// Recheck", "German Roach Treatment 2", "Bed Bug Treatment Follow-Up") gets that card: the rule terms alone need the words
// side by side ("flea recheck"), so such a name fell to the first treatment and its growth regulator.
const STAGE_BY_NAME_RULES = { bed_bug: 'bed_bug_followup', flea: 'flea_followup', cockroach: 'cockroach_followup', bee_wasp: 'bee_wasp_followup' };
const LATER_STAGE_WORD = '(?:re-?check|follow[\\s-]?up|clearance)';
const LATER_STAGE_RE = new RegExp(`\\b${LATER_STAGE_WORD}\\b`, 'i');
// "Treatment 2", "Visit #3", "Treatment 2 Day 14", "2nd treatment", "third visit". The number must end the phrase or carry a day:
// "Treatment 2 bedrooms" and "Treatment 2-bedroom apartment" count rooms.
const NUMBERED_STAGE_RE = /\b(?:treatment|visit|service)\s*#?\s*[23]\b(?=\s*(?:$|[^a-z0-9\s-]|-(?![a-z])|(?:day|week)\b))|\b(?:second|third|2nd|3rd)\s+(?:treatment|visit|service)\b/i;
// "Visit 2 of 3", "Treatment 2 of 2 Visits": read before the visit counts are taken out.
const STAGE_OF_TOTAL_RE = /\b(?:treatment|visit|service)\s*#?\s*[23]\s+of\s+\d+\b/i;
// What a package sold on the first visit says about its later visits. These phrases are taken out, and the rest of the name is
// read for a stage, so "Visit 2 with Recheck" is still visit 2:
//   - a later visit named as an extra or ruled out: "Cleanout + 14 Day Follow-up", "Service with a free follow-up", "(no
//     follow-up)". Only filler words may sit between: "Flea & Tick Yard Treatment Service Recheck" is a recheck;
//   - "(Follow-up included)", "recheck is included";
//   - a count of visits sold: "(2 Visits)", "2-Visit Package", "3 treatments".
const EXTRA_FILLER = '(?:an?|one|the|free|complimentary|included|\\d+|days?|weeks?|months?)';
const PACKAGE_EXTRA_RES = [
  new RegExp(`(?:\\+|&|\\b(?:and|with|without|plus|incl|includes|including|no)\\b)[^a-z0-9]*(?:${EXTRA_FILLER}[^a-z0-9]+){0,4}${LATER_STAGE_WORD}\\b(?:[^a-z0-9]*includ(?:ed|ing)\\b)?`, 'gi'),
  new RegExp(`\\b${LATER_STAGE_WORD}\\b[^a-z0-9]*(?:is\\s+|are\\s+)?includ(?:ed|ing)\\b`, 'gi'),
];
const VISIT_COUNT_RE = /\b\d+\s*-?\s*(?:visits?|treatments?|services?|pack(?:age)?s?|x)\b/gi;

// Whether the name itself states a later stage, and the name with its package phrases taken out (the older side-by-side terms read
// that). Free text, so only its first 200 characters are read.
function stageInName(serviceType) {
  const noExtras = PACKAGE_EXTRA_RES.reduce((name, phrase) => name.replace(phrase, ' '), String(serviceType || '').slice(0, 200));
  const own = noExtras.replace(VISIT_COUNT_RE, ' ');
  return { own, later: STAGE_OF_TOTAL_RE.test(noExtras) || LATER_STAGE_RE.test(own) || NUMBERED_STAGE_RE.test(own) };
}

// The rule for a booking: the first rule of its program whose terms the name carries, or the rule that claims its catalog
// service key. The key wins, except over a rule marked `explicitStage` (the name itself says "second treatment" or "heat") and
// over a later stage the name states. In a package program the later-stage rule reads the name without its package phrases:
// "Flea Treatment (2 Visits)" is the first visit of two, not "flea treatment 2".
// A rule claims a name by its words, or (on a visit with no catalog key) by a whole bare name (keylessNames).
const ruleClaimsName = (rule, normalized, keyless) => rule.terms.some((term) => matchesTerm(normalized, term))
  || (keyless && !!rule.keylessNames?.test(normalized));

function ruleFor(keyRule, rules, normalized, serviceType, programKey, keyless = false) {
  const laterReason = STAGE_BY_NAME_RULES[programKey] || null;
  const stage = laterReason ? stageInName(serviceType) : { own: '', later: false };
  const ownNormalized = laterReason ? normalize(stage.own) : '';
  const named = rules.find((rule) => ruleClaimsName(rule, laterReason && rule.reason === laterReason ? ownNormalized : normalized, keyless));
  const later = stage.later ? rules.find((rule) => rule.reason === laterReason) : null;
  // Explicit later-stage wording ("Bed Bug Inspection Follow-Up") beats an
  // inspection stage rule, while heat/hybrid scope review always holds priority.
  if (later && named?.reason !== 'bed_bug_heat_scope_review') return later;
  // A rule with `followupOf` (e.g. rodent_followup) may only override an explicit
  // catalog key that belongs to its follow-up chain — never rodent_bait_* or exclusion_only.
  const explicitAllowed = named?.explicitStage
    && (!named.followupOf || !keyRule || named.followupOf.includes(keyRule.reason));
  if (explicitAllowed) return named;
  return later || keyRule || named;
}

function matchServiceProtocol(protocols, serviceType, { serviceKey = null, month = null } = {}) {
  const override = mistingSystemMatchOverride(serviceType, serviceKey);
  if (override) return override;
  const normalized = normalize(serviceType);
  // The catalog service key outranks the name: a rule that claims the key
  // is the match, and the program is that rule's.
  // (No rule lists an empty key, so a visit with no key finds none. No rule belongs to the lawn program: its plan engine owns the visit.)
  const keyRule = MATCH_RULES.find((rule) => rule.serviceKeys?.includes(serviceKey));
  const programKey = keyRule?.programKey || programKeyForService(serviceType);
  const rules = MATCH_RULES.filter((rule) => rule.programKey === programKey);
  // A picked native roach wins over the name's stage: "Treatment 2" is the German follow-up.
  const matchedRule = serviceKey === NATIVE_CARD_KEY ? keyRule : ruleFor(keyRule, rules, normalized, serviceType, programKey, !serviceKey);
  const program = protocols?.[programKey];
  if (!program) return { programKey, program: null, matchedVisit: null, matched: false, reason: 'program_missing' };
  // No protocol = no chemical plan (owner pick D18, 2026-11-25). "pest" is where a name that says nothing lands
  // (programKeyForService's last line), so a service no pest rule claims (mud dauber removal, a bird box, wildlife
  // trapping) used to get the general pest card and its products. It gets no card: every surface then shows its own
  // "no treatment protocol" state and prefills nothing, until the service has a card.
  if (!matchedRule && programKey === 'pest') return { programKey: null, program: null, matchedVisit: null, matched: false, reason: 'no_protocol' };

  const fallbackVisit = program.visits?.[0] || null;
  const ruleVisit = matchedRule ? findVisit(program, matchedRule.visit) || fallbackVisit : fallbackVisit;
  const seasonal = monthVisit(program, month);
  const matchedVisit = seasonal || ruleVisit;

  return {
    programKey,
    program,
    matchedVisit,
    matched: !!matchedRule,
    reason: matchedRule?.reason || 'category_default',
    // Booked on the heat row: sold heat work, so its later visit still gets the follow-up card (followupVisitMatch).
    soldHeat: serviceKey === BED_BUG_HEAT_SERVICE_KEY,
  };
}

// A follow-up booked from a finished visit copies that visit's name and service key, and is marked only by
// scheduled_services.followup_source_service_id. Its name therefore matches the SOURCE visit's card. When the
// program has a follow-up card (its one rule whose reason ends `_followup`), a follow-up booking gets that card.
// Every surface that shows a visit's card or products applies this to its match: the job card, the schedule
// panel, the completion actions and the completion product defaults. A program with no follow-up rule keeps
// its match. A follow-up rule with `followupOf` replaces only the cards it lists (the first treatment): a visit
// whose own name already says its stage (a clearance check, a third treatment, a scope review) keeps that card.
function followupVisitMatch(match, isFollowup) {
  // A re-service's card is the pest it was booked for (reservice-pest-card.js), whatever visit it was booked from. The native
  // roach card has no follow-up card: the one there is treats German roaches.
  if (!isFollowup || !match?.program || /^(?:reservice_|american_roach_exterior$)/.test(match.reason)) return match;
  // The rule that lists this card in followupOf, else the program's catch-all *_followup rule (one with no followupOf).
  const rules = MATCH_RULES.filter((entry) => entry.programKey === match.programKey && (entry.followupOf || /_followup$/.test(entry.reason || '')));
  const rule = rules.find((entry) => entry.followupOf?.includes(match.soldHeat ? 'bed_bug_treatment' : match.reason)) || rules.find((entry) => !entry.followupOf);
  if (!rule) return match;
  const visit = findVisit(match.program, rule.visit);
  return visit ? { ...match, matchedVisit: visit, matched: true, reason: rule.reason } : match;
}

module.exports = {
  MATCH_RULES,
  followupVisitMatch,
  matchServiceProtocol,
  monthVisit,
  programKeyForService,
};
