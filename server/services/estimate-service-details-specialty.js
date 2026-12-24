'use strict';

const { hasIncludedReentryGuarantee, hasPurchasedTrenchingWarranty } = require('../../shared/estimate-purchased-warranty.cjs');
const { WAVES_SUPPORT_PHONE_DISPLAY, WAVES_SUPPORT_PHONE_TEL } = require('../constants/business');
const {
  CLEANOUT_KEYS,
  CLEANOUT_CATALOG_PATTERNS,
  CLEANOUT_SERVICE_KEY_MAP,
  CLEANOUT_DETAILS_COPY,
  cleanoutGuideKeyForText,
  customizeCleanoutContent,
} = require('./estimate-service-details-cleanout');

const SPECIALTY_CATALOG_PATTERNS = {
  ...CLEANOUT_CATALOG_PATTERNS,
  bora_care: /bora[- ]?care|64405-1/i, termite_trenching: /termidor\s*sc|taurus\s*sc|7969-210|53883-279/i,
  pre_slab_termiticide: /termidor\s*sc|taurus\s*sc|7969-210|53883-279/i, termite_foam: /termidor.*foam|499-563/i,
  commercial_proposal: /advion\s*evolution|antapex|gentrol\s*complete|100-1484|91234-401|89459-119/i, rodent: /contrac|difethialone|bromadiolone|cholecalciferol/i,
};
const NON_RESIDENTIAL_SAFETY = {
  heading: 'Pets, people & property — how applications are controlled',
  paragraphs: ['Every pesticide product Waves Pest Control applies is EPA-registered and used strictly in accordance with its legally binding label directions for site, rate, protective measures, and re-entry.'],
  bullets: ['Read the signal word on any product card below: DANGER (highest acute-hazard category), WARNING (moderate), or CAUTION (lowest). Consult the full label for complete precautions.', 'Treatments target only where pests contact or harbor — bare wood, soil trenches, foundation joints, wall voids, or commercial harborages — away from food surfaces and pet bowls.', 'Re-entry follows the label condition (such as complete drying), not a fixed clock time. Keep people and pets off treated surfaces until dry — your technician confirms timing on site.', 'Waves Pest Control, LLC operates under Florida pest-control business license JB351547 and records every applied product on your digital service report.'],
  closing: 'EPA registration does not mean risk-free exposure. We follow the label as law and document every applied product and site precaution in writing.',
};
const { deadRodentKeyForText } = require('./pricing-engine/dead-rodent-lines');
const SERVICE_GUIDE_KEY_MAP = new Map([
  ['bora_care', 'bora_care'], ['boracare', 'bora_care'], ['termite_trenching', 'termite_trenching'], ['trenching', 'termite_trenching'],
  ['pre_slab_termiticide', 'pre_slab_termiticide'], ['pre_slab_termidor', 'pre_slab_termiticide'], ['termite_slab_pretreat', 'pre_slab_termiticide'],
  ['termite_foam', 'termite_foam'], ['foam_drill', 'termite_foam'], ['rodent', 'rodent'], ['rodent_exclusion', 'rodent'],
  ['exclusion', 'rodent'], ['exclusion_v2', 'rodent'], ['rodent_trapping', 'rodent'], ['trap_only', 'rodent'], ['trap_only_retainer', 'rodent'],
  ['rodent_sanitation', 'rodent'], ['rodent_inspection', 'rodent'], ['rodent_dead_animal_removal', 'rodent'], ['rodent_dead_animal_sanitation', 'rodent'],
  ['rodent_bait_setup', 'rodent'], ['rodent_bait', 'rodent'], ['rodent_monitoring', 'rodent'], ['rodent_guarantee', 'rodent'], ['rodent_guarantee_combo', 'rodent'], ['rodent_plugging', 'rodent'], ['rodent_wire_mesh', 'rodent'], ['rodent_bird_box', 'rodent'],
  ...CLEANOUT_SERVICE_KEY_MAP,
]);
const EXCLUDED_SPECIALTY_RE = /\b(wdo|wdo_inspection|wood\s+destroying\s+organism|palm_injection|lethal\s+bronzing)\b/i;
function parseDataSafe(raw) {
  if (!raw) return {};
  if (typeof raw === 'string') { try { return JSON.parse(raw); } catch { return {}; } }
  return typeof raw === 'object' ? raw : {};
}

const arr = (v) => (Array.isArray(v) ? v : []);

const SPECIALTY_GUIDE_KEYS = new Set(['bora_care', 'termite_trenching', 'pre_slab_termiticide', 'commercial_proposal', 'termite_foam', 'rodent', ...CLEANOUT_KEYS]);
const DYNAMIC_SPECIALTY_KEYS = new Set(['rodent', 'termite_trenching', 'commercial_proposal', ...CLEANOUT_KEYS]);
const posNum = (v) => v !== '' && v != null && Number.isFinite(Number(v)) && Number(v) > 0;
const PRICE_FIELDS_BY_KIND = { proposal_corrective: ['price', 'amount', 'total'], breakdown: ['amount', 'price', 'total'], recurring: ['mo', 'monthly', 'annual', 'setup', 'perTreatment', 'price', 'amount', 'total'], proposal_program: ['annual', 'mo', 'monthly', 'setup', 'perTreatment', 'price', 'amount', 'total'] };

