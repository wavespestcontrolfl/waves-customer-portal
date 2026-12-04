'use strict';

const CLEANOUT_KEYS = ['german_roach', 'bed_bug', 'flea', 'wasp', 'mosquito_misting'];

const CLEANOUT_CATALOG_PATTERNS = {
  german_roach: /advion\s*(?:evolution|cockroach)|vendetta|gentrol|alpine\s*wsg|100-1484|89459-119|499-561/i,
  bed_bug: /crossfire|temprid|alpine\s*wsg|cimexa|1021-2776|432-1544|499-561/i,
  flea: /alpine\s*flea|precor|nyguard|pt\s*alpine|499-540|2724-454|1021-1603/i,
  wasp: /wasp[- ]?freeze|alpine\s*wsg|tempo\s*dust|delta\s*dust|499-550|432-772|499-561/i,
  mosquito_misting: /sector|riposte|pyrethrin|botanical|1021-2562|1021-1871/i,
};

const CLEANOUT_SERVICE_KEY_MAP = new Map([
  ['german_roach', 'german_roach'], ['roach_cleanout', 'german_roach'], ['german_cockroach', 'german_roach'],
  ['roach_2_visit', 'german_roach'], ['roach_4_visit', 'german_roach'], ['commercial_roach', 'german_roach'],
  ['bed_bug', 'bed_bug'], ['bedbug', 'bed_bug'], ['bed_bug_heat', 'bed_bug'], ['bed_bug_chemical', 'bed_bug'],
  ['bed_bug_hybrid', 'bed_bug'], ['bed_bugs', 'bed_bug'],
  ['flea', 'flea'], ['flea_treatment', 'flea'], ['flea_cleanout', 'flea'], ['flea_interior', 'flea'], ['flea_yard', 'flea'], ['flea_tick', 'flea'], ['flea_package', 'flea'],
  ['wasp', 'wasp'], ['wasp_nest', 'wasp'], ['wasp_hornet', 'wasp'], ['hornet', 'wasp'], ['yellow_jacket', 'wasp'], ['yellowjacket', 'wasp'], ['stinging_insect', 'wasp'], ['stinging_insect_v2', 'wasp'],
  ['mosquito_misting', 'mosquito_misting'], ['mosquito_misting_install', 'mosquito_misting'], ['mosquito_misting_installation', 'mosquito_misting'], ['mosquito_misting_service', 'mosquito_misting'],
  ['mosquito_misting_refill', 'mosquito_misting'], ['mosquito_misting_system', 'mosquito_misting'], ['misting_system', 'mosquito_misting'],
  ['misting_install', 'mosquito_misting'], ['misting_service', 'mosquito_misting'],
]);

function cleanoutGuideKeyForText(text = '') {
  if (/\bgerman\s+(?:roach|cockroach)\b|\broach\s+cleanout\b|\broach\s+(?:2|4)[-\s]?visit\b|\bcommercial\s+roach\b/i.test(text)) return 'german_roach';
  if (/\bbed\s*bugs?\b|\bgreentech\s*epro\b/i.test(text)) return 'bed_bug';
  if (/\bfleas?\b/i.test(text)) return 'flea';
  if (/\b(?:mosquito\s+misting|misting\s+(?:system|install|service|refill))\b/i.test(text)) return 'mosquito_misting';
  if (/\bwasps?\b|\bhornets?\b|\byellow\s*jackets?\b|\bstinging\s+insect/i.test(text)) return 'wasp';
  return null;
}

