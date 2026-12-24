// Pure warning-only tank & sprayer guardrails for lawn completion sheets
// (owner ruling 2026-11-26: warning-only, never blocks job completion).

const NON_SELECTIVE_RE = /\b(roundup|quik\s*pro|ranger\s*pro|glyphosate|diquat)\b/i;
const SEDGEHAMMER_PLUS_RE = /\bsedge\s*hammer\s*(?:\+|plus)\b|halosulfuron[^a-z0-9]*5%/i;
const FUSILADE_RE = /\bfusilade\b|fluazifop/i;
const VENDRA_RE = /\bvendra\b/i;
const RECOGNITION_RE = /\brecognition\b/i;
const SURFACTANT_NAME_RE = /\b(surfactant|surf-?ac|90\/10|non-?ionic|nis)\b/i;

function isSurfactantRow(row) {
  const cat = String(row?.product?.category || '').trim().toLowerCase();
  return cat === 'adjuvant' || SURFACTANT_NAME_RE.test(String(row?.name || ''));
}

export function tankWarningsForRow(row, allRows = []) {
  const name = String(row?.name || '').trim();
  if (!name) return [];
  const rows = Array.isArray(allRows) ? allRows : [];
  const warnings = [];
  if (NON_SELECTIVE_RE.test(name)) {
    warnings.push('Non-selective herbicide: use dedicated non-selective sprayer only (never a turf, pest, or ornamental tank).');
  }
  if (FUSILADE_RE.test(name) && !rows.some((r) => RECOGNITION_RE.test(String(r?.name || '')))) {
    warnings.push('Fusilade II without Recognition injures St. Augustine. Mix only with Recognition in a dedicated sprayer.');
  }
  if (VENDRA_RE.test(name)) warnings.push('Vendra II is for landscape beds only. Its label has no St. Augustine lawn use, with or without Recognition.');
  if (SEDGEHAMMER_PLUS_RE.test(name) && rows.some((r) => r !== row && isSurfactantRow(r))) {
    warnings.push('SedgeHammer+ already contains surfactant — remove extra nonionic surfactant from this tank.');
  }
  return warnings;
}

const DEFAULT_SPOT_CARRIER_GAL_PER_1K = 2;

function manualSurfactantRate(row) {
  const product = row?.product;
  const defUnit = String(product?.default_unit || product?.defaultUnit || '').trim().toLowerCase();
  const defRate = parseFloat(String(product?.default_rate ?? product?.defaultRate ?? ''));
  return defUnit === 'fl_oz/gal' && Number.isFinite(defRate) && defRate > 0 ? defRate : null;
}

// Derive per-gallon surfactant concentration (fl_oz/gal) and applied fl_oz for
// a spot area: uses server-provided concentrationPct (e.g. 0.25% v/v -> 0.32
// fl_oz/gal) or a manual adjuvant row's catalog fl_oz/gal default.
export function surfactantSpotPlan(row) {
  const carrier = Number(row?.plannedCarrierGalPer1000) > 0 ? Number(row.plannedCarrierGalPer1000) : DEFAULT_SPOT_CARRIER_GAL_PER_1K;
  if (Number(row?.plannedConcentrationPct) > 0) {
    const flOzPerGal = Number(((Number(row.plannedConcentrationPct) / 100) * 128).toFixed(4));
    return { flOzPerGal, carrier, label: `${row.plannedConcentrationPct}% v/v` };
  }
  if (row?.spotExempt || !isSurfactantRow(row)) return null;
  const flOzPerGal = manualSurfactantRate(row);
  return flOzPerGal ? { flOzPerGal, carrier, label: `${flOzPerGal} fl oz/gal` } : null;
}
