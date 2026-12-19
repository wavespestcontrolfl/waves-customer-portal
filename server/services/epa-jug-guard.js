/**
 * Deterministic EPA Chemical Jug Label Guard by Sight ($0 extra spend).
 * Warning-only (never blocks use), zero AI mix math, copy-compliant.
 */
const EPA_REG_RE = /\b(?:EPA\s*(?:Reg\.?\s*No\.?|Registration\s*(?:No\.?|#)?|#)?\s*[:#-]?\s*)(\d{2,6}-\d{1,6}(?:-\d{1,6})?)\b/i;
const BARE_EPA_RE = /\b(\d{3,6}-\d{1,5}(?:-\d{1,5})?)\b/;
const BAN_SENTENCE_RE = /(?:^|\b)(?:no\s+(?:celsius|atrazine|pgr|merit|iron\s+plus|kontos|zylam|polyzone|tekko)\b|not\s+labeled\s+for\b|ornamentals\s+only\b|prohibited\s+on\s+(?:home\s+)?lawns?\b|greenhouse\s+label\s+only\b)/i;
const BRAND_PREFIXES = new Set(['lesco', 'quali', 'pro', 'bayer', 'basf', 'syngenta', 'atticus', 'fmc', 'ortho', 'scotts', 'envu', 'nufarm']);

const LAWN_SUBKEYS = [
  ['augustine', 'st_augustine'], ['bermuda', 'bermuda'], ['zoysia', 'zoysia'], ['bahia', 'bahia'],
];
const SERVICE_KEYS = [
  ['termite', 'termite'], ['rodent', 'rodent'], ['tree', 'tree_shrub'], ['shrub', 'tree_shrub'], ['mosquito', 'mosquito'],
];

const DETERMINISTIC_LABEL_WARNINGS = Object.freeze([
  {
    match: /manicure\s*6\s*fl|50534-209|10404-100/i,
    when: ({ serviceType }) => String(serviceType || '').toLowerCase().includes('lawn'),
    severity: 'mismatch',
    warning: 'Ornamentals-only label: LESCO Manicure 6FL is prohibited on home lawns. Verify target site before mixing.',
  },
  {
    match: /spectator|propiconazole\s*41\.8|10404-110/i,
    when: ({ grassType }) => String(grassType || '').toLowerCase().includes('augustine'),
    severity: 'caution',
    warning: 'High-concentrate alert: LESCO Spectator T&O (41.8%) runs at ONE-THIRD the fl-oz rate of 14.3% propiconazole — do not triple-dose St. Augustine.',
  },
  {
    match: /speedzone\s*southern|2217-835/i,
    when: ({ grassType }) => String(grassType || '').toLowerCase().includes('augustine'),
    severity: 'caution',
    warning: 'St. Augustine label check: SpeedZone Southern is restricted to 50-85 F and prohibited during spring green-up or fall transition. Use Celsius WG in heat.',
  },
  {
    match: /2,4-d|trimec|weed\s*b\s*gon|quicksilver|msma/i,
    when: ({ grassType }) => String(grassType || '').toLowerCase().includes('augustine'),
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

const normalizeName = (value) => String(value || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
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

function splitBanSentences(rawLines) {
  return rawLines
    .flatMap((line) => String(line || '').split(/(?<=[.!?])\s+|\n+/))
    .map((s) => s.trim())
    .filter((s) => s && BAN_SENTENCE_RE.test(s));
}

function collectAffirmativeVisitLines(visit, isLawn) {
  if (isLawn) {
    return [visit.primary, visit.secondary]
      .flatMap((text) => String(text || '').split(/\n+/))
      .map((s) => s.trim())
      .filter((s) => s && !BAN_SENTENCE_RE.test(s));
  }
  const mix = (visit.mixRates || []).map((m) => `${m.product || ''} ${m.epa || ''}`);
  const defs = (visit.completionDefaultProducts || []).map((p) => (typeof p === 'string' ? p : (p?.name || '')));
  return [...mix, ...defs].filter((s) => s && !BAN_SENTENCE_RE.test(s));
}

function findProtocolContext(protocols, { serviceType = '', grassType = '' }) {
  const resolved = resolveProtocolEntry(protocols, serviceType, grassType);
  const entry = resolved?.entry;
  if (!entry) return { positiveLines: [], prohibitedLines: [] };
  const visits = entry.visits || [];
  const positiveLines = visits.flatMap((v) => collectAffirmativeVisitLines(v, resolved.isLawn));
  const rawNoteSources = [
    ...visits.map((v) => v.notes).filter(Boolean),
    ...(Array.isArray(entry.notes) ? entry.notes : []),
  ];
  return { positiveLines, prohibitedLines: splitBanSentences(rawNoteSources) };
}

function findCatalogMatch(catalogProducts, epaReg, normProd) {
  return (catalogProducts || []).find((row) => {
    if (epaReg && row.epa_reg && String(row.epa_reg).trim() === epaReg) return true;
    const rn = normalizeName(row.name || row.product_name);
    return Boolean(rn && normProd && (normProd.includes(rn) || rn.includes(normProd)));
  }) || null;
}

function lineMatchesProduct(line, { epaReg, catPrefix, prodPrefix, token }) {
  if (epaReg && line.includes(epaReg)) return true;
  const norm = normalizeName(line);
  if (catPrefix.length >= 4 && norm.includes(catPrefix)) return true;
  if (prodPrefix.length >= 4 && norm.includes(prodPrefix)) return true;
  return Boolean(token && new RegExp(`\\b${token}\\b`).test(norm));
}

function isPositivelyMatched(positiveLines, { epaReg, catPrefix, prodPrefix }) {
  if (epaReg && positiveLines.some((l) => l.includes(epaReg))) return true;
  const blob = normalizeName(positiveLines.join(' '));
  return (catPrefix.length >= 4 && blob.includes(catPrefix))
    || (prodPrefix.length >= 4 && blob.includes(prodPrefix));
}

function appendContextWarnings({ status, warnings, serviceType, grassType, epaReg, catalogMatch, protocolMatched }) {
  const isLawn = String(serviceType || '').toLowerCase().includes('lawn');
  if (!serviceType) {
    warnings.push('Service and turf type were not selected. Pick the stop service and grass type to verify label compatibility before mixing.');
    return status === 'mismatch' ? 'mismatch' : 'caution';
  }
  if (isLawn && !grassType) {
    warnings.push('Grass type was not selected. Pick St. Augustine, Bermuda, Zoysia, or Bahia to verify lawn turf compatibility.');
    return status === 'mismatch' ? 'mismatch' : 'caution';
  }
  if (!epaReg && !catalogMatch && status === 'unverified') {
    warnings.push('EPA Registration Number was not clearly read. Check the physical jug label before mixing.');
  } else if (!protocolMatched && status === 'matched') {
    warnings.push(`Product is in the Waves catalog, but not listed on the standard ${serviceType} protocol. Confirm label site before mixing.`);
    return 'caution';
  }
  return status;
}

function resolveWarningsAndStatus({ combined, serviceType, grassType, epaReg, catalogMatch, protocolMatched, prohibitedLine }) {
  const triggered = DETERMINISTIC_LABEL_WARNINGS.filter((r) => r.match.test(combined) && r.when({ serviceType, grassType }));
  const warnings = triggered.map((r) => r.warning);
  let status = protocolMatched || catalogMatch ? 'matched' : 'unverified';
  if (prohibitedLine) {
    status = 'mismatch';
    warnings.unshift(`Protocol restriction for ${grassType || serviceType || 'this site'}: ${prohibitedLine}. Check physical jug label before mixing.`);
  } else if (triggered.some((r) => r.severity === 'mismatch')) {
    status = 'mismatch';
  } else if (triggered.length) {
    status = 'caution';
  }
  const finalStatus = appendContextWarnings({ status, warnings, serviceType, grassType, epaReg, catalogMatch, protocolMatched });
  return { status: finalStatus, warnings };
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
  const { positiveLines, prohibitedLines } = findProtocolContext(protocols, { serviceType, grassType });
  const matcher = buildProductMatcher(epaReg, catalogName, productName, normProd);
  const prohibitedLine = prohibitedLines.find((line) => lineMatchesProduct(line, matcher)) || null;
  const protocolMatched = !prohibitedLine && isPositivelyMatched(positiveLines, matcher);
  const { status, warnings } = resolveWarningsAndStatus({
    combined, serviceType, grassType, epaReg, catalogMatch, protocolMatched, prohibitedLine,
  });
  const resolvedName = (catalogName || productName).trim() || null;
  return {
    status, epaReg, matchedProduct: resolvedName, protocolMatched, warnings,
    draftProductFill: resolvedName ? { productName: resolvedName, epaReg, needsTechConfirm: true } : null,
  };
}

module.exports = { extractEpaRegNumber, evaluateEpaJugMatch };
