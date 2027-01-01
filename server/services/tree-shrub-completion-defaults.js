const { etCalendarDayOf, parseETDateTime } = require('../utils/datetime-et');
const { inferTreeShrubOrdinanceZone, isSummerBlackoutForZone } = require('./tree-shrub-closeout');

const PALM = /(?:8[-–]0[-–]12|8[-–]2[-–]12|palm.*fertili|fertili.*palm|\b510513\b)/i;
const PALM_ZERO_N_LEGACY = /^LESCO\s+0[-–]0[-–]16$/i;
// The bed and tree fertilizer (LESCO 13-0-13, label read 2026-10-22). Its bag is titled "Palm & Tropical", so the
// palm pattern above can match its name; it is a separate product with its own due rule and never a palm feeding.
const ORNAMENTAL_13_0_13 = /\b13[-–]0[-–]13\b/;
const ORNAMENTAL_MAX_PER_YEAR = 2;
const ORNAMENTAL_MIN_MONTHS_APART = 5;
// Quali-Pro T/I is Snapshot's generic: one bed's doses of either count together.
const SNAPSHOT = /\b(?:snapshot|quali-?pro\s*t\/i)\b/i;
// The bed weed granule, LESCO Stonewall 0.43% 0-0-8 (bag label): 8.01 lb per 1,000 sq ft a calendar year, 112 days apart. Waves puts
// down 4 lb, twice in 12 months. Its visits land on the same weekday, so the 12 months get the palm feeding's 7 days.
const STONEWALL = /^lesco stonewall 0\.43% 0-0-8\b/i;
const STONEWALL_LIMIT = { lbPer1000: 4, maxPerYear: 2, minDaysApart: 112, maxLbPer1000: 8.01 };
const PRODUCT_OF = { snapshot: SNAPSHOT, f13013: ORNAMENTAL_13_0_13, stonewall: STONEWALL };
const isPalmFood = name => !ORNAMENTAL_13_0_13.test(name) && (PALM.test(name) || PALM_ZERO_N_LEGACY.test(name.trim()));
const MAX_SNAPSHOT_LB_PER_1000 = 600 / 43.56;
// The rate the program puts down (owner 2026-12-28). The label's middle rate, 150 lb an acre, is printed as 3.45 lb per
// 1,000 sq ft; four rounds of that rounded figure are 13.8 lb, just over the label's 600 lb an acre (13.77 lb) in 12 months.
const SNAPSHOT_PROGRAM_LB_PER_1000 = 3.4;

// Calendar dates are compared at UTC noon, independent of server TZ/DST.
function dayNumber(value) {
  if (value == null || value === '') return NaN;
  try {
    const day = etCalendarDayOf(value);
    return day ? Date.parse(`${day}T12:00:00Z`) / 86400000 : NaN;
  } catch { return NaN; }
}

function monthsAfter(value, count) {
  const [year, month, day] = etCalendarDayOf(value).split('-').map(Number);
  const next = new Date(Date.UTC(year, month - 1 + count, 1, 12));
  const lastDay = new Date(Date.UTC(year, month + count, 0, 12)).getUTCDate();
  next.setUTCDate(Math.min(day, lastDay));
  return next.getTime() / 86400000;
}

// One palm-spacing rule for every completion surface (full form defaults
// and Fast Complete warnings): a feeding is too soon until 7 days before three
// calendar months after the last one (owner 2026-12-24: visits land on the same
// weekday 91 days apart, and three months can be 92 days). The 4-a-year limit
// reads its 12 months with the same 7 days, and never allows five in one calendar year: the
// approved change says a fifth feeding must not wait only because the first was 51 weeks ago. The longest three-month span is 92
// days, so a history read needs no further lookback than this.
const PALM_EARLY_DAYS = 7;
const PALM_SPACING_LOOKBACK_DAYS = 92;
// Days before 12 months are up when an application stops counting toward the yearly number.
const EARLY_DAYS = { f8012: PALM_EARLY_DAYS, f0016: PALM_EARLY_DAYS, stonewall: PALM_EARLY_DAYS, snapshot: 0, f13013: 0 };
function palmFeedingTooSoon(lastApplicationDate, visitDate) {
  const today = dayNumber(visitDate);
  if (!Number.isFinite(today) || !Number.isFinite(dayNumber(lastApplicationDate))) return false;
  return today < monthsAfter(lastApplicationDate, 3) - PALM_EARLY_DAYS;
}

