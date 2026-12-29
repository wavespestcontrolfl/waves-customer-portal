/**
 * Wave 1 AI Spot-Treatment Mix Governor (owner 2026-12-08 "okdo your picks").
 *
 * Hard invariants:
 * 1. Base lawn fertilizer stays 100% locked — arrival photos drive spot treatments ONLY on Lawn.
 * 2. Code owns every chemical label rate — AI selects from the owner-signed allowlist only.
 * 3. Missing confirmed grass (Lawn) or missing/curb-zoomed close-ups fail closed to base protocol only.
 * 4. First 20 owner-verified shadow stops run in shadow mode before live auto-load turns on.
 * 5. Auto-load fails closed unless truck stock, tank-mix safety, visit protocol (season/grass), and annual limits all pass.
 * 6. Curative fungicides/insecticides require an explicit boolean confirmation after the 3-second hands-on check.
 */
const SHADOW_STOP_THRESHOLD = 20;
const MIN_HAND_CHECK_MS = 3000;

const HAND_CHECKS = Object.freeze({
  large_patch: 'Tug edge blades: do they pull out easily with dark rotted bases?',
  fungus: 'Look at the patch margin: do blades show distinct leaf spots or rotted sheaths?',
  chinch: 'Part sunny edge turf by driveway or curb: do you see live chinch bugs moving?',
  caterpillars: 'Part damaged edge grass: do you see chewing caterpillars or green frass?',
  shrub_fungus: 'Scratch 2 bare twigs and check leaf undersides: are spots on leaves with green inner bark?',
});

// Owner-signed allowlist: code sets every exact label rate, grass guard, and seasonal window.
const SIGNED_SPOT_ALLOWLIST = Object.freeze({
  celsius_wg: Object.freeze({ name: 'Celsius WG', service: 'lawn', kind: 'weed', ratePer1k: 0.085, rateUnit: 'oz', blockedGrasses: ['bahia'] }),
  certainty: Object.freeze({ name: 'Certainty Turf Herbicide', service: 'lawn', kind: 'weed', ratePer1k: 0.028, rateUnit: 'oz', blockedGrasses: ['bahia'] }),
  nis_90_10: Object.freeze({ name: 'LESCO 90/10 Nonionic Surfactant', service: 'lawn', kind: 'weed', ratePer1k: 0.32, rateUnit: 'fl_oz_per_gal' }),
  blindside: Object.freeze({ name: 'Blindside Herbicide', service: 'lawn', kind: 'weed', ratePer1k: 0.149, rateUnit: 'oz', blockedGrasses: ['bahia'], blockedMonths: [6, 7, 8] }),
  artavia: Object.freeze({ name: 'Artavia 2 SC (Azoxy)', service: 'lawn', kind: 'curative_fungicide', handCheckKey: 'large_patch', ratePer1k: 0.77, rateUnit: 'fl_oz' }),
  velista: Object.freeze({ name: 'Velista', service: 'lawn', kind: 'curative_fungicide', handCheckKey: 'large_patch', ratePer1k: 0.5, rateUnit: 'oz' }),
  headway: Object.freeze({ name: 'Headway Fungicide', service: 'lawn', kind: 'curative_fungicide', handCheckKey: 'fungus', ratePer1k: 3.0, rateUnit: 'fl_oz' }),
  gravex: Object.freeze({ name: 'Gravex 20 EW', service: 'lawn', kind: 'curative_fungicide', handCheckKey: 'fungus', ratePer1k: 1.2, rateUnit: 'fl_oz' }),
  arena: Object.freeze({ name: 'Arena 50 WDG', service: 'lawn', kind: 'curative_insecticide', handCheckKey: 'chinch', ratePer1k: 0.2203, rateUnit: 'oz' }),
  tetrino: Object.freeze({ name: 'Tetrino Insecticide', service: 'lawn', kind: 'curative_insecticide', handCheckKey: 'chinch', ratePer1k: 0.367, rateUnit: 'fl_oz' }),
  crosscheck: Object.freeze({ name: 'LESCO Crosscheck Plus', service: 'lawn', kind: 'curative_insecticide', handCheckKey: 'caterpillars', ratePer1k: 0.25, rateUnit: 'fl_oz' }),
  acelepryn: Object.freeze({ name: 'Acelepryn Insecticide', service: 'lawn', kind: 'curative_insecticide', handCheckKey: 'caterpillars', ratePer1k: 0.092, rateUnit: 'fl_oz' }),
  dispatch: Object.freeze({ name: 'Dispatch Sprayable Wetting Agent', service: 'lawn', kind: 'dry_spot', ratePer1k: 0.55, rateUnit: 'fl_oz' }),
  t_storm: Object.freeze({ name: 'T-Storm 4.5F', service: 'tree_shrub', kind: 'curative_fungicide', handCheckKey: 'shrub_fungus', ratePer1k: 0.16, rateUnit: 'fl_oz_per_gal' }),
  armada: Object.freeze({ name: 'Armada 50 WDG', service: 'tree_shrub', kind: 'curative_fungicide', handCheckKey: 'shrub_fungus', ratePer1k: 0.06, rateUnit: 'oz_per_gal' }),
  sequestar_fe: Object.freeze({ name: 'Sequestar 6% Fe EDDHA', service: 'tree_shrub', kind: 'foliar_drench', ratePer1k: 2.0, rateUnit: 'oz_per_shrub' }),
  phyte_0_0_26: Object.freeze({ name: '0-0-26 Phyte', service: 'tree_shrub', kind: 'foliar_drench', ratePer1k: 0.64, rateUnit: 'fl_oz_per_gal' }),
});

