/**
 * Phase 4B Service Reports Redesign — Living Specialty Visuals (Batch B).
 *
 * Deterministic ($0/mo extra AI spend), live-web-only structured visual builders
 * for the remaining specialty service families outside Core 6 V2 dashboards and
 * Phase 4A families:
 *   1. tick_control
 *   2. stinging_insects (honoring FL Rule 5E-14.151 / #8977 honey bee referral vs wasps)
 *   3. fire_ants
 *   4. palm_injection
 *   5. termite_liquid_foam (liquid / foam / trenching; excludes WDO, Pre-Slab & Bora-Care which owns boraCareSummary)
 *   6. non_wdo_inspection (pest_inspection, rodent_inspection, non-WDO termite_inspection)
 *   7. one_time_and_event (mosquito_event, one-time spray, callback; excludes recurring V2)
 *   8. lawn_specialty_addons (aeration, topdress, fungicide, turf pest rescue, pre-emergent, foliar)
 */

const { isBoraCareReportVisit } = require('./boracare-report');

const TICK_RE = /\b(?:tick_control|ticks?)\b/i;
const STINGING_RE = /\b(?:bee_wasp(?:_removal|_followup)?|yellow[\s_-]*jackets?|bald[\s_-]*faced[\s_-]*hornets?|paper[\s_-]*wasps?|wasps?|hornets?|honey[\s_-]*bees?|carpenter[\s_-]*bees?|mud[\s_-]*daubers?|stinging[\s_-]*insects?|comb[\s_-]*(?:out|removal))\b/i;
const FIRE_ANT_RE = /\b(?:area_addon_fire_ant_yard|fire[\s_-]*ants?)\b/i;
const PALM_RE = /\b(?:palm[\s_-]*(?:injection|jet|follow|recheck|lethal[\s_-]*bronzing)|mn[\s_-]*jet|ima[\s_-]*jet)\b/i;
const TERMITE_LIQUID_FOAM_RE = /\b(?:bora[\s_-]*care|borate|trench(?:ing)?|rodding|foam[\s_-]*(?:termite|void|injection)|drill[\s_-]*and[\s_-]*inject|liquid[\s_-]*(?:termite|perimeter)|wood[\s_-]*treatment)\b/i;
const INSPECTION_FAMILY_RE = /\b(?:pest_inspection|termite_inspection|rodent_inspection|(?:pest|rodent|termite)[\s_-]*inspection)\b/i;
const EVENT_ONETIME_RE = /\b(?:mosquito[\s_-]*event|one[\s_-]*time|event[\s_-]*spray|re[\s_-]*service|callback)\b/i;
const LAWN_ADDON_RE = /\b(?:aerat(?:ion|e)|topdress(?:ing)?|overseed(?:ing)?|fungicide|brown[\s_-]*patch|chinch[\s_-]*bugs?|armyworms?|sod[\s_-]*webworms?|grubs?|pre[\s_-]*emergent|iron[\s_-]*(?:boost|application)|kelp|soil[\s_-]*(?:amendment|conditioner)|turf[\s_-]*booster)\b/i;

function lowerText(values) {
  return (Array.isArray(values) ? values : [values]).filter(Boolean).join(' ').toLowerCase();
}

const NON_TREATMENT_LABEL_RE = /^(?:inspection(?:\s+and\s+identification)?\s*only|assessment\s*only|no treatment recommended|work deferred(?:;.*)?|treatment deferred.*|area inaccessible.*|photos taken|flagged for monitoring|none|n\/?a)$/i;

function isNoTreatmentVisit(data, typedValues, sig = '') {
  if (data?.treatmentPerformed === false) return true;
  const actions = Array.isArray(data?.protocol?.actions) ? data.protocol.actions : [];
  const allLabels = [...(Array.isArray(typedValues) ? typedValues : []), ...actions]
    .map((v) => String(v || '').trim())
    .filter(Boolean);
  const noApps = !Array.isArray(data?.applications) || data.applications.length === 0;
  if (!allLabels.length) return data?.treatmentPerformed !== true && noApps && /\binspection\b/i.test(sig);
  const hasExplicitNoWork = allLabels.some((v) => NON_TREATMENT_LABEL_RE.test(v));
  const hasTreatmentLabel = allLabels.some((v) => !NON_TREATMENT_LABEL_RE.test(v));
  return hasExplicitNoWork && !hasTreatmentLabel && data?.treatmentPerformed !== true && noApps;
}