const CLEANOUT_DETAILS_COPY = {
  german_roach: {
    title: 'German Roach Cleanout — Service Details',
    tagline: 'Targeted gel bait, insect growth regulator (IGR), and non-repellent crack-and-crevice cleanout sized to break the German cockroach breeding cycle.',
    ctaHeadline: 'Ready to schedule your German roach cleanout?',
    ctaMicro: '2-visit cleanout (~14 days apart) · Bait + IGR + crack-and-crevice · No recurring contract',
    included: [
      'Targeted gel bait placed in kitchens, baths, cabinet hinges, appliance voids, plumbing chases, and harborages',
      'Non-repellent crack-and-crevice spray paired with an insect growth regulator (IGR) to halt nymph development',
      'Glue monitor placement to track activity drop and guide Visit 2 bait refresh ~14 days later',
      'Digital service report recording inspected zones, monitors, and exact EPA-registered products applied',
    ],
    process: [
      'Empty lower/upper cabinets around sink bases and pull light appliances away from walls before Visit 1 where accessible',
      'Place targeted gel bait, apply non-repellent crack-and-crevice treatment plus IGR, and set diagnostic monitors',
      'Keep people and pets clear of treated surfaces until dry — your technician confirms re-entry timing on site',
      'Return on Visit 2 (~14 days later) to inspect monitors, refresh consumed bait, and spot-treat surviving harborages',
    ],
    sections: [
      { heading: 'Prep, multi-visit timing & expectations', bullets: ['German roach eggs develop inside protected cases before hatching — Visit 2 (~14 days later) targets newly hatched nymphs and refreshes bait.', 'Do NOT apply household sprays or foggers over Waves baits — repellent OTC aerosols drive roaches deeper into walls and contaminate bait.', 'Keep sink counters dry at night, store pet food sealed, and complete cabinet prep before arrival.'] },
    ],
    faq: [
      { q: 'Why do I need two visits ~14 days apart?', a: 'Egg capsules shield developing roaches until hatch. Visit 1 clears active adults and places IGR/bait; Visit 2 removes newly emerged nymphs and refreshes consumed gel.' },
      { q: 'Can I spray store-bought bug spray between visits?', a: 'No — household pyrethroids contaminate our slow-acting gel bait so roaches avoid feeding and scatter into new rooms.' },
      { q: 'Is the 2-visit cleanout a recurring contract?', a: 'For standard residential cleanouts, no — you pay per the quoted cleanout program with no ongoing recurring schedule.' },
    ],
  },

  bed_bug: {
    title: 'Bed Bug Treatment — Service Details',
    tagline: 'Precision thermal and/or residual bed bug treatment scoped to affected rooms with a built-in egg-hatch inspection window.',
    ctaHeadline: 'Ready to schedule your bed bug treatment?',
    ctaMicro: 'Heat up to 600 sq ft/zone or chemical/hybrid · Prep checklist required · Follow-up check at egg-hatch window',
    included: [
      'Room-by-room harborage inspection covering mattress seams, box springs, bed frames, baseboards, and upholstered seating',
      'GreenTech ePro 600 commercial electric thermal convection equipment (sized up to 600 sq ft per heat zone) and/or label-rate residual dust & liquid treatment per your quote',
      'Follow-up inspection at the 10–14 day egg-hatch window plus interceptor monitor placement under bed legs where scoped',
    ],
    process: [
      'Complete bagging, hot-water laundering, and heat/chemical room clearance per your prep checklist before arrival',
      'Vacate all people and pets during treatment and perform thermal and/or chemical harborage applications across scoped zones',
      'Re-enter only after ambient heat cools and liquids dry — your technician confirms site clearance',
      'Return at the 10–14 day egg-hatch check to verify monitors and spot-treat any newly emerged nymphs',
    ],
    sections: [
      { heading: 'Thermal limits, chemical prep & callback rules', bullets: ['GreenTech ePro 600 heat treats up to 600 sq ft per zone; remove aerosols, pressurized cans, wax candles, oil paintings, medications, indoor plants, and pets beforehand.', 'Written 30-day treated-area callback applies ONLY when explicitly included on your quote and every prep checklist laundering, bagging, and clearance item is completed beforehand.', 'Mattress and box-spring encasements are fitted when included on your estimate; leave installed encasements zipped closed.'] },
    ],
    faq: [
      { q: 'Do I have to throw away my mattress or furniture?', a: 'Usually no — most mattresses, box springs, and frames can be treated and sealed in bite-proof encasements unless structurally damaged.' },
      { q: 'Why does heat specify 600 sq ft zones?', a: 'Our GreenTech ePro 600 convective heaters reach lethal core temperatures reliably up to 600 sq ft per zone; larger spaces run sequentially or combine with hybrid residuals.' },
      { q: 'Does every bed bug quote include a 30-day callback?', a: 'Callback coverage applies ONLY when stated on your quote and only after completing every required prep checklist step beforehand.' },
    ],
  },

  flea: {
    title: 'Flea Treatment — Service Details',
    tagline: 'Coordinated interior IGR/adulticide and shaded yard harborage treatment timed to break the flea egg and pupal life cycle.',
    ctaHeadline: 'Ready to schedule your flea treatment?',
    ctaMicro: 'IGR life-cycle control · Pet vet coordination required · Daily vacuuming through 10–14 day hatch',
    included: [
      'Indoor broadcast and crack-and-crevice IGR + adulticide application targeting carpets, rugs, pet resting spots, and baseboards',
      'Exterior treatment across shaded lawn margins, crawl edges, decks, and pet harborages when yard scope is quoted',
      '14-day egg-hatch check visit to inspect and spot-treat any newly emerged fleas where included on your quote',
    ],
    process: [
      'Treat pets with vet-approved flea control on or before service day and hot-wash all pet bedding',
      'Clear floors, mow exterior turf (if yard is included), clear pet waste, and vacuum rugs right before arrival',
      'Keep people and pets away from treated indoor floors and yard turf until completely dry',
      'Vacuum daily for 10–14 days after service to vibrate dormant cocoons open into the treated surface residual',
    ],
    sections: [
      { heading: 'Why pet care & daily vacuuming decide success', bullets: ['Vet-approved flea treatment for every household dog/cat on or before visit day is mandatory — untreated pets continuously drop fresh eggs.', 'Flea pupae inside cocoons resist insecticides until vibration and warmth trigger emergence; daily vacuuming over 10–14 days draws them into the residual barrier.', 'Any follow-up retreatment coverage applies ONLY when explicitly included on your quote and requires both the full prep checklist and vet-approved pet treatment.'] },
    ],
    faq: [
      { q: 'Why did I see fleas a few days after treatment?', a: 'Dormant pupae inside silk cocoons cannot absorb sprays until they emerge; vacuuming vibrations trigger hatch into the pre-applied IGR/adulticide.' },
      { q: 'Can my pets stay inside during spraying?', a: 'No — people and pets must wait off treated indoor floors and outdoor grass until completely dry per your technician’s on-site confirmation.' },
      { q: 'Do I need to mow the lawn before a yard flea service?', a: 'Yes — cut grass short and clear toys/pet waste before arrival so shaded harborage treatments reach soil level.' },
    ],
  },

  wasp: {
    title: 'Wasp & Hornet Service — Service Details',
    tagline: 'Targeted nest knockdown and physical nest removal (when included and reachable) so stings stay off your patio and rooflines.',
    ctaHeadline: 'Ready to clear wasps and hornets from your property?',
    ctaMicro: 'Reachable nest treatment · 30-day callback on treated nests · Keep people & pets indoors during service',
    included: [
      'Knockdown treatment of scoped eaves, soffits, shrubs, or ground yellowjacket nests listed on your estimate',
      'Physical removal and disposal of treated nests when scoped on your estimate and reachable without structural disassembly',
      'Inspection of adjacent roofline/eave overhangs for secondary starter nests and digital report documentation',
    ],
    process: [
      'Keep family members, children, and pets indoors with windows closed during nest knockdown',
      'Treat active scoped nests at the entry opening and carefully remove reachable spent comb when removal is quoted',
      'Leave treated ground/eave areas clear until dry — watch for straggler workers returning to the former site briefly after knockdown',
    ],
    sections: [
      { heading: 'Reach, structural limits & honeybee policy', bullets: ['Nest removal covers nests reachable with standard extension equipment only; Waves Pest Control does not open exterior stucco, siding, stone walls, or soffit framing.', 'Waves Pest Control does not exterminate protected honeybee colonies — suspected honeybee hives are referred to a licensed local beekeeper for live relocation.', 'Never plug a masonry or siding wall void while wasps remain active inside — trapping them indoors pushes workers through interior fixtures.'] },
    ],
    faq: [
      { q: 'Why are a few wasps still hovering after the nest is gone?', a: 'Returning foragers that were away from the colony fly back to the former site for a day or two before dispersing or contacting remaining residual.' },
      { q: 'Will you tear open brick or soffit voids to pull a hidden nest?', a: 'No — we treat accessible void entrances via dust/aerosol label directions and do not perform structural demolition or siding removal.' },
      { q: 'What if the nest turns out to be honeybees?', a: 'We pause treatment and connect you with a licensed Florida beekeeper who handles live hive removal cleanly.' },
    ],
  },

  mosquito_misting: {
    title: 'Automated Mosquito Misting System — Service Details',
    tagline: 'Custom perimeter nozzle misting installation or scheduled concentrate refill and hardware tune-ups calibrated for dawn/dusk backyard protection.',
    ctaHeadline: 'Ready to install or maintain your mosquito misting system?',
    ctaMicro: 'Dawn/dusk programmable zones · Service cadence follows your quoted plan · Keep mist clear of water & food',
    included: [
      'Custom tank/reservoir setup near GFCI power and water supply, perimeter tubing, and nozzle placement (on system installs)',
      'Scheduled concentrate refill, nozzle cleaning, line pressure/filter inspection, and controller calibration (on maintenance/refill plans)',
      'Digital visit report logging tank levels, spray zone timing, and product registration details',
    ],
    process: [
      'Verify accessible outdoor water hose bib, dedicated GFCI electrical outlet, and perimeter fence/foliage access',
      'Install reservoir and perimeter nozzles OR service lines, clean filters/tips, and recharge concentrate to quoted spec',
      'Program dawn/dusk timer cycles with wind/pollinator sensitivity and confirm clearance around pools, koi ponds, and dining patios',
    ],
    sections: [
      { heading: 'Water/power needs, pollinator timing & service terms', bullets: ['New installations require a functional outdoor water spigot and protected GFCI outlet within reach of the mounting location.', 'Cycles schedule primarily around dawn and dusk when target mosquitoes are active and foraging honeybees/pollinators are inactive.', 'Keep spray nozzles directed away from swimming pools, fish/koi ponds, bird baths, herb gardens, and outdoor grills or dining tables.', 'Installation, seasonal winterization/activation, and monthly refill cadence follow the quoted terms on your estimate/proposal.'] },
    ],
    faq: [
      { q: 'What do I need to provide before a misting system installation?', a: 'You need a working exterior hose spigot, an exterior GFCI outlet near the reservoir pad, and trimmed perimeter foliage along nozzle lines.' },
      { q: 'Why do nozzles run at dawn and dusk instead of midday?', a: 'Targeted mosquitoes peak at dusk and dawn while wind drift and daytime pollinator foraging are at their lowest.' },
      { q: 'Are ongoing tank refills automatic or separate?', a: 'Ongoing concentrate refills and nozzle/line service are billed per the maintenance schedule on your quoted plan.' },
    ],
  },
};

