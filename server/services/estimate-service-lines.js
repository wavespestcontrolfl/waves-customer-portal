const { withoutBedWeeds } = require('../utils/bed-weed-plan-identity');

const SERVICE_LINE_LABELS = {
  commercial_pest: 'Commercial Pest Control',
  commercial_lawn: 'Commercial Turf Treatment Program',
  commercial_tree_shrub: 'Commercial Tree & Shrub',
  commercial_mosquito: 'Commercial Mosquito',
  commercial_termite_bait: 'Commercial Termite Bait Monitoring',
  commercial_rodent_bait: 'Commercial Rodent Bait Stations',
  pest: 'Pest Control',
  lawn: 'Lawn Care',
  bed_weed_control: 'Bed Weed Control',
  mosquito: 'Mosquito',
  tree_shrub: 'Tree & Shrub',
  palm_injection: 'Palm Injection',
  rodent: 'Rodent',
  termite: 'Termite',
};

const SERVICE_LINE_PATTERNS = [
  ['commercial_pest', /commercial.*pest|pest.*commercial|commercial_pest/],
  ['commercial_lawn', /commercial.*lawn|commercial.*turf|lawn.*commercial|commercial_lawn/],
  ['commercial_tree_shrub', /commercial.*(tree|shrub|ornamental)|(tree|shrub|ornamental).*commercial|commercial_tree_shrub/],
  ['commercial_mosquito', /commercial.*mosquito|mosquito.*commercial|commercial_mosquito/],
  // Match ONLY the recurring bait/monitoring/station programs — require a
  // bait/monitor/station term alongside commercial + termite/rodent (order-
  // independent; text is cleaned/lowercased). Otherwise broad commercial termite
  // (trenching, WDO, boracare) or rodent (trapping, exclusion) specialty work
  // would be misclassified as the recurring bait line, and the de-dupe + sellable
  // aliases would then treat the customer as already holding that line.
  ['commercial_termite_bait', /(?=.*commercial)(?=.*termite)(?=.*(?:bait|monitor|station))/],
  ['commercial_rodent_bait', /(?=.*commercial)(?=.*(?:rodent|rat|mouse|mice))(?=.*(?:bait|station))/],
  ['termite', /termite|foam|trench(?:ing)?|bora\s*care|boracare|termidor|trelona|advance|preslab|pre\s*slab|wdo/],
  ['mosquito', /mosquito/],
  ['rodent', /rodent|rat|mouse|mice/],
  ['palm_injection', /\bpalm\s*injection\b|\bpalm\s*treatment\b|\blethal\s*bronzing\b|\bpalms?\b/],
  ['bed_weed_control', /\bbed\s*weed\s*control\b/],
  ['lawn', /lawn|turf|fertili[sz]|weed|topdress|top\s*dress|dethatch|plugging|overseed/],
  ['tree_shrub', /tree|shrub|ornamental/],
  ['pest', /pest|exterminator|roach|cockroach|palmetto\s+knockdown|flea|wasp|bed\s*bug|bedbug|ant|spider|silverfish|earwig|general/],
];

function parseEstimateData(estimateData) {
  if (!estimateData) return null;
  if (typeof estimateData === 'string') {
    try {
      return JSON.parse(estimateData);
    } catch {
      return null;
    }
  }
  return typeof estimateData === 'object' ? estimateData : null;
}

