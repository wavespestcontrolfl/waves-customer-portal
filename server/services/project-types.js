/**
 * Project types registry — declarative config for the Projects feature.
 *
 * Each type defines its label, whether it supports a follow-up visit, the
 * photo categories the tech picks from, and the structured findings fields
 * that render into the form and the customer-facing report.
 *
 * Adding a new type = add a row here + seed a report section in
 * client/src/pages/ReportViewPage.jsx. No schema change required.
 */

// Termite treatment method groupings for the Phase-3 compliance rules
// (Codex r2 on #2703). Single source of truth — the typed validator, the
// schema requiredUnless metadata, and the project send-readiness gate all
// derive from these, so the three enforcement points can't drift.
// - Liquid-dilution methods carry a finished-solution strength (% solution
//   is FAC 5E-14 application detail); bait/cartridge work has no dilution
//   to report and 'Other' is unknowable.
// - Perimeter methods are the exterior applications carrying the
//   FS 482.2265 posted-notice duty — 'Not applicable' is a contradiction
//   there, not an answer.
const {
  TERMITE_LIQUID_DILUTION_METHODS,
  TERMITE_NON_DILUTION_METHODS,
  TERMITE_NO_LENGTH_METHODS,
  TERMITE_NO_DEPTH_METHODS,
  TERMITE_PERIMETER_METHODS,
  FOUNDATION_TYPES,
} = require('../../shared/termite-treatment-methods.json');

// Palm names for the T&S "Palm types seen" chips: the rows of the field guide's
// palm-type table, so the two lists cannot drift. multi_select stores a
// comma-joined string, so no option may contain a comma.
const TREE_SHRUB_PALM_TYPE_OPTIONS = require('../config/tree-shrub-field-guide.json').palmTypes.rows.map((row) => row.name);
const TREE_SHRUB_FERTILIZER_EVIDENCE = require('../../shared/tree-shrub-fertilizer-evidence.json');
const TREE_SHRUB_PEST_EVIDENCE = require('../../shared/tree-shrub-pest-check.json');

const WDO_TARGET_OPTIONS = [
  'Subterranean termites',
  'Formosan subterranean termites',
  'Drywood termites',
  'Dampwood termites',
  'Powderpost beetles',
  'Old house borers',
  'Wood-decay fungi',
  'Wood-destroying beetles',
  'Other',
];

const WDO_CONSTRUCTION_OPTIONS = [
  'CMU / Concrete Masonry Unit',
  'Wood Frame',
  'Metal Frame',
  'Manufactured / Mobile Home',
];

const BORATE_SECTION = 'Borate wood treatment (Bora-Care jobs only)';

// The certificate's wood base plate share (the Bora-Care label's 60% test):
// a plain percent from 0 to 100, "85" or "85%". Anything else is null.
function woodBasePlatePct(value) {
  const match = /^(\d{1,3}(?:\.\d+)?)\s*%?$/.exec(String(value ?? '').trim());
  const pct = match ? Number(match[1]) : NaN;
  return pct >= 0 && pct <= 100 ? pct : null;
}