function rowHasPositivePrice(row, kind = 'breakdown') {
  if (!row || typeof row !== 'object') return false;
  if (row.quoteRequired || row.kind === 'quote_required' || row.status === 'quote_required') return false;
  if (kind === 'proposal_line') {
    const hasUnit = row.unitPrice != null || row.unit_price != null;
    const qty = posNum(row.qty) ? Number(row.qty) : (posNum(row.quantity) ? Number(row.quantity) : 1);
    return hasUnit ? posNum(qty * Number(row.unitPrice ?? row.unit_price)) : posNum(row.amount ?? row.price ?? row.total);
  }
  const keys = PRICE_FIELDS_BY_KIND[kind] || PRICE_FIELDS_BY_KIND.breakdown;
  if (keys.some((k) => posNum(row[k]))) return true;
  return kind === 'proposal_program' && posNum(row.pricePerApplication) && posNum(row.frequencyPerYear ?? row.visitsPerYear);
}

function normalizedProposalOf(estData = {}, estimate = null) {
  const raw = estData && estData.proposal;
  if (!raw || raw.enabled !== true) return null;
  try {
    return require('./estimate-proposal').normalizeProposal(estimate || { estimate_data: estData });
  } catch { return raw; }
}

function proposalEntriesOf(estData = {}, estimate = null) {
  const prop = normalizedProposalOf(estData, estimate);
  if (!prop || prop.enabled !== true) return [];
  return [
    ...arr(prop.buildings).flatMap((b) => arr(b?.lineItems).map((row) => ({ row, kind: 'proposal_line' }))),
    ...arr(prop.programs).map((row) => ({ row, kind: 'proposal_program' })),
    ...arr(prop.correctiveWork).map((row) => ({ row, kind: 'proposal_corrective' })),
  ].filter(({ row }) => row && typeof row === 'object');
}

function rawOneTimeRows(data, res) {
  const ot = data.oneTime || {};
  const rot = res.oneTime || {};
  const bundle = (data.pricingBundle && data.pricingBundle.oneTimeBreakdown) || {};
  return [bundle.items, rot.items, ot.items, rot.specItems, ot.specItems, res.specItems, data.specItems].flatMap(arr);
}

function collectActivePricedRows(estData = {}, breakdown = null, extraRows = null, estimate = null) {
  const data = parseDataSafe(estData);
  const res = data.result || data.engineResult || data;
  const rec = Array.isArray(extraRows) ? extraRows : [...arr(res.recurring && res.recurring.services), ...arr(data.recurring && data.recurring.services)];
  const oneTime = Array.isArray(breakdown && breakdown.items) ? breakdown.items : rawOneTimeRows(data, res);
  return [
    ...rec.filter((r) => rowHasPositivePrice(r, 'recurring')),
    ...oneTime.filter((r) => rowHasPositivePrice(r, 'breakdown')),
    ...proposalEntriesOf(data, estimate).filter(({ row, kind }) => rowHasPositivePrice(row, kind)).map(({ row }) => row),
  ];
}

const GENERIC_FALLBACK_RAW_KEYS = new Set(['', 'one_time', 'custom', 'pest', 'commercial', 'other']);

function isWaspExcludingHoneybee(row) {
  const txt = `${row?.service || ''} ${row?.label || ''} ${row?.name || ''} ${row?.description || ''}`;
  return /\bhoney\s*bees?\b|\bbeehive\b/i.test(txt) && !/\bwasps?\b|\bhornets?\b|\byellow\s*jackets?\b/i.test(txt);
}

function specialtyGuideKeyForRow(row) {
  if (!row || typeof row !== 'object') return null;
  const raw = String(row.service || row.serviceKey || '').toLowerCase().trim();
  if (raw && SERVICE_GUIDE_KEY_MAP.has(raw)) {
    const mapped = SERVICE_GUIDE_KEY_MAP.get(raw);
    return mapped === 'wasp' && isWaspExcludingHoneybee(row) ? null : mapped;
  }
  if (!GENERIC_FALLBACK_RAW_KEYS.has(raw)) return null;
  const text = `${row.label || ''} ${row.name || ''} ${row.description || ''}`;
  if (EXCLUDED_SPECIALTY_RE.test(text)) return null;
  if (/\bpre[- ]?slab\b|\bpreslab\b|\bslab\s+pre[- ]?treat\b/i.test(text)) return 'pre_slab_termiticide';
  if (/\btermite\s+trench\w*\b|\btrenching\b/i.test(text)) return 'termite_trenching';
  if (/\bbora[- ]?care\b|\bboracare\b/i.test(text)) return 'bora_care';
  if (/\b(?:termite|drywood)\s+foam\b|\bfoam\s+(?:drill|spot)\b/i.test(text)) return 'termite_foam';
  if (/\brodent\b|\bexclusion\b|\btrap_only\b|\bdead\s+rodent\b|\bdead\s+animal\b/i.test(text)) return 'rodent';
  const k = cleanoutGuideKeyForText(text);
  return k === 'wasp' && isWaspExcludingHoneybee(row) ? null : k;
}

