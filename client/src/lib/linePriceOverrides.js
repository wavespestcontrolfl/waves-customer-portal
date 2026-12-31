// Per-line operator price overrides and upward-only price raises for the admin
// estimate builder (owner rulings 2026-10-09 & 2026-12-19).
//
// Gate off: legacy one-time/specialty overrides send `{ [service]: { price, reason } }`.
// Gate on (`estimate.priceRaiseAvailable === true`): upward-only raises across
// recurring, termite install, and one-time/specialty lines send
// `{ [service]: { raiseAmount, reason } }`. Lowering prices stays in Discounts.

export const PRICE_RAISE_REASON_PRESETS = [
  "Heavy pressure / extra labor",
  "Hard access / heavy landscaping",
  "Large or specialty scope",
  "Market opportunity",
];

function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function parsePositiveNumber(value) {
  if (value === undefined || value === null || value === "") return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

function nonEmptyTrimmed(value) {
  return value !== undefined && value !== null ? String(value).trim() : "";
}

function pushUniqueLine(out, seen, row) {
  if (!row || !row.service || seen.has(row.service)) return;
  if (!(row.price > 0) || !(row.enginePrice > 0)) return;
  seen.add(row.service);
  out.push(row);
}

// Legacy one-time / specialty lines stamped `priceOverridable` by the engine.
export function overridableLines(estimate) {
  const oneTime = Array.isArray(estimate?.oneTime?.items) ? estimate.oneTime.items : [];
  const specialty = Array.isArray(estimate?.specItems) ? estimate.specItems : [];
  const seen = new Set();
  const out = [];
  for (const item of [...oneTime, ...specialty]) {
    if (item?.priceOverridable !== true) continue;
    const price = Number(item.price);
    pushUniqueLine(out, seen, {
      service: nonEmptyTrimmed(item.service),
      name: item.name || item.service,
      price,
      enginePrice: item.priceOverridden ? Number(item.enginePrice ?? item.engineTotal) : price,
      priceOverridden: item.priceOverridden === true,
      reason: item.priceOverrideReason || "",
    });
  }
  return out;
}

function toRaiseRow(service, name, item, price, enginePrice, defaultUnit) {
  return {
    service: nonEmptyTrimmed(service),
    name: name || service,
    unit: item.priceRaiseUnit || defaultUnit,
    price,
    enginePrice,
    priceOverridden: item.priceOverridden === true,
    priceRaised: item.priceRaised === true,
    raiseAmount: item.priceRaised ? Number(item.priceRaiseAmount) : 0,
    reason: item.priceOverrideReason || "",
  };
}

function appendRecurringRaisableLines(estimate, out, seen) {
  const recurring = Array.isArray(estimate?.recurring?.services) ? estimate.recurring.services : [];
  for (const item of recurring) {
    if (item?.priceRaisable !== true) continue;
    const perApp = Number(item.perTreatment ?? item.perApp ?? item.perVisit);
    const enginePerApp = item.priceRaised ? Number(item.enginePerApp) : perApp;
    pushUniqueLine(out, seen, toRaiseRow(item.service, item.displayName || item.name, item, perApp, enginePerApp, "per_application"));
  }
}

function appendPalmRaisableLine(estimate, out, seen) {
  const palm = estimate?.results?.injection;
  if (palm?.priceRaisable !== true) return;
  const perApp = Number(palm.perVisit);
  const enginePerApp = palm.priceRaised ? Number(palm.enginePerApp) : perApp;
  pushUniqueLine(out, seen, toRaiseRow("palm_injection", palm.treatmentLabel || "Palm Injection", palm, perApp, enginePerApp, "per_application"));
}

function appendOneTimeRaisableLines(estimate, out, seen) {
  const items = [
    ...(Array.isArray(estimate?.oneTime?.items) ? estimate.oneTime.items : []),
    ...(Array.isArray(estimate?.specItems) ? estimate.specItems : []),
  ];
  for (const item of items) {
    if (item?.priceRaisable !== true && item?.priceOverridable !== true) continue;
    const price = Number(item.price);
    const enginePrice = (item.priceRaised || item.priceOverridden) ? Number(item.enginePrice ?? item.engineTotal) : price;
    pushUniqueLine(out, seen, toRaiseRow(item.service, item.name, item, price, enginePrice, "one_time"));
  }
}

// All priced lines on a generated estimate that accept an upward price raise:
// recurring services, palm injection, termite installation, one-time, specialty.
export function raisableLines(estimate) {
  const seen = new Set();
  const out = [];
  appendRecurringRaisableLines(estimate, out, seen);
  appendPalmRaisableLine(estimate, out, seen);
  appendOneTimeRaisableLines(estimate, out, seen);
  return out;
}

export function formatRaiseUnitSuffix(unit) {
  if (unit === "per_application") return "/ app";
  if (unit === "installation") return "install";
  return "";
}

// Resolves the current typed raise amount for one row in the Raise Price card.
export function resolveDraftRaise(entry, line) {
  const rawPrice = nonEmptyTrimmed(entry?.price);
  if (rawPrice !== "") {
    const typed = Number(rawPrice);
    if (!Number.isFinite(typed)) return { active: true, error: `Enter a valid dollar amount for ${line.name}.`, raiseAmount: null };
    const delta = roundMoney(typed - Number(line.enginePrice));
    if (delta < 0.01) {
      return {
        active: true,
        error: `Must be higher than $${Number(line.enginePrice).toFixed(2)}. Use Discounts to lower a price.`,
        raiseAmount: null,
      };
    }
    return { active: true, error: null, raiseAmount: delta, newPrice: roundMoney(typed) };
  }
  const storedRaise = parsePositiveNumber(entry?.raiseAmount);
  if (!storedRaise) return { active: false, error: null, raiseAmount: null, newPrice: null };
  return {
    active: true,
    error: null,
    raiseAmount: roundMoney(storedRaise),
    newPrice: roundMoney(Number(line.enginePrice) + storedRaise),
  };
}

function buildPositiveRaiseAmount(rawRaise, label, reason) {
  const parsed = parsePositiveNumber(rawRaise);
  if (!parsed || roundMoney(parsed) < 0.01) {
    return { error: `${label}: Price edits can only raise a price. Use Discounts to lower a price.` };
  }
  if (!reason) return { error: `Enter an internal reason for ${label}.` };
  return { value: { raiseAmount: roundMoney(parsed), reason } };
}

function buildRaisePayloadEntry(entry, { label, reason, line, raiseMode }) {
  const rawPrice = nonEmptyTrimmed(entry.price);
  const rawRaise = nonEmptyTrimmed(entry.raiseAmount);
  if (!rawPrice && !rawRaise) return { skip: true };
  if (rawPrice && line) {
    const check = resolveDraftRaise(entry, line);
    if (check.error) return { error: `${label}: ${check.error}` };
    if (!reason) return { error: `Enter an internal reason for ${label}.` };
    return { value: { raiseAmount: check.raiseAmount, reason } };
  }
  if (rawRaise) return buildPositiveRaiseAmount(entry.raiseAmount, label, reason);
  const parsedPrice = parsePositiveNumber(rawPrice);
  if (!parsedPrice) {
    return { error: `Price override for ${label} must be a positive dollar amount — clear it to use the engine price.` };
  }
  if (raiseMode && !reason) return { error: `Enter an internal reason for ${label}.` };
  return { value: { price: roundMoney(parsedPrice), reason } };
}

function buildLegacyPayloadEntry(entry, { label, reason }) {
  const rawPrice = nonEmptyTrimmed(entry.price);
  if (!rawPrice) return { skip: true };
  const price = parsePositiveNumber(rawPrice);
  if (!price) {
    return { error: `Price override for ${label} must be a positive dollar amount — clear it to use the engine price.` };
  }
  return { value: { price, reason } };
}

function buildSingleOverrideEntry(service, entry, { lineByService, raiseMode }) {
  if (!entry || typeof entry !== "object") return { skip: true };
  const line = lineByService.get(service);
  const label = entry.name || line?.name || service;
  const reason = nonEmptyTrimmed(entry.reason);
  const useRaise = raiseMode || nonEmptyTrimmed(entry.raiseAmount) !== "";
  return useRaise
    ? buildRaisePayloadEntry(entry, { label, reason, line, raiseMode })
    : buildLegacyPayloadEntry(entry, { label, reason });
}

// The box in the estimate tool that puts each repeating service on the estimate.
const REPEATING_BOX = {
  pest_control: "svcPest", lawn_care: "svcLawn", mosquito: "svcMosquito",
  tree_shrub: "svcTs", palm_injection: "svcInjection", rodent_bait: "svcRodentBait",
};

// A raise goes with its service: one left behind after the box is cleared has no row to clear it, and the save refuses it.
export function raisesForSelected(entries, form) {
  return Object.fromEntries(Object.entries(entries || {}).filter(([service]) => {
    const box = REPEATING_BOX[service];
    return !box || Boolean(form?.[box]);
  }));
}

// Builds the `options.linePriceOverrides` payload for `/calculate-estimate`.
// When `raiseMode` is true (or entries carry `raiseAmount`), emits upward-only
// `{ raiseAmount, reason }` entries with client-side raise-only + reason checks.
export function buildLinePriceOverridesPayload(entries, { raiseMode = false, lines = [] } = {}) {
  const payload = {};
  const lineByService = new Map((lines || []).map((l) => [l.service, l]));
  const mapEntries = entries && typeof entries === "object" ? Object.entries(entries) : [];
  for (const [service, entry] of mapEntries) {
    const built = buildSingleOverrideEntry(service, entry, { lineByService, raiseMode });
    if (built.error) return { payload: null, error: built.error };
    if (!built.skip) payload[service] = built.value;
  }
  return { payload: Object.keys(payload).length ? payload : null, error: null };
}