function makeCleanFn(sanitizeSpecialtyText, commercialMode) {
  return (text, fallback) => sanitizeSpecialtyText(text, { fallback, commercialMode });
}

function buildTickControlVisual({ data, service, reports, commercialMode }, helpers) {
  const { combinedServiceSignature, findFieldValues, sanitizeSpecialtyText, sanitizeStringList } = helpers;
  const sig = combinedServiceSignature(data, service);
  const clean = makeCleanFn(sanitizeSpecialtyText, commercialMode);
  const rawTreatments = findFieldValues(reports, ['treatment_completed']);
  const inspectionOnly = isNoTreatmentVisit(data, rawTreatments, sig);
  const treatedAreas = sanitizeStringList(
    findFieldValues(reports, ['areas_treated', 'treatment_zones', 'activity_areas']),
    { commercialMode, limit: 6 },
  );
  const checklist = sanitizeStringList(
    [
      ...findFieldValues(reports, ['customer_prep', 'customer_recommendations', 'contributing_conditions']),
      ...(Array.isArray(data?.protocol?.structuredRecommendations) ? data.protocol.structuredRecommendations : []),
    ],
    { commercialMode, limit: 5 },
  );

  return {
    family: 'tick_control',
    subtype: /flea/i.test(String(service?.service_type || '')) ? 'flea_and_tick' : 'tick_only',
    inspectionOnly,
    eyebrow: inspectionOnly ? 'Tick Habitat Review' : 'Tick Barrier Defense',
    title: inspectionOnly ? 'Shaded Edge & Habitat Assessment' : 'Perimeter & Shaded Edge Tick Shield',
    subtitle: inspectionOnly
      ? clean(
        'Visual tick habitat assessment documented across shaded borders without product application.',
        'Visual tick habitat assessment documented without application.',
      )
      : clean(
        'Targeted tick control applied across shaded turf edges, fence lines, and harborage zones.',
        'Targeted tick control applied across shaded grounds and perimeter edges.',
      ),
    treatedAreas,
    checklist,
    defaultGuidance: commercialMode
      ? [
        'Keep vegetation trimmed along shaded borders and fence edges.',
        'Reduce leaf litter near walkways and outdoor gathering areas.',
      ]
      : [
        'Keep tall grass and brush trimmed along shaded yard borders.',
        'Maintain regular veterinary tick prevention on household pets.',
      ],
  };
}

function detectStingingSubpathway(sig, reports, data, findFieldValues) {
  const proto = data?.protocol || {};
  const protocolObs = proto.structuredObservations?.length ? proto.structuredObservations : (proto.observations || []);
  const evidenceText = lowerText([
    sig,
    ...findFieldValues(reports, ['species', 'pest_identified', 'pests_identified', 'work_completed', 'treatment_method']),
    ...protocolObs,
    ...(proto.actions || []),
  ]);
  if (!/\bhoney[\s_-]*bee\b/i.test(evidenceText)) {
    return /\bcarpenter[\s_-]*bee\b/i.test(evidenceText) ? 'carpenter_bee' : 'wasp_hornet_yellowjacket';
  }
  if (/\bcomb[\s_-]*(?:out|removal)\b|\bhoney bee removal performed\b/i.test(evidenceText)) {
    return 'honey_bee_comb_out';
  }
  const hasApps = Array.isArray(data?.applications) && data.applications.length > 0;
  const eradicated = /\bhoney bee colony eradication performed\b/i.test(evidenceText) || hasApps;
  const referred = /\b(?:refer(?:red|ral)?|beekeeper|fdacs|5e-14\.151|swarm)\b/i.test(evidenceText);
  return (referred || !eradicated || data?.treatmentPerformed === false) ? 'honey_bee_referral' : 'honey_bee_treatment';
}