function addGuideKeys(keys, rows, kind = 'breakdown') {
  for (const item of arr(rows)) {
    if (!rowHasPositivePrice(item, kind)) continue;
    const k = specialtyGuideKeyForRow(item);
    if (k) keys.add(k);
  }
}

function specialtyKeysForEstimateData(estData = {}, breakdown = null, extraRows = [], estimate = null) {
  const keys = new Set();
  const pricedProposal = proposalEntriesOf(estData, estimate).filter(({ row, kind }) => rowHasPositivePrice(row, kind));
  if (pricedProposal.length > 0) {
    keys.add('commercial_proposal');
    for (const { row } of pricedProposal) {
      const k = specialtyGuideKeyForRow(row);
      if (k) keys.add(k);
    }
  }
  addGuideKeys(keys, breakdown?.items, 'breakdown');
  addGuideKeys(keys, extraRows, 'recurring');
  return keys;
}

function trappingScopeBullets(rodentRows) {
  const trRows = rodentRows.filter((r) => !/\btrap_only\b|\btrap_only_retainer\b/i.test(`${r.service || ''} ${r.label || ''}`) && /\brodent_trapping\b|\btrapping\b/i.test(`${r.service || ''} ${r.label || ''} ${r.description || ''}`));
  const counts = trRows.map((r) => {
    const raw = r.unlimitedCallbacks === true ? null : (r.includedFollowUps ?? r.includedCallbacks);
    return raw === '' || raw == null || !Number.isInteger(Number(raw)) || Number(raw) < 0 ? null : Number(raw);
  });
  if (counts.some((c) => c == null)) return ['Up to 8 interior attic snap traps placed along active travel routes and mapped in your report', 'Setup visit plus follow-up trap checks until activity stops per your quoted trapping plan'];
  const n = Math.max(...counts);
  return ['Up to 8 interior attic snap traps placed along active travel routes and mapped in your report', n === 0 ? 'Setup visit only — return trap checks when you report a catch, sound, or odor are billed separately' : `Setup visit plus ${n} trap-check visit${n === 1 ? '' : 's'} when you report a catch, sound, or odor (additional checks beyond ${n} billed separately)`];
}