const PROJECT_TYPES = {
  wdo_inspection: {
    label: 'WDO Inspection',
    short: 'WDO',
    defaultTitle: 'WDO Inspection Service',
    requiresFollowup: false,
    photoCategories: [
      'other',
      'wdo_evidence',
      'wdo_damage',
      'previous_treatment',
      'treatment_document',
      'notice',
      'inaccessible_area',
      'exterior',
      'interior',
      'attic',
      'crawlspace',
    ],
    // `section` groups the form into scannable blocks (rendered as inline
    // headers by CreateProjectModal, same pattern as the typed completion's
    // sectioned findings). Presentation-only: field order is unchanged, the
    // FDACS-13645 PDF and report renderers read keys, never sections.
    findingsFields: [
      { key: 'property_address', label: 'Property inspected', type: 'text', section: 'Property & scope', placeholder: 'Street address, city, state, ZIP' },
      { key: 'structures_inspected', label: 'Structure(s) inspected', type: 'textarea', section: 'Property & scope', placeholder: 'Main home, attached garage, detached garage, shed, addition…' },
      { key: 'structure_type', label: 'Structure type', type: 'select', section: 'Property & scope', options: WDO_CONSTRUCTION_OPTIONS },
      { key: 'inspection_fee', label: 'Inspection fee ($)', type: 'text', section: 'Property & scope', placeholder: 'Any amount, e.g. 175 — varies by construction (wood frame), new build, prior termite history' },
      { key: 'requested_by', label: 'Inspection requested by', type: 'customer_search', customerValue: 'contact_summary', section: 'Property & scope', placeholder: 'Search customer database or type name and contact information' },
      { key: 'report_sent_to', label: 'Report sent to', type: 'customer_search', customerValue: 'contact_summary', section: 'Property & scope', placeholder: 'Search customer database or type name and contact information if different' },
      { key: 'inspection_scope', label: 'Visible / accessible areas inspected', type: 'textarea', section: 'Property & scope', placeholder: 'Interior, attic access, garage, exterior perimeter, crawlspace…' },
      { key: 'wdo_finding', label: 'FDACS Section 2 finding', type: 'select', section: 'Findings (FDACS Section 2)', options: ['No visible signs of WDO observed', 'Visible evidence of WDO observed'] },
      { key: 'live_wdo', label: 'Live WDO(s)', type: 'textarea', section: 'Findings (FDACS Section 2)', placeholder: 'Common name of organism and location, if any' },
      { key: 'wdo_evidence', label: 'Evidence of WDO(s)', type: 'textarea', section: 'Findings (FDACS Section 2)', placeholder: 'Dead insects/parts, frass, shelter tubes, exit holes, description and location' },
      { key: 'wdo_damage', label: 'Damage caused by WDO(s)', type: 'textarea', section: 'Findings (FDACS Section 2)', placeholder: 'Common name, description, and location of visible damage' },
      { key: 'inaccessible_areas', label: 'Obstructions / inaccessible areas', type: 'textarea', section: 'Findings (FDACS Section 2)', placeholder: 'Attic, interior, exterior, crawlspace, other: specific areas and reasons' },
      { key: 'previous_treatment_evidence', label: 'Evidence of previous treatment', type: 'select', section: 'Previous treatment', defaultValue: 'No', options: ['No', 'Yes'] },
      { key: 'previous_treatment_notes', label: 'Previous treatment observations', type: 'textarea', section: 'Previous treatment', placeholder: 'Visible evidence suggesting possible previous treatment' },
      { key: 'notice_location', label: 'Notice of Inspection location', type: 'text', section: 'Notice & treatment at inspection', defaultValue: 'Electrical Panel', placeholder: 'Where the notice was affixed to the structure', disableDictation: true },
      { key: 'treated_at_inspection', label: 'Treated at time of inspection', type: 'select', section: 'Notice & treatment at inspection', defaultValue: 'No', options: ['No', 'Yes'] },
      { key: 'organism_treated', label: 'Organism treated', type: 'multi_select', section: 'Notice & treatment at inspection', options: WDO_TARGET_OPTIONS },
      { key: 'pesticide_used', label: 'Pesticide used', type: 'product_search', section: 'Notice & treatment at inspection', placeholder: 'Search product catalog or type product name' },
      { key: 'treatment_terms', label: 'Treatment terms and conditions', type: 'textarea', section: 'Notice & treatment at inspection' },
      { key: 'treatment_method', label: 'Treatment method', type: 'select', section: 'Notice & treatment at inspection', options: ['Whole structure', 'Spot treatment', 'Not applicable'] },
      { key: 'spot_treatment_location', label: 'Spot treatment location / description', type: 'text', section: 'Notice & treatment at inspection', placeholder: 'Describe exact area(s) spot-treated', disableDictation: true },
      { key: 'treatment_notice_location', label: 'Treatment notice location', type: 'text', section: 'Notice & treatment at inspection', disableDictation: true },
      { key: 'comments', label: 'Comments / financial disclosure notes', type: 'textarea', section: 'Comments', placeholder: 'Additional FDACS Section 5 comments' },
    ],
  },

  termite_inspection: {
    label: 'Termite Inspection',
    short: 'Termite',
    description: 'Standalone termite inspection (not for real-estate transactions — use WDO for those).',
    requiresFollowup: false,
    photoCategories: ['exterior', 'foundation', 'garage', 'attic', 'crawlspace', 'evidence', 'other'],
    findingsFields: [
      { key: 'areas_inspected', detail: true, label: 'Areas inspected', type: 'textarea' },
      // FS 482.226 report-content requirements for a for-a-fee inspection
      // (owner Phase-3 signoff 2026-07-13): the report states visible
      // accessible areas not inspected (and why) and that the inspection
      // notice was affixed. The routine-maintenance clause covers the FORM,
      // not the content.
      { key: 'areas_not_inspected', label: 'Areas not inspected / why', type: 'textarea', placeholder: 'Visible accessible areas not inspected and why; inaccessible areas (e.g. attic decked over, locked shed). Write "None" if everything visible was inspected.' },
      { key: 'termite_type', label: 'Termite species (if found)', type: 'select', options: ['None observed', 'Eastern subterranean', 'Formosan', 'Drywood', 'Dampwood', 'Unknown', 'Unknown — sample collected'] },
      { key: 'activity_status', label: 'Activity status', type: 'select', options: ['No activity', 'Old / inactive damage', 'Active infestation'] },
      { key: 'infestation_extent', detail: true, label: 'Infestation extent', type: 'textarea' },
      { key: 'treatment_recommendation', detail: true, label: 'Recommended treatment', type: 'textarea' },
      // tapOnly: the state's notice question is always a tap, never filled
      // from the technician's notes (owner, Fast Complete mockup v8).
      { key: 'inspection_notice_affixed', label: 'Inspection notice affixed', type: 'select', options: ['Yes', 'No'], tapOnly: true },
    ],
  },

  pest_inspection: {
    label: 'Pest Inspection',
    short: 'Pest',
    description: 'General pest survey (ants, roaches, spiders, etc.) — often pre-treatment scoping.',
    requiresFollowup: false,
    photoCategories: ['exterior', 'kitchen', 'bathroom', 'garage', 'attic', 'entry_point', 'evidence', 'other'],
    findingsFields: [
      { key: 'inspection_type', label: 'Inspection type', type: 'select', section: 'Inspection scope', options: ['General pest inspection', 'Callback diagnostic', 'Estimate inspection', 'Follow-up inspection'] },
      { key: 'areas_inspected', detail: true, label: 'Areas inspected', type: 'chips', section: 'Inspection scope', options: [
        'Exterior perimeter', 'Foundation', 'Garage', 'Attic entry', 'Kitchen', 'Bathrooms',
        'Bedrooms', 'Lanai', 'Pool cage', 'Eaves / soffits', 'Crawlspace', 'Landscaping',
        'Utility penetrations', 'Roofline from ground',
      ] },
      { key: 'severity', label: 'Severity', type: 'select', section: 'Findings', options: ['None observed', 'Low', 'Moderate', 'Heavy', 'Severe'] },
      { key: 'pests_identified', label: 'Pests identified', type: 'text', section: 'Findings', placeholder: 'e.g. German roaches (kitchen), ghost ants (bath #2)' },
      { key: 'findings_observed', label: 'What we observed', type: 'chips', section: 'Findings', options: [
        'Active pest activity', 'Past evidence only', 'No live activity observed',
        'Moisture concern', 'Entry points found', 'Sanitation concern', 'Structural gaps',
        'Damage observed',
      ] },
      { key: 'conducive_conditions', detail: true, label: 'Conducive conditions', type: 'chips', section: 'Findings', options: [
        'Moisture present', 'Food debris', 'Clutter / cardboard', 'Vegetation touching structure',
        'Gaps / unsealed penetrations', 'Trash storage issues',
      ] },
      { key: 'access_limitations', detail: true, label: 'Access limitations', type: 'chips', section: 'Limitations', options: [
        'No limitations', 'Attic not accessible', 'Stored items limited inspection',
        'Heavy vegetation', 'Locked gate', 'Pet present', 'Weather limited exterior',
        'Customer not home', 'Area not safely accessible',
      ] },
      { key: 'customer_recommendations', detail: true, label: 'Customer recommendations', type: 'chips', section: 'Recommendations', options: [
        'Seal entry gaps', 'Reduce clutter', 'Trim vegetation', 'Correct moisture issue',
        'Treatment program recommended', 'Monitor activity',
      ] },
    ],
  },

  // Flea service (owner spec 2026-06-12, Phase 2 §5) — tap-to-fill replaces
  // the old textarea form (stored v1 snapshots keep rendering). Customer
  // cooperation must be VERY clear: treatment alone underperforms if
  // vacuuming, pets, and yard conditions are ignored — the aftercare chips
  // are required and the report carries a deterministic cooperation line.
  flea: {
    label: 'Flea Service',
    short: 'Flea',
    description: 'Flea inspection + treatment: activity level and areas, treatments, contributing conditions, and required customer aftercare.',
    requiresFollowup: false,
    photoCategories: ['exterior', 'living_area', 'bedroom', 'pet_area', 'yard', 'evidence', 'treatment_area', 'other'],
    findingsFields: [
      { key: 'evidence_level', label: 'Evidence / activity level', type: 'select', section: 'Activity', options: [
        'None observed', 'Suspected', 'Light', 'Moderate', 'Heavy',
      ] },
      // Conditionally required: there is no truthful area to name on a
      // 'None observed' visit. requiredUnless is served in the schema slice
      // so the client pre-submit gate mirrors the server enforcement.
      { key: 'activity_areas', detail: true, label: 'Activity areas', type: 'chips', section: 'Activity', requiredUnless: { field: 'evidence_level', value: 'None observed' }, options: [
        'Interior', 'Exterior lawn', 'Pet resting area', 'Shaded yard', 'Lanai',
        'Around bedding', 'Carpet / rugs', 'Furniture', 'Garage', 'Other',
      ] },
      { key: 'areas_treated', label: 'Areas treated', type: 'chips', section: 'Treatment', options: [
        'Interior living areas', 'Bedrooms', 'Carpet / rugs', 'Furniture / upholstery',
        'Pet resting areas', 'Garage', 'Lanai', 'Front lawn', 'Back lawn',
        'Side lawns', 'Shaded yard areas', 'Landscape beds', 'Other',
      ] },
      { key: 'treatment_completed', label: 'Treatment completed', type: 'chips', section: 'Treatment', options: [
        'Exterior flea treatment', 'Interior flea treatment', 'Growth regulator',
        'Crack / crevice treatment', 'Lawn treatment', 'Pet resting area treatment',
        'Inspection only', 'Limited treatment',
      ] },
      { key: 'contributing_conditions', detail: true, label: 'Contributing conditions', type: 'chips', section: 'Conditions', options: [
        'Pets present', 'Wildlife activity', 'Shaded / moist yard', 'Tall grass',
        'Pet bedding', 'Rugs / carpet', 'Vacuuming needed', 'Untreated pets', 'Access limitation',
      ] },
      { key: 'customer_prep', label: 'Customer prep / aftercare', type: 'chips', section: 'Customer aftercare', options: [
        'Vacuum daily for 2 weeks', 'Wash pet bedding', 'Treat pets through veterinarian',
        'Keep grass mowed', 'Avoid washing treated areas immediately',
        'Keep people / pets off until dry', 'Follow-up recommended',
      ] },
    ],
  },

  cockroach: {
    label: 'Cockroach Treatment',
    short: 'Cockroach',
    description: 'Cockroach inspection + treatment — species ID, harborage and conducive conditions, treatment notes, and customer prep. German cockroach always warrants a follow-up visit.',
    requiresFollowup: true,
    photoCategories: ['kitchen', 'bathroom', 'interior', 'exterior', 'entry_point', 'harborage', 'evidence', 'treatment_area', 'other'],
    findingsFields: [
      { key: 'species', label: 'Species', type: 'select', section: 'Species & activity', options: ['German', 'American', 'Smoky brown', 'Mixed', 'Unknown'] },
      { key: 'activity_level', label: 'Activity level', type: 'select', section: 'Species & activity', options: ['None observed', 'Low', 'Moderate', 'Heavy', 'Severe'] },
      { key: 'activity_locations', detail: true, label: 'Where activity was noted', type: 'chips', section: 'Species & activity', options: [
        'Kitchen', 'Bathrooms', 'Laundry', 'Garage', 'Pantry', 'Under sink',
        'Behind refrigerator', 'Behind stove', 'Dishwasher area', 'Cabinet hinges',
        'Plumbing penetrations', 'Exterior mulch / landscape', 'Lanai',
      ] },
      { key: 'evidence_observed', detail: true, label: 'Evidence observed', type: 'chips', section: 'Evidence', options: [
        'Live roaches', 'Dead roaches', 'Droppings', 'Egg cases', 'Cast skins', 'Odor',
        'Grease / food debris', 'Moisture present',
      ] },
      { key: 'conducive_conditions', detail: true, label: 'Conducive conditions', type: 'chips', section: 'Evidence', options: [
        'Moisture / leaks', 'Food debris', 'Clutter', 'Cardboard storage', 'Open trash',
        'Pet food out', 'Gaps / unsealed penetrations',
      ] },
      { key: 'areas_treated', label: 'Areas treated', type: 'chips', section: 'Work completed', options: [
        'Kitchen', 'Bathrooms', 'Laundry / utility room', 'Pantry', 'Cabinets',
        'Under sinks', 'Appliance areas', 'Plumbing penetrations', 'Baseboards',
        'Wall voids', 'Garage', 'Attic', 'Exterior perimeter', 'Landscape beds',
        'Lanai / pool cage', 'Other',
      ] },
      // Derived from the products recorded at completion (owner ruling
      // 2026-09-26 — "just add solutions used", the same shape as T&S
      // `treatments_completed`): the tech never taps this by hand.
      // complete-scheduled-service.js fills it from the submitted product rows
      // (cockroach-work-from-products.js) before the snapshot freezes, so the
      // report, Today's Result, treatment evidence and trace eligibility keep
      // reading the same chip vocabulary. Records completed before the change
      // keep the chips the tech picked.
      { key: 'work_completed', label: 'Work completed today', type: 'chips', section: 'Work completed', autoFilled: true, options: [
        'Bait placement', 'Insect growth regulator', 'Crack & crevice treatment',
        'Dust application', 'Flush-out treatment', 'Exterior perimeter treatment',
        'Glue boards placed', 'Monitoring stations placed', 'Sanitation review completed',
      ] },
      { key: 'customer_prep', detail: true, label: 'How the customer can help', type: 'chips', section: 'Customer prep', options: [
        'Remove food debris', 'No over-the-counter sprays', 'Keep counters clean',
        'Reduce clutter', 'Empty trash nightly', 'Fix plumbing leaks',
        'Do not disturb bait placements',
      ] },
    ],
  },

  // German roach knockdown (owner spec 2026-06-12, Phase 2 §8B) — the
  // multi-visit interior sanitation/bait/IGR program. Distinct from the
  // generic cockroach type and from palmetto knockdown: German work lives in
  // kitchens and appliances, runs on bait + IGR, and only works with
  // customer cooperation — the report's cooperation language is mandatory
  // and deterministic (see buildTodaysResult), never chip-dependent.
  german_roach_knockdown: {
    label: 'German Roach Knockdown',
    short: 'German Knockdown',
    description: 'Initial German cockroach knockdown: interior bait/IGR program with mandatory customer-cooperation guidance and a 10–14 day follow-up.',
    requiresFollowup: true,
    photoCategories: ['kitchen', 'bathroom', 'appliance_area', 'cabinet', 'harborage', 'evidence', 'treatment_area', 'other'],
    findingsFields: [
      // 'None observed' exists for the follow-up visit's cleared state (the
      // gauge contract requires a 0-mapped option) — the initial knockdown
      // always has activity by definition.
      { key: 'activity_level', label: 'Activity level', type: 'select', section: 'Activity', options: ['None observed', 'Light', 'Moderate', 'Heavy', 'Severe'] },
      { key: 'rooms_treated', detail: true, label: 'Rooms treated', type: 'text', section: 'Activity', placeholder: 'Kitchen, hall bath, laundry…' },
      { key: 'areas_treated', label: 'Areas treated', type: 'chips', section: 'Treatment', options: [
        'Kitchen', 'Pantry', 'Dining area', 'Living room', 'Bathrooms', 'Laundry / utility room',
        'Garage', 'Cabinets', 'Under sinks', 'Appliance areas', 'Wall voids', 'Other',
      ] },
      { key: 'primary_harborage', detail: true, label: 'Primary harborage', type: 'chips', section: 'Activity', options: [
        'Behind refrigerator', 'Behind stove', 'Under sink', 'Dishwasher area',
        'Cabinet hinges', 'Pantry', 'Bathroom plumbing', 'Wall voids', 'Other',
      ] },
      { key: 'live_roaches_observed', detail: true, label: 'Live roaches observed', type: 'select', section: 'Evidence', options: ['Yes', 'No'] },
      { key: 'droppings_egg_cases', detail: true, label: 'Droppings / egg cases observed', type: 'select', section: 'Evidence', options: ['Yes', 'No'] },
      { key: 'sanitation_issue', detail: true, label: 'Sanitation issue', type: 'select', section: 'Conditions', options: ['Yes', 'No'] },
      { key: 'moisture_leak_issue', detail: true, label: 'Moisture / leak issue', type: 'select', section: 'Conditions', options: ['Yes', 'No'] },
      { key: 'prep_status', detail: true, label: 'Customer prep status', type: 'select', section: 'Conditions', options: ['Completed', 'Partial', 'Not started'] },
      { key: 'treatment_completed', label: 'Treatment completed', type: 'chips', section: 'Treatment', options: [
        'Gel bait', 'Insect growth regulator', 'Crack & crevice treatment',
        'Dust application', 'Vacuum / flush-out', 'Monitors / glue boards',
        'Appliance-area treatment', 'Cabinet hinge treatment', 'Plumbing penetration treatment',
      ] },
      { key: 'monitors_placed', detail: true, label: 'Monitors placed', type: 'select', section: 'Treatment', options: ['Yes', 'No'] },
      { key: 'followup_required', label: 'Follow-up required', type: 'select', section: 'Follow-up', options: ['Yes', 'No'] },
      // Conditionally required: only meaningful once a follow-up is required
      // ('Yes' is the only non-'No' answer). requiredUnless is served in the
      // schema slice so the client pre-submit gate mirrors the server.
      { key: 'followup_window', detail: true, label: 'Follow-up window', type: 'select', section: 'Follow-up', requiredUnless: { field: 'followup_required', value: 'No' }, options: ['10–14 days', '2–3 weeks', 'As needed'] },
    ],
  },

  // Palmetto / large roach knockdown (owner spec §8A) — large-roach
  // reduction with an exclusion/moisture/perimeter story, NOT the German
  // interior program. The flush disclosure ("some activity may be seen
  // temporarily") is deterministic in the report body.
  palmetto_roach_knockdown: {
    label: 'Palmetto Roach Knockdown',
    short: 'Palmetto Knockdown',
    description: 'Initial large-roach (palmetto/American/smoky brown) knockdown: interior relief plus exterior harborage, moisture, and entry-point focus.',
    requiresFollowup: false,
    photoCategories: ['kitchen', 'garage', 'exterior', 'entry_point', 'harborage', 'evidence', 'treatment_area', 'other'],
    findingsFields: [
      { key: 'roach_type', detail: true, label: 'Roach type', type: 'select', section: 'Activity', options: ['Palmetto', 'American', 'Smoky brown', 'Unknown large roach'] },
      // 'None observed' = the cleared state for revisits (gauge contract).
      { key: 'activity_level', label: 'Activity level', type: 'select', section: 'Activity', options: ['None observed', 'Light', 'Moderate', 'Heavy'] },
      // Conditionally required: a cleared visit has no truthful location to
      // name. requiredUnless is served in the schema slice so the client
      // pre-submit gate mirrors the server enforcement (flea precedent).
      { key: 'activity_locations', detail: true, label: 'Activity locations', type: 'chips', section: 'Activity', requiredUnless: { field: 'activity_level', value: 'None observed' }, options: [
        'Kitchen', 'Bathrooms', 'Garage', 'Laundry', 'Lanai', 'Attic',
        'Exterior perimeter', 'Entry doors', 'Mulch / landscape beds', 'Drains',
      ] },
      { key: 'interior_activity', detail: true, label: 'Interior activity', type: 'select', section: 'Pressure', options: ['Yes', 'No'] },
      { key: 'exterior_harborage', detail: true, label: 'Exterior harborage', type: 'select', section: 'Pressure', options: ['Yes', 'No'] },
      { key: 'moisture_issue', detail: true, label: 'Moisture issue', type: 'select', section: 'Pressure', options: ['Yes', 'No'] },
      { key: 'entry_points_observed', detail: true, label: 'Entry points observed', type: 'select', section: 'Pressure', options: ['Yes', 'No'] },
      { key: 'areas_treated', label: 'Areas treated', type: 'chips', section: 'Treatment', options: [
        'Kitchen', 'Bathrooms', 'Laundry / utility room', 'Garage', 'Attic',
        'Interior entry points', 'Exterior perimeter', 'Foundation', 'Eaves / soffits',
        'Lanai / pool cage', 'Drains / moisture areas', 'Landscape beds', 'Other',
      ] },
      { key: 'treatment_completed', label: 'Treatment completed', type: 'chips', section: 'Treatment', options: [
        'Interior crack & crevice', 'Exterior perimeter treatment', 'Garage treatment',
        'Attic / void treatment', 'Drain / moisture area treatment', 'Bait placement',
        'Dust application', 'Glue boards placed',
      ] },
      { key: 'customer_recommendations', detail: true, label: 'Customer recommendations', type: 'chips', section: 'Recommendations', options: [
        'Keep garage seals tight', 'Reduce moisture near entry points', 'Seal exterior gaps',
        'Trim vegetation from structure', 'Remove debris near foundation',
        'Store firewood away from home',
      ] },
      { key: 'followup_needed', label: 'Follow-up needed', type: 'select', section: 'Follow-up', options: ['Yes', 'No'] },
    ],
  },

  // Rodent exclusion (owner spec 2026-06-12, Phase 2 §1) — a
  // repair/prevention service, NOT a trapping report: entry points sealed,
  // materials used, remaining risks. Tap-to-fill replaces the old textarea
  // form (stored v1 snapshots keep rendering from their persisted labels).
  // Wording rule (also banned-copy enforced): never "rodent-proof" —
  // repairs "reduce rodent access and help prevent re-entry".
  rodent_exclusion: {
    label: 'Rodent Exclusion',
    short: 'Rodent Exclusion',
    description: 'Rodent exclusion repair visit: work areas, entry points addressed, repairs and materials, remaining concerns.',
    requiresFollowup: false,
    photoCategories: ['exterior', 'entry_point', 'exclusion_work', 'before', 'after', 'attic', 'garage', 'crawlspace', 'other'],
    // Simplified 2026-07-23 (owner directive, same lane as the T&S closeout):
    // exclusion_areas retired — the entry points ARE the work locations, so
    // the tech was tapping the same places twice. The report opener falls
    // back to its generic sentence and the entry-points sentence carries the
    // location detail. Copy-map labels stay for stored snapshots.
    findingsFields: [
      { key: 'entry_points_addressed', label: 'Entry points addressed', type: 'chips', section: 'Entry points', requiredUnless: { field: 'exclusion_work_completed', values: ['Inspection only', 'All traps removed (final check)'] }, options: [
        'Garage door gaps', 'AC line penetration', 'Plumbing / electrical penetration',
        'Roof return gap', 'Soffit / fascia gap', 'Vent / screen opening',
        'Door sweep gap', 'Weep hole / open masonry gap', 'Foundation gap', 'Other',
      ] },
      { key: 'exclusion_work_completed', label: 'Work completed', type: 'chips', section: 'Work completed', options: [
        'Sealed entry point', 'Installed hardware cloth / mesh', 'Installed sealant / foam / backer',
        'Repaired screen / vent', 'Installed door sweep / seal', 'Reinforced opening',
        'Temporary seal', 'Permanent exclusion repair', 'All traps removed (final check)', 'Inspection only',
      ] },
      { key: 'traps_removed', detail: true, label: 'Traps removed (final check)', type: 'count', section: 'Trap count-out' },
      { key: 'exclusion_materials', label: 'Materials used', type: 'chips', section: 'Work completed', requiredUnless: { field: 'exclusion_work_completed', values: ['Inspection only', 'All traps removed (final check)'] }, options: [
        'Hardware cloth', 'Rodent-resistant mesh', 'Sealant', 'Foam + mesh backing',
        'Sheet metal', 'Door sweep / weatherstrip', 'Vent cover', 'Concrete / mortar patch', 'Other',
      ] },
      { key: 'remaining_concerns', label: 'Remaining concerns', type: 'chips', section: 'Remaining concerns', options: [
        'Activity still present', 'Trapping still active', 'Area inaccessible',
        'Structural repair needed by others', 'Tree limbs touching roof',
        'Garage seal replacement needed', 'Customer declined repair',
        'Moisture / sanitation concern', 'No remaining concerns observed',
      ] },
    ],
  },

  // Rodent sanitation (owner spec §2) — a health/safety cleanup report, not
  // a pest-control treatment report: contamination level, what was cleaned,
  // and what limited the cleanup. Serves all three prod tiers
  // (light / standard / heavy). No activity gauge: contamination is a
  // cleanup measure, and pushing it onto the rodent_activity trend would
  // corrupt the program trend line.
  rodent_sanitation: {
    label: 'Rodent Sanitation',
    short: 'Rodent Sanitation',
    description: 'Rodent sanitation cleanup visit: areas serviced, contamination level, evidence cleaned, limitations, recommendations.',
    requiresFollowup: false,
    photoCategories: ['attic', 'garage', 'before', 'after', 'contamination', 'insulation', 'other'],
    findingsFields: [
      { key: 'sanitation_areas', label: 'Areas serviced', type: 'chips', section: 'Areas serviced', options: [
        'Attic', 'Garage', 'Closet', 'Kitchen area', 'Under sink', 'Laundry',
        'Storage area', 'Crawlspace', 'Exterior area', 'Other',
      ] },
      { key: 'contamination_level', label: 'Contamination level', type: 'select', section: 'Areas serviced', options: [
        'Light', 'Moderate', 'Heavy', 'Severe — office review needed',
      ] },
      // evidence_cleaned retired 2026-07-23 (owner simplification): the work
      // chips below already name everything removed (droppings, nesting,
      // remains, …) — the tech was recording the same cleanup twice. The
      // report's "we removed and treated …" sentence drops; the work-chip
      // verb phrases carry the removal story.
      { key: 'sanitation_work_completed', label: 'Work completed', type: 'chips', section: 'Work completed', options: [
        'Removed droppings', 'Removed nesting material', 'Removed dead rodent',
        'HEPA vacuum / controlled cleanup', 'Disinfected / sanitized affected areas',
        'Deodorized affected areas', 'Bagged / disposed contaminated debris',
        'Insulation removal recommended', 'Limited cleanup due to access',
        // Dead Rodent Removal & Odor Treatment uses this form (owner 2026-10-30: when the rodent cannot be found,
        // the customer pays the full price, the odor is treated, and one free recheck is offered within 14 days).
        'Rodent not found after search', 'Odor treated where strongest',
      ] },
      { key: 'sanitation_limitations', label: 'Limitations', type: 'chips', section: 'Limitations', options: [
        'Area not fully accessible', 'Heavy storage limited cleaning',
        'Insulation contamination remains', 'Electrical / HVAC obstruction',
        'Customer items could not be moved', 'PPE / safety limitation', 'No limitations',
      ] },
    ],
  },

  // Rodent inspection / general one-time (owner spec §4) — diagnostic and
  // sales-supportive, never a heavy project feel: what was checked, what was
  // found, what service is recommended and how urgently.
  rodent_inspection: {
    label: 'Rodent Inspection',
    short: 'Rodent Inspection',
    description: 'Diagnostic rodent inspection: areas checked, activity and evidence found, entry points, recommended service and urgency.',
    requiresFollowup: false,
    photoCategories: ['exterior', 'entry_point', 'droppings', 'attic', 'garage', 'evidence', 'other'],
    findingsFields: [
      { key: 'areas_inspected', label: 'Areas inspected', type: 'chips', section: 'Inspection', options: [
        'Exterior perimeter', 'Roofline', 'Garage', 'Attic access', 'Attic interior',
        'Kitchen area', 'Laundry', 'Interior living areas', 'Crawlspace', 'Other',
      ] },
      { key: 'activity_found', label: 'Activity found', type: 'select', section: 'Findings', options: ['Yes', 'Inconclusive / Historical', 'No'] },
      { key: 'evidence_observed', detail: true, requiredUnless: { field: 'activity_found', value: 'No' }, label: 'Evidence type', type: 'chips', section: 'Findings', options: [
        'Droppings', 'Urine staining', 'Gnaw marks', 'Rub marks / grease trails',
        'Nesting material', 'Noises reported by customer', 'Odor', 'Burrows / runways',
        'Damaged insulation / wiring / stored items',
        'Carcass / fur', 'Old traps / prior bait', 'Non-rodent / lizard signs',
      ] },
      { key: 'species', detail: true, requiredUnless: { field: 'activity_found', value: 'No' }, label: 'Suspected rodent type', type: 'select', section: 'Findings', options: ['Rat', 'Mouse', 'Unknown'] },
      { key: 'entry_points_found', detail: true, label: 'Entry points found', type: 'text', section: 'Findings', placeholder: 'AC line gap right side, garage door corner…' },
      { key: 'conducive_conditions', detail: true, label: 'Conducive conditions', type: 'chips', section: 'Findings', options: [
        'Gaps under doors', 'Garage door seal gaps', 'A/C line penetrations', 'Roof returns',
        'Soffit / fascia gaps', 'Weep holes', 'Utility penetrations', 'Vents / screens',
        'Vegetation touching structure', 'Pet food / bird seed accessible', 'Trash / clutter',
        'Open water source',
      ] },
      // The three Assessment selects retired 2026-07-23 (owner
      // simplification): interior/exterior pressure never reached the report
      // narrative (label-map only), and photos_taken duplicated the actual
      // photo attachments on the completion. The findings + recommendation
      // fields carry the diagnostic story.
      { key: 'recommended_service', label: 'Recommended service', type: 'select', section: 'Recommendation', options: [
        'Rodent trapping program', 'Exclusion repairs with trapping the same day', 'Exclusion repairs',
        'Sanitation cleanup', 'Bait station monitoring', 'No service needed at this time',
      ], retiredOptions: ['Trapping with exclusion to follow'] },
      { key: 'urgency', label: 'Urgency', type: 'select', section: 'Recommendation', options: ['Routine', 'Soon', 'High'] },
    ],
  },

  rodent_trapping: {
    label: 'Rodent Trapping',
    short: 'Rodent Trap',
    description: 'Active trapping setup, trap checks, activity findings, and follow-up plan.',
    requiresFollowup: true,
    photoCategories: ['trap_placement', 'entry_point', 'droppings', 'damage', 'attic', 'garage', 'crawlspace', 'other'],
    // Sectioned tap-to-fill checklists (owner spec 2026-06-12; simplified
    // 2026-07-23, same lane as the T&S closeout — a recurring trap check
    // must close out in well under a minute). The report narrative composes
    // from counts + trap actions (trapActivitySentence), so the retired
    // fields were duplicates or diagnostic noise on a recurring visit:
    // work_completed re-listed the trap actions chip-for-chip (its one
    // unique phrase moved into trap_actions), trap_quiet_locations /
    // exclusion_notes / customer_reported / customer_discussed re-typed
    // what notes + the activity-locations field already carry, and the
    // 12-chip conducive_conditions checklist belongs to the DIAGNOSTIC
    // visit (rodent_inspection keeps it) — not every recurring check.
    // `chips` fields store a comma-joined string (multi_select convention);
    // only `species` is required — everything else is optional quick-checks.
    findingsFields: [
      { key: 'species', label: 'Species', type: 'select', section: 'Evidence observed', options: ['Roof rat', 'Norway rat', 'House mouse', 'Mixed', 'Unknown'] },
      { key: 'evidence_observed', detail: true, label: 'Evidence observed', type: 'chips', section: 'Evidence observed', options: [
        'Droppings', 'Urine staining', 'Gnaw marks', 'Rub marks / grease trails',
        'Nesting material', 'Noises reported by customer', 'Odor', 'Burrows / runways',
        'Damaged insulation / wiring / stored items',
      ] },
      // Is this the visit where the traps GO OUT, or one where they get
      // re-checked? (owner 2026-08-02: "it could be just the first time
      // trapping, but it also could be the second time … the traps checked
      // thing in there could be traps set or traps checked.") It is the
      // tech's call, not an inference: the activity-score visit counter
      // covers the whole rodent family, so a first trapping that follows a
      // rodent INSPECTION would count as visit 2 and read as a re-check.
      // The closeout pre-selects this from the property's existing trap
      // pins, so the common path stays zero-tap. `internal` = it drives the
      // report's wording (and the "Traps set" / "Traps checked" label right
      // below), but it is not itself a customer-facing finding row.
      { key: 'trap_visit_type', label: 'This visit', type: 'select', section: 'Trap activity', internal: true, options: ['Initial setup', 'Follow-up check'] },
      { key: 'traps_checked', label: 'Traps checked', type: 'count', section: 'Trap activity' },
      { key: 'captures', label: 'Captures', type: 'count', section: 'Trap activity' },
      { key: 'traps_removed', detail: true, label: 'Traps removed (final check)', type: 'count', section: 'Trap activity' },
      { key: 'trap_actions', detail: true, label: 'Trap actions', type: 'chips', section: 'Trap activity', options: [
        'Traps reset', 'Traps moved', 'Traps replaced', 'New traps added',
        'Bait/lure refreshed', 'Damaged or missing traps found',
        'All traps removed (final check)', 'Exterior inspection completed',
      ] },
      { key: 'trap_activity_locations', detail: true, label: 'Locations with activity', type: 'text', section: 'Trap activity', placeholder: 'Attic near A/C plenum, garage corner…' },
      { key: 'sanitation_recommendations', detail: true, label: 'Sanitation recommendations', type: 'chips', section: 'Recommendations', options: [
        'Remove pet food overnight', 'Store seed in sealed containers',
        'Clean droppings only with proper PPE', 'Reduce garage clutter',
        'Trim vegetation off roofline', 'Seal or secure food sources', 'Keep trash bins closed',
      ] },
      { key: 'exclusion_recommendation', detail: true, label: 'Exclusion', type: 'select', section: 'Recommendations', options: [
        'Not needed at this time', 'Recommended — seal first and trap the same day',
        'Quote provided — awaiting approval', 'Approved — scheduling', 'Completed previously',
      ], retiredOptions: ['Recommended after activity stops'] },
      // Combo-key modules (owner spec §3): the rodent_trapping_* combo keys
      // share this base checklist plus these OPTIONAL sections — fill them
      // when the visit included exclusion or sanitation work, skip them on a
      // pure trap check. Keys are shared with the dedicated
      // rodent_exclusion / rodent_sanitation types so the customer copy map
      // is written once.
      { key: 'entry_points_addressed', detail: true, label: 'Entry points sealed (combo)', type: 'chips', section: 'Exclusion module', options: [
        'Garage door gaps', 'AC line penetration', 'Plumbing / electrical penetration',
        'Roof return gap', 'Soffit / fascia gap', 'Vent / screen opening',
        'Door sweep gap', 'Weep hole / open masonry gap', 'Foundation gap', 'Other',
      ] },
      { key: 'exclusion_materials', detail: true, label: 'Materials used (combo)', type: 'chips', section: 'Exclusion module', options: [
        'Hardware cloth', 'Rodent-resistant mesh', 'Sealant', 'Foam + mesh backing',
        'Sheet metal', 'Door sweep / weatherstrip', 'Vent cover', 'Concrete / mortar patch', 'Other',
      ] },
      { key: 'remaining_concerns', detail: true, label: 'Remaining access concerns (combo)', type: 'chips', section: 'Exclusion module', options: [
        'Activity still present', 'Trapping still active', 'Area inaccessible',
        'Structural repair needed by others', 'Tree limbs touching roof',
        'Garage seal replacement needed', 'Customer declined repair',
        'Moisture / sanitation concern', 'No remaining concerns observed',
      ] },
      { key: 'exclusion_followup_needed', detail: true, label: 'Exclusion follow-up needed', type: 'select', section: 'Exclusion module', options: ['Yes', 'No'] },
      { key: 'sanitation_areas', detail: true, label: 'Areas cleaned (combo)', type: 'chips', section: 'Sanitation module', options: [
        'Attic', 'Garage', 'Closet', 'Kitchen area', 'Under sink', 'Laundry',
        'Storage area', 'Crawlspace', 'Exterior area', 'Other',
      ] },
      { key: 'contamination_level', detail: true, label: 'Contamination level (combo)', type: 'select', section: 'Sanitation module', options: [
        'Light', 'Moderate', 'Heavy', 'Severe — office review needed',
      ] },
      { key: 'evidence_cleaned', detail: true, label: 'Evidence removed (combo)', type: 'chips', section: 'Sanitation module', options: [
        'Droppings', 'Urine staining', 'Nesting material', 'Dead rodent / remains',
        'Odor source', 'Contaminated insulation', 'Food debris', 'Other',
      ] },
      { key: 'sanitation_limitations', detail: true, label: 'Sanitation limitations (combo)', type: 'chips', section: 'Sanitation module', options: [
        'Area not fully accessible', 'Heavy storage limited cleaning',
        'Insulation contamination remains', 'Electrical / HVAC obstruction',
        'Customer items could not be moved', 'PPE / safety limitation', 'No limitations',
      ] },
      { key: 'additional_cleanup_needed', detail: true, label: 'Additional cleanup needed', type: 'select', section: 'Sanitation module', options: ['Yes', 'No'] },
    ],
  },

  // Exterior bait station program (owner spec 2026-06-12) — DISTINCT from
  // trapping: trapping reports focus on captures, station reports focus on
  // bait consumption (= exterior pressure) and station condition. Wording
  // rule: consumption indicates EXTERIOR activity — never claim interior
  // infestation from a station check.
  rodent_bait_station: {
    label: 'Rodent Bait Station Check',
    short: 'Bait Station',
    description: 'Quarterly exterior rodent bait station service: consumption, evidence, station condition, attractants.',
    requiresFollowup: false,
    photoCategories: ['station', 'droppings', 'harborage', 'entry_point', 'exterior', 'other'],
    // total_stations retired 2026-07-23 (owner simplification): a property
    // constant the tech re-typed every quarter — the station map's pins are
    // the station roster, and stations_checked + stations_inaccessible
    // already tell the coverage story. (Termite bait stations unchanged.)
    findingsFields: [
      { key: 'stations_checked', label: 'Stations checked', type: 'count', section: 'Station inspection' },
      { key: 'stations_inaccessible', detail: true, label: 'Stations inaccessible', type: 'count', section: 'Station inspection' },
      { key: 'station_actions', label: 'Station service performed', type: 'chips', section: 'Station inspection', options: [
        'Cleaned', 'Refilled', 'Reset', 'Secured', 'Relocated', 'Replaced', 'New station added',
      ] },
      { key: 'bait_consumption', label: 'Bait consumption level', type: 'select', section: 'Bait & activity', options: [
        'None', 'Light', 'Moderate', 'Heavy', 'Empty',
      ] },
      { key: 'bait_replaced', detail: true, label: 'Bait replaced', type: 'select', section: 'Bait & activity', options: ['Yes', 'No'] },
      { key: 'highest_activity_location', detail: true, label: 'Highest-activity station / location', type: 'text', section: 'Bait & activity', placeholder: 'Rear-left near A/C pad…' },
      { key: 'bait_issues', detail: true, label: 'Bait / station contents', type: 'chips', section: 'Bait & activity', options: [
        'Moldy / deteriorated bait', 'Non-target disturbance', 'Insects in station', 'Water intrusion',
      ] },
      { key: 'evidence_observed', detail: true, label: 'Rodent evidence nearby', type: 'chips', section: 'Rodent evidence', options: [
        'Droppings', 'Gnaw marks', 'Rub marks', 'Burrows', 'Runways', 'Tracks',
        'Nesting material', 'Odor', 'Exterior harborage',
      ] },
      { key: 'station_issues', detail: true, label: 'Station condition issues', type: 'chips', section: 'Station condition', options: [
        'Station damaged', 'Station missing', 'Station unlocked / open', 'Anchor damaged', 'Needs replacement',
      ] },
      { key: 'conducive_conditions', detail: true, label: 'Attractants / harborage', type: 'chips', section: 'Conducive conditions', options: [
        'Pet food outside', 'Bird seed accessible', 'Fallen fruit', 'Trash bins open',
        'Compost', 'Dense vegetation', 'Woodpile', 'Stored items / clutter',
        'Garage door gaps', 'Crawlspace / utility gaps', 'Standing water', 'Livestock or chicken feed',
      ] },
      { key: 'sanitation_recommendations', detail: true, label: 'Customer recommendations', type: 'chips', section: 'Recommendations', options: [
        'Store pet food / bird seed in sealed containers', 'Remove fallen fruit', 'Keep trash lids closed',
        'Reduce clutter', 'Trim vegetation off structure', 'Do not move bait stations',
        'Keep stations accessible', 'Notify office if a station is damaged',
      ] },
    ],
  },

  // Wildlife refer-out documentation (owner ruling: Waves refers non-rodent
  // wildlife out and never traps or relocates wildlife). Legacy trap_actions /
  // traps_checked copy-map labels remain in activity-indicators.js so stored
  // snapshots keep rendering, while active closeouts capture referral facts only.
  wildlife_trapping: {
    label: 'Wildlife Referral (Refer Out)',
    short: 'Wildlife Referral',
    description: 'Non-rodent wildlife refer-out documentation. Waves does not trap or relocate wildlife.',
    requiresFollowup: false,
    photoCategories: ['entry_point', 'damage', 'yard', 'attic', 'crawlspace', 'other'],
    findingsFields: [
      { key: 'target_animal', label: 'Suspected species', type: 'select', section: 'Species & evidence', options: ['Raccoon', 'Opossum', 'Squirrel', 'Armadillo', 'Bat', 'Bird', 'Snake', 'Unknown'] },
      { key: 'evidence_observed', label: 'Evidence observed', type: 'chips', section: 'Species & evidence', options: [
        'Droppings', 'Tracks', 'Hair / fur', 'Nesting material', 'Chewing marks', 'Digging',
        'Burrows', 'Odor', 'Noises reported', 'Damaged vent / screen', 'Attic disturbance',
        'Insulation damage',
      ] },
      { key: 'entry_points', detail: true, label: 'Entry / access points', type: 'chips', section: 'Entry points', options: [
        'Roof returns', 'Soffit gaps', 'Fascia damage', 'Gable vents', 'Ridge vents',
        'Crawlspace openings', 'Foundation gaps', 'Dryer vents', 'Pool cage gaps',
        'Fence gaps', 'Burrow under structure', 'Tree limbs touching roof',
      ] },
      { key: 'customer_recommendations', detail: true, label: 'Customer recommendations', type: 'chips', section: 'Recommendations', options: [
        'FWC nuisance wildlife trapper referral provided',
        'Trim branches off roofline', 'Repair vent screen', 'Secure trash', 'Remove attractants',
        'Approve exclusion repair', 'Attic sanitation recommended', 'Monitor noise / odor',
      ] },
    ],
  },

  one_time_pest_treatment: {
    label: 'One-Time Pest Treatment',
    short: 'One-Time Pest',
    description: 'Documentation for one-time pest cleanouts, removals, and specialty pest treatments.',
    requiresFollowup: false,
    photoCategories: ['exterior', 'interior', 'kitchen', 'bathroom', 'garage', 'evidence', 'treatment_area', 'other'],
    findingsFields: [
      { key: 'target_pest', label: 'Target pest', type: 'text', placeholder: 'German roaches, wasps, fire ants, fleas/ticks…' },
      { key: 'pests_observed', label: 'Pests observed', type: 'chips', options: [
        'Ghost ants', 'Fire ants', 'Carpenter ants', 'German cockroaches',
        'American / palmetto cockroaches', 'Spiders', 'Silverfish', 'Fleas',
        'Ticks', 'Mosquitoes', 'Paper wasps', 'Yellowjackets', 'Mud daubers',
        'Bed bugs', 'Stored-product pests', 'Occasional invaders',
        'Customer-reported activity only', 'No pest activity observed', 'Other',
      ] },
      { key: 'evidence_observed', label: 'Evidence observed', type: 'chips', options: [
        'Live pests observed', 'Dead pests observed', 'Active trail / foraging',
        'Nest / harborage located', 'Droppings / spotting', 'Cast skins / egg cases',
        'Damage observed', 'Customer-reported activity only', 'No evidence observed', 'Other',
      ] },
      { key: 'areas_inspected', detail: true, label: 'Areas inspected', type: 'chips', options: [
        'Exterior perimeter', 'Foundation', 'Eaves / soffits', 'Garage', 'Attic',
        'Crawlspace', 'Kitchen', 'Bathrooms', 'Bedrooms', 'Living areas',
        'Laundry / utility room', 'Lanai / pool cage', 'Landscape beds', 'Yard', 'Other',
      ] },
      { key: 'activity_level', label: 'Activity level', type: 'select', options: ['None observed', 'Low', 'Moderate', 'Heavy', 'Severe'] },
      { key: 'work_completed', label: 'Work completed today', type: 'chips', section: 'Work completed', options: [
        'Inspection / identification only', 'Exterior perimeter application',
        'Interior crack & crevice application', 'Targeted spot treatment',
        'Bait placement', 'Insect growth regulator applied', 'Dust applied to labeled voids',
        'Nest treated', 'Accessible nest removed', 'Individual mound treatment',
        'Broadcast lawn application', 'Mechanical removal / vacuuming',
        'Monitoring devices installed or checked', 'Source reduction completed',
        'Treatment limited by site conditions', 'Treatment deferred', 'Other',
      ] },
      // Keep the legacy key so old snapshots and technician-entered details
      // continue to render. Routine work belongs in the controlled chips
      // above; this is only for facts the vocabulary cannot express.
      { key: 'treatment_performed', detail: true, label: 'Additional work details', type: 'textarea', section: 'Work completed' },
      { key: 'areas_treated', label: 'Areas treated', type: 'chips', options: [
        'Exterior perimeter', 'Foundation', 'Eaves / soffits', 'Garage', 'Attic',
        'Crawlspace', 'Kitchen', 'Bathrooms', 'Bedrooms', 'Living areas',
        'Laundry / utility room', 'Entry points', 'Lanai / pool cage',
        'Landscape beds', 'Yard', 'Other',
      ] },
      { key: 'products_used', detail: true, label: 'Products used', type: 'textarea' },
      { key: 'customer_instructions', detail: true, label: 'Customer instructions', type: 'textarea' },
      { key: 'followup_plan', detail: true, label: 'Follow-up plan', type: 'textarea' },
    ],
  },

  one_time_lawn_treatment: {
    label: 'One-Time Lawn Treatment',
    short: 'One-Time Lawn',
    description: 'Standalone lawn assessment or treatment documentation outside the recurring WaveGuard flow.',
    requiresFollowup: false,
    photoCategories: ['front_yard', 'back_yard', 'side_yard', 'problem_area', 'weeds', 'disease', 'insects', 'other'],
    findingsFields: [
      { key: 'turf_type', detail: true, label: 'Turf type', type: 'select', section: 'Lawn condition', options: ['St. Augustine', 'Bahia', 'Zoysia', 'Bermuda', 'Centipede', 'Mixed', 'Unknown'] },
      { key: 'lawn_condition', detail: true, label: 'Lawn condition', type: 'select', section: 'Lawn condition', options: ['Excellent', 'Good', 'Fair', 'Poor', 'Recovering', 'Stressed'] },
      { key: 'turf_color', detail: true, label: 'Turf color', type: 'select', section: 'Lawn condition', options: ['Dark green', 'Moderate', 'Pale', 'Yellowing', 'Browning'] },
      { key: 'weed_pressure', detail: true, label: 'Weed pressure', type: 'select', section: 'Pressure observed', options: ['None observed', 'Light', 'Moderate', 'Heavy'] },
      { key: 'insect_pressure', detail: true, label: 'Insect pressure', type: 'select', section: 'Pressure observed', options: ['None observed', 'Suspected', 'Confirmed'] },
      { key: 'disease_pressure', detail: true, label: 'Disease pressure', type: 'select', section: 'Pressure observed', options: ['None observed', 'Suspected', 'Confirmed'] },
      { key: 'turf_issues', label: 'Issues observed', type: 'chips', section: 'Pressure observed', options: [
        'Chinch bug damage', 'Sod webworm signs', 'Armyworm signs', 'Grub activity',
        'Large patch', 'Gray leaf spot', 'Dollarweed', 'Sedge', 'Crabgrass',
        'Broadleaf weeds', 'Drought stress', 'Scalping', 'Excess shade', 'Compaction', 'Pet damage',
      ] },
      { key: 'irrigation_mowing', detail: true, label: 'Irrigation & mowing notes', type: 'chips', section: 'Irrigation & mowing', options: [
        'Dry zones', 'Overwatering', 'Irrigation runoff', 'Broken head suspected', 'Poor coverage',
        'Fungal risk from overwatering', 'Mowing too low', 'Dull blade signs', 'Clumping',
        'Excessive height',
      ] },
      { key: 'work_completed', label: 'Work completed today', type: 'chips', section: 'Work completed', options: [
        'Fertilizer applied', 'Weed control applied', 'Insect control applied',
        'Disease control applied', 'Iron / micronutrients applied', 'Biostimulant applied',
        'Soil amendment applied', 'Wetting agent applied', 'Spot treatment completed',
        'Inspection completed',
      ] },
      { key: 'spot_treatment_areas', detail: true, label: 'Areas treated', type: 'chips', section: 'Work completed', options: [
        'Entire lawn', 'Front lawn', 'Back lawn', 'Side lawns', 'Landscape beds',
        'Thin / stressed turf areas', 'Weed breakthrough areas', 'Insect activity areas',
        'Disease-affected areas', 'Along driveway / sidewalk', 'Fence line',
        'Slope / drainage area', 'Other',
      ] },
      { key: 'customer_recommendations', detail: true, label: 'Customer recommendations', type: 'chips', section: 'Recommendations', options: [
        'Water deeply and less frequently', 'Adjust irrigation coverage', 'Avoid mowing too low',
        'Sharpen mower blades', 'Reduce watering while fungus is active',
        'Bag clippings until recovered', 'Keep pets off until dry',
        'Hold irrigation until treatment dries',
      ] },
    ],
  },

  mosquito_event: {
    label: 'Mosquito Event Spray',
    short: 'Mosquito Event',
    description: 'One-time mosquito event treatment documentation and weather/site notes.',
    requiresFollowup: false,
    photoCategories: ['yard', 'foliage', 'pool_area', 'lanai', 'standing_water', 'equipment', 'other'],
    // Sectioned tap-to-fill checklists (owner spec, 2026-06-12). chips store
    // a comma-joined string — option values must never contain commas.
    findingsFields: [
      { key: 'activity_level', label: 'Mosquito activity level', type: 'select', section: 'Mosquito activity', options: ['None observed', 'Light', 'Moderate', 'Heavy'] },
      { key: 'activity_locations', detail: true, label: 'Where activity was noted', type: 'chips', section: 'Mosquito activity', options: [
        'Front yard', 'Backyard', 'Side yard', 'Lanai / screened enclosure', 'Pool cage',
        'Fence line', 'Shaded vegetation', 'Rear patio', 'Entryways',
      ] },
      { key: 'treatment_completed', label: 'Treatment completed', type: 'chips', section: 'Treatment', options: [
        'Barrier treatment', 'Adulticide treatment', 'Larvicide applied',
        'Resting-site treatment', 'Source reduction', 'Inspection only',
      ] },
      { key: 'treatment_zones', label: 'Treatment zones', type: 'chips', section: 'Treatment', options: [
        'Front yard', 'Backyard', 'Side yards', 'Lanai exterior', 'Shrubs & ornamentals',
        'Fence lines', 'Shaded vegetation', 'Under decks', 'Pool cage perimeter',
        'Patio / outdoor furniture areas', 'Trash / recycling area', 'Entryways',
        'A/C pad', 'Gutters / downspouts', 'Drainage areas',
      ] },
      { key: 'standing_water', label: 'Standing water found', type: 'select', section: 'Breeding sources', options: ['Yes', 'No'] },
      { key: 'breeding_sources', detail: true, label: 'Breeding sources noted', type: 'chips', section: 'Breeding sources', options: [
        'Plant saucers', 'Buckets', 'Toys', 'Tarps', 'Bird baths', 'Pet bowls',
        'Clogged gutters', 'French drains', 'Pooling water', 'Wheelbarrow',
        'Boat / kayak', 'Trash can lids', 'Bromeliads', 'Tree holes',
        'Low spots in lawn', 'Unmaintained pool / spa', 'Drainage boxes', 'Irrigation runoff',
      ] },
      { key: 'source_reduction', detail: true, label: 'Source reduction completed', type: 'chips', section: 'Breeding sources', options: [
        'Emptied standing water', 'Flipped containers', 'Moved items under cover',
        'Treated water-holding plants', 'Noted areas for customer attention',
      ] },
      { key: 'sensitive_areas', detail: true, label: 'Sensitive areas present', type: 'chips', section: 'Sensitive areas & weather', options: [
        'Fish pond', 'Beehive', 'Blooming plants / pollinators', 'Vegetable garden',
        'Pet areas', 'Pool / spa', 'Water feature', "Children's toys", 'Outdoor dishes / grill',
      ] },
      { key: 'sensitive_areas_avoided', detail: true, label: 'Sensitive-area handling', type: 'select', section: 'Sensitive areas & weather', options: ['Avoided', 'Treated with care', 'None present'] },
      { key: 'weather_conditions', detail: true, label: 'Weather conditions', type: 'chips', section: 'Sensitive areas & weather', options: [
        'Calm conditions', 'Light wind', 'Windy', 'Wet foliage', 'Recent rainfall',
        'Rain expected', 'Service limited by weather',
      ] },
      { key: 'customer_recommendations', detail: true, label: 'Customer recommendations', type: 'chips', section: 'Recommendations', options: [
        'Empty standing water weekly', 'Refresh bird baths every 2-3 days', 'Keep gutters clear',
        'Store buckets and toys upside down', 'Trim dense vegetation', 'Repair screen tears',
        'Reduce irrigation runoff', 'Maintain pool / spa', 'Remove yard debris',
        'Check bromeliads and plant saucers',
      ] },
      { key: 'customer_reported', detail: true, label: 'Customer reported', type: 'chips', section: 'Customer communication', options: [
        'Mosquitoes near lanai', 'Bites in backyard', 'Evening activity', 'Pets on property',
        'Pond / beehive / garden on property', 'Requested focus area',
      ] },
      { key: 'customer_discussed', detail: true, label: 'Discussed with customer', type: 'chips', section: 'Customer communication', options: [
        'Standing water findings', 'Dry-time guidance', 'Treatment areas reviewed',
      ] },
    ],
  },

  palm_injection: {
    label: 'Palm Injection',
    short: 'Palm Injection',
    description: 'Standalone palm injection treatment documentation.',
    requiresFollowup: false,
    photoCategories: ['palm', 'trunk', 'canopy', 'injection_site', 'disease', 'other'],
    findingsFields: [
      { key: 'palm_species', detail: true, label: 'Palm species', type: 'text', section: 'Palm condition' },
      { key: 'palms_serviced', detail: true, label: 'Palms serviced', type: 'count', section: 'Palm condition' },
      { key: 'areas_treated', label: 'Palms treated', type: 'chips', section: 'Palm condition', options: [
        'Front landscape palms', 'Back landscape palms', 'Side landscape palms',
        'Entry palms', 'Pool / lanai palms', 'Driveway palms', 'Individual tagged palms', 'Other',
      ] },
      { key: 'palm_condition', label: 'Overall palm condition', type: 'select', section: 'Palm condition', options: ['Good', 'Fair', 'Poor', 'Declining'] },
      { key: 'condition_observations', detail: true, label: 'Canopy & growth observations', type: 'chips', section: 'Palm condition', options: [
        'Healthy canopy color', 'Yellowing lower fronds', 'Thin canopy', 'Weak new growth',
        'New growth present', 'Firm spear leaf', 'Spear leaf concern', 'Trunk concern', 'Crown concern',
      ] },
      { key: 'deficiency_signs', detail: true, label: 'Nutrient observations', type: 'chips', section: 'Nutrient health', options: [
        'Potassium deficiency signs', 'Magnesium deficiency signs', 'Manganese deficiency signs',
        'General chlorosis', 'Frizzle top symptoms', 'Necrotic spotting on older fronds',
        'None observed today',
      ] },
      { key: 'pest_disease_signs', detail: true, label: 'Pest & disease check', type: 'chips', section: 'Pests & disease', options: [
        'Scale', 'Mealybugs', 'Mites', 'Palm aphids', 'Weevil concern', 'Ganoderma conk visible',
        'Trunk decay signs', 'Crown rot symptoms', 'Leaf spot', 'Fungal staining',
        'None observed today',
      ] },
      { key: 'work_completed', label: 'Work completed today', type: 'chips', section: 'Work completed', options: [
        'Palm fertilizer applied', 'Liquid micronutrient treatment', 'Soil drench',
        'Insect treatment', 'Disease treatment', 'Palm injection completed',
        'Soil acidifier applied', 'Canopy / crown inspection', 'Photos taken',
        'Palm flagged for monitoring',
      ] },
      { key: 'customer_recommendations', detail: true, label: 'Customer recommendations', type: 'chips', section: 'Recommendations', options: [
        'Avoid over-pruning', 'Do not remove green fronds', 'Improve irrigation consistency',
        'Keep mulch away from trunks', 'Monitor spear leaf', 'Injection recommended',
        'Arborist evaluation recommended',
      ] },
    ],
  },

  // Tree & Shrub program visit (owner spec 2026-06-12, Phase 2 §6; simplified
  // by owner directive 2026-07-21 and again 2026-07-23) — on a PRIMARY T&S
  // completion the tech records scope + overall condition only. Everything
  // condition-grade the old palm/shrub/bed detail modules captured by hand
  // (pest/disease pressure, deficiency, canopy, spear leaf, Ganoderma, bed
  // weeds, …) now comes from the AI photo review (tree-shrub-assessment.js
  // dual-vision scoring), and treatments derive from the recorded products.
  // The detail fields survive as `companionOnly: true`: COMPANION T&S
  // sections on combined visits (e.g. lawn + T&S) run no per-line photo
  // assessment, so hand capture stays the only condition source there —
  // the same reason treatments_completed is companion-collected (codex P2
  // on #2950). findingsSchemaForType drops companionOnly fields from the
  // primary slice, and validateTypedFindings rejects them on primary
  // submissions. The two `internal: true` compliance fields feed the ported
  // closeout checks (pollinator block, IRAC/FRAC) and never render on
  // customer reports.
  tree_shrub: {
    label: 'Tree & Shrub Service',
    short: 'Tree & Shrub',
    description: 'Tree & Shrub program visit: plant groups serviced, landscape condition, photos (AI-scored plant health), and solutions used.',
    requiresFollowup: false,
    photoCategories: ['palm', 'shrub', 'bed', 'disease', 'pest_activity', 'treatment_area', 'before', 'after', 'other'],
    findingsFields: [
      { key: 'areas_treated', label: 'Areas treated', type: 'multi_select', section: 'Service scope', options: [
        'Front landscape', 'Back landscape', 'Side landscapes', 'Entry landscape',
        'Foundation beds', 'Pool / lanai landscape', 'Driveway beds',
        'Hedges / screening plants', 'Individual tagged plants', 'Other',
      ] },
      { key: 'plant_groups', label: 'Plant groups serviced', type: 'multi_select', section: 'Service scope', options: [
        'Palms', 'Shrubs', 'Ornamentals', 'Hedges', 'Small trees',
        'Flowering plants', 'Groundcover beds', 'Other',
      ] },
      { key: 'landscape_condition', label: 'Overall landscape condition', type: 'select', section: 'Service scope', options: [
        'Excellent', 'Good', 'Fair', 'Poor', 'Declining', 'Recovering',
      ] },
      { key: 'observed_conditions', label: 'Observed plant conditions', type: 'multi_select', section: 'Observed conditions', detail: true, companionOnly: true, options: [
        'Healthy / new growth', 'Yellowing / chlorosis', 'Leaf spot', 'Scale',
        'Mealybug', 'Aphids', 'Whitefly', 'Mites', 'Caterpillar damage',
        'Sooty mold', 'Fungal pressure', 'Nutrient deficiency', 'Drought stress',
        'Overwatering stress', 'Pruning stress', 'Freeze / cold damage',
        'Salt / wind stress', 'No major issues observed',
      ] },
      // Derived from the products applied at completion (owner directive
      // 2026-07-21 — "just add solutions used"): the tech never fills this
      // by hand; deriveTreeShrubTreatments maps product categories to these
      // exact chip strings, which the compliance gates and narrative key off.
      { key: 'treatments_completed', label: 'Treatment completed', type: 'multi_select', section: 'Treatments', autoFilled: true, options: [
        'Fertilizer', 'Palm fertilizer', 'Micronutrients', 'Insect treatment',
        'Disease / fungicide treatment', 'Horticultural oil', 'Soil drench',
        'Foliar treatment', 'Pre-emergent bed treatment', 'Weed spot treatment',
        'Soil amendment / acidifier', 'Inspection only',
      ] },
      { key: 'palms_serviced', label: 'Palms serviced', type: 'count', section: 'Palm module', detail: true, companionOnly: true },
      { key: 'palm_condition', label: 'Palm condition', type: 'select', section: 'Palm module', detail: true, companionOnly: true, options: ['Good', 'Fair', 'Poor', 'Declining'] },
      { key: 'palm_nutrient_stress', label: 'Palm nutrient stress', type: 'select', section: 'Palm module', detail: true, companionOnly: true, options: ['Yes', 'No'] },
      { key: 'spear_leaf_condition', label: 'Spear leaf condition', type: 'select', section: 'Palm module', detail: true, companionOnly: true, options: ['Firm', 'Soft', 'Pulling', 'Not checked'] },
      { key: 'canopy_density', label: 'Canopy density', type: 'select', section: 'Palm module', detail: true, companionOnly: true, options: ['Full', 'Moderate', 'Thin', 'Declining'] },
      { key: 'palm_trunk_concern', label: 'Trunk concern', type: 'select', section: 'Palm module', detail: true, companionOnly: true, options: ['Yes', 'No'] },
      { key: 'ganoderma_conk_observed', label: 'Visible Ganoderma conk', type: 'select', section: 'Palm module', detail: true, companionOnly: true, options: ['Yes', 'No'] },
      { key: 'injection_recommended', label: 'Injection recommended', type: 'select', section: 'Palm module', detail: true, companionOnly: true, options: ['Yes', 'No'] },
      { key: 'pest_pressure', label: 'Pest pressure', type: 'select', section: 'Shrub & ornamental module', detail: true, companionOnly: true, options: ['None', 'Light', 'Moderate', 'Heavy'] },
      { key: 'disease_pressure', label: 'Disease pressure', type: 'select', section: 'Shrub & ornamental module', detail: true, companionOnly: true, options: ['None', 'Light', 'Moderate', 'Heavy'] },
      { key: 'deficiency_symptoms', label: 'Deficiency symptoms', type: 'select', section: 'Shrub & ornamental module', detail: true, companionOnly: true, options: ['None', 'Light', 'Moderate', 'Heavy'] },
      { key: 'new_growth_present', label: 'New growth present', type: 'select', section: 'Shrub & ornamental module', detail: true, companionOnly: true, options: ['Yes', 'No'] },
      { key: 'pruning_issue_observed', label: 'Pruning issue observed', type: 'select', section: 'Shrub & ornamental module', detail: true, companionOnly: true, options: ['Yes', 'No'] },
      { key: 'irrigation_issue_observed', label: 'Irrigation issue observed', type: 'select', section: 'Shrub & ornamental module', detail: true, companionOnly: true, options: ['Yes', 'No'] },
      { key: 'bed_weed_pressure', label: 'Bed weeds present', type: 'select', section: 'Bed & pre-emergent module', detail: true, companionOnly: true, options: ['None', 'Light', 'Moderate', 'Heavy'] },
      { key: 'pre_emergent_applied', label: 'Pre-emergent applied', type: 'select', section: 'Bed & pre-emergent module', detail: true, companionOnly: true, options: ['Yes', 'No'] },
      { key: 'mulch_depth_concern', label: 'Mulch depth concern', type: 'select', section: 'Bed & pre-emergent module', detail: true, companionOnly: true, options: ['Yes', 'No'] },
      { key: 'weed_breakthrough_areas', label: 'Weed breakthrough areas', type: 'text', section: 'Bed & pre-emergent module', detail: true, companionOnly: true, placeholder: 'Front bed near driveway…' },
      // Pricing-calibration capture (T&S reprice lane, owner-approved
      // 2026-08-08): the engine's cost drivers as observed on site, feeding
      // estimate_actuals. internal — costing data, never customer report
      // content; optional + detail — the owner's 2026-07-21 closeout
      // simplification (only scope + condition required) stays intact.
      // bed sqft is measurement, not count: count's 4-digit ceiling would
      // clip exactly the >9,999 sqft outliers the 8,000 cap review needs to
      // see, and measurement validates numerically at entry (free text would
      // silently vanish at the reconcile parse). The client renders unknown
      // types as a plain text input — no client change needed.
      { key: 'bed_sqft_serviced', label: 'Ornamental bed area serviced (sq ft)', type: 'measurement', section: 'Property measurements', detail: true, internal: true, placeholder: 'e.g. 2400' },
      // Spray mix actually used (owner 2026-10-21): the gallons of finished
      // mix applied this visit, so the T&S material model can be re-derived
      // from label carrier volume per 1,000 sq ft of foliage instead of a
      // per-bed-sqft guess. Optional, internal costing data like bed sqft.
      { key: 'spray_mix_gallons', label: 'Spray mix used (gallons)', type: 'measurement', section: 'Property measurements', detail: true, internal: true, placeholder: 'e.g. 5' },
      { key: 'hedge_linear_ft_serviced', label: 'Shrub / hedge line sprayed (linear ft)', type: 'measurement', section: 'Property measurements', detail: true, internal: true, placeholder: 'e.g. 180' },
      // Palm capture (owner 2026-10-23, "approve all"): optional + internal +
      // detail like every field in this section; nothing here is ever
      // required and none of it reaches the customer report. palm_count_total
      // stays the key estimate-actuals reads. LARGE matches the admin
      // estimator's definition (canopy wider than about 15 ft, owner ruling
      // 2026-09-26). Palm type options are the rows of the field guide's
      // palm-type table (server/config/tree-shrub-field-guide.json).
      { key: 'palm_count_total', label: 'Palms on property (all sizes)', type: 'count', section: 'Property measurements', detail: true, internal: true },
      { key: 'palm_count_large', label: 'Large palms (canopy wider than about 15 ft)', type: 'count', section: 'Property measurements', detail: true, internal: true },
      { key: 'palm_types_seen', label: 'Palm types seen', type: 'multi_select', section: 'Property measurements', detail: true, internal: true, options: TREE_SHRUB_PALM_TYPE_OPTIONS },
      { key: 'palm_symptoms', label: 'Palm symptoms seen', type: 'multi_select', section: 'Property measurements', detail: true, internal: true, options: [
        'None seen', 'Frizzle-top (new fronds yellow / small / withered)', 'Yellow / orange spotting on older fronds',
        'Browning / bronzing fronds', 'Spear leaf collapse', 'Unsure (something looks wrong)',
      ] },
      { key: 'tree_count_total', label: 'Trees on property (non-palm)', type: 'count', section: 'Property measurements', detail: true, internal: true },
      { key: 'shrub_density', label: 'Shrub density', type: 'select', section: 'Property measurements', detail: true, internal: true, options: ['Light', 'Moderate', 'Heavy'] },
      { key: 'access_difficulty', label: 'Access difficulty', type: 'select', section: 'Property measurements', detail: true, internal: true, options: ['Easy', 'Moderate', 'Difficult'] },
      // Ported closeout compliance (internal-only; see tree-shrub-closeout
      // validateTreeShrubTypedCompliance): pollinator status gates
      // bee-sensitive insect applications, IRAC/FRAC confirms resistance
      // rotation was checked for pesticide products.
      { key: 'pollinator_status', label: 'Flowering / pollinator status', type: 'select', section: 'Compliance', internal: true, pesticideOnly: true, pesticideComplianceWhen: 'insect', options: [
        'No blooms or no bees', 'Blooming — no bees active', 'Blooming — bees active', 'No insecticide applied',
      ] },
      { key: 'irac_frac_logged', label: 'IRAC / FRAC rotation checked & logged', type: 'select', section: 'Compliance', internal: true, pesticideOnly: true, pesticideComplianceWhen: 'rotation', options: ['Yes', 'No'] },
      { key: 'insect_target', label: 'Current live insect target', type: 'select', section: 'Compliance', internal: true, pesticideOnly: true, pesticideComplianceWhen: 'insect_live', options: TREE_SHRUB_PEST_EVIDENCE.insectTypes.map((item) => item.label) },
      { key: 'insect_life_stage', label: 'Current live insect stage', type: 'select', section: 'Compliance', internal: true, pesticideOnly: true, pesticideComplianceWhen: 'insect_live', options: TREE_SHRUB_PEST_EVIDENCE.lifeStages.map((item) => item.label) },
      { key: 'insect_preventive_reason', label: 'Documented label-supported preventive reason', type: 'text', section: 'Compliance', internal: true, pesticideOnly: true, pesticideComplianceWhen: 'insect_preventive', placeholder: 'Label use plus site or documented history reason' },
      // NutriRoot is 2-2-3 with all-soluble nitrogen. Ordinary use is not
      // valid in Sarasota/North Port; Manatee use needs a P-deficient soil
      // test and must be outside the N/P blackout. The second option exists
      // only so an application that already happened is recorded truthfully
      // and routed for office review instead of being erased from the ledger.
      { key: 'nutriroot_application_basis', label: 'NutriRoot application basis (only if applied)', type: 'select', section: 'Compliance', internal: true, options: [
        TREE_SHRUB_FERTILIZER_EVIDENCE.nutriRoot.soilTestBasis,
        TREE_SHRUB_FERTILIZER_EVIDENCE.nutriRoot.alreadyAppliedBasis,
      ] },
      { key: 'nutriroot_soil_test_reference', label: 'NutriRoot soil-test report date / file reference', type: 'text', section: 'Compliance', internal: true, placeholder: 'e.g. UF report 2026-10-14, customer file' },
      { key: 'customer_recommendations', label: 'Customer recommendations', type: 'multi_select', section: 'Recommendations', options: [
        'Adjust irrigation', 'Avoid over-pruning', 'Remove dead plant material',
        'Trim away from structure', 'Keep mulch off trunks / stems', 'Monitor decline',
        'Replace severely declining plant', 'Approve injection', 'Improve drainage',
        'Continue program',
      ] },
    ],
  },

  termite_treatment: {
    label: 'Termite Treatment',
    short: 'Termite Treatment',
    description: 'Termite treatment documentation for spot treatment, liquid treatment, trenching, cartridge work, and setup visits.',
    requiresFollowup: false,
    photoCategories: ['foundation', 'trench', 'drill_point', 'station', 'damage', 'treatment_area', 'before', 'after', 'other'],
    findingsFields: [
      { key: 'target_termite', label: 'Target termite / WDO', type: 'select', options: ['Subterranean termites', 'Formosan subterranean termites', 'Drywood termites', 'Unknown / preventive'] },
      { key: 'termite_evidence', label: 'Evidence observed', type: 'chips', options: [
        'Live termites observed', 'Active shelter tubes', 'Inactive shelter tubes',
        'Wood damage observed', 'Swarmers / discarded wings', 'Frass / pellets',
        'Previous treatment evidence', 'Customer-reported activity only',
        'Preventive treatment — no activity observed', 'Other',
      ] },
      { key: 'areas_treated', label: 'Areas treated', type: 'chips', options: [
        'Foundation perimeter', 'Exterior perimeter', 'Garage / slab edge', 'Interior slab penetrations',
        'Plumbing penetrations', 'Expansion joints', 'Wall void',
        'Localized activity area', 'Attic framing', 'Crawlspace',
        'Exposed wood framing', 'Bait station locations', 'Other',
      ] },
      { key: 'treatment_method', label: 'Treatment method', type: 'select', options: [
        'Spot treatment', 'Liquid perimeter', 'Trenching', 'Rodding',
        'Foam / void injection', 'Drill-and-inject', 'Bait station setup',
        'Cartridge replacement', 'Wood treatment', 'Other',
      ] },
      { key: 'products_used', label: 'Products used', type: 'textarea' },
      // FAC 5E-14 application-record detail (owner Phase-3 signoff
      // 2026-07-13). The product application log remains the record of
      // authority; these make the customer-facing report self-contained.
      // Keys deliberately avoid product_name/concentration_pct so the
      // pre-construction chemistry auto-fill never engages here.
      // requiredUnless (values form) is served in the schema slice so the
      // tech form shows the required marker + pre-submit prompt instead of
      // a post-submit 422 (Codex P2 r2): required exactly when the method
      // is a liquid-dilution one.
      { key: 'percent_solution', label: '% solution', type: 'text', placeholder: 'e.g. 0.06%', requiredUnless: { field: 'treatment_method', values: TERMITE_NON_DILUTION_METHODS } },
      { key: 'epa_registration', label: 'EPA reg. no.', type: 'text', placeholder: 'e.g. 100-1503' },
      // Foam, spot, drilled and wood work has no run of soil to measure (owner 2026-12-23).
      { key: 'linear_feet_or_stations', label: 'Linear feet / stations', type: 'textarea', requiredUnless: { field: 'treatment_method', values: TERMITE_NO_LENGTH_METHODS } },
      // The label's volume is per foot of treatment depth, never the size of the trench dug (owner 2026-12-23).
      // The foundation is optional (owner 2026-12-24): the short form does not ask it.
      { key: 'foundation_type', label: 'Foundation type', type: 'select', options: FOUNDATION_TYPES, tapOnly: true },
      { key: 'treatment_depth_ft', label: 'Treatment depth (ft)', type: 'text', placeholder: 'From grade to the top of the footing', requiredUnless: { field: 'treatment_method', values: TERMITE_NO_DEPTH_METHODS } },
      { key: 'trench_size', label: 'Trench dug', type: 'text', placeholder: 'e.g. 6 in wide × 6 in deep' },
      { key: 'gallons_or_amount', label: 'Gallons / amount applied', type: 'textarea' },
      // FS 482.2265 posted-notice duty on exterior/perimeter applications —
      // the report asserts field practice was followed (owner Q2 answer).
      // tapOnly: always a tap, never filled from the technician's notes
      // (owner, Fast Complete mockup v8).
      { key: 'posted_notice', label: 'Posted notice placed (exterior / perimeter applications)', type: 'select', options: ['Yes', 'No', 'Not applicable'], tapOnly: true },
      { key: 'followup_plan', label: 'Follow-up / warranty plan', type: 'textarea' },
    ],
  },

  // Bait station monitoring (owner spec 2026-06-12) — inspection/compliance
  // style, not treatment style: station condition, termite activity, bait
  // status, conducive conditions, next monitoring step. Wording rule: absence
  // claims are scoped to the ACCESSIBLE stations inspected today — never
  // "no termites on property".
  termite_bait_station: {
    label: 'Termite Bait Station Inspection',
    short: 'Termite Bait',
    description: 'Bait station monitoring visit: station-by-station inspection, activity, bait condition, and next monitoring step.',
    requiresFollowup: false,
    photoCategories: ['station', 'activity', 'foundation', 'conducive_condition', 'exterior', 'other'],
    findingsFields: [
      { key: 'total_stations', detail: true, label: 'Total stations on property', type: 'count', section: 'Station inspection' },
      { key: 'stations_checked', label: 'Stations checked', type: 'count', section: 'Station inspection' },
      { key: 'stations_inaccessible', detail: true, label: 'Stations inaccessible', type: 'count', section: 'Station inspection' },
      { key: 'stations_with_activity', label: 'Stations with termite activity', type: 'count', section: 'Station inspection' },
      { key: 'termite_activity', label: 'Termite activity', type: 'select', section: 'Termite activity', options: [
        'None observed', 'Active termites present', 'Previous feeding noted',
      ] },
      { key: 'activity_signs', detail: true, label: 'Activity signs', type: 'chips', section: 'Termite activity', options: [
        'Live termites in station', 'Mud tubing in station', 'Bait feeding',
        'Previous feeding evidence', 'Favorable moisture / soil conditions',
      ] },
      { key: 'active_station_location', label: 'Active station number / location', type: 'text', section: 'Termite activity', placeholder: 'Station #7, rear exterior wall…' },
      { key: 'bait_consumption', label: 'Bait consumption', type: 'select', section: 'Bait condition', options: [
        'None — bait intact', 'Light feeding', 'Moderate feeding', 'Heavy feeding',
      ] },
      { key: 'bait_actions', detail: true, label: 'Bait service performed', type: 'chips', section: 'Bait condition', options: [
        'Bait replaced', 'Bait added', 'Monitor cartridge replaced', 'Station cleaned',
      ] },
      { key: 'bait_issues', detail: true, label: 'Bait condition issues', type: 'chips', section: 'Bait condition', options: [
        'Excess moisture in station', 'Mold / deterioration',
      ] },
      { key: 'station_issues', detail: true, label: 'Station condition issues', type: 'chips', section: 'Station condition', options: [
        'Cap damaged', 'Station missing', 'Station flooded', 'Station buried',
        'Station obstructed', 'Mower damage', 'Needs replacement',
      ] },
      { key: 'station_actions', detail: true, label: 'Station service performed', type: 'chips', section: 'Station condition', options: [
        'Obstruction removed', 'Re-secured', 'Relocated', 'Replaced',
      ] },
      { key: 'conducive_conditions', detail: true, label: 'Conducive conditions', type: 'chips', section: 'Conducive conditions', options: [
        'Wood-to-ground contact', 'Mulch against foundation', 'Moisture near foundation',
        'Irrigation hitting structure', 'Downspout drainage issues', 'Stacked firewood near structure',
        'Tree roots / stumps', 'Soil grade above slab', 'Dense vegetation', 'Leaking hose bib',
      ] },
      { key: 'customer_recommendations', detail: true, label: 'Customer recommendations', type: 'chips', section: 'Recommendations', options: [
        'Keep stations visible and accessible', 'Unlock gate on service day',
        'Do not cover stations with mulch or rock', 'Do not remove station caps',
        'Pull mulch back from foundation', 'Reduce moisture near foundation',
        'Move firewood away from structure', 'Trim vegetation off walls',
        'Correct irrigation spraying the structure',
      ] },
    ],
  },

  bed_bug: {
    label: 'Bed Bug Treatment',
    short: 'Bed Bug',
    description: 'Bed-bug inspection + initial treatment. Supports an optional 14-day follow-up.',
    requiresFollowup: true,
    photoCategories: ['bedroom', 'evidence', 'equipment', 'room_treated', 'furniture', 'other'],
    // areas_inspected retired 2026-07-23 (owner simplification, same lane as
    // the rodent/T&S closeouts): its 13 chips re-listed what the work chips
    // already name (mattress/box spring/bed frame/baseboards/furniture/
    // adjacent rooms) and it fed no narrative — the report composes from
    // work_completed + evidence + rooms_treated. Copy-map label stays for
    // stored snapshots.
    findingsFields: [
      { key: 'rooms_treated', label: 'Rooms treated', type: 'text', section: 'Inspection', placeholder: 'Primary bedroom, guest bedroom…' },
      { key: 'areas_treated', label: 'Areas treated', type: 'chips', section: 'Work completed', options: [
        'Primary bedroom', 'Guest bedroom', "Child's bedroom", 'Living room',
        'Family room', 'Office', 'Other sleeping area', 'Adjacent room',
        'Shared wall / adjoining unit', 'Mattress / box spring', 'Bed frame / headboard',
        'Baseboards / wall edges', 'Furniture / upholstery', 'Closets',
        'Wall voids / outlets', 'Luggage / storage area', 'Other',
      ] },
      { key: 'evidence_level', label: 'Evidence level', type: 'select', section: 'Evidence', options: ['No active signs observed', 'Low (few bugs)', 'Moderate', 'Heavy', 'Severe infestation'] },
      { key: 'evidence_observed', detail: true, label: 'Evidence observed', type: 'chips', section: 'Evidence', options: [
        'Live bed bugs', 'Dead bed bugs', 'Eggs', 'Cast skins', 'Fecal spotting',
        'Blood spotting', 'Bites reported by customer', 'No visible evidence',
      ] },
      { key: 'treatment_method', label: 'Treatment method', type: 'select', section: 'Work completed', options: [
        'Heat treatment', 'Hybrid heat + chemical treatment',
        'Chemical / IPM treatment', 'Targeted follow-up treatment',
        'Inspection / monitoring only',
        // Permanent snapshots and open drafts created before this vocabulary
        // change must remain valid and editable.
        'Chemical only', 'Heat only', 'Chemical + heat', 'Steam + chemical',
      ] },
      { key: 'work_completed', detail: true, label: 'Work completed today', type: 'chips', section: 'Work completed', options: [
        'Crack & crevice treatment', 'Mattress / box spring treatment', 'Bed frame treatment',
        'Baseboard treatment', 'Furniture treatment', 'Dust application', 'Steam treatment',
        'Vacuuming completed', 'Encasement installed', 'Encasement recommended',
        'Interceptors installed', 'Adjacent rooms inspected',
      ] },
      { key: 'prep_status', detail: true, label: 'Customer prep status', type: 'select', section: 'Customer prep', options: ['Completed', 'Partial', 'Not started'] },
      { key: 'customer_prep', detail: true, label: 'How the customer can help', type: 'chips', section: 'Customer prep', options: [
        'Dry bedding on high heat', 'Reduce clutter', 'Do not move items between rooms',
        'Do not discard furniture without guidance', 'Install encasements',
        'No over-the-counter sprays', 'Keep treated areas undisturbed',
      ] },
    ],
  },

  pre_treatment_termite_certificate: {
    label: 'Pre-Treatment Certificate of Compliance',
    short: 'Pre-Treat Cert',
    description: 'Florida Building Code 1816.1 / R318.1 Certificate of Compliance for pre-construction subterranean termite soil treatment. Doubles as the FDACS Rule 5E-14.106 treatment record.',
    requiresFollowup: false,
    photoCategories: ['slab_prep', 'soil_treatment', 'perimeter', 'equipment', 'before', 'after', 'other'],
    // `section` groups the form into scannable blocks (rendered as inline
    // headers by CreateProjectModal). Presentation-only: field order is
    // unchanged and the certificate PDF reads keys, never sections. The
    // repeater's nested sub-fields deliberately carry no sections — they
    // render inside their own per-application rows.
    //
    // `disableDictation` on every single-line field here is deliberate and
    // scoped to THIS form (owner directive, 2026-08-10). The values this
    // certificate collects are structured, not prose — permit numbers, EPA
    // registrations, concentrations, gallons, a YYYY-MM-DD renewal date —
    // and speech-to-text mangles them. Dictation stays on the free-text
    // notes. Other project types are unaffected: they keep the mic on their
    // single-line fields, so this must stay a per-field flag rather than a
    // key added to the renderer's shared allowlist (keys like
    // `epa_registration` are shared with termite_treatment). Add the flag to
    // any new single-line field on this form.
    findingsFields: [
      { key: 'treatment_address', label: 'Treatment address', type: 'address', section: 'Site & permit', placeholder: 'Start typing the treatment address' },
      { key: 'lot_block', label: 'Lot / Block', type: 'text', section: 'Site & permit', placeholder: 'Lot 12, Block C (pre-construction lots)', disableDictation: true },
      { key: 'subdivision', label: 'Subdivision / Community', type: 'text', section: 'Site & permit', placeholder: 'e.g. Lakewood Ranch — Star Farms', disableDictation: true },
      { key: 'permit_number', label: 'Building permit #', type: 'text', section: 'Site & permit', placeholder: 'Issued by the building department', disableDictation: true },
      { key: 'builder_contractor', label: 'Builder / General contractor', type: 'customer_search', section: 'Site & permit', placeholder: 'Search customer database or type contractor name' },
      // No treatment_date field: the project-level date IS the treatment date
      // (the forms label it that way for this type, and the certificate prints
      // it). Legacy findings.treatment_date still renders and satisfies the
      // send gate.
      { key: 'treatment_time', label: 'Time of treatment', type: 'time', section: 'Application 1 — product & chemistry' },
      { key: 'treatment_method', label: 'Method of treatment', type: 'select', section: 'Application 1 — product & chemistry', options: ['Soil barrier (chemical)', 'Wood treatment (borate)', 'Bait system'] },
      { key: 'wdo_target', label: 'Wood-destroying organism treated for', type: 'multi_select', section: 'Application 1 — product & chemistry', defaultValue: 'Subterranean termites', options: WDO_TARGET_OPTIONS },
      { key: 'product_name', label: 'Product used', type: 'product_search', section: 'Application 1 — product & chemistry', placeholder: 'Search product catalog or type product name', options: ['Termidor SC', 'Talstar P', 'LESCO Crosscheck Plus', 'Premise 2', 'Trelona ATBB', 'Bora-Care'] },
      { key: 'epa_registration', label: 'EPA registration #', type: 'text', section: 'Application 1 — product & chemistry', placeholder: 'e.g. 7969-210', disableDictation: true },
      { key: 'active_ingredient', label: 'Active ingredient', type: 'text', section: 'Application 1 — product & chemistry', placeholder: 'e.g. fipronil', disableDictation: true },
      { key: 'concentration_pct', label: 'Concentration (%)', type: 'text', section: 'Application 1 — product & chemistry', placeholder: 'e.g. 0.060', disableDictation: true },
      { key: 'square_footage', label: 'Square footage treated', type: 'text', section: 'Application 1 — product & chemistry', disableDictation: true },
      { key: 'linear_feet', label: 'Linear feet treated', type: 'text', section: 'Application 1 — product & chemistry', placeholder: 'For trenching / perimeter applications', disableDictation: true },
      { key: 'foundation_type', label: 'Foundation type', type: 'select', section: 'Application 1 — product & chemistry', options: FOUNDATION_TYPES },
      { key: 'trench_depth_ft', label: 'Treatment depth (ft)', type: 'text', section: 'Application 1 — product & chemistry', placeholder: 'From grade to the top of the footing, not the size of the trench', disableDictation: true },
      { key: 'gallons_applied', label: 'Gallons of finished solution applied', type: 'text', section: 'Application 1 — product & chemistry', disableDictation: true },
      // Jobs that combine methods (e.g. a Bora-Care wood treatment plus a
      // Termidor soil barrier) record each product as its own application so
      // the certificate carries a per-product FDACS 5E-14.106 record instead
      // of one ambiguous set of chemistry fields. The fields above are
      // Application 1; each extra application repeats this sub-schema in the
      // findings' `additional_applications` array.
      {
        key: 'additional_applications',
        label: 'Additional applications',
        section: 'Additional applications',
        type: 'applications',
        itemLabel: 'Application',
        // Row headers continue the numbering after the primary application.
        itemIndexOffset: 2,
        addLabel: 'Add unplanned application',
        description: 'Applications planned on the scheduled service load here automatically. Add a row only for an extra product applied in the field.',
        fields: [
          { key: 'treatment_method', label: 'Method of treatment', type: 'select', options: ['Soil barrier (chemical)', 'Wood treatment (borate)', 'Bait system'] },
          { key: 'product_name', label: 'Product used', type: 'product_search', placeholder: 'Search product catalog or type product name', options: ['Termidor SC', 'Talstar P', 'LESCO Crosscheck Plus', 'Premise 2', 'Trelona ATBB', 'Bora-Care'] },
          { key: 'epa_registration', label: 'EPA registration #', type: 'text', placeholder: 'e.g. 7969-210', disableDictation: true },
          { key: 'active_ingredient', label: 'Active ingredient', type: 'text', placeholder: 'e.g. fipronil', disableDictation: true },
          { key: 'concentration_pct', label: 'Concentration (%)', type: 'text', placeholder: 'e.g. 0.060', disableDictation: true },
          { key: 'square_footage', label: 'Square footage treated', type: 'text', disableDictation: true },
          { key: 'linear_feet', label: 'Linear feet treated', type: 'text', placeholder: 'For trenching / perimeter applications', disableDictation: true },
          { key: 'foundation_type', label: 'Foundation type', type: 'select', options: FOUNDATION_TYPES },
          { key: 'trench_depth_ft', label: 'Treatment depth (ft)', type: 'text', placeholder: 'From grade to the top of the footing, not the size of the trench', disableDictation: true },
          { key: 'gallons_applied', label: 'Gallons of finished solution applied', type: 'text', disableDictation: true },
        ],
      },
      // Bora-Care jobs only (owner 10-24 Q6). As the only treatment, the
      // label applies it after the final framing inspection, and never on
      // new construction with wood base plates under 60% of all base plates.
      // On a soil job it is a later secondary application with its own date.
      // Optional here and never in the send gate; the warranty checks them.
      { key: 'framing_inspection_date', label: 'Date of final framing inspection (Bora-Care only job)', type: 'date', section: BORATE_SECTION },
      { key: 'wood_base_plate_pct', label: 'Wood base plates, % of all base plate linear feet (Bora-Care only job)', type: 'text', section: BORATE_SECTION, placeholder: 'e.g. 85', disableDictation: true },
      { key: 'borate_treatment_date', label: 'Date of the Bora-Care application (soil + Bora-Care job)', type: 'date', section: BORATE_SECTION },
      // Sticker blank "Date of Final Ext. Treatment" (owner 2026-10-22). The
      // final exterior is a later visit after grading, so these stay optional
      // and never gate the send; they fill the notice's reference blank, and
      // that visit's full FBC 105.10 record is its own certificate.
      { key: 'final_exterior_date', label: 'Date of final exterior treatment', type: 'date', section: 'Final exterior treatment (later visit; leave blank on slab day)' },
      // FBC 105.10 lists the time of each treatment.
      { key: 'final_exterior_time', label: 'Time of final exterior treatment', type: 'time', section: 'Final exterior treatment (later visit; leave blank on slab day)' },
      // Plain text, not product_search: the product picker writes the chosen
      // product's chemistry into application 1's epa_registration and
      // active_ingredient, which would overwrite the slab-day record.
      { key: 'final_exterior_product', label: 'Final exterior product', type: 'text', section: 'Final exterior treatment (later visit; leave blank on slab day)', placeholder: 'e.g. Termidor SC', disableDictation: true },
      { key: 'final_exterior_active_ingredient', label: 'Final exterior active ingredient', type: 'text', section: 'Final exterior treatment (later visit; leave blank on slab day)', placeholder: 'e.g. fipronil', disableDictation: true },
      // The slab-day attestation covers the initial treatment only; the
      // later exterior visit names its own applicator.
      { key: 'final_exterior_applicator_name', label: 'Final exterior applicator', type: 'text', section: 'Final exterior treatment (later visit; leave blank on slab day)', disableDictation: true },
      { key: 'applicator_name', label: "Applicator's printed name", type: 'text', section: 'Applicator certification', disableDictation: true },
      { key: 'applicator_fdacs_id', label: 'Applicator FDACS ID #', type: 'text', section: 'Applicator certification', disableDictation: true },
      // The certificate needs an "authorized signature of the licensed
      // applicator." A typed attestation paired with the printed name +
      // FDACS ID + treatment date is the standard pattern for portal-
      // generated certificates accepted by Florida building departments.
      { key: 'applicator_attestation', label: 'Applicator attestation', type: 'select', section: 'Applicator certification', options: ['I am the licensed Florida applicator who performed the treatment described above, and I certify the information is true and complete (FBC 1816.1 / R318.1 / FDACS Rule 5E-14.106).'] },
      { key: 'warranty_type', label: 'Warranty / retreatment bond', type: 'select', section: 'Warranty & notes', options: ['Builder 1-year, renewable yearly to year 5', 'Renewable 5-year retreatment bond', 'Renewable 10-year retreatment bond', 'Addition to an existing building (no warranty required)'] },
      { key: 'renewal_due', label: 'Renewal due by', type: 'text', section: 'Warranty & notes', placeholder: 'YYYY-MM-DD', disableDictation: true },
      { key: 'comments', label: 'Additional notes', type: 'textarea', section: 'Warranty & notes', placeholder: 'Pre-pour conditions, weather, retreatment triggers, etc.' },
    ],
  },
};