function buildStingingInsectsVisual({ data, service, reports, commercialMode }, helpers) {
  const { combinedServiceSignature, findFieldValues, sanitizeSpecialtyText, sanitizeStringList } = helpers;
  const sig = combinedServiceSignature(data, service);
  const clean = makeCleanFn(sanitizeSpecialtyText, commercialMode);
  const subtype = detectStingingSubpathway(sig, reports, data, findFieldValues);
  const rawWork = findFieldValues(reports, ['work_completed', 'treatment_completed']);
  const inspectionOnly = subtype !== 'honey_bee_referral' && isNoTreatmentVisit(data, rawWork, sig);
  const treatedAreas = sanitizeStringList(
    findFieldValues(reports, ['areas_treated', 'nest_locations', 'locations']),
    { commercialMode, limit: 6 },
  );
  const recommendations = sanitizeStringList(
    [
      ...findFieldValues(reports, ['customer_recommendations']),
      ...(Array.isArray(data?.protocol?.structuredRecommendations) ? data.protocol.structuredRecommendations : []),
    ],
    { commercialMode, limit: 5 },
  );

  if (subtype === 'honey_bee_referral') {
    return {
      family: 'stinging_insects',
      subtype,
      inspectionOnly: true,
      eyebrow: 'FL Rule 5E-14.151 Triage',
      title: 'Honey Bee Live-Removal & Eligibility Review',
      subtitle: clean(
        'Honey bees are eligible for live removal by an FDACS-registered beekeeper (fdacs.gov). Waves does not relocate live hives.',
        'Honey bees qualify for live removal via an FDACS-registered beekeeper.',
      ),
      treatedAreas,
      followupWindow: 'FDACS-registered beekeeper directory: fdacs.gov (mandatory 48 h+ comb removal applies if Waves later handles an eligible colony).',
      checklist: recommendations.length
        ? recommendations
        : [
          'Keep people outdoors clear of the swarm or flight path.',
          'Consult an FDACS-registered beekeeper at fdacs.gov for live relocation.',
        ],
    };
  }

  const metaBySubtype = {
    honey_bee_treatment: {
      eyebrow: 'Eligible Colony Visit 1 (5E-14.151)',
      title: 'Honey Bee Colony Control & Open-Entrance Window',
      subtitle: clean(
        'Initial colony control documented with the entrance left open until mandatory 48 h+ comb removal.',
        'Initial colony control documented pending 48 h+ comb removal.',
      ),
      followupWindow: 'Leave the entrance open and schedule the mandatory 48 h+ full comb removal and cavity closure return.',
    },
    honey_bee_comb_out: {
      eyebrow: 'Mandatory Comb-Out Stage',
      title: 'Honey Bee Follow-Up & Cavity Closure',
      subtitle: clean(
        'Comb removal, cavity cleanup, and structural closure documented after the initial 48 h+ window.',
        'Comb removal and cavity closure documented.',
      ),
      followupWindow: 'Seal structural cavity only after remaining honey comb and foraging activity finish.',
    },
    carpenter_bee: {
      eyebrow: 'Wood-Gallery Protection',
      title: 'Carpenter Bee Gallery Treatment & Closure',
      subtitle: inspectionOnly
        ? clean('Bare-wood gallery inspection documented without product application.', 'Wood gallery inspection documented.')
        : clean('Wood galleries addressed; keep gallery openings open until foraging activity subsides before sealing.', 'Wood galleries addressed on bare exterior trim.'),
      followupWindow: 'Seal and paint bare wood trim after post-treatment activity finishes.',
    },
    wasp_hornet_yellowjacket: {
      eyebrow: inspectionOnly ? 'Stinging Insect Inspection' : 'Nest & Void Reduction',
      title: inspectionOnly ? 'Nest & Flight-Path Assessment' : 'Stinging Insect Nest Control',
      subtitle: inspectionOnly
        ? clean('Visual nest and eave assessment documented without product application on this visit.', 'Visual nest assessment documented.')
        : clean('Accessible nest or ground/void harborage addressed while preserving pollinator bloom margins.', 'Accessible nest sites addressed on this visit.'),
      followupWindow: 'Foraging insects may hover around the former site for 1–2 days; avoid sealing active ground or wall voids early.',
    },
  };
  const chosen = metaBySubtype[subtype];
  return {
    family: 'stinging_insects',
    subtype,
    inspectionOnly,
    eyebrow: chosen.eyebrow,
    title: chosen.title,
    subtitle: chosen.subtitle,
    treatedAreas,
    followupWindow: chosen.followupWindow,
    checklist: recommendations,
  };
}