const FERTILIZER_RE = /\b\d{1,2}-\d{1,2}-\d{1,2}\b|fertiliz|urea|polyplus|black\s*out/i;
const CURATIVE_KINDS = new Set(['curative_fungicide', 'curative_insecticide']);

function looksLikeBaseFertilizer(candidate) {
  if (!candidate) return false;
  if (candidate.isBaseFertilizer || candidate.replacesBaseFertilizer) return true;
  if (String(candidate.category || '').toLowerCase().includes('fertiliz')) return true;
  return String(candidate.key || '') !== 'phyte_0_0_26' && FERTILIZER_RE.test(String(candidate.name || ''));
}

function isCurbZoomExif(exif) {
  if (!exif || typeof exif !== 'object') return false;
  const dz = Number(exif.digitalZoom);
  if (Number.isFinite(dz) && dz > 1.5) return true;
  const fl35 = Number(exif.focalLength35mm);
  return Number.isFinite(fl35) && fl35 >= 48;
}

function isValidHandCheck(entry) {
  if (!entry || typeof entry !== 'object') return false;
  return entry.confirmed === true && Number.isFinite(Number(entry.elapsedMs)) && Number(entry.elapsedMs) >= MIN_HAND_CHECK_MS;
}

function failClosedReason({ serviceLine, grassConfirmed, hasUsableCloseUp, closeUpExif }) {
  if (hasUsableCloseUp !== true || isCurbZoomExif(closeUpExif)) {
    return 'No verified 12-inch close-up photo available (missing or curb-zoomed); staying on base protocol only.';
  }
  if (serviceLine === 'lawn' && grassConfirmed !== true) return 'Grass type is not staff-confirmed yet; staying on base protocol only.';
  return null;
}

function protocolBlockReason(allowed, { visitMonth, grassType, protocolCheckAvailable, limitBlockedReasons }) {
  if (protocolCheckAvailable !== true) return 'Visit protocol and annual limit check unavailable (AI Advises only).';
  if (allowed.blockedMonths?.includes(visitMonth)) return `${allowed.name} is outside its seasonal protocol window (AI Advises only).`;
  if (grassType && allowed.blockedGrasses?.includes(grassType)) return `${allowed.name} is restricted on ${grassType} turf (AI Advises only).`;
  return limitBlockedReasons || null;
}

function safetyBlockReason(key, allowed, ctx) {
  // Always surface known prohibitions (grass/mix restrictions, seasonal window, annual caps) BEFORE unavailable-check notices.
  const conflict = ctx.blockedMixPairs.find((p) => p.productKey === key && p.verdict === 'never');
  if (conflict) return conflict.reason || 'Tank-mix conflict blocked by mix safety rules.';
  const protocolBlock = protocolBlockReason(allowed, {
    visitMonth: ctx.visitMonth, grassType: ctx.grassType,
    protocolCheckAvailable: ctx.protocolCheckAvailable,
    limitBlockedReasons: ctx.limitBlockedReasons.get(key) || null,
  });
  if (protocolBlock) return protocolBlock;
  if (ctx.stockCheckAvailable !== true) return 'Truck inventory check unavailable (AI Advises only).';
  if (!(ctx.inStockKeys instanceof Set) || !ctx.inStockKeys.has(key)) return 'Not in truck stock (AI Advises only).';
  if (ctx.mixCheckAvailable !== true) return 'Tank-mix safety check unavailable (AI Advises only).';
  return null;
}