const PROJECT_TYPE_KEYS = Object.keys(PROJECT_TYPES);

// Internal/office-only finding keys — captured on the create form but NEVER
// customer-facing (audit 2026-07-16). inspection_fee is an invoicing fee-tier
// helper. Enforced at every egress: the public /data payload, the narrative
// prompt (so the model can't echo it into recommendations), and the project
// report assistant. The registry and the fee-cue scrubber live in
// @waves/report-redaction — the client report surfaces
// (client/src/lib/wdoReportFields.js) import the SAME module, so the admin
// preview and the public page cannot drift from these guards.
const {
  INTERNAL_FINDING_KEYS,
  redactInspectionFeeCues,
  containsInspectionFeeCue,
  redactSpecificAmounts,
  resolveFeeValuesForScrub,
  WDO_DEFAULT_INSPECTION_FEE,
} = require('@waves/report-redaction');

// Whether a project type's form carries any internal finding key (today:
// inspection_fee, WDO only). The narrative/finding scrubs are gated on this —
// on a type with no internal fee field, "a follow-up inspection fee of $100
// applies" is a legitimate customer disclosure and must never be redacted
// (codex #2817 P1). Unknown/missing types fail CLOSED (treated as carrying
// the fee) so an unrecognized key can't skip the privacy guard.
function fieldsCarryInternalKeys(fields) {
  return (fields || []).some((field) => INTERNAL_FINDING_KEYS.includes(field.key)
    || fieldsCarryInternalKeys(field.fields));
}
function projectTypeConfigHasInternalFindingKeys(cfg) {
  if (!cfg) return true;
  return fieldsCarryInternalKeys(cfg.findingsFields) || fieldsCarryInternalKeys(cfg.fields);
}
function projectTypeHasInternalFindingKeys(typeKey) {
  return projectTypeConfigHasInternalFindingKeys(PROJECT_TYPES[typeKey]);
}