// lb/1,000 sq ft for one recorded granule application (`noArea`: what a total with no bed area counts as). The full form saves
// the rate; Fast Complete saves only the applied total (and the bed area when
// known), so derive the rate from total ÷ area, or reserve the label maximum
// when the area is missing. A row with neither a rate nor an amount stays
// unreviewable.
const SNAPSHOT_LABEL_MAX_LB_PER_1000 = 4.6;
function granuleRatePer1000(row, noArea = SNAPSHOT_LABEL_MAX_LB_PER_1000) {
  const unit = String(row.rate_unit || '').toLowerCase().replace(/[\s,]/g, '');
  const rate = Number(row.application_rate);
  if (row.application_rate != null && row.application_rate !== '') {
    return ['lb', 'lb/1000sf', 'lb/1000sqft', 'lb/1000ft2'].includes(unit) && Number.isFinite(rate) && rate > 0 ? rate : null;
  }
  const total = Number(row.total_amount);
  const totalUnit = String(row.amount_unit || '').toLowerCase().replace(/\s|\./g, '');
  if (!['lb', 'lbs'].includes(totalUnit) || !Number.isFinite(total) || total <= 0) return null;
  const area = Number(row.area_value);
  const areaUnit = String(row.area_unit || '').toLowerCase().replace(/\s|\./g, '');
  if (Number.isFinite(area) && area > 0 && ['sqft', 'sf', 'ft2'].includes(areaUnit)) return (total / area) * 1000;
  return noArea;
}

function stonewallDueReason(annual, scheduledDate) {
  const { lbPer1000, maxPerYear, minDaysApart, maxLbPer1000 } = STONEWALL_LIMIT;
  if (annual.length >= maxPerYear) return 'Two Stonewall applications are already recorded in the past year.';
  if (annual.some(row => dayNumber(scheduledDate) - dayNumber(row.application_date) < minDaysApart)) return 'Stonewall was applied less than 112 days ago.';
  const yearOf = value => etCalendarDayOf(value).slice(0, 4);
  const thisYear = annual.filter(row => yearOf(row.application_date) === yearOf(scheduledDate));
  const rates = thisYear.map(row => granuleRatePer1000(row, null));
  if (rates.includes(null)) return 'Review prior Stonewall rates before adding another application.';
  return rates.reduce((sum, rate) => sum + rate, lbPer1000) > maxLbPer1000 ? 'Another Stonewall round would go over the label’s yearly limit.' : null;
}