function detectFireAntMethod({ data, actions, rawWork }) {
  const methodText = lowerText([...actions, ...rawWork]);
  const appText = lowerText((data?.applications || []).map((a) => `${a?.product?.name || ''} ${a?.product?.active_ingredient || ''} ${a?.method || ''}`));
  const hasBait = /\bbait\b/i.test(methodText)
    || /\b(?:extinguish|advion|amdro|hydramethylnon|indoxacarb|abamectin|spinosad)\b|fire[\s_-]*ant[\s_-]*bait/i.test(appText);
  if (hasBait || /\btwo[\s_-]*step\b/i.test(methodText)) return 'bait_application';
  if (/\b(?:individual mound|broadcast contact|targeted treatment|mound|drench)\b/i.test(methodText)) {
    return 'contact_or_mound';
  }
  return 'fire_ant_control';
}

function buildFireAntsVisual({ data, service, reports, commercialMode }, helpers) {
  const { combinedServiceSignature, findFieldValues, sanitizeSpecialtyText, sanitizeStringList } = helpers;
  const sig = combinedServiceSignature(data, service);
  const clean = makeCleanFn(sanitizeSpecialtyText, commercialMode);
  const rawWork = findFieldValues(reports, ['treatment_completed', 'work_completed', 'treatment_method']);
  const actions = Array.isArray(data?.protocol?.actions) ? data.protocol.actions : [];
  const inspectionOnly = isNoTreatmentVisit(data, rawWork, sig);
  const treatedAreas = sanitizeStringList(
    findFieldValues(reports, ['areas_treated', 'treatment_zones']),
    { commercialMode, limit: 6 },
  );
  const checklist = sanitizeStringList(
    [
      ...findFieldValues(reports, ['customer_recommendations']),
      ...(Array.isArray(data?.protocol?.structuredRecommendations) ? data.protocol.structuredRecommendations : []),
    ],
    { commercialMode, limit: 5 },
  );

  if (inspectionOnly) {
    return {
      family: 'fire_ants',
      subtype: 'inspection',
      inspectionOnly: true,
      eyebrow: 'Fire Ant Survey',
      title: 'Turf Mound Activity Review',
      subtitle: clean('Turf mound locations mapped without bait or contact application on this visit.', 'Turf mound assessment documented.'),
      treatedAreas,
      checklist: checklist.length ? checklist : ['Monitor shaded borders and walkways for new mound formation.'],
    };
  }

  const subtype = detectFireAntMethod({ data, actions, rawWork });
  const copyByMethod = {
    bait_application: {
      eyebrow: 'Colony Bait & Transfer Control',
      title: 'Fire Ant Bait Protection',
      subtitle: clean(
        'Targeted fire-ant bait application allows foraging ants to transfer control into the colony.',
        'Targeted fire-ant bait coverage documented on this visit.',
      ),
      fallbackChecklist: [
        'Leave treated mounds undisturbed so worker ants carry bait deep into the colony.',
        clean('Allow fresh bait granules to stay dry before the next lawn irrigation cycle.', 'Allow fresh bait granules to stay dry before the next irrigation cycle.'),
      ],
    },
    contact_or_mound: {
      eyebrow: 'Active Mound & Zone Control',
      title: 'Targeted Mound & Perimeter Control',
      subtitle: clean(
        'Active mounds and adjacent perimeter zones treated directly to reduce foraging activity.',
        'Targeted mound and perimeter coverage documented on this visit.',
      ),
      fallbackChecklist: [
        'Stay off freshly treated mound areas until applications finish settling and drying.',
        'Notify us if satellite mounds emerge along walkways or utility pads.',
      ],
    },
    fire_ant_control: {
      eyebrow: 'Fire Ant Turf Defense',
      title: 'Turf & Perimeter Fire Ant Service',
      subtitle: clean('Serviced turf zones and perimeter margins addressed for fire ant activity.', 'Serviced grounds addressed for fire ant activity.'),
      fallbackChecklist: ['Monitor yard borders and report newly active mounds near entryways.'],
    },
  };
  const chosen = copyByMethod[subtype];
  return {
    family: 'fire_ants',
    subtype,
    inspectionOnly: false,
    eyebrow: chosen.eyebrow,
    title: chosen.title,
    subtitle: chosen.subtitle,
    treatedAreas,
    checklist: checklist.length ? checklist : chosen.fallbackChecklist,
  };
}