// Type-gated wrapper for the write/egress boundaries: scrub only when the
// project type actually carries the internal fee field.
function redactInspectionFeeCuesForType(text, projectTypeKey) {
  return projectTypeHasInternalFindingKeys(projectTypeKey)
    ? redactInspectionFeeCues(text)
    : text;
}

// projects.title is varchar(200) and the scrub can LENGTHEN text ("$1" →
// "[fee removed]"), so every persisted title is clamped after redaction —
// otherwise a near-limit title aborts the write (or the backfill migration)
// on the column constraint (codex #2817).
const PROJECT_TITLE_MAX_LENGTH = 200;
function redactProjectTitleForWrite(title, projectTypeKey, feeValues) {
  let scrubbed = redactInspectionFeeCuesForType(title, projectTypeKey);
  if (typeof scrubbed === 'string' && projectTypeHasInternalFindingKeys(projectTypeKey)
    && feeValues && feeValues.length) {
    scrubbed = redactSpecificAmounts(scrubbed, feeValues);
  }
  return typeof scrubbed === 'string' ? scrubbed.slice(0, PROJECT_TITLE_MAX_LENGTH) : scrubbed;
}

// Value-pass variant of the write guard for free text (recommendations): cue
// scrub plus the recorded-value scrub with the fee set this save produces —
// a paraphrase with no literal cue ("the quoted $250 charge") must not be
// PERSISTED by a post-deploy save; the migration only cleans rows at rest
// (codex #2817). Callers pass projectRecordedFeeValues over the incoming
// findings merged with the existing row's filings.
function redactProjectFreeTextForWrite(text, projectTypeKey, feeValues) {
  if (!projectTypeHasInternalFindingKeys(projectTypeKey)) return text;
  if (typeof text !== 'string') return text;
  let safe = redactInspectionFeeCues(text);
  if (feeValues && feeValues.length) safe = redactSpecificAmounts(safe, feeValues);
  return safe;
}