function filterScopeRows(serviceKey, pricedRows, keyFn) {
  return (Array.isArray(pricedRows) ? pricedRows : []).filter((r) => keyFn(r) === serviceKey);
}

const rowText = (r) => `${r.service || ''} ${r.serviceKey || ''} ${r.label || ''} ${r.name || ''} ${r.description || ''}`.toLowerCase();

function applyGermanRoach(content, rows) {
  const isCommercial = rows.some((r) => /\b(commercial_roach|commercial)\b/i.test(rowText(r)));
  const visitCounts = rows.map((r) => Number(r.visits)).filter((n) => Number.isInteger(n) && n >= 2 && n <= 12);
  const visits = visitCounts.length ? Math.max(...visitCounts) : (rows.some((r) => /\broach_4_visit\b/i.test(rowText(r))) ? 4 : 2);
  if (isCommercial) {
    return {
      ...content,
      ctaHeadline: 'Questions about your commercial roach cleanout?',
      ctaMicro: `${visits}-visit commercial cleanout protocol · Bait + IGR + logs · Terms per signed commercial agreement`,
      included: [`Commercial ${visits}-visit cleanout using gel baits, insect growth regulators (IGR), and non-repellent crack-and-crevice treatments`, 'Diagnostic glue-board monitoring mapped across kitchens, dish pits, floor drains, and equipment voids', 'Digital compliance service logs documenting findings, sanitation notes, and exact EPA-registered products used'],
      process: ['Coordinate staff clearance around food-prep tables, dish areas, and equipment panels prior to service hours', 'Execute baseline bait, IGR, and crack-and-crevice placements plus monitor mapping', 'Complete scheduled follow-up cleanout checks and deliver audit logs after each completed visit'],
      sections: [{ heading: 'Commercial food-prep & agreement rules', bullets: ['Follow all posted food-contact surface clearance rules and avoid mopping over treated baseboards right after service.', 'Guarantee, visit cadence, and billing rules follow your signed Commercial Service Agreement.'] }],
      faq: [
        { q: 'How are commercial cleanout follow-ups scheduled?', a: `Follow-up visits (${visits} scheduled visits across the program) are spaced ~10–14 days apart around facility hours.` },
        { q: 'Can kitchen staff wipe or mop over baseboards after treatment?', a: 'Avoid mopping or spraying degreasers over treated cracks and bait points between visits.' },
        { q: 'Where are commercial agreement and guarantee terms defined?', a: 'Visit cadence, invoicing, and service guarantee terms follow your signed Commercial Service Agreement.' },
      ],
    };
  }
  if (visits === 2) return content;
  return {
    ...content,
    ctaMicro: `${visits}-visit cleanout (~10–14 days between visits) · Bait + IGR + crack-and-crevice · No recurring contract`,
    included: [content.included[0], content.included[1], `Glue monitor placement plus ${visits} total scheduled visits spaced ~10–14 days apart until activity clears`, content.included[3]],
    faq: [{ q: `Why do I need ${visits} visits ~10–14 days apart?`, a: `Heavy activity spans overlapping egg-capsule cycles — ${visits} spaced visits let IGR and fresh gel eliminate hatching nymphs cleanly.` }, ...content.faq.slice(1)],
  };
}