function cleanText(value) {
  return String(value || '')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function unique(values) {
  return Array.from(new Set(values.filter(Boolean)));
}

function serviceKeysFromText(...parts) {
  const text = cleanText(parts.filter(Boolean).join(' '));
  if (!text) return [];
  const keys = SERVICE_LINE_PATTERNS
    // Bed weed control is not lawn work, though its name says "weed".
    .filter(([key, pattern]) => pattern.test(key === 'lawn' ? withoutBedWeeds(text) : text))
    .map(([key]) => key);
  return keys.filter((key) => {
    // When a commercial key matched, drop its residential counterpart — the
    // commercial patterns are a superset of the residential ones (e.g.
    // 'Commercial Mosquito' matches both commercial_mosquito and mosquito), so
    // without this the inferred serviceLines / newsletter segmentation get
    // polluted with duplicate residential categories.
    if (key === 'pest' && keys.includes('commercial_pest')) return false;
    if (key === 'lawn' && keys.includes('commercial_lawn')) return false;
    if (key === 'tree_shrub' && keys.includes('commercial_tree_shrub')) return false;
    if (key === 'mosquito' && keys.includes('commercial_mosquito')) return false;
    if (key === 'termite' && keys.includes('commercial_termite_bait')) return false;
    if (key === 'rodent' && keys.includes('commercial_rodent_bait')) return false;
    return true;
  });
}

function numberOrNull(...values) {
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue;
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function measurementMetadata(source = {}) {
  const metadata = {};
  if (source.measurements) metadata.measurements = source.measurements;
  if (source.palmCountSource !== undefined) metadata.palmCountSource = source.palmCountSource;
  if (source.palmCountWasManualOverride !== undefined) metadata.palmCountWasManualOverride = !!source.palmCountWasManualOverride;
  if (source.servicePalmCountDiffersFromPropertyPalmCount !== undefined) {
    metadata.servicePalmCountDiffersFromPropertyPalmCount = !!source.servicePalmCountDiffersFromPropertyPalmCount;
  }
  if (Array.isArray(source.measurementWarnings)) metadata.measurementWarnings = source.measurementWarnings;
  if (source.requiresMeasurement !== undefined) metadata.requiresMeasurement = !!source.requiresMeasurement;
  if (source.requiresManualReview !== undefined) metadata.requiresManualReview = !!source.requiresManualReview;
  if (Array.isArray(source.manualReviewReasons)) metadata.manualReviewReasons = source.manualReviewReasons;
  if (source.inputSourceSummary) metadata.inputSourceSummary = source.inputSourceSummary;
  return metadata;
}

function mergeMeasurementMetadata(existing = {}, next = {}) {
  const merged = { ...existing };
  if (next.measurements) {
    merged.measurements = {
      ...(merged.measurements || {}),
      ...next.measurements,
    };
  }
  if (next.measurementWarnings) {
    merged.measurementWarnings = unique([...(merged.measurementWarnings || []), ...next.measurementWarnings]);
  }
  if (next.manualReviewReasons) {
    merged.manualReviewReasons = unique([...(merged.manualReviewReasons || []), ...next.manualReviewReasons]);
  }
  if (next.requiresMeasurement !== undefined) {
    merged.requiresMeasurement = !!merged.requiresMeasurement || !!next.requiresMeasurement;
  }
  if (next.requiresManualReview !== undefined) {
    merged.requiresManualReview = !!merged.requiresManualReview || !!next.requiresManualReview;
  }
  if (next.inputSourceSummary) merged.inputSourceSummary = next.inputSourceSummary;
  if (next.palmCountSource !== undefined) merged.palmCountSource = next.palmCountSource;
  if (next.palmCountWasManualOverride !== undefined) merged.palmCountWasManualOverride = !!next.palmCountWasManualOverride;
  if (next.servicePalmCountDiffersFromPropertyPalmCount !== undefined) {
    merged.servicePalmCountDiffersFromPropertyPalmCount = !!next.servicePalmCountDiffersFromPropertyPalmCount;
  }
  return merged;
}

function commercialMetadata(line = {}) {
  if (!line.isCommercial && !String(line.service || '').startsWith('commercial_')) return {};
  return {
    commercialPricingMode: line.commercialPricingMode,
    isCommercial: !!line.isCommercial,
    commercialSubtype: line.commercialSubtype || null,
    originalRequestedService: line.originalRequestedService || null,
    quoteRequired: !!line.quoteRequired,
    requiresManualReview: !!line.requiresManualReview,
    autoQuoteRequiresAdminApproval: !!line.autoQuoteRequiresAdminApproval,
    manualReviewReasons: Array.isArray(line.manualReviewReasons) ? line.manualReviewReasons : [],
    taxable: line.taxable,
    taxCategory: line.taxCategory || null,
    pricingConfidence: line.pricingConfidence || null,
    reason: line.reason || null,
  };
}

function commercialKeyFromService(service) {
  const key = String(service || '').toLowerCase();
  if (key === 'commercial_pest') return 'commercial_pest';
  if (key === 'commercial_lawn') return 'commercial_lawn';
  if (key === 'commercial_tree_shrub') return 'commercial_tree_shrub';
  if (key === 'commercial_mosquito') return 'commercial_mosquito';
  if (key === 'commercial_termite_bait') return 'commercial_termite_bait';
  if (key === 'commercial_rodent_bait') return 'commercial_rodent_bait';
  return null;
}

function commercialManualLinesFromData(data) {
  const sources = [
    ...(Array.isArray(data?.manualQuoteLines) ? data.manualQuoteLines : []),
    ...(Array.isArray(data?.commercialManualQuoteLines) ? data.commercialManualQuoteLines : []),
    ...(Array.isArray(data?.result?.lineItems) ? data.result.lineItems : []),
    ...(Array.isArray(data?.engineResult?.lineItems) ? data.engineResult.lineItems : []),
    ...(Array.isArray(data?.result?.specItems) ? data.result.specItems : []),
    ...(Array.isArray(data?.result?.oneTime?.specItems) ? data.result.oneTime.specItems : []),
  ];
  const seen = new Set();
  return sources
    .map((line) => {
      const key = commercialKeyFromService(line?.service);
      if (!key) return null;
      // Priced commercial programs (auto_estimate, e.g. commercial_lawn /
      // commercial_tree_shrub) are NOT manual-quote lines — they surface as
      // recurring services. Only genuine manual-quote lines (commercial pest)
      // belong here; otherwise the priced line is double-counted.
      const isManual = !!line.quoteRequired || !!line.requiresManualReview;
      if (!isManual) return null;
      const id = `${key}|${line.originalRequestedService || ''}`;
      if (seen.has(id)) return null;
      seen.add(id);
      return {
        key,
        service: line.service,
        amount: numberOrNull(line.monthly, line.price, line.amount),
        amountBasis: 'manual_quote',
        ...commercialMetadata(line),
      };
    })
    .filter(Boolean);
}

// Priced commercial recurring lines (commercial_lawn / commercial_tree_shrub
// auto_estimate). The public quote flow persists these under
// engineResult.lineItems (no recurring.services block), so without this they'd
// fall back to service_interest text and be classified as residential, losing
// the commercial metadata.
function commercialPricedLinesFromData(data) {
  const sources = [
    ...(Array.isArray(data?.engineResult?.lineItems) ? data.engineResult.lineItems : []),
    ...(Array.isArray(data?.result?.lineItems) ? data.result.lineItems : []),
  ];
  const seen = new Set();
  return sources
    .map((line) => {
      const key = commercialKeyFromService(line?.service);
      if (!key) return null;
      // Manual commercial lines are handled by commercialManualLinesFromData.
      if (line.quoteRequired === true || line.requiresManualReview === true) return null;
      const amount = numberOrNull(line.monthly, line.mo, line.amount);
      if (!Number.isFinite(amount) || amount <= 0) return null;
      if (seen.has(key)) return null;
      seen.add(key);
      return {
        key,
        service: line.service,
        amount,
        amountBasis: 'monthly',
        ...commercialMetadata(line),
      };
    })
    .filter(Boolean);
}

function getEstimateMonthlyTotal(estimate) {
  return numberOrNull(estimate?.monthlyTotal, estimate?.monthly_total);
}

function getEstimateOnetimeTotal(estimate) {
  return numberOrNull(estimate?.onetimeTotal, estimate?.onetime_total, estimate?.oneTimeTotal);
}

const SEEN_LINE_ITEMS = new WeakSet();

function addLine(linesByKey, key, amount, amountBasis = 'monthly', metadata = {}) {
  if (!key) return;
  const existing = linesByKey.get(key) || { key, amount: null, amountBasis };
  if (Number.isFinite(amount) && amount > 0) {
    existing.amount = Number.isFinite(existing.amount)
      ? Math.round((existing.amount + amount) * 100) / 100
      : Math.round(amount * 100) / 100;
    existing.amountBasis = amountBasis;
  }
  // Preserve specific display label only when every item folded into this key agrees.
  const seenBefore = SEEN_LINE_ITEMS.has(existing);
  const { summaryLabel, ...restMeta } = metadata || {};
  if (summaryLabel !== undefined) {
    if (seenBefore) {
      if (existing.summaryLabel !== summaryLabel) delete existing.summaryLabel;
    } else {
      existing.summaryLabel = summaryLabel;
    }
  } else if (seenBefore) {
    delete existing.summaryLabel;
  }
  SEEN_LINE_ITEMS.add(existing);
  Object.assign(existing, mergeMeasurementMetadata(existing, restMeta));
  linesByKey.set(key, existing);
}

function recurringServicesFromData(data) {
  const recurring = data?.result?.recurring || data?.engineResult?.recurring || null;
  const services = Array.isArray(recurring?.services) ? recurring.services : [];

  const rawAmounts = services.map((service) =>
    numberOrNull(
      service?.mo,
      service?.monthly,
      service?.monthlyTotal,
      service?.monthly_total,
      service?.amount,
    ),
  );
  const rawSum = rawAmounts.reduce((sum, amount) => sum + (Number.isFinite(amount) ? amount : 0), 0);
  const grandTotal = numberOrNull(recurring?.grandTotal, recurring?.monthlyTotal, recurring?.monthly_total);
  const ratio = rawSum > 0 && grandTotal > 0 ? grandTotal / rawSum : 1;

  const linesByKey = new Map();
  services.forEach((service, index) => {
    const keys = serviceKeysFromText(
      service?.service,
      service?.serviceKey,
      service?.service_key,
      service?.name,
      service?.label,
    );
    const amount = rawAmounts[index];
    const prorated = Number.isFinite(amount) && amount > 0 ? amount * ratio : amount;
    addLine(linesByKey, keys[0] || 'unknown', prorated, 'monthly', measurementMetadata(service));
  });

  const injection = data?.result?.results?.injection || data?.result?.injection || data?.engineResult?.results?.injection;
  const palmMonthly = numberOrNull(
    injection?.mo,
    injection?.monthly,
    recurring?.palmInjectionMo,
    recurring?.palm_injection_mo,
  );
  if (Number.isFinite(palmMonthly) && palmMonthly > 0) {
    addLine(
      linesByKey,
      'palm_injection',
      palmMonthly,
      'monthly',
      measurementMetadata(injection || {})
    );
  }

  return Array.from(linesByKey.values());
}

function isPreSlabOneTimeItem(item = {}) {
  const service = String(item.service || '').toLowerCase();
  if (service === 'pre_slab_termiticide' || service === 'pre_slab_termidor') return true;
  return /pre[- ]?slab|preslab/i.test(String(item.name || item.label || ''));
}

function specialtyOneTimeSummaryLabel(item = {}) {
  if (isPreSlabOneTimeItem(item)) return 'Pre-Slab Termite Treatment';
  const service = String(item.service || '').toLowerCase();
  if (service === 'wdo' || service === 'wdo_inspection' || /\bwdo\b/i.test(String(item.name || item.label || ''))) {
    return 'WDO Inspection';
  }
  return null;
}

function oneTimeServicesFromData(data) {
  const sources = [
    ...(Array.isArray(data?.result?.oneTime?.items) ? data.result.oneTime.items : []),
    ...(Array.isArray(data?.result?.oneTime?.specItems) ? data.result.oneTime.specItems : []),
    ...(Array.isArray(data?.result?.specItems) ? data.result.specItems : []),
    ...(Array.isArray(data?.engineResult?.oneTime?.items) ? data.engineResult.oneTime.items : []),
    ...(Array.isArray(data?.engineResult?.oneTime?.specItems) ? data.engineResult.oneTime.specItems : []),
    ...(Array.isArray(data?.engineResult?.specItems) ? data.engineResult.specItems : []),
  ];
  if (!sources.length) return [];

  const linesByKey = new Map();
  const seen = new Set();
  sources.forEach((item) => {
    if (!item || typeof item !== 'object') return;
    if (commercialKeyFromService(item.service)) return;
    if (item.service === 'area_addon' || item.addOnKey) return;
    if (item.onProg === true || item.includedOnProgram === true) return;
    const detail = item.detail || item.det || item.note || '';
    const identity = [
      item.service || '',
      item.serviceKey || item.service_key || '',
      item.name || item.label || '',
      item.price ?? item.amount ?? item.total ?? '',
      detail,
    ].join('|');
    if (seen.has(identity)) return;
    seen.add(identity);
    const keys = serviceKeysFromText(
      item?.service,
      item?.serviceKey,
      item?.service_key,
      item?.name,
      item?.label,
      detail,
    );
    const meta = measurementMetadata(item);
    const specialtyLabel = specialtyOneTimeSummaryLabel(item);
    if (specialtyLabel) meta.summaryLabel = specialtyLabel;
    addLine(
      linesByKey,
      keys[0] || 'unknown',
      numberOrNull(item?.price, item?.amount, item?.total),
      'one_time',
      meta,
    );
  });
  return Array.from(linesByKey.values());
}

function selectedServiceKeysFromInputs(inputs = {}) {
  const keys = [];
  if (inputs.svcPest || inputs.svcOnetimePest || inputs.svcRoach || inputs.svcFlea || inputs.svcFleaExterior || inputs.svcWasp || inputs.svcBedbug) keys.push('pest');
  if (inputs.svcLawn || inputs.svcOnetimeLawn || inputs.svcPlugging) keys.push('lawn');
  if (inputs.svcMosquito || inputs.svcOnetimeMosquito) keys.push('mosquito');
  if (inputs.svcTs) keys.push('tree_shrub');
  if (inputs.svcInjection) keys.push('palm_injection');
  if (inputs.svcRodentBait || inputs.svcRodentTrap || inputs.svcRodentSanitation || inputs.svcRodentDeadAnimal || inputs.svcExclusion) keys.push('rodent');
  if (inputs.svcTermiteBait || inputs.svcTrenching || inputs.svcBoracare || inputs.svcPreslab || inputs.svcFoam) keys.push('termite');
  return unique(keys);
}

// Area add-on treatments (GATE_AREA_ADDONS) have no svc* flag and no recurring row, so the input flags and the
// recurring rows never name them. They contribute their FAMILY (lawn_care -> `lawn`, pest_control -> `pest`: the
// add-on's own category, never its display name, which reads "Fire Ant Yard Treatment" as pest work) and their
// own NAME for the readable summary ("Fire Ant Yard Treatment + Web Sweep"; a name carries no price and no brand).
// The add-ons are the sold rows of the authoritative container (estimate-result-container.js), else the replayable
// request: inputs.areaAddOns (the form's map), engineRequest.options.areaAddOns or engineInputs.services.areaAddOns
// (the engine's list). Required at call time and fail-soft: this module is also read by an old migration.
const ADD_ON_FAMILY_KEY = { lawn_care: 'lawn', pest_control: 'pest' };
function requestedAreaAddOnKeys(data) {
  const entryKey = (entry) => (typeof entry === 'string' ? entry : entry && entry.key);
  const fromInputs = data?.inputs?.areaAddOns;
  const lists = [
    fromInputs && typeof fromInputs === 'object' && !Array.isArray(fromInputs) ? Object.keys(fromInputs) : fromInputs,
    data?.engineRequest?.options?.areaAddOns,
    data?.engineInputs?.services?.areaAddOns,
  ];
  return lists.filter(Array.isArray).flat().map(entryKey);
}
function areaAddOnLinesFromData(data, pricingAuthority, { preferStructured = false } = {}) {
  // An enabled, itemized authored proposal that sells no add-on has none, whatever engine rows it retains (the persisted
  // detector's rule, v1-legacy-mapper estimateDataCarriesAreaAddOns): the estimate list and the follow-up copy read this.
  if (data && data.proposal && data.proposal.enabled === true
    && !require('./pricing-engine/v1-legacy-mapper').estimateDataCarriesAreaAddOns(data, { pricingAuthority })) return [];
  if (!data || typeof data !== 'object') return [];
  let items;
  let rows;
  try {
    items = require('./pricing-engine/constants').AREA_ADDONS.items;
    rows = require('./estimate-result-container').storedAreaAddOnRows(data, { pricingAuthority });
  } catch { return []; }
  const known = (key) => typeof key === 'string' && Object.prototype.hasOwnProperty.call(items, key);
  const soldRows = rows.filter((row) => known(row.addOnKey));
  const hasPricedResult = Boolean(
    data.result?.recurring?.services?.length
    || data.result?.oneTime?.items?.length
    || data.result?.oneTime?.specItems?.length
    || data.engineResult?.lineItems?.length,
  );
  const fallbackKeys = soldRows.length || (preferStructured && hasPricedResult) ? [] : requestedAreaAddOnKeys(data);
  const keys = new Set((soldRows.length ? soldRows.map((row) => row.addOnKey) : fallbackKeys).filter(known));
  return Object.keys(items).filter((key) => keys.has(key) && ADD_ON_FAMILY_KEY[items[key].category]).map((key) => ({
    key: ADD_ON_FAMILY_KEY[items[key].category],
    summaryLabel: items[key].name,
    amount: numberOrNull(...soldRows.filter((row) => row.addOnKey === key).map((row) => row.priceAfterDiscount ?? row.price)),
    amountBasis: 'one_time',
    areaAddOnKey: key,
  }));
}

// The text that names the estimate's services without the add-on names: a stored interest of
// "Fire Ant Yard Treatment" would otherwise key as pest (its "ant"), the very misread the family above avoids.
function withoutAddOnNames(parts, addOnLines) {
  const names = addOnLines.map((line) => line.summaryLabel.toLowerCase());
  return parts.map((part) => names.reduce((text, name) => text.split(name).join(' '), String(part || '').toLowerCase()));
}

function fallbackAmountForKey(estimate, key, keyCount) {
  if (keyCount !== 1) return null;
  if (key === 'termite') return getEstimateOnetimeTotal(estimate) || getEstimateMonthlyTotal(estimate);
  return getEstimateMonthlyTotal(estimate);
}

function inferEstimateServiceLines(estimate = {}) {
  const data = parseEstimateData(estimate.estimateData ?? estimate.estimate_data);
  const commercialManualLines = commercialManualLinesFromData(data);
  const recurringLines = recurringServicesFromData(data);
  // Priced commercial lines persisted under engineResult.lineItems — skip keys
  // already surfaced via recurring.services (admin flow) to avoid duplicates.
  const recurringKeys = new Set(recurringLines.map((line) => line.key));
  const commercialPricedLines = commercialPricedLinesFromData(data)
    .filter((line) => !recurringKeys.has(line.key));
  const commercialLines = [...commercialPricedLines, ...commercialManualLines];
  if (commercialLines.length) {
    return [
      ...commercialLines,
      ...recurringLines,
      ...oneTimeServicesFromData(data),
    ];
  }
  if (recurringLines.length) return recurringLines;

  // Add-ons only reach the lines here: a recurring estimate (above) keeps its plan's lines and interest.
  const addOnLines = areaAddOnLinesFromData(data, estimate.pricingAuthority ?? estimate.pricing_authority);
  const inputKeys = selectedServiceKeysFromInputs(data?.inputs || data?.engineInputs || {});
  const textKeys = serviceKeysFromText(...withoutAddOnNames([
    estimate.serviceInterest,
    estimate.service_interest,
    data?.inputs?.leadServiceInterest,
    data?.engineInputs?.serviceInterest,
    estimate.description,
    estimate.notes,
  ], addOnLines));
  const keys = unique([...inputKeys, ...textKeys]);

  if (!keys.length && !addOnLines.length) return [{ key: 'unknown', amount: null, amountBasis: 'unknown' }];
  return [
    ...keys.map((key) => ({
      key,
      amount: fallbackAmountForKey(estimate, key, keys.length),
      amountBasis: key === 'termite' ? 'one_time' : 'monthly',
    })),
    ...addOnLines,
  ];
}

function isPreslabOnlyInput(inputs = {}) {
  return !!inputs.svcPreslab
    && !inputs.svcTermiteBait && !inputs.svcTrenching && !inputs.svcBoracare && !inputs.svcFoam;
}

function mergeOneTimeAndInputLines(estimate, data, oneTimeLines) {
  const inputs = data.inputs || data.engineInputs || {};
  const inputKeys = selectedServiceKeysFromInputs(inputs);
  const preslabOnlyTermite = isPreslabOnlyInput(inputs);
  const seenKeys = new Set(oneTimeLines.map((l) => l.key).filter((k) => k && k !== 'unknown'));
  const merged = [...oneTimeLines];
  for (const key of inputKeys) {
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    merged.push({
      key,
      ...(key === 'termite' && preslabOnlyTermite ? { summaryLabel: 'Pre-Slab Termite Treatment' } : {}),
      amount: fallbackAmountForKey(estimate, key, inputKeys.length),
      amountBasis: key === 'termite' ? 'one_time' : 'monthly',
    });
  }
  return merged;
}

function authoritativeStructuredData(data, pricingAuthority) {
  if (!data?.result && !data?.engineResult) return data;
  if (!data?.result || !data?.engineResult || data.result === data.engineResult) return data;
  const { authoritativeEstimateResult, storedEstimateContainer } = require('./estimate-result-container');
  let chosen;
  try {
    chosen = storedEstimateContainer(data, { pricingAuthority });
  } catch {
    chosen = authoritativeEstimateResult(data, { pricingAuthority });
  }
  return { ...data, result: chosen || {}, engineResult: null };
}

function fallbackPreSlabRows(data) {
  const containers = [data?.result, data?.engineResult].filter((c) => c && typeof c === 'object');
  const rows = [];
  for (const c of containers) {
    const boxes = [
      c.oneTime?.items, c.oneTime?.specItems,
      c.results?.oneTime?.items, c.results?.oneTime?.specItems,
      c.specItems, c.quoteRequiredItems, c.lineItems,
    ];
    for (const box of boxes) {
      if (Array.isArray(box)) rows.push(...box.filter(isPreSlabOneTimeItem));
    }
  }
  return rows;
}

function storedPreSlabLinesFromData(rawData, data, pricingAuthority) {
  const { storedPreSlabTermiticideRows } = require('./estimate-result-container');
  let rows = [];
  try {
    rows = storedPreSlabTermiticideRows(rawData, { pricingAuthority }) || [];
  } catch {
    rows = fallbackPreSlabRows(data);
  }
  if (!Array.isArray(rows) || !rows.length) return [];
  const amount = numberOrNull(...rows.map((row) => numberOrNull(row?.price, row?.amount, row?.total)));
  return [{ key: 'termite', summaryLabel: 'Pre-Slab Termite Treatment', amount, amountBasis: 'one_time' }];
}

function rawEngineLinesFromData(data, existingLines) {
  const items = Array.isArray(data?.result?.lineItems)
    ? data.result.lineItems
    : (Array.isArray(data?.engineResult?.lineItems) ? data.engineResult.lineItems : []);
  if (!items.length) return [];
  const seen = new Set(existingLines.map((l) => l.summaryLabel || SERVICE_LINE_LABELS[l.key] || l.key));
  const extra = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.service === 'area_addon' || item.addOnKey || item.onProg === true || item.includedOnProgram === true) continue;
    const key = serviceKeysFromText(item.service, item.serviceKey, item.service_key, item.name, item.label)[0];
    if (!key || key === 'unknown') continue;
    const summaryLabel = specialtyOneTimeSummaryLabel(item);
    const id = summaryLabel || SERVICE_LINE_LABELS[key] || key;
    if (seen.has(id)) continue;
    seen.add(id);
    extra.push({ key, ...(summaryLabel ? { summaryLabel } : {}), amount: numberOrNull(item.price, item.amount, item.total, item.monthly, item.mo), amountBasis: item.billing === 'one_time' ? 'one_time' : 'monthly' });
  }
  return extra;
}