function extractRodentSubScopes(estimate = {}, pricedRows = null) {
  const rowText = (r) => `${r.service || ''} ${r.serviceKey || ''} ${r.label || ''} ${r.name || ''} ${r.description || ''}`.toLowerCase();
  const sourceRows = Array.isArray(pricedRows) ? pricedRows : collectActivePricedRows(parseDataSafe(estimate?.estimate_data), null, null, estimate);
  const rodentRows = sourceRows.filter((r) => specialtyGuideKeyForRow(r) === 'rodent');
  if (!rodentRows.length) return { hasAny: false, retainer: false, trapping: false, exclusion: false, sanitation: false, deadAnimal: false, inspection: false, bait: false, reentryGuarantee: false, trappingBullets: [] };
  const has = (re) => rodentRows.some((r) => re.test(rowText(r)));
  const isCombined = (r) => deadRodentKeyForText(rowText(r)) === 'rodent_dead_animal_sanitation';
  const trapping = rodentRows.some((r) => !/\btrap_only\b|\btrap_only_retainer\b/i.test(rowText(r)) && /\brodent_trapping\b|\btrapping\b/i.test(rowText(r)));
  return {
    hasAny: true, retainer: has(/\btrap_only\b|\btrap_only_retainer\b/), trapping, trappingBullets: trapping ? trappingScopeBullets(rodentRows) : [],
    exclusion: has(/rodent_exclusion|\bexclusion\b|wire_mesh|bird_box|rodent_plugging/), sanitation: rodentRows.some((r) => !isCombined(r) && /rodent_sanitation|\bsanitation\b/.test(rowText(r))),
    lightSanitation: rodentRows.some(isCombined), deadAnimal: has(/rodent_dead_animal_removal|dead_animal|dead\s+rodent/), inspection: has(/rodent_inspection/), bait: has(/rodent_bait/),
    reentryGuarantee: rodentRows.some((r) => hasIncludedReentryGuarantee(r)),
  };
}
const RODENT_SCOPE_SPECS = [
  ['inspection', ['Exterior roofline, soffit, utility, and garage entry-point survey plus interior/attic evidence check'], ['Walk the exterior roofline and inspect attic areas to map active entry openings and travel paths']],
  ['retainer', ['Up to 8 interior attic snap traps placed in active areas and checked and cleared on your quoted schedule (monthly 12-month agreement or prepaid annual plan, as quoted)'], ['Place interior trap lines along active travel routes and service them on your scheduled check visits']],
  ['trapping', null, ['Set and map interior snap traps in active travel zones and confirm follow-up check triggers with you']],
  ['exclusion', ['Entry-point sealing across scoped rooflines, soffits, vents, and utility penetrations using galvanized steel mesh, sheet metal, mortar, or hardware cloth (never spray foam alone)', 'Photo documentation of every sealed opening recorded in your service report'], ['Seal accessible exterior entry points with material matched to each opening and photograph each closure']],
  ['sanitation', ['PPE-protected removal of accessible droppings and nesting debris, followed by EPA-registered antimicrobial surface treatment'], ['Clear accessible nesting debris in scoped areas and apply antimicrobial treatment']],
  ['deadAnimal', ['Targeted search and removal of accessible dead rodents with localized odor treatment at the source (14-day single-return callback if flies or odor pinpoint an unfound carcass)'], ['Search suspected harborages, remove accessible remains, and treat the affected zone for odor']],
  // Sold with the dead rodent removal: light scope, and the job card disinfects without a registered product.
  ['lightSanitation', ['PPE-protected removal of droppings and nesting material, up to 300 square feet, and the cleaned surfaces are disinfected'], ['Clean up the droppings and nesting and disinfect the cleaned surfaces']],
  ['bait', ['Tamper-resistant exterior rodent bait stations placed and serviced on the quoted schedule'], ['Place and anchor exterior bait stations along perimeter travel routes with activity logged at each visit']],
];
function applyRodentDynamicScope(content, estimate, pricedRows = null) {
  const scopes = extractRodentSubScopes(estimate, pricedRows);
  const showProducts = scopes.bait;
  if (!scopes.hasAny) return { ...content, showProducts: false, products: [] };
  const included = [];
  const process = [];
  for (const [key, incLines, procLines] of RODENT_SCOPE_SPECS) {
    if (!scopes[key]) continue;
    included.push(...(key === 'trapping' ? scopes.trappingBullets : incLines));
    if (key === 'exclusion' && scopes.reentryGuarantee) included.push('Includes a 1-year re-entry guarantee covering up to 4 callback visits within 12 months if rodents re-enter through work Waves sealed');
    process.push(...procLines);
  }
  if (!included.length) return { ...content, showProducts, products: showProducts ? content.products : [] };
  const warrantyLine = scopes.reentryGuarantee
    ? 'Your quote includes our 1-year re-entry guarantee on original exclusion points (up to 4 callback visits within 12 months; annual renewal optional where offered).'
    : 'Trapping-only, spot sealing, sanitation, and dead-animal visits carry no 1-year re-entry guarantee unless a separate written whole-home exclusion warranty is explicitly stated on your quote.';
  const sections = (content.sections || []).map((sec) => (sec.heading !== 'Scope, warranty & access limits' ? sec : { ...sec, bullets: [warrantyLine, 'Waves Pest Control does not open finished walls or ceilings without separate written authorization.', 'Provide clear attic-hatch and perimeter access and trim tree limbs touching the roofline before exclusion day where accessible.'] }));
  const ctaMicro = scopes.reentryGuarantee ? 'Whole-home exclusion · Includes 1-year re-entry guarantee · Photo-documented closures' : (scopes.retainer || scopes.bait ? 'Scoped to your quoted work · Schedule & agreement follow your quote · Photo-documented report' : 'Scoped to your quoted items · No ongoing contract · Photo-documented service report');
  return { ...content, included, process, sections, showProducts, products: showProducts ? content.products : [], ctaMicro };
}