function parseEstSafe(raw) {
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw) || {}; } catch { return {}; }
}

function applyBedBug(content, rows, estimate) {
  const estData = parseEstSafe(estimate && estimate.estimate_data);
  const text = rows.map((r) => `${rowText(r)} ${r.detail || ''} ${r.equipment || ''}`).join(' ').toLowerCase();
  const rawEq = rows.map((r) => r.equipment).find(Boolean) || (estData.bedBug && estData.bedBug.equipment) || '';
  const isSubcontract = /\bsubcontract\b/i.test(`${text} ${rawEq}`);
  const hasHeat = /\b(bed_bug_heat|hybrid|heat|thermal|greentech)\b/i.test(text);
  const hasChem = /\b(bed_bug_chemical|chemical|hybrid)\b/i.test(text);
  const warrantyOk = rows.some((r) => r.warrantyEligible === true);
  let next = content;
  if (hasHeat && isSubcontract) {
    next = {
      ...next,
      ctaMicro: 'Subcontracted thermal treatment · Licensed partner scheduling · Prep checklist required',
      ...(!hasChem ? { showProducts: false, products: [] } : {}),
      included: next.included.map((l) => (l.includes('GreenTech') ? 'Controlled thermal bed bug treatment performed by our licensed thermal partner across scoped areas' : l)),
      sections: next.sections.map((s) => ({ ...s, bullets: s.bullets.map((b) => (b.includes('GreenTech') ? 'Remove aerosols, pressurized cans, wax candles, oil paintings, medications, indoor plants, and pets before thermal service.' : b)) })),
      faq: [next.faq[0], { q: 'How is subcontracted heat scheduled?', a: 'Our thermal partner coordinates pre-service preparation and exact treatment zone planning ahead of arrival.' }, next.faq[2]],
    };
  } else if (hasHeat && !hasChem) {
    next = { ...next, ctaMicro: 'GreenTech ePro 600 thermal zones (up to 600 sq ft/zone) · 10–14 day verification · Prep checklist required', showProducts: false, products: [] };
  } else if (!hasHeat && hasChem) {
    next = {
      ...next,
      ctaMicro: 'Residual chemical cycle · 10–14 day egg-hatch follow-up · Prep checklist required',
      included: next.included.map((l) => (l.includes('GreenTech') ? 'Residual liquid and dust treatments targeted across bedroom seams, box springs, baseboards, and harborage voids' : l)),
      sections: next.sections.map((s) => ({ ...s, bullets: s.bullets.map((b) => (b.includes('GreenTech') ? 'Vacuum, bag and hot-wash linens, and clear mattresses/baseboards before arrival so liquid and dust applications reach every seam.' : b)) })),
      faq: [next.faq[0], { q: 'Why does chemical treatment include a 10–14 day follow-up?', a: 'Insect eggs are shielded until hatch; the 10–14 day visit inspects monitors and targets newly emerged nymphs cleanly.' }, next.faq[2]],
    };
  }
  if (warrantyOk) next = { ...next, ctaMicro: `${next.ctaMicro} · Written 30-day callback when prep is complete`, included: [...next.included, 'Written 30-day treated-area callback coverage when the full pre-service prep checklist is completed before arrival'] };
  return next;
}

