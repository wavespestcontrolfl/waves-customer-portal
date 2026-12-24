// Florida pre-construction subterranean termite soil-treatment label rates
// for the products offered on the Pre-Treatment Certificate of Compliance
// (project type `pre_treatment_termite_certificate`). Used by the create-
// project form to auto-fill `concentration_pct` and `gallons_applied` from
// the treatment dimensions the tech already records.
//
// Rate basis (identical volume standard across the four soil-liquid labels):
//   - Horizontal barrier: 1 gallon of finished dilution per 10 sq ft.
//   - Vertical barrier (trench/rod): 4 gallons per 10 linear feet per foot
//     of depth.
// Concentration is each label's standard pre-construction dilution — the
// tech can overtype it when applying a label-permitted higher rate. A label
// with a Volume Adjustment Chart (LESCO Crosscheck Plus) puts its stronger
// dilution on at the chart's reduced volume, so gallons follow the typed
// concentration for it; every other product keeps the standard volume.
//
// Trelona ATBB is a bait system and Bora-Care is a direct wood treatment:
// neither has a finished-solution soil concentration or a soil gallons
// figure, so the calculator reports them as not applicable instead of
// guessing.

const HORIZONTAL_GAL_PER_SQFT = 1 / 10;
const VERTICAL_GAL_PER_LF_PER_FT_DEPTH = 4 / 10;

// The finished solution for a run of soil, or null until its feet and treatment depth are both known. The depth runs from
// grade to the top of the footing: a 6 in trench is how the soil is opened, never the depth (owner 2026-12-23).
export function soilRunGallons(linearFeet, depthFt, volumeFactor = 1) {
  return linearFeet > 0 && depthFt > 0 ? roundGallons(linearFeet * VERTICAL_GAL_PER_LF_PER_FT_DEPTH * depthFt * volumeFactor) : null;
}

export const NEEDS_DEPTH_NOTE = 'Pick the foundation type and enter the treatment depth to work out the gallons.';

// The admin product catalog seeds the bait stations as "Trelona ATBS" (and
// "Trelona ATBS Bait Station", "Trelona ATBS RFID" — the prefix match picks
// those up); 'trelona atbb' is kept as a free-text alias so either spelling
// resolves to the same not-applicable entry.
const TRELONA_BAIT_RATE = {
  label: 'Trelona ATBS',
  kind: 'bait',
  note: 'Trelona ATBS is a bait system — finished-solution concentration and gallons do not apply.',
};

export const PRETREAT_PRODUCT_RATES = {
  'termidor sc': {
    label: 'Termidor SC',
    kind: 'soil_liquid',
    concentrationPct: '0.060',
    concentrateOzPerGal: 0.8,
  },
  'taurus sc': {
    label: 'Taurus SC',
    kind: 'soil_liquid',
    concentrationPct: '0.060',
    concentrateOzPerGal: 0.8,
  },
  // The same fipronil 9.1% as Taurus (EPA 93182-23, label PDF page 9): 0.06% at 0.8 fl oz per gallon, the same volumes.
  'navigator sc': {
    label: 'Navigator SC',
    kind: 'soil_liquid',
    concentrationPct: '0.060',
    concentrateOzPerGal: 0.8,
  },
  'talstar p': {
    label: 'Talstar P',
    kind: 'soil_liquid',
    concentrationPct: '0.060',
    concentrateOzPerGal: 1.0,
  },
  // The house bifenthrin since owner 2026-11-18 (EPA 10404-120). Label pages 29-32: a 0.06% dilution for subterranean
  // termites, 1 gal per 10 sq ft horizontal and 4 gal per 10 linear ft per foot of depth.
  'lesco crosscheck plus': {
    label: 'LESCO Crosscheck Plus',
    kind: 'soil_liquid',
    concentrationPct: '0.060',
    concentrateOzPerGal: 1.0,
    // Label page 31, Volume Adjustment Chart: the 0.12% dilution goes on at half the labeled volume (0.5 gal per 10 sq ft
    // horizontal, 2 gal per 10 linear ft vertical), the same active ingredient as the 0.06% volume. The pricing engine
    // halves its 0.12% trench the same way (server/services/pricing-engine/constants.js labelHalfVolumeOzPerFinishedGallon).
    volumeAdjustment: { concentrationPct: 0.12, label: '0.12%', volumeFactor: 0.5, concentrateOzPerGal: 2.0 },
  },
  'premise 2': {
    label: 'Premise 2',
    kind: 'soil_liquid',
    concentrationPct: '0.050',
  },
  'trelona atbs': TRELONA_BAIT_RATE,
  'trelona atbb': TRELONA_BAIT_RATE,
  'bora-care': {
    label: 'Bora-Care',
    kind: 'wood_treatment',
    note: 'Bora-Care is a direct wood treatment (1:1 dilution) — soil concentration and gallons do not apply.',
  },
};