const SPECIALTY_DETAILS_COPY = {
  bora_care: {
    title: 'Bora-Care Wood Treatment — Service Details',
    tagline: 'Glycol-borate treatment applied directly to bare, accessible wood framing to protect treated timber against subterranean and drywood termites, wood-boring beetles, carpenter ants, and wood-decay fungi.',
    ctaHeadline: 'Ready to schedule your Bora-Care wood treatment?',
    ctaMicro: 'One-time wood treatment · No ongoing contract · Bare, accessible wood only',
    safetyOverride: NON_RESIDENTIAL_SAFETY,
    included: ['Application of glycol-borate solution to bare, accessible wood surfaces scoped on your estimate (attic framing, rafters, trusses, sill plates, studs, or band joists)', 'Targeted coverage on all accessible exposed wood sides, plus gallery foaming where active drywood conditions warrant', 'Photo and chemical record of treated wood surfaces and moisture conditions in your service report'],
    process: ['Review attic and framing access with you and confirm stored items are clear of work areas', 'Inspect exposed framing for wood moisture, prior coatings, active galleries, or unreachable sealed areas', 'Apply glycol-borate solution to bare, accessible wood framing at label-specified wetness and rates', 'Keep people and pets off treated surfaces until dry — your technician confirms re-entry timing on site', 'Deliver a digital service report documenting treated areas, findings, and exact products applied'],
    sections: [
      { heading: 'Bare wood requirement & scope limits', bullets: ['Glycol-borate must penetrate bare, unsealed wood: painted, stained, laminated, or drywall-enclosed framing cannot absorb borate treatment unless exposed beforehand.', 'This is a one-time wood treatment. It does not include structural wood replacement, damage repair, tent fumigation, or an ongoing retreatment warranty unless stated in a separate written agreement.', 'Waves Pest Control does not perform tent fumigation; if inspection shows widespread activity inside unreachable enclosed wood, we refer you to a licensed fumigation company.'] },
      { heading: 'How to prepare before your visit', bullets: ['Clear stored boxes, seasonal decor, and fragile items from attic hatches and around scoped framing walls.', 'Verify attic lighting, pull-down stairs, or access panels are secure and unobstructed for equipment, and fix active roof leaks or high-moisture sources.'] },
    ],
    faq: [
      { q: 'Does borate wash away or break down inside the wood?', a: 'Once dry inside protected interior/attic wood, borate remains in the wood fiber. Persistent direct water exposure or exterior weathering without sealing can leach unsealed wood over time, so fixing moisture sources protects the investment.' },
      { q: 'Do we need to move out during treatment?', a: 'People and pets must stay away from work areas during application and until treated surfaces are dry — your technician confirms the exact re-entry condition on site.' },
      { q: 'Does Bora-Care include a retreatment warranty or damage repair?', a: 'No. Bora-Care is a one-time treatment and does not cover structural or termite damage repair or retreatment unless covered by a separate signed agreement.' },
    ],
  },
  termite_trenching: {
    title: 'Termite Trenching — Service Details',
    tagline: 'A continuous liquid termiticide soil barrier applied around your foundation perimeter to intercept and control subterranean termites.',
    ctaHref: WAVES_SUPPORT_PHONE_TEL,
    ctaButtonLabel: `Call Waves to confirm — ${WAVES_SUPPORT_PHONE_DISPLAY}`,
    ctaSubtext: 'Our termite specialist confirms perimeter linear footage, concrete drilling access, and scheduling with you by phone.',
    ctaHeadline: 'Confirm your foundation perimeter & schedule by phone',
    ctaMicro: 'Subterranean termite barrier · Phone confirmation required before dispatch · Florida Rule 5E-14',
    safetyOverride: NON_RESIDENTIAL_SAFETY,
    included: ['Excavation of a narrow continuous trench along accessible exterior foundation walls, label-rate termiticide application, and soil backfill', 'Sub-slab soil rodding or injection beneath abutting slabs, expansion joints, and accessible bath-trap or plumbing penetrations where scoped on your estimate', 'Drilling and neat patching/sealing of required exterior concrete flatwork drill points', 'Measured linear footage, treated zones, and applied volume documented in your service report'],
    process: ['Confirm perimeter measurements, utility/irrigation clearances, and slab access with our team by phone before scheduling', 'Clear hoses, potted plants, and stored items back from the foundation perimeter prior to arrival', 'Excavate trench, treat adjacent soil and scoped sub-slab zones at label rate, backfill soil, and seal any drill holes', 'Keep people and pets away from treated soil until completely dry — your technician confirms re-entry on site', 'Call Waves before any future digging, trenching, French-drain work, or soil grading near the foundation'],
    sections: [
      { heading: 'Soil barrier limits, utilities & warranty terms', bullets: ['Retreatment coverage applies ONLY when a separate written termite retreatment bond or warranty is purchased and kept active. When a separate bond applies, coverage is retreatment only — no repair of existing or future termite or structural damage.', 'A one-time trenching treatment without a separate written retreatment agreement carries no ongoing warranty or retreatment promise.', 'Disclose all buried irrigation heads, low-voltage lighting, pool plumbing, fiber drops, and invisible pet fences along the foundation prior to excavation.'] },
      { heading: 'How to prepare your foundation perimeter', bullets: ['Clear perimeter planters, firewood, patio furniture, and coiled hoses back from exterior foundation walls, and keep pets indoors until treated soil is dry.'] },
    ],
    faq: [
      { q: 'Why do I call to confirm instead of picking a slot online?', a: 'Trenching crews bring specialized soil-rodding equipment and confirm exact linear-foot access, utility clearances, and concrete drilling locations with you by phone before locking the job date.' },
      { q: 'Will concrete patios or walkways need drilling?', a: 'Where slabs abut the foundation block continuous exterior soil access, drilling and sub-slab injection (plus neat hole patching) are performed as scoped on your estimate.' },
      { q: 'Can I plant shrubs or mulch right after trenching?', a: 'Avoid disturbing, excavating, or adding heavy fill along the treated perimeter — soil disturbance can break the continuous barrier. Contact Waves before landscaping near the foundation.' },
    ],
  },
  pre_slab_termiticide: {
    title: 'New Construction Pre-Slab Termite Treatment — Service Details',
    tagline: 'Preventive subterranean termite soil pretreatment coordinated with slab pour and final grade in compliance with Florida Rule 5E-14.106.',
    ctaHref: WAVES_SUPPORT_PHONE_TEL,
    ctaButtonLabel: `Call Waves to coordinate pour — ${WAVES_SUPPORT_PHONE_DISPLAY}`,
    ctaSubtext: 'Coordinate pad compaction, plumbing stubs, and final exterior treatment dates with our office before concrete pour.',
    ctaHeadline: 'Coordinate slab pour & final-grade inspection windows',
    ctaMicro: 'Florida Rule 5E-14.106 · Rule 5E-14.105 warranty limits · F.S. 482.226(5) · FDACS-13692',
    safetyOverride: NON_RESIDENTIAL_SAFETY,
    included: ['Measured horizontal soil termiticide application across the compacted building pad prior to vapor barrier and slab placement', 'Vertical footer, stem-wall, monolithic edge, and plumbing/utility penetration treatment per construction stage and label rate', 'Scheduled return visit after final grading and before building occupancy to establish the final exterior perimeter barrier', 'On-site statutory treatment notice posted under F.S. 482.226(5), plus Florida pre-construction treatment record and FDACS-13692 Consumer Notice'],
    process: ['Superintendent confirms compacted, graded, dry pad and plumbing/electrical stub readiness ahead of vapor barrier installation', 'Apply horizontal soil termiticide evenly across treated pad areas before vapor barrier goes down (never after vapor barrier covers soil)', 'Treat vertical critical areas/penetrations and post statutory F.S. 482.226(5) on-site notice with applied volume/date records', 'Return after final grade — and before occupancy — to complete final exterior perimeter soil treatment and deliver compliance records'],
    sections: [
      { heading: 'Florida regulatory compliance & warranty terms (5E-14.105 / 5E-14.106)', bullets: ['Soil pretreatments follow Florida Rule 5E-14.106 and product label specifications for concentration and volume per square/linear foot.', 'New-construction warranty coverage under Florida Rule 5E-14.105 covers retreatment only — with no repair of termite or structural damage — for subterranean termites (including Formosan and Asian subterranean termites) and excludes drywood termites.', 'Warranty terms are governed solely by the signed New Construction Termite Warranty and FDACS-13692 Consumer Notice.'] },
      { heading: 'Site readiness, weather & re-treatment rules', bullets: ['The building pad must be compacted, leveled, and dry without standing water or saturated mud, with form boards and rough plumbing/conduit penetrations complete.', 'Heavy rain washout, pad re-grading, or trenching across treated soil before slab placement breaks continuity and requires re-evaluation or re-treatment before pour.', 'Maintain unobstructed hose/truck staging access within reach of the pad and schedule the final exterior stage once final grade is complete.'] },
    ],
    faq: [
      { q: 'Can treatment happen after the vapor barrier is laid?', a: 'No. Under Florida Rule 5E-14.106 and product labels, the horizontal soil application must contact the compacted fill directly before the vapor barrier covers the pad.' },
      { q: 'What happens if rain washes out the pad or trenches are dug before pour?', a: 'Any soil disturbance or heavy washout prior to slab placement compromises the barrier and must be reported for supplemental spot or full re-treatment before pouring concrete.' },
      { q: 'Which consumer notice applies to pre-slab construction warranties?', a: 'New construction subterranean termite warranties use FDACS-13692 Consumer Notice (paired with the F.S. 482.226(5) jobsite posting and signed New Construction Termite Warranty).' },
    ],
  },
  commercial_proposal: {
    title: 'Commercial Pest Management — Service Details',
    tagline: 'Structured Integrated Pest Management (IPM), compliance logbooks, and discreet commercial service coordinated around your operating hours.',
    ctaHeadline: 'Ready to approve your commercial proposal?',
    ctaButtonLabel: 'Review & approve your commercial proposal',
    ctaSubtext: 'Once approved online, our commercial team coordinates scheduling directly with your facility contact.',
    ctaMicro: 'Custom commercial scope · Audit-ready service reports · Governed by your signed commercial agreement',
    safetyOverride: NON_RESIDENTIAL_SAFETY,
    included: ['Exterior perimeter barrier, structural exclusion monitoring, and targeted interior treatment in sensitive or active zones scoped in your proposal', 'Digital service logs recording inspected zones, trap/monitor counts, sanitation or structural recommendations, and exact EPA-registered products used', 'Flexible service scheduling coordinated around staff, customer, or production hours with documented check-in/check-out', 'Safety Data Sheets (SDS), EPA label access, and Certificates of Insurance (COI) available on request for compliance binders'],
    process: ['Initial walk-through with your site manager to review sensitive areas, food-handling zones, access hours, and regulatory requirements', 'Baseline perimeter treatment and strategic placement of discreet interior/exterior monitors or traps as scoped', 'Ongoing scheduled IPM inspections adjusting monitoring and targeted treatment to seasonal pest pressure', 'Instant digital inspection report and corrective-action notes delivered to facility contacts after every completed visit'],
    sections: [{ heading: 'Commercial billing, terms & documentation', bullets: ['Program cadence, covered pests, guarantee/callback scope, billing terms, and cancellation notice are governed by your signed Commercial Service Agreement.', 'Every service report timestamps technician arrival, areas inspected, findings, corrective sanitation/exclusion notes, and products applied for internal QA or health/regulatory audits.', 'Tell us before the first visit about cleanrooms, food-prep surfaces, sensitive electronics, server rooms, or personnel accommodations.'] }],
    faq: [
      { q: 'Can you provide a Certificate of Insurance (COI) naming our business?', a: 'Yes — contact our office once approved and we can issue a COI and additional-insured endorsement as required by your facility.' },
      { q: 'Are product labels and SDS sheets available for our OSHA / health binder?', a: 'Yes — exact EPA registration numbers, active ingredients, labels, and SDS links are available on request and listed below when matched to your program.' },
      { q: 'Do we need someone present to grant access?', a: 'For exterior-only commercial visits, no escort is needed once perimeter access is open. For interior, kitchen, mechanical, or keyed areas, arrange staff access or lockbox instructions ahead of arrival.' },
    ],
  },
  termite_foam: {
    title: 'Termite Foam Treatment — Service Details',
    tagline: 'Precision expanding termiticide foam injected into accessible drywood termite galleries and wall voids without tenting.',
    ctaHeadline: 'Ready to schedule your localized termite foam treatment?',
    ctaMicro: 'Localized gallery injection · No ongoing contract · Waves does not perform tent fumigation',
    safetyOverride: NON_RESIDENTIAL_SAFETY,
    included: ['Inspection of the target area on your estimate for live drywood termite activity, kick-out holes, pellets, and accessible wood members', 'Micro-drilling only where access requires it and injection of expanding termiticide foam into accessible galleries and framing voids', 'Localized treatment of adjacent bare framing and photos/product records in your digital service report'],
    process: ['Verify access to the scoped room, wall, attic beam, trim, or window framing listed on your estimate', 'Inspect kick-out holes and visible wood members to map accessible gallery paths', 'Inject expanding termiticide foam into reachable galleries, seal clean access holes neatly, and document findings in your report'],
    sections: [
      { heading: 'Localized treatment limits & tent referral policy', bullets: ['Expanding foam reaches only the accessible galleries and wood voids treated during your visit. Concealed drywood colonies inside closed walls or unreachable framing cannot be treated without opening framing or structural fumigation.', 'Waves Pest Control does not perform tent fumigation. If inspection reveals multi-area or inaccessible drywood infestation, we refer you to a licensed fumigation company.', 'This one-time spot/foam treatment carries no warranty, retreatment promise, or structural damage repair unless a separate written agreement expressly states otherwise.'] },
      { heading: 'Before arrival & re-entry', bullets: ['Move furniture, storage boxes, or wall items away from scoped framing or walls before arrival, and keep people and pets clear until treated surfaces dry.'] },
    ],
    faq: [
      { q: 'How is foam different from Bora-Care or trenching?', a: 'Foam targets localized drywood termite galleries inside specific framing or voids; Bora-Care treats broad areas of bare attic/structural wood, and trenching creates a liquid soil barrier around your foundation for subterranean termites.' },
      { q: 'Does spot foam treatment eliminate termites elsewhere in the house?', a: 'Spot foam treats only the galleries injected at that location. Whole-structure elimination of concealed drywood termites requires structural fumigation through a tenting provider.' },
      { q: 'Does this carry a termite warranty?', a: 'No — a localized one-time foam treatment carries no warranty or damage repair coverage.' },
    ],
  },
  rodent: {
    title: 'Rodent Remediation — Service Details',
    tagline: 'Targeted interior trapping, structural sealing, attic cleanup, or odor removal tailored to the items on your quote.',
    ctaHeadline: 'Ready to get rid of rodents and seal your home?',
    ctaMicro: 'Scoped to your quoted work · Photo-documented service report · No unrequested upsells',
    safetyOverride: NON_RESIDENTIAL_SAFETY,
    included: ['Rodent remediation scoped strictly to the services listed on your approved estimate', 'Digital service report with inspection findings, trap locations or sealed entry photos, and recommendations'],
    process: ['Inspect accessible rooflines, vents, utility chases, and attic activity paths before starting scoped work', 'Perform the exact trapping, exclusion sealing, sanitation, or removal steps quoted on your estimate', 'Document placements, sealed openings, and follow-up instructions in your digital service report'],
    sections: [{ heading: 'Scope, warranty & access limits', bullets: ['Coverage and callbacks match only what is listed on your quote — trapping-only and spot repairs carry no 1-year re-entry guarantee.', 'Waves Pest Control does not open finished walls or ceilings without separate written authorization.', 'Provide clear access to the attic hatch and exterior perimeter before arrival, and keep pets clear of work zones and traps.'] }],
    faq: [
      { q: 'How do attic snap-trap checks work after setup?', a: 'For Waves trapping plans, up to 8 interior attic snap traps are placed along active travel routes. Notify us whenever you hear activity, notice an odor, or want a check — follow-up check rules follow the visits included on your quote.' },
      { q: 'What materials do you use to seal entry holes?', a: 'We match durable structural materials to each gap — galvanized steel mesh, sheet metal, mortar, or hardware cloth — never expanding spray foam alone that rodents chew back through.' },
      { q: 'Do I automatically get a 1-year re-entry guarantee?', a: 'Only when your estimate explicitly includes a qualifying whole-home rodent exclusion 1-year re-entry guarantee (up to 4 callback visits within 12 months on sealed points). Standalone trapping, spot sealing, or cleanup alone does not carry a re-entry warranty.' },
    ],
  },
};