// Every fee amount a project ever recorded: the live structured field plus
// each archived filing's snapshot (a stale draft fee an old narrative quoted
// may only survive there). Feeds the VALUE-based scrub at egress and in the
// backfill so paraphrased fees ("the quoted $250 charge") are caught without
// the literal cue (codex #2817).
const parseJsonish = (v) => {
  if (!v) return null;
  if (typeof v === 'object') return v;
  try { return JSON.parse(v); } catch { return null; }
};

// Raw fee values from the ARCHIVED filing snapshots alone (a stale draft fee
// an old narrative quoted may only survive there). Deliberately un-resolved:
// callers merge these with whichever live fee applies to them — the stored
// row at egress, the unsaved edit state in the admin preview, the request
// body in the AI-write prompt — before resolveFeeValuesForScrub.
function projectArchivedFeeValues(project) {
  const values = [];
  const filings = parseJsonish(project?.wdo_sent_filings);
  if (Array.isArray(filings)) {
    for (const filing of filings) {
      const snap = parseJsonish(filing?.findings) || filing?.findings;
      // EVERY filing contributes its fee entry — '' when the field was
      // blank/omitted: that filing BILLED at the flat default, so the
      // default must stay a scrub target even after the live fee is edited
      // to a different number (codex #2817).
      values.push(snap && typeof snap === 'object' && snap.inspection_fee != null
        ? snap.inspection_fee
        : '');
      if (Array.isArray(filing?.fee_values)) {
        for (const v of filing.fee_values) {
          if (v != null && v !== '') values.push(String(v));
        }
      }
    }
  }
  return values;
}