// `zone` is the property's ordinance zone, as tree-shrub-closeout.js reads it (inferTreeShrubOrdinanceZone). The 13-0-13
// June 1 to Sept. 30 hold applies where the closeout's N/P blackout does: Sarasota, Manatee and an unknown zone (the
// conservative default). North Port landscape plants are route-gated separately and are not in this blackout.
function treeShrubDueReason(key, history, scheduledDate, propertyId, zone = 'other_unknown') {
  const today = dayNumber(scheduledDate);
  if (!Number.isFinite(today) || !propertyId) return 'Confirm the service property and visit date.';
  const ornamental = key === 'f13013';
  if (ornamental && isSummerBlackoutForZone(etCalendarDayOf(scheduledDate), zone)) return '13-0-13 holds nitrogen, so it is not allowed June 1 to September 30.';
  const matches = name => (PRODUCT_OF[key] ? PRODUCT_OF[key].test(name) : isPalmFood(name));
  // Only the past 12 months can affect a due decision. An older row (even an
  // unlinked one) never holds a suggestion; an undated row still does.
  const relevant = history.filter(row => matches(row.product_name || '') &&
    (!row.property_id || String(row.property_id) === String(propertyId)) &&
    !(Number.isFinite(dayNumber(row.application_date)) && today >= monthsAfter(row.application_date, 12)));
  if (relevant.some(row => !row.property_id || !Number.isFinite(dayNumber(row.application_date)))) {
    return 'Review application history with an unconfirmed property or date.';
  }
  // Future/same-day records also suppress a suggestion; never infer a due
  // product by silently dropping a conflicting application date.
  if (relevant.some(row => dayNumber(row.application_date) >= today)) return 'An application is already recorded on or after this visit.';
  const earlyDays = EARLY_DAYS[key];
  // A palm feeding 51 weeks old no longer counts toward the four, unless it was in this same calendar year.
  const nextNewYear = value => dayNumber(`${Number(etCalendarDayOf(value).slice(0, 4)) + 1}-01-01`);
  const annual = relevant.filter(row => today < Math.max(monthsAfter(row.application_date, 12) - earlyDays, nextNewYear(row.application_date)));
  if (ornamental) {
    if (annual.length >= ORNAMENTAL_MAX_PER_YEAR) return 'Two 13-0-13 applications are already recorded in the past year.';
    if (annual.some(row => today < monthsAfter(row.application_date, ORNAMENTAL_MIN_MONTHS_APART))) return 'The last 13-0-13 application was less than five months ago.';
    return null;
  }
  if (key === 'stonewall') return stonewallDueReason(annual, scheduledDate);
  if (annual.length >= 4) return 'Four applications are already recorded in the past year.';
  if (key === 'snapshot') {
    if (annual.some(row => today - dayNumber(row.application_date) < 60)) return 'Snapshot was applied less than 60 days ago.';
    const quarter = value => { const d = etCalendarDayOf(value); return `${d.slice(0, 4)}-${Math.floor((Number(d.slice(5, 7)) - 1) / 3)}`; };
    if (annual.some(row => quarter(row.application_date) === quarter(scheduledDate))) return 'Snapshot is already recorded for this quarter.';
    let total = 0;
    for (const row of annual) {
      const rate = granuleRatePer1000(row);
      if (rate == null) return 'Review prior Snapshot rates before adding another application.';
      total += rate;
    }
    if (total + SNAPSHOT_PROGRAM_LB_PER_1000 > MAX_SNAPSHOT_LB_PER_1000) return 'Another Snapshot round would go over the label’s 12-month limit.';
  } else if (annual.some(row => palmFeedingTooSoon(row.application_date, scheduledDate))) {
    return 'The last palm feeding was less than three months ago.';
  }
  return null;
}

// Both plans feed palms 3 times a year (owner 2027-01-01), so the 4-visit plan's winter visit puts none down.
const WINTER_MONTHS = ['12', '01', '02'];
function winterPalmHold(key, scheduled) {
  if (!['f8012', 'f0016'].includes(key) || scheduled.recurring_pattern !== 'quarterly') return null;
  return WINTER_MONTHS.includes(etCalendarDayOf(scheduled.scheduled_date).slice(5, 7)) ? 'No palm food at the winter visit on the 4-visit plan.' : null;
}

// The customer's recorded applications, in the shape treeShrubDueReason reads. Uses the existing closeout ledger. A
// missing table/read is an unavailable history, never proof that the property has had no applications.
// `excludeRecordId` leaves out the closeout being judged (it is already in the ledger when the check runs after the save).
async function loadTreeShrubApplicationHistory({ db, scheduled, excludeRecordId = null }) {
  const query = db('property_application_history as history')
    .leftJoin('service_records as record', 'record.id', 'history.service_record_id')
    .leftJoin('scheduled_services as visit', 'visit.id', 'record.scheduled_service_id')
    .leftJoin('service_products as applied', 'applied.id', 'history.service_product_id')
    .leftJoin('products_catalog as product', 'product.id', 'history.product_id')
    .where('history.customer_id', scheduled.customer_id).whereNull('history.retracted_at');
  if (excludeRecordId) query.where((q) => q.whereNull('history.service_record_id').orWhereNot('history.service_record_id', excludeRecordId));
  const history = await query
    .select('history.application_date', 'history.application_rate', 'history.rate_unit', 'history.property_id as ledger_property_id', 'visit.property_id',
      'product.name as catalog_name', 'applied.product_name',
      'applied.total_amount', 'applied.amount_unit', 'applied.area_value', 'applied.area_unit');
  // The treated property is the one frozen on the ledger row; only a legacy row without one falls back to
  // its visit's property (which a later address correction can change).
  return history.map(row => ({ ...row, property_id: row.ledger_property_id || row.property_id, product_name: row.product_name || row.catalog_name }));
}

