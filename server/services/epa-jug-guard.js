/**
 * Deterministic EPA Chemical Jug Label Guard by Sight ($0 extra spend).
 * Warning-only (never blocks use), zero AI mix math, copy-compliant.
 */
const EPA_REG_RE = /\b(?:EPA\s*(?:Reg\.?\s*No\.?|Registration\s*(?:No\.?|#)?|#)?\s*[:#-]?\s*)(\d{2,6}-\d{1,6}(?:-\d{1,6})?)\b/i;
const BARE_EPA_RE = /\b(\d{3,6}-\d{1,5}(?:-\d{1,5})?)\b/;
const NO_SUBJECT_RE = /\bno\s+([a-z0-9][a-z0-9\s./-]{1,42}?)(?=\s+(?:on\b|in\b|for\b|repeat\b|before\b|after\b|inside\b|during\b|until\b)|\s*[(.!?;,]|$)/gi;
const PROHIBITED_ON_RE = /([a-z0-9][a-z0-9\s./-]{2,42}?)\s+(?:is\s+ornamentals\s+only|is\s+prohibited|are\s+prohibited|not\s+labeled\s+for)/gi;
const CONDITIONAL_RESTRICTION_RE = /\b(?:repeat|before\s+day|inside\s+\d+\s+days?|until\s+day|during|blooming|after\s+may|june|blackout|callback|standard\s+june|heat|>85)\b/i;
const LINE_NEGATIVE_RE = /(?:^|[\s★⚠])(?:no\s+[a-z]{2,}\b|never\s+(?:use|apply|spray)\b|not\s+labeled\s+for\b|ornamentals\s+only\b|prohibited\s+on\b|greenhouse\s+label\s+only\b)/i;
const BRAND_PREFIXES = new Set(['lesco', 'quali', 'pro', 'bayer', 'basf', 'syngenta', 'atticus', 'fmc', 'ortho', 'scotts', 'envu', 'nufarm']);

const LAWN_SUBKEYS = [
  ['augustine', 'st_augustine'], ['bermuda', 'bermuda'], ['zoysia', 'zoysia'], ['bahia', 'bahia'],
];
const SERVICE_KEYS = [
  ['termite', 'termite'], ['rodent', 'rodent'], ['tree', 'tree_shrub'], ['shrub', 'tree_shrub'], ['mosquito', 'mosquito'],
];

const SPEEDZONE_SOUTHERN_RE = /speedzone\s*southern|2217-835|2217-1031/i;
// Any spelling a jug photo or a product name gives ("Speed Zone", "SpeedZone®"): the St. Augustine ban covers them all.
const SPEEDZONE_RE = /speed[\s-]*zone|2217-835|2217-1031/i;
const CONDITIONAL_TREATMENT_RE = /\b(?:only\s+(?:for|when|on|if|where)|if\s+justified|documented\s+\w+|under\s+\d+°?f)\b/i;

const DETERMINISTIC_LABEL_WARNINGS = Object.freeze([
  {
    match: /manicure\s*6\s*fl|50534-209|10404-100|chlorothalonil\s*720|53883-310/i,
    when: ({ serviceType }) => String(serviceType || '').toLowerCase().includes('lawn'),
    severity: 'mismatch',
    warning: 'Ornamentals-only label: chlorothalonil (Manicure 6FL, Chlorothalonil 720) is prohibited on home lawns. Verify target site before mixing.',
  },
  {
    match: /spectator|propiconazole\s*41\.8|10404-110/i,
    when: ({ grassType }) => String(grassType || '').toLowerCase().includes('augustine'),
    severity: 'caution',
    warning: 'High-concentrate alert: LESCO Spectator T&O (41.8%) runs at ONE-THIRD the fl-oz rate of 14.3% propiconazole — do not triple-dose St. Augustine.',
  },
  {
    match: SPEEDZONE_RE,
    when: ({ grassType }) => String(grassType || '').toLowerCase().includes('augustine'),
    severity: 'mismatch',
    warning: 'Waves rule: SpeedZone does not go on any St. Augustine lawn, whatever the variety. Do not mix it for this stop.',
  },
  {
    match: SPEEDZONE_SOUTHERN_RE,
    when: ({ serviceType, grassType }) => String(serviceType || '').toLowerCase().includes('lawn') && !String(grassType || '').toLowerCase().includes('augustine'),
    severity: 'caution',
    warning: 'Lawn label check: SpeedZone Southern is restricted to 50-85 F and never goes on St. Augustine (Waves rule). Use Celsius WG in heat where labeled.',
  },
  {
    match: /2,4-d|trimec|weed\s*b\s*gon|quicksilver|msma/i,
    when: ({ grassType, combined }) => String(grassType || '').toLowerCase().includes('augustine') && !SPEEDZONE_RE.test(combined || ''),
    severity: 'mismatch',
    warning: 'St. Augustine turf injury alert: verify this herbicide is explicitly labeled for St. Augustinegrass before mixing.',
  },
  {
    match: /crosscheck|bifenthrin|10404-85|279-3206/i,
    when: () => true,
    severity: 'caution',
    warning: 'Water buffer reminder: keep bifenthrin applications at least 25 ft from ponds, lakes, and canals.',
  },
]);

function extractEpaRegNumber(text) {
  const src = String(text || '');
  const match = EPA_REG_RE.exec(src) || BARE_EPA_RE.exec(src);
  return match ? match[1] : null;
}

const normalizeName = (value) => String(value || '').toLowerCase().replace(/([a-z0-9])-(?=[a-z0-9])/g, '$1_').replace(/[^a-z0-9_]+/g, ' ').trim();
const firstTwoWords = (value) => normalizeName(value).split(' ').slice(0, 2).join(' ');

function primaryProductToken(value) {
  const tokens = normalizeName(value).split(' ').filter(Boolean);
  return tokens.find((t) => t.length >= 5 && !BRAND_PREFIXES.has(t)) || '';
}

function resolveProtocolEntry(protocols, serviceType, grassType) {
  if (!protocols || typeof protocols !== 'object' || !serviceType) return null;
  const svc = String(serviceType).toLowerCase();
  if (svc.includes('lawn')) {
    if (!protocols.lawn || !grassType) return null;
    const grass = String(grassType).toLowerCase();
    const subKey = LAWN_SUBKEYS.find(([k]) => grass.includes(k))?.[1];
    return subKey ? { isLawn: true, entry: protocols.lawn[subKey] } : null;
  }
  const key = SERVICE_KEYS.find(([k]) => svc.includes(k))?.[1] || 'pest';
  return { isLawn: false, entry: protocols[key] };
}

function extractClauseRestrictions(clause) {
  const clean = String(clause || '').trim();
  if (!clean || !LINE_NEGATIVE_RE.test(clean)) return [];
  const subjects = [];
  for (const re of [NO_SUBJECT_RE, PROHIBITED_ON_RE]) {
    re.lastIndex = 0;
    let m = re.exec(clean);
    while (m) {
      const subj = m[1].trim();
      if (subj.length >= 3) subjects.push(subj);
      m = re.exec(clean);
    }
  }
  if (!subjects.length) return [];
  const severity = CONDITIONAL_RESTRICTION_RE.test(clean) ? 'caution' : 'mismatch';
  return subjects.map((subject) => ({ subject, clause: clean, severity }));
}

function collectVisitContext(visit) {
  const rawPrimary = [
    ...[visit.primary, visit.secondary].flatMap((t) => String(t || '').split(/\n+/)),
    ...(visit.mixRates || []).map((m) => `${m.product || ''} ${m.epa || ''}`),
    ...(visit.completionDefaultProducts || []).map((p) => (typeof p === 'string' ? p : (p?.name || ''))),
  ];
  const positive = rawPrimary.map((s) => s.trim()).filter((s) => s && !LINE_NEGATIVE_RE.test(s));
  const negativeSources = [
    ...rawPrimary.filter((s) => LINE_NEGATIVE_RE.test(s)),
    ...(visit.notes ? [visit.notes] : []),
  ];
  return { positive, negativeSources };
}

function findProtocolContext(protocols, { serviceType = '', grassType = '' }) {
  const resolved = resolveProtocolEntry(protocols, serviceType, grassType);
  const entry = resolved?.entry;
  if (!entry) return { positiveLines: [], restrictions: [] };
  const visitCtx = (entry.visits || []).map((v) => collectVisitContext(v));
  const entryNoteSentences = (Array.isArray(entry.notes) ? entry.notes : [])
    .flatMap((line) => String(line || '').split(/(?<=[.!?])\s+|\n+|;\s*/));
  const approvedNoteLines = entryNoteSentences.filter((s) => /\bis\s+approved\b/i.test(s) && !LINE_NEGATIVE_RE.test(s));
  const positiveLines = [...visitCtx.flatMap((c) => c.positive), ...approvedNoteLines];
  const rawNeg = [
    ...visitCtx.flatMap((c) => c.negativeSources),
    ...(Array.isArray(entry.notes) ? entry.notes : []),
    ...(Array.isArray(entry.safety_rules) ? entry.safety_rules : []),
  ];
  const clauses = rawNeg.flatMap((line) => String(line || '').split(/(?<=[.!?])\s+|\n+|;\s*/));
  const restrictions = clauses.flatMap((clause) => extractClauseRestrictions(clause));
  return { positiveLines, restrictions };
}

function findCatalogMatch(catalogProducts, epaReg, normProd) {
  return (catalogProducts || []).find((row) => {
    if (epaReg && row.epa_reg && String(row.epa_reg).trim() === epaReg) return true;
    const rn = normalizeName(row.name || row.product_name);
    return Boolean(rn && normProd && (normProd.includes(rn) || rn.includes(normProd)));
  }) || null;
}

function subjectMatchesProduct(subject, { epaReg, catPrefix, prodPrefix, token }) {
  if (epaReg && subject.includes(epaReg)) return true;
  const normSubj = normalizeName(subject);
  if (catPrefix.length >= 4 && normSubj.includes(catPrefix)) return true;
  if (prodPrefix.length >= 4 && normSubj.includes(prodPrefix)) return true;
  return Boolean(token && new RegExp(`\\b${token}\\b`).test(normSubj));
}

function findMatchingPositiveLines(positiveLines, { epaReg, catPrefix, prodPrefix }) {
  return positiveLines.filter((line) => {
    if (epaReg && line.includes(epaReg)) return true;
    const norm = normalizeName(line);
    return (catPrefix.length >= 4 && norm.includes(catPrefix))
      || (prodPrefix.length >= 4 && norm.includes(prodPrefix));
  });
}

function appendContextWarnings({ status, warnings, serviceType, grassType, epaReg, protocolMatched }) {
  const isLawn = String(serviceType || '').toLowerCase().includes('lawn');
  if (!serviceType) {
    warnings.push('Service and turf type were not selected. Pick the stop service and grass type to verify label compatibility before mixing.');
    return status === 'mismatch' ? 'mismatch' : 'caution';
  }
  if (isLawn && !grassType) {
    warnings.push('Grass type was not selected. Pick St. Augustine, Bermuda, Zoysia, or Bahia to verify lawn turf compatibility.');
    return status === 'mismatch' ? 'mismatch' : 'caution';
  }
  if (status === 'unverified') {
    const site = grassType ? `${serviceType} (${grassType})` : serviceType;
    warnings.push(epaReg
      ? `Not matched on the standard ${site} protocol (EPA Reg. No. ${epaReg}). Check the physical jug label before mixing.`
      : `EPA Registration Number was not clearly read and product was not matched on the ${site} protocol. Check the physical jug label before mixing.`);
  } else if (!protocolMatched && status === 'matched') {
    warnings.push(`Product is in the Waves catalog, but not listed on the standard ${serviceType} protocol. Confirm label site before mixing.`);
    return 'caution';
  }
  return status;
}

function resolveWarningsAndStatus({ combined, serviceType, grassType, epaReg, catalogMatch, protocolMatched, matchedRestrictions, conditionalLine }) {
  const triggered = DETERMINISTIC_LABEL_WARNINGS.filter((r) => r.match.test(combined) && r.when({ serviceType, grassType, combined }));
  const warnings = triggered.map((r) => r.warning);
  const hardBan = matchedRestrictions.find((r) => r.severity === 'mismatch');
  const condWarn = matchedRestrictions.find((r) => r.severity === 'caution');
  const siteLabel = grassType || serviceType || 'this site';
  let status = protocolMatched || catalogMatch ? 'matched' : 'unverified';
  if (hardBan) {
    status = 'mismatch';
    warnings.unshift(`Protocol restriction for ${siteLabel}: ${hardBan.clause}. Check physical jug label before mixing.`);
  } else if (triggered.some((r) => r.severity === 'mismatch')) {
    status = 'mismatch';
  } else if (condWarn || conditionalLine || triggered.length) {
    status = 'caution';
    if (condWarn) warnings.unshift(`Protocol condition for ${siteLabel}: ${condWarn.clause}.`);
    else if (conditionalLine) warnings.unshift(`Conditional protocol treatment: ${conditionalLine.slice(0, 180)}.`);
  }
  return { status: appendContextWarnings({ status, warnings, serviceType, grassType, epaReg, protocolMatched }), warnings };
}

function buildProductMatcher(epaReg, catalogName, productName, normProd) {
  return {
    epaReg,
    catPrefix: firstTwoWords(catalogName),
    prodPrefix: firstTwoWords(normProd),
    token: primaryProductToken(catalogName || productName),
  };
}

function normalizeJugInputs(opts) {
  const input = opts || {};
  return {
    extractedText: input.extractedText || '',
    productName: input.productName || '',
    serviceType: input.serviceType || '',
    grassType: input.grassType || '',
    protocols: input.protocols || null,
    catalogProducts: input.catalogProducts || [],
  };
}

function evaluateEpaJugMatch(opts) {
  const { extractedText, productName, serviceType, grassType, protocols, catalogProducts } = normalizeJugInputs(opts);
  const combined = `${productName} ${extractedText}`.trim();
  const epaReg = extractEpaRegNumber(combined);
  const normProd = normalizeName(productName || extractedText);
  const catalogMatch = findCatalogMatch(catalogProducts, epaReg, normProd);
  const catalogName = catalogMatch ? (catalogMatch.name || catalogMatch.product_name || '') : '';
  const { positiveLines, restrictions } = findProtocolContext(protocols, { serviceType, grassType });
  const matcher = buildProductMatcher(epaReg, catalogName, productName, normProd);
  const matchedRestrictions = restrictions.filter((r) => subjectMatchesProduct(r.subject, matcher));
  const hasHardBan = matchedRestrictions.some((r) => r.severity === 'mismatch');
  const matchingLines = hasHardBan ? [] : findMatchingPositiveLines(positiveLines, matcher);
  const protocolMatched = matchingLines.length > 0;
  const allConditional = protocolMatched && matchingLines.every((l) => CONDITIONAL_TREATMENT_RE.test(l));
  const conditionalLine = allConditional ? matchingLines[0] : null;
  const { status, warnings } = resolveWarningsAndStatus({
    combined, serviceType, grassType, epaReg, catalogMatch, protocolMatched, matchedRestrictions, conditionalLine,
  });
  const resolvedName = (catalogName || productName).trim() || null;
  return {
    status, epaReg, matchedProduct: resolvedName, protocolMatched, warnings,
    draftProductFill: resolvedName ? { productName: resolvedName, epaReg, needsTechConfirm: true } : null,
  };
}

module.exports = { extractEpaRegNumber, evaluateEpaJugMatch };