function projectRecordedFeeValues(project, { scheduledService = null, extraValues = [] } = {}) {
  const findings = parseJsonish(project?.findings);
  // The live entry ALWAYS contributes — an absent fee bills at the flat
  // default just like a blank one, so it must count as digit-free in the
  // resolve step even when archived filings carry numeric fees
  // (codex #2817 r31).
  const rawLiveFee = findings?.inspection_fee ?? '';
  const isWdo = project?.project_type === 'wdo_inspection';
  const parsedLiveFee = isWdo ? require('./wdo-inspection-fee').parseWdoFeeAmount(rawLiveFee) : null;
  // Treat non-numeric WDO prose (e.g. "2nd inspection") as blank ('') so
  // resolveFeeValuesForScrub still adds the $250 default fallback alongside
  // any booked visit or historical values (B-25 / Codex P1).
  const values = [isWdo && parsedLiveFee === null ? '' : rawLiveFee];
  if (scheduledService && project?.project_type === 'wdo_inspection') {
    const { bookedWdoVisitFee } = require('./wdo-inspection-fee');
    const booked = bookedWdoVisitFee(scheduledService);
    if (booked !== null) values.push(String(booked));
  }
  if (Array.isArray(extraValues) && extraValues.length) values.push(...extraValues);
  values.push(...projectArchivedFeeValues(project));
  return resolveFeeValuesForScrub(values);
}