function applyFlea(content, rows) {
  const text = rows.map((r) => `${rowText(r)} ${r.exteriorStatus || ''}`).join(' ').toLowerCase();
  const interiorOnly = /\bnot_included\b|\bflea_interior\b/i.test(text) || (/\binterior\b/i.test(text) && !/\bflea_yard|\byard\b|\bexterior\b/i.test(text));
  const yardOnly = /\bflea_yard\b/i.test(text) && !/\binterior\b|\bflea_interior\b|\bboth\b/i.test(text) && !/\bnot_included\b/i.test(text);
  const warrantyOk = rows.some((r) => r.warrantyEligible === true || r.warrantyType === 'conditional_retreat');
  let next = content;
  if (yardOnly) {
    next = {
      ...content,
      tagline: 'Targeted outdoor IGR and shaded yard harborage treatment to interrupt exterior flea development.',
      ctaMicro: 'Exterior shaded yard flea treatment · Mow & clear toys/pet waste before arrival · Keep pets off until dry',
      included: ['Exterior application across shaded lawn margins, crawl edges, decks, and pet harborages quoted on your estimate', '14-day follow-up yard check when included on your quote'],
      process: ['Treat pets with vet-approved flea control on or before visit day', 'Mow turf, clear toys and pet waste before arrival so spray reaches shaded soil level', 'Keep people and pets off treated lawn until completely dry — your technician confirms re-entry'],
    };
  } else if (interiorOnly) {
    next = {
      ...content,
      ctaMicro: 'Interior IGR life-cycle treatment · Pet vet coordination required · Daily vacuuming 10–14 days',
      included: content.included.filter((line) => !/Exterior treatment/i.test(line)),
      process: content.process.map((s) => s.replace(', mow exterior turf (if yard is included), clear pet waste,', '')).map((s) => s.replace(' and outdoor grass', '')),
    };
  }
  if (warrantyOk) {
    next = { ...next, sections: (next.sections || []).map((sec) => ({ ...sec, bullets: sec.bullets.map((b) => (/Retreatment coverage applies ONLY/i.test(b) ? 'Includes quoted follow-up retreatment coverage once both the prep checklist and vet-approved pet treatment are completed.' : b)) })) };
  }
  return next;
}