const PALM_WORK_ACTIVE_RE = /(?:injection|micronutrient|drench|insect treatment|disease treatment|fertilizer|acidifier)/i;

function buildPalmInjectionVisual({ data, reports, commercialMode }, helpers) {
  const { findFieldValues, sanitizeSpecialtyText, sanitizeStringList } = helpers;
  const clean = makeCleanFn(sanitizeSpecialtyText, commercialMode);
  const species = sanitizeStringList(findFieldValues(reports, ['palm_species']), { commercialMode, limit: 4 });
  const rawWork = findFieldValues(reports, ['work_completed']);
  const hasInjectionWork = (rawWork.some((w) => PALM_WORK_ACTIVE_RE.test(w))
    || (Array.isArray(data?.applications) && data.applications.length > 0))
    && data?.treatmentPerformed !== false;
  const inspectionOnly = data?.treatmentPerformed === false || (rawWork.length > 0 && !hasInjectionWork);
  const rawCount = Number(findFieldValues(reports, ['palms_serviced'])[0]);
  const palmsServiced = Number.isInteger(rawCount) && rawCount > 0 ? rawCount : null;
  const condition = sanitizeSpecialtyText(
    findFieldValues(reports, ['palm_condition'])[0] || '',
    { fallback: '', commercialMode },
  );
  const observations = sanitizeStringList(
    findFieldValues(reports, ['condition_observations', 'deficiency_signs', 'pest_disease_signs'])
      .filter((v) => !/^none observed today$/i.test(String(v || '').trim())),
    { commercialMode, limit: 6 },
  );
  const treatedAreas = sanitizeStringList(findFieldValues(reports, ['areas_treated']), { commercialMode, limit: 6 });
  const workCompleted = sanitizeStringList(rawWork, { commercialMode, limit: 6 });
  const checklist = sanitizeStringList(findFieldValues(reports, ['customer_recommendations']), { commercialMode, limit: 5 });

  return {
    family: 'palm_injection',
    subtype: inspectionOnly ? 'evaluation' : 'vascular_injection',
    inspectionOnly,
    eyebrow: inspectionOnly ? 'Palm Health Assessment' : 'Trunk Vascular Delivery',
    title: inspectionOnly ? 'Canopy & Spear-Leaf Evaluation' : 'Systemic Palm Uptake & Canopy Care',
    subtitle: inspectionOnly
      ? clean(
        'Canopy, spear-leaf, and trunk evaluation documented without trunk injection on this visit.',
        'Palm evaluation documented without injection on this visit.',
      )
      : clean(
        'Targeted trunk or root-zone nutrient and defense delivery supports new frond vigor from the vascular core upward.',
        'Targeted palm trunk and root-zone care documented on this visit.',
      ),
    palmsServiced,
    speciesLabel: species[0] || null,
    palmCondition: condition || null,
    observations,
    treatedAreas,
    workCompleted,
    checklist,
  };
}