async function resolveProjectRecordedFeeValues(project, database = require('../models/db')) {
  if (!project) return [];
  const findings = parseJsonish(project.findings);
  const { parseWdoFeeAmount, loadLinkedWdoVisit } = require('./wdo-inspection-fee');
  let scheduledService = null;
  if (project.project_type === 'wdo_inspection' && parseWdoFeeAmount(findings?.inspection_fee) === null) {
    scheduledService = await loadLinkedWdoVisit(project, database);
  }
  return projectRecordedFeeValues(project, { scheduledService });
}

// Deep cue detection over a findings object (or JSON string of one).
function findingsContainFeeCue(rawFindings) {
  let parsed = rawFindings;
  if (typeof parsed === 'string') { try { parsed = JSON.parse(parsed); } catch { return false; } }
  const walk = (value) => {
    if (typeof value === 'string') return containsInspectionFeeCue(value);
    if (Array.isArray(value)) return value.some(walk);
    if (value && typeof value === 'object') return Object.values(value).some(walk);
    return false;
  };
  return walk(parsed);
}

// Whether an archived FDACS binary may print a raw fee. Filings stamped with
// pdf_renderer were rendered through the customer-safe scrub — clean by
// construction, always served (a cue in their deliberately-raw snapshot is
// fine; the PDF itself is scrubbed). EVERY unmarked legacy binary is gated:
// the archive entry stores no caption snapshot and project_photos rows are
// mutable (editable AND deletable after filing), so no live row can ever
// prove a legacy binary clean — findings-only heuristics kept reopening
// caption/deletion holes (codex #2817 r15–r18). A re-send re-archives
// through the sanitized renderer with the marker, restoring availability.
// Shared by the public /data + /fdacs-pdf gates AND the admin detail
// serializer so the staff preview can never advertise a filing the customer
// page withholds.
function filingBinaryMayDiscloseFee(filing) {
  if (!filing) return false;
  return !filing.pdf_renderer;
}