function applyWasp(content, rows) {
  const text = rows.map(rowText).join(' ');
  const treatmentOnly = /\bno[-_\s]?removal|\btreatment[-_\s]?only\b/i.test(text) && !/\bremoval\b(?!\s*not)/i.test(text.replace(/no[-_\s]?removal/g, ''));
  if (!treatmentOnly) return content;
  return {
    ...content,
    ctaMicro: 'Nest knockdown treatment · Physical removal optional add-on · 30-day callback on treated nests',
    included: [content.included[0], 'Physical nest removal is available as an optional add-on (not included on treatment-only lines)', content.included[2]],
  };
}

const MISTING_PRODUCT_MATCHERS = {
  natural: /\b(botanical|essential|rosemary|cedar|peppermint)\b/i,
  premium: /\b(pyrethrins?|riposte|r[- ]?pro)\b/i,
  standard: /\b(permethrin|sector)\b/i,
};

function resolveMistingSolution(rows, estData) {
  const mist = (estData && estData.misting && estData.misting.refill && estData.misting.refill.solution)
    || (estData && estData.pricingKnobs && estData.pricingKnobs.refillSolution) || '';
  const rowSol = rows.map((r) => `${rowText(r)} ${r.detail || ''} ${r.solution || ''} ${r.refillProduct || ''} ${r.formula || ''} ${(r.pricingKnobs && r.pricingKnobs.refillSolution) || ''}`).join(' ');
  const raw = `${mist} ${rowSol}`.toLowerCase();
  if (/\b(natural|botanical|essential|cedar|rosemary)\b/i.test(raw)) return 'natural';
  if (/\b(premium|pyrethrins?|riposte)\b/i.test(raw)) return 'premium';
  if (/\b(standard|permethrin|sector)\b/i.test(raw)) return 'standard';
  return 'unknown';
}