const UNIDENTIFIED_PRODUCT_REASON = 'Review an application with an unidentified product.';
// Only the past 12 months can affect a due decision (treeShrubDueReason's own window): an old unidentified row never holds a
// suggestion or flags a new feeding; an undated one still does.
function hasUnidentifiedApplication(normalized, scheduled, visitDate = scheduled.scheduled_date) {
  const today = dayNumber(visitDate);
  return normalized.some(row => !row.product_name && (!row.property_id || row.property_id === scheduled.property_id) &&
    !(Number.isFinite(today) && Number.isFinite(dayNumber(row.application_date)) && today >= monthsAfter(row.application_date, 12)));
}

// New plans leave the bed weed barrier out: bed weeds are their own service (owner 2027-01-01). A customer whose shrub visits
// were already on the schedule, on their own or added to another visit, keeps it at the same price.
const BARRIER_PLANS_BEFORE = '2027-01-02T00:00';
async function planHasBedBarrier(db, scheduled) {
  const booked = (query, name, table) => query.where(`${table}.${name}`, 'ilike', '%shrub%').where(`${table}.created_at`, '<', parseETDateTime(BARRIER_PLANS_BEFORE));
  const visit = await booked(db('scheduled_services').where({ customer_id: scheduled.customer_id }), 'service_type', 'scheduled_services').first('id');
  if (visit) return true;
  return !!await booked(db('scheduled_service_addons').leftJoin('scheduled_services', 'scheduled_services.id', 'scheduled_service_addons.scheduled_service_id')
    .where('scheduled_services.customer_id', scheduled.customer_id), 'service_name', 'scheduled_service_addons').first('scheduled_service_addons.id');
}

/** What is due today, and what is held and why. `bedBarrier`: planHasBedBarrier, when the caller has read it. */
async function filterTreeShrubDefaults({ db, scheduled, entries: listed, bedBarrier, zone = inferTreeShrubOrdinanceZone(scheduled) }) {
  const barrier = bedBarrier ?? await planHasBedBarrier(db, scheduled);
  const entries = listed.filter(entry => barrier || entry.treeShrubKey !== 'snapshot');
  const normalized = await loadTreeShrubApplicationHistory({ db, scheduled });
  if (hasUnidentifiedApplication(normalized, scheduled)) {
    return { entries: [], holds: entries.map(entry => ({ name: entry.name, reason: UNIDENTIFIED_PRODUCT_REASON })) };
  }
  const allowed = [], holds = [];
  for (const entry of entries) {
    if (!['snapshot', 'f8012', 'f0016', 'f13013', 'stonewall'].includes(entry.treeShrubKey)) continue;
    const reason = treeShrubDueReason(entry.treeShrubKey, normalized, scheduled.scheduled_date, scheduled.property_id, zone) || winterPalmHold(entry.treeShrubKey, scheduled);
    if (reason) holds.push({ name: entry.name, reason });
    else allowed.push(entry);
  }
  return { entries: allowed, holds };
}

module.exports = {
  SNAPSHOT_PROGRAM_LB_PER_1000, STONEWALL, STONEWALL_LIMIT, treeShrubDueReason, filterTreeShrubDefaults, planHasBedBarrier, palmFeedingTooSoon, PALM_SPACING_LOOKBACK_DAYS,
  loadTreeShrubApplicationHistory, hasUnidentifiedApplication, UNIDENTIFIED_PRODUCT_REASON, ORNAMENTAL_13_0_13,
};