function classifyCandidate(candidate, ctx) {
  if (ctx.serviceLine === 'lawn' && looksLikeBaseFertilizer(candidate)) {
    return { bucket: 'advisory', item: { reason: 'Base lawn fertilizer stays locked to your schedule and is never changed by arrival photos.', candidateName: candidate.name || candidate.key } };
  }
  const key = candidate?.key;
  const allowed = Object.hasOwn(SIGNED_SPOT_ALLOWLIST, key) ? SIGNED_SPOT_ALLOWLIST[key] : null;
  if (!allowed || allowed.service !== ctx.serviceLine) {
    return { bucket: 'advisory', item: { key, name: candidate?.name || key, reason: 'Outside owner-signed spot list (AI Advises only).' } };
  }
  const blockedReason = safetyBlockReason(key, allowed, ctx);
  if (blockedReason) return { bucket: 'advisory', item: { key, name: allowed.name, reason: blockedReason } };
  const isCurative = CURATIVE_KINDS.has(allowed.kind);
  const handPrompt = isCurative ? (HAND_CHECKS[allowed.handCheckKey] || HAND_CHECKS.fungus) : null;
  const handPassed = !isCurative || isValidHandCheck(ctx.handChecksConfirmed[key]);
  return {
    bucket: 'spot',
    item: {
      key, name: allowed.name, kind: allowed.kind, ratePer1k: allowed.ratePer1k, rateUnit: allowed.rateUnit,
      requiresHandCheck: isCurative, handCheckPrompt: handPrompt, handCheckConfirmed: handPassed,
      autoLoad: !ctx.shadowMode && handPassed,
    },
  };
}

function buildPlanContext(opts, shadowMode) {
  return {
    serviceLine: opts.serviceLine || 'lawn',
    shadowMode,
    grassType: opts.grassType ? String(opts.grassType).toLowerCase() : null,
    visitMonth: Number(opts.visitMonth) || null,
    stockCheckAvailable: opts.stockCheckAvailable === true,
    inStockKeys: opts.inStockKeys instanceof Set ? opts.inStockKeys : null,
    mixCheckAvailable: opts.mixCheckAvailable === true,
    blockedMixPairs: Array.isArray(opts.blockedMixPairs) ? opts.blockedMixPairs : [],
    protocolCheckAvailable: opts.protocolCheckAvailable === true,
    limitBlockedReasons: opts.limitBlockedReasons instanceof Map ? opts.limitBlockedReasons : new Map(),
    handChecksConfirmed: opts.handChecksConfirmed && typeof opts.handChecksConfirmed === 'object' ? opts.handChecksConfirmed : {},
  };
}

function evaluateSpotMixPlan(opts = {}) {
  const serviceLine = opts.serviceLine || 'lawn';
  const count = Number(opts.verifiedShadowCount) || 0;
  const shadowMode = count < SHADOW_STOP_THRESHOLD;
  const base = {
    mode: shadowMode ? 'shadow' : 'live',
    shadowRemaining: Math.max(0, SHADOW_STOP_THRESHOLD - count),
    baseFertilizerLocked: serviceLine === 'lawn',
  };
  const closedReason = failClosedReason({
    serviceLine, grassConfirmed: opts.grassConfirmed === true,
    hasUsableCloseUp: opts.hasUsableCloseUp === true, closeUpExif: opts.closeUpExif || null,
  });
  if (closedReason) return { ...base, failClosed: true, failClosedReason: closedReason, spotAdditions: [], advisories: [] };
  const ctx = buildPlanContext(opts, shadowMode);
  const spotAdditions = [];
  const advisories = [];
  for (const candidate of (opts.candidates || [])) {
    const res = classifyCandidate(candidate, ctx);
    if (res.bucket === 'spot') spotAdditions.push(res.item);
    else advisories.push(res.item);
  }
  return { ...base, failClosed: false, failClosedReason: null, spotAdditions, advisories };
}

module.exports = {
  SHADOW_STOP_THRESHOLD,
  MIN_HAND_CHECK_MS,
  HAND_CHECKS,
  SIGNED_SPOT_ALLOWLIST,
  isCurbZoomExif,
  isValidHandCheck,
  looksLikeBaseFertilizer,
  evaluateSpotMixPlan,
};