function applyTrenchingDynamicScope(content, estimate, pricedRows = null) {
  const rows = Array.isArray(pricedRows) ? pricedRows : collectActivePricedRows(parseDataSafe(estimate?.estimate_data));
  if (!rows.some((r) => hasPurchasedTrenchingWarranty(r))) return content;
  const warrantyLine = 'Your quote includes a purchased termite retreatment warranty tier (retreatment only — no repair of existing or future termite or structural damage; keep active per warranty terms).';
  const sections = (content.sections || []).map((sec) => (sec.heading !== 'Soil barrier limits, utilities & warranty terms' ? sec : { ...sec, bullets: [warrantyLine, 'Disclose all buried irrigation heads, low-voltage lighting, pool plumbing, fiber drops, and invisible pet fences along the foundation prior to excavation.'] }));
  return { ...content, included: [...(content.included || []), 'Includes the termite retreatment warranty tier shown on your quote (retreatment only; no structural damage repair)'], sections };
}

function applyCommercialDynamicScope(content, estimate, options = {}) {
  const prop = normalizedProposalOf(parseDataSafe(estimate?.estimate_data), estimate);
  if (!prop || options.pestRecurringOnly === true) return content;
  const hasRecurringPest = arr(prop.programs).some((p) => p.service === 'pest' && rowHasPositivePrice(p, 'proposal_program'))
    || arr(prop.buildings).flatMap((b) => arr(b.lineItems)).some((l) => l.frequency !== 'one_time' && /\bpest\b/i.test(String(l.description || '')));
  if (options.pestRecurringOnly === undefined && hasRecurringPest) return content;
  return {
    ...content,
    showProducts: false,
    products: [],
    tagline: 'Structured commercial service, digital compliance documentation, and coordination around your facility schedule.',
    included: ['Work performed strictly to the scoped commercial items and corrective work listed on your proposal', 'Digital service logs recording inspected areas, treatments applied, findings, and exact EPA-registered products used', 'Flexible scheduling coordinated around facility staff, customers, and site access instructions', 'Safety Data Sheets (SDS), EPA label access, and Certificates of Insurance (COI) available on request'],
    process: ['Confirm scoped facility areas, site contacts, and safety or compliance rules ahead of arrival', 'Perform the scoped commercial treatment or corrective work outlined in your approved proposal', 'Deliver a digital service report with treatment records and findings for compliance files'],
  };
}

