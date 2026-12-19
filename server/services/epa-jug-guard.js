/**
 * Deterministic EPA Chemical Jug Label Guard by Sight ($0 extra spend).
 * Warning-only (never blocks use), zero AI mix math, copy-compliant.
 */
const EPA_REG_RE = /\b(?:EPA\s*(?:Reg\.?\s*No\.?|Registration\s*(?:No\.?|#)?|#)?\s*[:#-]?\s*)(\d{2,6}-\d{1,6}(?:-\d{1,6})?)\b/i;
const BARE_EPA_RE = /\b(\d{3,6}-\d{1,5}(?:-\d{1,5})?)\b/;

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

function resolveProtocolEntry(protocols, serviceType, grassType) {
  if (!protocols || typeof protocols !== 'object') return null;
  const svc = String(serviceType || '').toLowerCase();
  if (svc.includes('lawn') && protocols.lawn) {
    const grass = String(grassType || '').toLowerCase();
    const subKey = LAWN_SUBKEYS.find(([k]) => grass.includes(k))?.[1] || 'st_augustine';
    return { isLawn: true, entry: protocols.lawn[subKey] };
  }
  const key = SERVICE_KEYS.find(([k]) => svc.includes(k))?.[1] || 'pest';
  return { isLawn: false, entry: protocols[key] };
}

function collectVisitLines(visit, isLawn) {
  if (isLawn) return [visit.primary, visit.secondary, visit.notes].filter(Boolean).map(String);
  const mix = (visit.mixRates || []).map((m) => `${m.product || ''} ${m.epa || ''}`);
  const defs = (visit.completionDefaultProducts || []).map((p) => (typeof p === 'string' ? p : (p?.name || '')));
  return [...mix, ...defs];
}

function findProtocolProducts(protocols, { serviceType = '', grassType = '' }) {
  const resolved = resolveProtocolEntry(protocols, serviceType, grassType);
  const entry = resolved?.entry;
  if (!entry) return [];
  const visitLines = (entry.visits || []).flatMap((v) => collectVisitLines(v, resolved.isLawn));
  const notes = resolved.isLawn && Array.isArray(entry.notes) ? entry.notes.map(String) : [];
  return [...visitLines, ...notes];
}

function findCatalogMatch(catalogProducts, epaReg, normProd) {
  return (catalogProducts || []).find((row) => {
    if (epaReg && row.epa_reg && String(row.epa_reg).trim() === epaReg) return true;
    const rn = normalizeName(row.name || row.product_name);
    return Boolean(rn && normProd && (normProd.includes(rn) || rn.includes(normProd)));
  }) || null;
}

function isProtocolMatched(protocolLines, epaReg, catalogName, normProd) {
  const normBlob = normalizeName(protocolLines.join(' '));
  const catPrefix = firstTwoWords(catalogName);
  const prodPrefix = firstTwoWords(normProd);
  return Boolean(
    (epaReg && protocolLines.some((l) => l.includes(epaReg)))
    || (catPrefix.length >= 4 && normBlob.includes(catPrefix))
    || (prodPrefix.length >= 4 && normBlob.includes(prodPrefix)),
  );
}

function resolveWarningsAndStatus({ combined, serviceType, grassType, epaReg, catalogMatch, protocolMatched }) {
  const triggered = DETERMINISTIC_LABEL_WARNINGS.filter((r) => r.match.test(combined) && r.when({ serviceType, grassType }));
  const warnings = triggered.map((r) => r.warning);
  let status = protocolMatched || catalogMatch ? 'matched' : 'unverified';
  if (triggered.some((r) => r.severity === 'mismatch')) status = 'mismatch';
  else if (triggered.length) status = 'caution';

  if (!epaReg && !catalogMatch && status === 'unverified') {
    warnings.push('EPA Registration Number was not clearly read. Check the physical jug label before mixing.');
  } else if (!protocolMatched && status === 'matched' && serviceType) {
    status = 'caution';
    warnings.push(`Product is in the Waves catalog, but not listed on the standard ${serviceType} protocol. Confirm label site before mixing.`);
  }
  return { status, warnings };
}

function evaluateEpaJugMatch({
  extractedText = '', productName = '', serviceType = '', grassType = '', protocols = null, catalogProducts = [],
} = {}) {
  const combined = `${productName} ${extractedText}`.trim();
  const epaReg = extractEpaRegNumber(combined);
  const normProd = normalizeName(productName || extractedText);
  const catalogMatch = findCatalogMatch(catalogProducts, epaReg, normProd);
  const catalogName = (catalogMatch && (catalogMatch.name || catalogMatch.product_name)) || '';
  const protocolLines = findProtocolProducts(protocols, { serviceType, grassType });
  const protocolMatched = isProtocolMatched(protocolLines, epaReg, catalogName, normProd);
  const { status, warnings } = resolveWarningsAndStatus({ combined, serviceType, grassType, epaReg, catalogMatch, protocolMatched });
  const resolvedName = (catalogName || productName).trim() || null;
  return {
    status,
    epaReg,
    matchedProduct: resolvedName,
    protocolMatched,
    warnings,
    draftProductFill: resolvedName ? { productName: resolvedName, epaReg, needsTechConfirm: true } : null,
  };
}

module.exports = { extractEpaRegNumber, evaluateEpaJugMatch };