// A WDO project completion copies the narrative into
// service_records.technician_notes — rows written before the write-time
// scrub can still carry the internal fee, so every customer-facing render
// of those notes (service-history JSON, service-report PDF, share links)
// applies this scrub at egress (codex #2817). Gated on the completing
// project's type: on any other service, "inspection fee" prose is a
// legitimate disclosure and must not be touched.
function customerSafeServiceNotes(notes, structuredNotes) {
  if (!notes) return notes || null;
  let parsed = structuredNotes;
  if (typeof parsed === 'string') { try { parsed = JSON.parse(parsed); } catch { parsed = null; } }
  const type = parsed?.projectType;
  if (!type || !projectTypeHasInternalFindingKeys(type)) return notes;
  // Cue + value passes: a CAS-skipped/restored legacy row can paraphrase
  // the fee without the literal cue. Fee values are stamped into
  // structured_notes at completion time; older rows fall back to the flat
  // default (their true values were covered by the backfill migration).
  let safe = redactInspectionFeeCues(notes);
  const feeValues = resolveFeeValuesForScrub(
    Array.isArray(parsed?.feeValues) ? parsed.feeValues : [],
  );
  return redactSpecificAmounts(safe, feeValues);
}

// Finding VALUES need the fee scrub too, not just the dedicated internal key
// — an inspection fee typed into a free-text field (most plausibly the WDO
// "Comments / financial disclosure notes") would otherwise ride the public
// payload and the narrative prompt verbatim (codex #2817). The walk covers
// arrays and nested objects — dropping internal KEYS at every depth (a nested
// { details: { inspection_fee } } must not survive the top-level filter) and
// scrubbing string values when redactValues is on.
function sanitizeFindingValue(value, redactValues, feeValues, applyValueScrub) {
  if (typeof value === 'string') {
    if (!redactValues) return value;
    let safe = redactInspectionFeeCues(value);
    // The VALUE pass only runs on free-prose (textarea) fields — a
    // structured single-line field like property_address can legitimately
    // contain the fee's digits ("175 Main Street" with a $175 fee) and must
    // never be corrupted by a numeric coincidence (codex #2817).
    if (applyValueScrub && feeValues && feeValues.length) safe = redactSpecificAmounts(safe, feeValues);
    return safe;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeFindingValue(item, redactValues, feeValues, applyValueScrub));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !INTERNAL_FINDING_KEYS.includes(key))
        .map(([key, nested]) => [key, sanitizeFindingValue(nested, redactValues, feeValues, applyValueScrub)]),
    );
  }
  return value;
}

// Keys whose values are free prose (textarea fields) for a project type —
// the only finding values eligible for the VALUE-based fee scrub. Falls
// back to an empty set for unknown types (value scrub then never fires on
// findings; the cue scrub still does).
function collectFreeTextKeys(fields, acc) {
  for (const field of fields || []) {
    if (field.type === 'textarea' && field.key) acc.add(field.key);
    if (field.fields) collectFreeTextKeys(field.fields, acc);
  }
  return acc;
}
function projectTypeConfigFreeTextKeys(cfg) {
  const acc = new Set();
  if (!cfg) return acc;
  collectFreeTextKeys(cfg.findingsFields, acc);
  collectFreeTextKeys(cfg.fields, acc);
  return acc;
}
function projectTypeFreeTextKeys(typeKey) {
  return projectTypeConfigFreeTextKeys(PROJECT_TYPES[typeKey]);
}

// redactValues gates the VALUE scrub — callers on a known project type pass
// projectTypeHasInternalFindingKeys(type) so a type with no internal fee
// field keeps its legitimate "inspection fee" prose (codex #2817 P1).
// Internal KEYS are dropped regardless (they only exist on types that define
// them, so the filter is free elsewhere). Default fails closed: values are
// scrubbed.
// freeTextKeys (a Set) limits the VALUE pass to prose fields; null means
// "all values eligible" (used by tests and non-findings shapes).
function stripInternalFindingKeys(findings, { redactValues = true, feeValues = [], freeTextKeys = null } = {}) {
  let parsed = findings;
  if (typeof parsed === 'string') { try { parsed = JSON.parse(parsed); } catch { return {}; } }
  if (!parsed || typeof parsed !== 'object') return parsed;
  if (Array.isArray(parsed)) return sanitizeFindingValue(parsed, redactValues, feeValues, !freeTextKeys);
  return Object.fromEntries(
    Object.entries(parsed)
      .filter(([key]) => !INTERNAL_FINDING_KEYS.includes(key))
      .map(([key, value]) => [key,
        sanitizeFindingValue(value, redactValues, feeValues, freeTextKeys ? freeTextKeys.has(key) : true)]),
  );
}

function getProjectType(key) {
  return PROJECT_TYPES[key] || null;
}

function isValidProjectType(key) {
  return Object.prototype.hasOwnProperty.call(PROJECT_TYPES, key);
}

module.exports = {
  PROJECT_TYPES,
  woodBasePlatePct,
  PROJECT_TYPE_KEYS,
  WDO_CONSTRUCTION_OPTIONS,
  TERMITE_LIQUID_DILUTION_METHODS,
  TERMITE_NON_DILUTION_METHODS,
  TERMITE_NO_LENGTH_METHODS,
  TERMITE_PERIMETER_METHODS,
  getProjectType,
  isValidProjectType,
  INTERNAL_FINDING_KEYS,
  stripInternalFindingKeys,
  redactInspectionFeeCues,
  containsInspectionFeeCue,
  redactSpecificAmounts,
  resolveFeeValuesForScrub,
  projectRecordedFeeValues,
  resolveProjectRecordedFeeValues,
  projectArchivedFeeValues,
  findingsContainFeeCue,
  filingBinaryMayDiscloseFee,
  customerSafeServiceNotes,
  redactInspectionFeeCuesForType,
  redactProjectTitleForWrite,
  redactProjectFreeTextForWrite,
  PROJECT_TITLE_MAX_LENGTH,
  WDO_DEFAULT_INSPECTION_FEE,
  projectTypeFreeTextKeys,
  projectTypeConfigFreeTextKeys,
  projectTypeHasInternalFindingKeys,
  projectTypeConfigHasInternalFindingKeys,
};