function buildTermiteLiquidFoamVisual({ data, service, reports, commercialMode }, helpers) {
  const { combinedServiceSignature, findFieldValues, sanitizeSpecialtyText, sanitizeStringList } = helpers;
  const sig = combinedServiceSignature(data, service);
  const clean = makeCleanFn(sanitizeSpecialtyText, commercialMode);
  const methods = sanitizeStringList(findFieldValues(reports, ['treatment_method']), { commercialMode, limit: 2 });
  if (methods.some((m) => /\b(?:bait[\s_-]*station|cartridge)\b/i.test(m))) {
    return null;
  }
  const inspectionOnly = isNoTreatmentVisit(data, methods, sig)
    || methods.some((m) => /\binspection\s*only\b/i.test(m));
  const targetTermite = sanitizeSpecialtyText(
    findFieldValues(reports, ['target_termite'])[0] || '',
    { fallback: '', commercialMode },
  );
  const treatedAreas = sanitizeStringList(findFieldValues(reports, ['areas_treated']), { commercialMode, limit: 6 });
  const measurementNote = sanitizeSpecialtyText(
    findFieldValues(reports, ['linear_feet_or_stations', 'gallons_or_amount']).filter(Boolean).join(' · '),
    { fallback: '', commercialMode },
  );
  const followupPlan = sanitizeSpecialtyText(
    findFieldValues(reports, ['followup_plan'])[0] || '',
    { fallback: '', commercialMode },
  );

  return {
    family: 'termite_liquid_foam',
    subtype: /foam|bora|borate|wood/i.test(`${methods.join(' ')} ${data?.serviceType || ''}`) ? 'foam_borate' : 'liquid_barrier',
    inspectionOnly,
    eyebrow: inspectionOnly ? 'Non-WDO Termite Assessment' : 'Structural Barrier Protection',
    title: inspectionOnly ? 'Accessible Wood & Foundation Review' : 'Perimeter Soil & Wood Framing Shield',
    subtitle: inspectionOnly
      ? clean(
        'Visual check of accessible framing and foundation zones documented without liquid or foam application.',
        'Visual check of accessible structural zones documented.',
      )
      : clean(
        'Non-repellent soil barrier, foam void injection, or borate wood defense reinforces documented structural zones.',
        'Structural termite barrier treatment documented across serviced zones.',
      ),
    targetTermite: targetTermite || null,
    methodLabel: methods[0] || null,
    measurementNote: measurementNote || null,
    treatedAreas,
    scopeNote: followupPlan || 'Report observations cover accessible treated zones only.',
  };
}

function buildNonWdoInspectionVisual({ reports, commercialMode }, helpers) {
  const { findFieldValues, sanitizeSpecialtyText, sanitizeStringList } = helpers;
  const clean = makeCleanFn(sanitizeSpecialtyText, commercialMode);
  const areasInspected = sanitizeStringList(findFieldValues(reports, ['areas_inspected']), { commercialMode, limit: 6 });
  const findingsObserved = sanitizeStringList(
    findFieldValues(reports, ['findings_observed', 'evidence_observed', 'pests_identified']),
    { commercialMode, limit: 6 },
  );
  const limitations = sanitizeStringList(
    findFieldValues(reports, ['access_limitations', 'areas_not_inspected']),
    { commercialMode, limit: 4 },
  ).filter((item) => !/^none|no limitations$/i.test(item));
  const checklist = sanitizeStringList(
    findFieldValues(reports, ['customer_recommendations', 'conducive_conditions']),
    { commercialMode, limit: 5 },
  );

  return {
    family: 'non_wdo_inspection',
    subtype: 'diagnostic_walkthrough',
    inspectionOnly: true,
    eyebrow: 'Diagnostic Walkthrough',
    title: 'Accessible Zone Inspection Summary',
    subtitle: clean(
      'Structured visual inspection across accessible property zones without real-estate WDO or chemical claims.',
      'Structured visual inspection across accessible facility zones.',
    ),
    treatedAreas: areasInspected,
    observations: findingsObserved,
    limitations,
    checklist,
  };
}

