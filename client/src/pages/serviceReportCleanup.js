// The pure helpers behind the simple report's cleanup items (rate basis,
// repeated sentences, the trouble-spot photo).

// The words after the slash of a stored rate unit ("lb/1000sf" is lb per
// 1,000 sq ft). A basis not listed here is not guessed at.
const BASIS_WORDS = {
  '1000sf': 'per 1,000 sq ft',
  '100sf': 'per 100 sq ft',
  acre: 'per acre',
  gal: 'per gal',
  '100gal': 'per 100 gal',
  '50ft': 'per 50 ft',
  '15ft': 'per 15 ft',
  '20ft': 'per 20 ft',
  spot: 'per spot',
  palm: 'per palm',
  station: 'per station',
  placement: 'per placement',
  'inch dbh': 'per inch of trunk width',
};

// A bare weight or volume unit on a record with a square-foot area is a rate per
// 1,000 sq ft: the convention every rate reader in the server follows
// (area-addon-governed-rate.js splitRateUnit).
const PER_1000_BARE_UNITS = new Set(['oz', 'fl_oz', 'lb', 'g', 'ml', 'gal']);

const unitWords = (unit) => String(unit || '').replace(/_/g, ' ').trim();

// "10.000" -> "10", "0.49" -> "0.49"; units come through as snake_case
// ("fl_oz") from the application record.
export function fmtAmount(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return String(value || '').trim();
  return String(parseFloat(num.toFixed(3)));
}

export function fmtUnit(unit) {
  return unitWords(unit);
}

/**
 * The words that say what a product's rate is per ("4.04 lb per 1,000 sq ft"),
 * or null when the record does not say: the caller then prints the rate as it
 * always did. `amount` is the rate already formatted.
 */
export function rateWithBasis(app, amount) {
  const raw = String(app?.rateUnit || '').trim().toLowerCase();
  if (!raw || !amount) return null;
  const slash = raw.indexOf('/');
  if (slash > 0) {
    const basis = BASIS_WORDS[raw.slice(slash + 1)];
    return basis ? `${amount} ${unitWords(raw.slice(0, slash))} ${basis}` : null;
  }
  if (PER_1000_BARE_UNITS.has(raw) && app.areaUnit === 'sqft') return `${amount} ${unitWords(raw)} per 1,000 sq ft`;
  return null;
}

// Formatted application rate shared by the PDF document and web report
// ("4.5 lb per 1,000 sq ft", "0.625 fl oz per gal"), or null when incomplete.
export function formatApplicationRate(app) {
  if (!(app?.rate && app?.rateUnit)) return null;
  const amount = fmtAmount(app.rate);
  if (!amount) return null;
  return rateWithBasis(app, amount) || `${amount} ${fmtUnit(app.rateUnit)}`;
}

// Formatted applied total shared by the PDF document and web report
// ("2.5 fl oz"), or null when incomplete.
export function formatApplicationTotal(app) {
  if (!(app?.totalAmount && app?.amountUnit)) return null;
  const amount = fmtAmount(app.totalAmount);
  const unit = fmtUnit(app.amountUnit);
  return amount && unit ? `${amount} ${unit}` : null;
}

export function formatLabeledFact(label, value) {
  return value ? `${label}: ${value}` : null;
}

// Case, quote style, punctuation and spacing do not make a sentence new.
const plain = (text) => String(text || '')
  .toLowerCase()
  .replace(/['‘’]/g, '')
  .replace(/[^a-z0-9%]+/g, ' ')
  .trim();

/**
 * The technician paragraph when it adds something the summary does not already say, else ''.
 * Every sentence already in the summary -> '' (the section does not print); otherwise the
 * whole paragraph comes back unchanged, word for word.
 */
export function techTextBeyondSummary(techText, summaryParagraphs) {
  const summary = plain((summaryParagraphs || []).join(' '));
  const text = String(techText || '');
  const addsText = text
    .split(/(?<=[.!?])\s+/)
    .some((sentence) => plain(sentence) && !summary.includes(plain(sentence)));
  return addsText ? text : '';
}

/** True for a photo the lawn photo set labels "Trouble spot". */
export const isTroubleSpotPhoto = (photo) => /^\s*trouble spot\b/i.test(String(photo?.caption || photo?.label || ''));

/**
 * True when two bullets say the same sentence (case, quote style, punctuation and spacing aside).
 * "What we found" printed one pest summary sentence twice: once as the detail of the protection
 * status line and again as the defense block's own summary bullet. Both come from one source.
 */
export const sameSentence = (a, b) => {
  const left = plain(a);
  return left !== '' && left === plain(b);
};