export function lookupPretreatProduct(productName) {
  const key = String(productName || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!key) return null;
  if (PRETREAT_PRODUCT_RATES[key]) return PRETREAT_PRODUCT_RATES[key];
  // Catalog entries often carry a formulation suffix ("Termidor SC 20 oz") —
  // match on a leading product name so those still resolve.
  for (const [name, rate] of Object.entries(PRETREAT_PRODUCT_RATES)) {
    if (key.startsWith(`${name} `)) return rate;
  }
  return null;
}

// "1,500 sq ft" / "220 LF" / "1.5" / ".5" → 1500 / 220 / 1.5 / 0.5. Returns
// null when the field is blank or holds no leading number worth trusting.
function parseMeasure(value) {
  const raw = String(value ?? '').replace(/,/g, '').trim();
  if (!raw) return null;
  const match = raw.match(/-?(?:\d+(?:\.\d+)?|\.\d+)/);
  if (!match) return null;
  const n = Number(match[0]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

// The depth field is labeled feet, but the label-standard trench is 6 inches
// and techs write it that way — "6 in", '6"', "6-inch" convert to feet; a
// bare number or an explicit ft stays feet.
function parseDepthFt(value) {
  const n = parseMeasure(value);
  if (n == null) return null;
  return /\d[\s-]*(?:"|in\b|inch)/i.test(String(value)) ? n / 12 : n;
}

// The concentration the certificate prints, read the way its issuer reads
// it (server/services/new-construction-warranty.js withoutUnit and the
// amount check): a value naming "%" prints its one number ("0.12% dilution"
// → 0.12), and a value without "%" must be a plain number ("0.12", ".12").
// Anything else ("0.12 fl oz/gal", a range) cannot be issued → null, so it
// never takes a chart's reduced volume.
function parsePercent(value) {
  const raw = String(value ?? '').trim();
  const numbers = raw.match(/(\d{1,3}(,\d{3})+|\d+)(\.\d+)?|\.\d+/g) || [];
  const printed = raw.includes('%') && numbers.length === 1 ? numbers[0] : raw;
  return printed && /^(\d{1,3}(,\d{3})+|\d+)?(\.\d+)?$/.test(printed) ? Number(printed.replace(/,/g, '')) : null;
}

function roundGallons(value) {
  return Math.round(value * 10) / 10;
}

function formatGallons(value) {
  const rounded = roundGallons(value);
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

/**
 * computePretreatChemistry — derive the certificate's finished-solution
 * concentration and gallons from the product + treatment dimensions.
 *
 * Returns one of:
 *   { status: 'unknown_product' }
 *     — product blank or not in the rate table; nothing to auto-fill.
 *   { status: 'not_applicable', kind, note }
 *     — bait / wood-treatment product; concentration & gallons don't apply.
 *   { status: 'ok', concentrationPct, gallons, gallonsText,
 *     horizontalGallons, verticalGallons, needsDepth, volumeAdjusted, note }
 *     — soil liquid. `gallons` is null when neither sq ft nor linear feet
 *       is filled in yet (concentration still applies). `needsDepth` is
 *       true when linear feet were given without both a foundation type and
 *       a treatment depth: there are no gallons until both are in. The returned
 *       `concentrationPct` is always the label standard (the value the forms
 *       auto-fill). The `concentrationPct` input is the dilution the form
 *       holds now: when it is the stronger dilution of the product's Volume
 *       Adjustment Chart, `volumeAdjusted` is true and the gallons are the
 *       chart's reduced volume.
 */
function computeConcentrateInfo(product, gallons, volumeAdjusted, concentrationPct) {
  const enteredPct = parsePercent(concentrationPct);
  const standardPct = parsePercent(product.concentrationPct);
  let ozPerGal = null;
  if (volumeAdjusted) {
    ozPerGal = product.volumeAdjustment?.concentrateOzPerGal ?? null;
  } else if (enteredPct == null || enteredPct === standardPct) {
    ozPerGal = product.concentrateOzPerGal ?? null;
  }
  const concentrateOz = gallons != null && ozPerGal > 0 ? roundGallons(gallons * ozPerGal) : null;
  const concentrateNote = concentrateOz != null ? `~${formatGallons(concentrateOz)} fl oz concentrate at ${ozPerGal} fl oz/gal` : null;
  return { concentrateOz, concentrateNote };
}

export function computePretreatChemistry({ productName, squareFootage, linearFeet, foundationType, trenchDepthFt, concentrationPct } = {}) {
  const product = lookupPretreatProduct(productName);
  if (!product) return { status: 'unknown_product' };
  if (product.kind !== 'soil_liquid') {
    return { status: 'not_applicable', kind: product.kind, note: product.note };
  }

  const sqFt = parseMeasure(squareFootage);
  const lf = parseMeasure(linearFeet);
  const depth = parseDepthFt(trenchDepthFt);
  const needsDepth = Boolean(lf && !(depth && foundationType));
  const adjustment = product.volumeAdjustment;
  const volumeAdjusted = adjustment?.concentrationPct === parsePercent(concentrationPct);
  const volumeFactor = volumeAdjusted ? adjustment.volumeFactor : 1;
  const chartNote = volumeAdjusted ? `, the label's ${adjustment.label} volume adjustment` : '';

  const horizontalGallons = roundGallons(sqFt * HORIZONTAL_GAL_PER_SQFT * volumeFactor);
  const verticalGallons = needsDepth ? 0 : soilRunGallons(lf, depth, volumeFactor) || 0;
  const gallons = needsDepth ? null : roundGallons(horizontalGallons + verticalGallons) || null;
  const { concentrateOz, concentrateNote } = computeConcentrateInfo(product, gallons, volumeAdjusted, concentrationPct);

  const baseNote = needsDepth ? NEEDS_DEPTH_NOTE : [
    sqFt && `${formatGallons(horizontalGallons)} gal horizontal (${formatGallons(10 * HORIZONTAL_GAL_PER_SQFT * volumeFactor)} gal / 10 sq ft${chartNote})`,
    lf && `${formatGallons(verticalGallons)} gal vertical (${formatGallons(10 * VERTICAL_GAL_PER_LF_PER_FT_DEPTH * volumeFactor)} gal / 10 LF per ft of depth${chartNote})`,
  ].filter(Boolean).join(' + ');
  const gallonsAutoNote = baseNote && [`${baseNote}.`, concentrateNote && `(${concentrateNote})`].filter(Boolean).join(' ');

  return {
    status: 'ok',
    concentrationPct: product.concentrationPct,
    gallons,
    gallonsText: gallons == null ? '' : formatGallons(gallons),
    concentrateOz,
    concentrateNote,
    gallonsAutoNote,
    horizontalGallons,
    verticalGallons,
    needsDepth,
    volumeAdjusted,
    note: baseNote,
  };
}