function applyMisting(content, rows, estimate) {
  const estData = parseEstSafe(estimate && estimate.estimate_data);
  const text = rows.map(rowText).join(' ');
  const install = /\binstall\b/i.test(text);
  const service = /\bservice\b|\brefill\b|\brecharge\b|\bprogram\b/i.test(text);
  const matcher = MISTING_PRODUCT_MATCHERS[resolveMistingSolution(rows, estData)];
  const products = matcher ? (content.products || []).filter((p) => matcher.test(`${p.name || ''} ${p.common_name || ''} ${p.active_ingredient || ''}`)) : [];
  const micro = install && !service ? 'Custom misting installation · GFCI + hose spigot needed · Dawn/dusk pollinator-aware timing' : (service && !install ? 'Scheduled misting refill & check · Follows your quoted maintenance plan · Nozzle/filter calibration' : content.ctaMicro);
  return { ...content, ctaMicro: micro, products, showProducts: products.length > 0 && content.showProducts !== false };
}

const CUSTOMIZERS = { german_roach: applyGermanRoach, bed_bug: applyBedBug, flea: applyFlea, wasp: applyWasp, mosquito_misting: applyMisting };

function customizeCleanoutContent(serviceKey, content, estimate, options = {}, keyFn) {
  const fn = CUSTOMIZERS[serviceKey];
  if (!fn) return content;
  const rows = filterScopeRows(serviceKey, options.pricedRows, keyFn);
  return rows.length ? fn(content, rows, estimate) : content;
}

module.exports = {
  CLEANOUT_KEYS,
  CLEANOUT_CATALOG_PATTERNS,
  CLEANOUT_SERVICE_KEY_MAP,
  CLEANOUT_DETAILS_COPY,
  cleanoutGuideKeyForText,
  customizeCleanoutContent,
};