function structuredServiceLinesFromData(estimate = {}) {
  const rawData = parseEstimateData(estimate.estimateData ?? estimate.estimate_data);
  if (!rawData) return [];
  const pricingAuthority = estimate.pricingAuthority ?? estimate.pricing_authority;
  const data = authoritativeStructuredData(rawData, pricingAuthority);
  const commercialManualLines = commercialManualLinesFromData(data);
  const recurringLines = recurringServicesFromData(data);
  const recurringKeys = new Set(recurringLines.map((line) => line.key));
  const commercialPricedLines = commercialPricedLinesFromData(data)
    .filter((line) => !recurringKeys.has(line.key));
  const commercialLines = [...commercialPricedLines, ...commercialManualLines];
  let oneTimeLines = oneTimeServicesFromData(data);
  if (!oneTimeLines.some((line) => line.summaryLabel === 'Pre-Slab Termite Treatment')) {
    const preSlabLines = storedPreSlabLinesFromData(rawData, data, pricingAuthority);
    if (preSlabLines.length) {
      oneTimeLines = [...oneTimeLines, ...preSlabLines];
    }
  }
  const addOnLines = areaAddOnLinesFromData(rawData, pricingAuthority, { preferStructured: true });
  const rawLines = rawEngineLinesFromData(data, [...commercialLines, ...recurringLines, ...oneTimeLines]);
  if (commercialLines.length) {
    return [...commercialLines, ...recurringLines, ...rawLines, ...oneTimeLines, ...addOnLines];
  }
  if (recurringLines.length) {
    const recurringLabels = new Set(
      recurringLines.map((l) => l.summaryLabel || SERVICE_LINE_LABELS[l.key]).filter(Boolean),
    );
    const extraOneTime = [...oneTimeLines, ...rawLines].filter((l) => {
      if (!l.key || l.key === 'unknown') return false;
      if (!recurringKeys.has(l.key)) return true;
      const label = l.summaryLabel || SERVICE_LINE_LABELS[l.key];
      return Boolean(label && !recurringLabels.has(label));
    });
    return [...recurringLines, ...extraOneTime, ...addOnLines];
  }

  const combinedOneTimeAndRaw = [
    ...rawLines.filter((l) => l.amountBasis !== 'one_time'),
    ...oneTimeLines,
    ...rawLines.filter((l) => l.amountBasis === 'one_time'),
  ];
  if (combinedOneTimeAndRaw.length) {
    return [...combinedOneTimeAndRaw, ...addOnLines];
  }

  return [...mergeOneTimeAndInputLines(estimate, rawData, oneTimeLines), ...addOnLines];
}

function inferEstimateServiceInterest(estimate = {}, { preferStructured = false } = {}) {
  const explicit = String(estimate.serviceInterest || estimate.service_interest || '').trim();
  const data = parseEstimateData(estimate.estimateData ?? estimate.estimate_data);
  const authoredProposal = data?.proposal?.enabled === true && data?.proposal?.synthesized !== true;

  if (preferStructured && !(authoredProposal && explicit)) {
    const structuredLabels = structuredServiceLinesFromData(estimate)
      .map((line) => line.summaryLabel || SERVICE_LINE_LABELS[line.key])
      .filter(Boolean);
    if (structuredLabels.length) return unique(structuredLabels).join(' + ');
  }

  if (explicit) return explicit;

  const labels = inferEstimateServiceLines(estimate)
    .map((line) => line.summaryLabel || SERVICE_LINE_LABELS[line.key])
    .filter(Boolean);
  return labels.length ? unique(labels).join(' + ') : null;
}

module.exports = {
  SERVICE_LINE_LABELS,
  inferEstimateServiceInterest,
  inferEstimateServiceLines,
  oneTimeServicesFromData,
  parseEstimateData,
  recurringServicesFromData,
  serviceKeysFromText,
  structuredServiceLinesFromData,
};