function buildOneTimeAndEventVisual({ data, service, reports, commercialMode }, helpers) {
  const { combinedServiceSignature, findFieldValues, sanitizeSpecialtyText, sanitizeStringList } = helpers;
  const sig = combinedServiceSignature(data, service);
  const clean = makeCleanFn(sanitizeSpecialtyText, commercialMode);
  const isEvent = reports.some((r) => r.type === 'mosquito_event') || /\bmosquito[\s_-]*event\b/i.test(sig);
  const isCallback = data?.isCallback === true || /\bre[\s_-]*service|callback\b/i.test(sig);
  const rawTreatments = findFieldValues(reports, ['treatment_completed']);
  const inspectionOnly = isNoTreatmentVisit(data, rawTreatments, sig);
  const treatedAreas = sanitizeStringList(
    findFieldValues(reports, ['treatment_zones', 'areas_treated', 'source_reduction']),
    { commercialMode, limit: 6 },
  );
  const weatherNotes = sanitizeStringList(
    findFieldValues(reports, ['weather_conditions', 'sensitive_areas_avoided']),
    { commercialMode, limit: 4 },
  );
  const checklist = sanitizeStringList(
    findFieldValues(reports, ['customer_recommendations']),
    { commercialMode, limit: 5 },
  );

  let subtype = 'one_time_targeted';
  if (isEvent) subtype = 'mosquito_event';
  else if (isCallback) subtype = 'callback_response';

  return {
    family: 'one_time_and_event',
    subtype,
    inspectionOnly,
    eyebrow: isEvent ? 'Event Comfort Preparation' : (isCallback ? 'Priority Follow-Up Visit' : 'One-Time Targeted Service'),
    title: isEvent ? 'Outdoor Gathering Zone Shield' : (isCallback ? 'Targeted Re-Service Response' : 'Focused Perimeter & Harborages'),
    subtitle: inspectionOnly
      ? clean('Visual visit documented without product application on this appointment.', 'Visual visit documented without application.')
      : clean(
        isEvent
          ? 'Resting foliage, patio margins, and moisture sources addressed prior to your outdoor gathering.'
          : 'Targeted response focused on reported activity zones and exterior entry conditions.',
        'Targeted response completed for documented grounds and perimeter zones.',
      ),
    treatedAreas,
    observations: weatherNotes,
    checklist,
  };
}

function detectLawnAddonSubtype(sig) {
  if (/\b(?:aerat|topdress|overseed)/i.test(sig)) return 'aeration_topdress';
  if (/\b(?:fungicide|brown[\s_-]*patch)/i.test(sig)) return 'fungicide_defense';
  if (/\b(?:chinch|armyworm|sod[\s_-]*webworm|grub)/i.test(sig)) return 'turf_pest_rescue';
  if (/\bpre[\s_-]*emergent\b/i.test(sig)) return 'pre_emergent';
  return 'foliar_soil_boost';
}

function buildLawnAddonVisual({ data, service, reports, commercialMode }, helpers) {
  const { combinedServiceSignature, findFieldValues, sanitizeSpecialtyText, sanitizeStringList } = helpers;
  const sig = combinedServiceSignature(data, service);
  const clean = makeCleanFn(sanitizeSpecialtyText, commercialMode);
  const subtype = detectLawnAddonSubtype(sig);
  const rawWork = findFieldValues(reports, ['work_completed', 'treatment_completed']);
  const inspectionOnly = isNoTreatmentVisit(data, rawWork, sig);
  const treatedAreas = sanitizeStringList(
    findFieldValues(reports, ['areas_treated', 'treatment_zones']),
    { commercialMode, limit: 6 },
  );
  const labels = {
    aeration_topdress: {
      eyebrow: 'Soil & Root Exchange',
      title: 'Core Aeration & Turf Recovery Profile',
      subtitle: clean('Relieves soil compaction so air, water, and nutrients reach deeper root zones.', 'Relieves compaction to support deeper turf roots.'),
    },
    fungicide_defense: {
      eyebrow: 'Turf Disease Support',
      title: 'Fungal Patch & Canopy Protection',
      subtitle: clean('Targeted fungicide coverage helps protect vulnerable turf blades during humid cycles.', 'Targeted fungicide care supports turf recovery.'),
    },
    turf_pest_rescue: {
      eyebrow: 'Targeted Turf Rescue',
      title: 'Root & Crown Insect Defense',
      subtitle: clean('Focused root-zone and thatch coverage addresses active lawn-damaging pests.', 'Focused root-zone defense supports turf density.'),
    },
    pre_emergent: {
      eyebrow: 'Seasonal Weed Barrier',
      title: 'Soil-Surface Pre-Emergent Layer',
      subtitle: clean('Thin uniform barrier reduces germinating seasonal weeds across turf areas.', 'Seasonal barrier reduces germinating weeds across grounds.'),
    },
    foliar_soil_boost: {
      eyebrow: 'Micro-Nutrient Boost',
      title: 'Root & Foliar Turf Conditioning',
      subtitle: clean('Balanced iron, kelp, or soil conditioning supports deeper turf color and vigor.', 'Soil conditioning supports turf color and density.'),
    },
  };
  const chosen = labels[subtype];
  return {
    family: 'lawn_specialty_addons',
    subtype,
    inspectionOnly,
    eyebrow: inspectionOnly ? 'Turf Assessment' : chosen.eyebrow,
    title: inspectionOnly ? 'Standalone Turf Evaluation' : chosen.title,
    subtitle: inspectionOnly
      ? clean('Visual turf assessment documented without specialty application on this visit.', 'Visual turf assessment documented.')
      : chosen.subtitle,
    treatedAreas,
    checklist: subtype === 'aeration_topdress'
      ? ['Mark irrigation heads gently as needed and maintain normal watering cycles.']
      : ['Water only as needed per local watering days and avoid scalping during mowing.'],
  };
}