function serviceDetailsBuildOpts(serviceKey, detailsScope = {}) {
  const opts = { lawnScope: detailsScope.lawnScope, mechanicalOnly: detailsScope.mechanicalOnly };
  if (DYNAMIC_SPECIALTY_KEYS.has(serviceKey) && Array.isArray(detailsScope.pricedRows)) opts.pricedRows = detailsScope.pricedRows;
  if (serviceKey === 'commercial_proposal' && detailsScope.pestRecurringOnly !== undefined) opts.pestRecurringOnly = detailsScope.pestRecurringOnly;
  return opts;
}

function customizeSpecialtyContent(serviceKey, content, estimate, options = {}) {
  if (serviceKey === 'rodent') return applyRodentDynamicScope(content, estimate, options.pricedRows);
  if (serviceKey === 'termite_trenching') return applyTrenchingDynamicScope(content, estimate, options.pricedRows);
  if (serviceKey === 'commercial_proposal') return applyCommercialDynamicScope(content, estimate, options);
  const resolvedRows = Array.isArray(options.pricedRows) ? options.pricedRows : collectActivePricedRows(parseDataSafe(estimate?.estimate_data), null, null, estimate);
  return customizeCleanoutContent(serviceKey, content, estimate, { ...options, pricedRows: resolvedRows }, specialtyGuideKeyForRow);
}

const ALL_SPECIALTY_DETAILS_COPY = { ...SPECIALTY_DETAILS_COPY, ...CLEANOUT_DETAILS_COPY };

module.exports = { DYNAMIC_SPECIALTY_KEYS, SPECIALTY_GUIDE_KEYS, SPECIALTY_DETAILS_COPY: ALL_SPECIALTY_DETAILS_COPY, SPECIALTY_CATALOG_PATTERNS, collectActivePricedRows, customizeSpecialtyContent, extractRodentSubScopes, rowHasPositivePrice, serviceDetailsBuildOpts, specialtyGuideKeyForRow, specialtyKeysForEstimateData };