const PHASE4B_FAMILY_RULES = [
  { family: 'palm_injection', types: ['palm_injection'], re: PALM_RE },
  { family: 'non_wdo_inspection', types: ['pest_inspection', 'termite_inspection', 'rodent_inspection'], re: INSPECTION_FAMILY_RE },
  { family: 'tick_control', re: TICK_RE },
  { family: 'stinging_insects', re: STINGING_RE },
  { family: 'fire_ants', re: FIRE_ANT_RE },
  {
    family: 'termite_liquid_foam',
    types: ['termite_treatment'],
    re: TERMITE_LIQUID_FOAM_RE,
    guard: (data, service) => (!data?.termiteReportV2 || data.termiteReportV2.source === 'companion')
      && !data?.boraCareSummary
      && !isBoraCareReportVisit({ data, service }),
  },
  {
    family: 'one_time_and_event',
    types: ['mosquito_event'],
    re: EVENT_ONETIME_RE,
    extra: (data) => data?.isCallback === true && !data?.pestReportV2 && !data?.mosquitoReportV2,
  },
  {
    family: 'lawn_specialty_addons',
    re: LAWN_ADDON_RE,
    guard: (data) => !data?.reportV2,
  },
];

function ruleMatches(rule, { sig, types, data, service }) {
  if (rule.guard && !rule.guard(data, service)) return false;
  if (rule.types?.some((t) => types.has(t))) return true;
  if (rule.extra && rule.extra(data)) return true;
  return Boolean(rule.re?.test(sig));
}

function detectPhase4BFamily(data, service, reports, combinedServiceSignature) {
  const sig = combinedServiceSignature(data, service);
  const types = new Set(reports.map((r) => r?.type).filter(Boolean));
  const hit = PHASE4B_FAMILY_RULES.find((rule) => ruleMatches(rule, { sig, types, data, service }));
  return hit ? hit.family : null;
}

function buildPhase4BVisual(family, context, helpers) {
  const builders = {
    tick_control: () => buildTickControlVisual(context, helpers),
    stinging_insects: () => buildStingingInsectsVisual(context, helpers),
    fire_ants: () => buildFireAntsVisual(context, helpers),
    palm_injection: () => buildPalmInjectionVisual(context, helpers),
    termite_liquid_foam: () => buildTermiteLiquidFoamVisual(context, helpers),
    non_wdo_inspection: () => buildNonWdoInspectionVisual(context, helpers),
    one_time_and_event: () => buildOneTimeAndEventVisual(context, helpers),
    lawn_specialty_addons: () => buildLawnAddonVisual(context, helpers),
  };
  return builders[family] ? builders[family]() : null;
}

module.exports = {
  detectPhase4BFamily,
  buildPhase4BVisual,
};
