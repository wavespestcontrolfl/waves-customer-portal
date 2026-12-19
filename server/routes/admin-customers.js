const {
  applyCustomerNameOrder,
  applyCustomerSearchFilter,
  applyStableCustomerOrder,
  customerSearchTerms,
  matchedHomeAddressSql,
  resolveMatchedContact,
} = require('../services/customer-list-search');
const express = require('express');
const Joi = require('joi');
const { normalizeContactRole } = require('../constants/contact-roles');
const { canonicalStoredPropertyType } = require('../services/pricing-engine/commercial-helpers');
const router = express.Router();
const db = require('../models/db');
const { LIFETIME_REVENUE_SQL, lifetimeRevenueFor } = require('../services/customer-lifetime-revenue');
const { technicianCurrentVisitFilter, technicianServicesCustomer } = require('../services/technician-visit-scope');
const LeadScorer = require('../services/lead-scorer');
const { adminAuthenticate, requireTechOrAdmin, requireAdmin } = require('../middleware/admin-auth');
const logger = require('../services/logger');
const { findSoundAlikeCustomers, shouldSearchSoundAlike } = require('../services/customer-name-search');
const { stageLifecycleStamps } = require('../services/customer-stages');
const { normalizeChurnReasonCode } = require('../services/churn-reason-map');
const LifecycleGuard = require('../services/customer-lifecycle-guard');
const { summarizeLedgerRows } = require('../services/nutrient-ledger');
const { etDateString } = require('../utils/datetime-et');
const { validateSodLaidOn, resolveSodRecord, NEW_SOD_COLUMNS, SOD_AREA_MAX } = require('../services/lawn-sod-holds');
const { buildNewSodSummary } = require('../services/lawn-sod-form-summary');
const { lastPreEmergentBlock } = require('../services/lawn-last-pre-emergent');
const { invoiceOverdueSql } = require('../services/collections/account-anchor');
const { openBalanceSummary } = require('../services/open-balance');
const { formatAddress, normalizeUnitLine } = require('../utils/address-normalizer');
const { findCustomersAtAddress, rankByContact } = require('../services/customer-address-match');
const { recordAuditEvent } = require('../services/audit-log');
const { lockCustomerComms, withCustomerCommsLock, lockSmsPhone } = require('../utils/customer-comms-lock');
const { invoiceAmountDue } = require('../services/invoice-helpers');
const PhotoService = require('../services/photos');
const { acceptanceServiceLists } = require('./estimate-public');
const AccountMembershipEmail = require('../services/account-membership-email');
const { listCustomerPrepaidPlans } = require('../services/prepaid-series');
const { shortenOrPassthrough, invoiceShortCodePrefix } = require('../services/short-url');
const { excludeUnresolvedSendReservations } = require('../services/messaging/review-ask-reservation');
const { publicPortalUrl } = require('../utils/portal-url');
const { documentRequiresSignature } = require('../services/contracts');
const CustomerCredit = require('../services/customer-credit');
const AwayWatch = require('../services/away-watch');
const {
  normalizeContactName,
  normalizeContactPhone,
  contactPhoneProblem,
  normalizeContactEmail,
  normalizeContactRecord,
  clearLineTypeOnPhoneChange,
  normalizeAdminAddressInput,
} = require('../utils/intake-normalize');
const {
  PREFS_FIELD_SCHEMAS,
  ALLOWED_FIELDS: PREFS_ALLOWED_FIELDS,
  longText: prefsLongText,
  validatePrefsBody: validatePrefsBodyWithSchemas,
  camelToSnake: prefsCamelToSnake,
  snakeToCamel: prefsSnakeToCamel,
  transformKeys: prefsTransformKeys,
  customerQualifiesForLawnInches,
  normalizeUpdatesForStorage: normalizePrefsUpdatesForStorage,
  // The render-time home stamp (the portal's token, codex gh-r43) and its test against the row: one rule for
  // both preference writers.
  prefsRenderStamp,
  renderedAgainstCurrentHome,
} = require('../services/property-preferences-schema');
const { CONTROLLER_TIMER_FIELDS, controllerTimerSeen, settleControllerTimer } = require('../services/controller-timer');
const {
  IRRIGATION_INPUT_FIELDS: PREFS_IRRIGATION_INPUT_FIELDS,
  changedSizingFields: prefsChangedSizingFields,
  unconfirmedFieldsRaw: prefsUnconfirmedFieldsRaw,
} = require('../services/irrigation-schedule-confirmation');

router.use(adminAuthenticate, requireTechOrAdmin);

// ─── Technician scoping ─────────────────────────────────────────────────────
// requireTechOrAdmin admits technician tokens, but a tech must not be able to
// browse arbitrary customers' profiles, payment methods, or CRM state — a
// field token grants access only to the customers whose visits are assigned
// to that tech. Admin requests are unscoped. Endpoints with no tech surface
// at all (comms, timeline, credits, pipeline, CRM writes) are requireAdmin
// outright.
// Assignment currency is shared with schedule, protocols and turf profiles
// through technician-visit-scope; directory and detail must use the same rule.

// Fields stripped from list rows for technician tokens. The field flows
// that search customers (estimate builder, project-report picker) render
// identity, contact, address, and service context — not account financials
// or CRM/marketing state.
const TECH_LIST_STRIPPED_FIELDS = [
  'lifetimeRevenue', 'balanceOwed', 'overdueInvoiceCount', 'cardsOnFile', 'healthScore', 'healthGrade',
  'pipelineStage', 'churnReasonCode', 'leadScore', 'leadSource', 'leadSourceDetail',
  'landingPageUrl', 'lastContactDate', 'lastContactType', 'nextFollowUp',
  'lastRating', 'tags',
  // The address of the customer's other home a search matched.
  'matchedHomeAddress',
  // Account pricing is office-only — the field flows that search customers
  // never render plan price, and the server-priced estimate builder doesn't
  // take it from directory rows.
  'monthlyRate',
  // The membership verdict is derived from the rate for a tier-less customer,
  // so it carries the same office-only information.
  'hasActivePlan',
  // Stored coordinates are the map's office-only input; a technician already
  // gets the address text for assigned customers and needs nothing more.
  'lat', 'lng',
  // Sibling property count reveals multi-property portfolio size (office-only).
  'propertyCount',
  // Secondary & matched contact lookup metadata is admin-only (never exposed to technician tokens).
  'secondaryPhone', 'secondaryContactName', 'matchedContact',
  'serviceContactRole', 'serviceContact2Role', 'serviceContact3Role',
];

function techSafeListRow(mapped) {
  const out = { ...mapped };
  for (const field of TECH_LIST_STRIPPED_FIELDS) delete out[field];
  return out;
}

// Filters and sorts a technician token may drive the directory with:
// identity/service context only. CRM/financial filters (stage, tag, source,
// cards, hasBalance) and sorts over stripped fields (revenue, lead_score,
// last_contact) would otherwise leak exactly what techSafeListRow removes —
// result membership and `total` under `?hasBalance=true` IS the balance
// field.
function techSafeListFilters(filters) {
  const { search, tier, area, city, lastVisited } = filters;
  return { search, tier, area, city, lastVisited };
}

// 'rate' is NOT safe: sorting by a stripped field (monthlyRate) is the same
// inference channel as filtering by one.
const TECH_SAFE_SORTS = new Set(['name']);

function techSafeSort(sort) {
  return TECH_SAFE_SORTS.has(sort) ? sort : 'name';
}

// 360 payload keys a technician token never receives: payment instruments,
// billing/consent/contract records, comms history, and CRM/marketing state.
// /comms and /timeline are requireAdmin — the 360 endpoint must not
// re-expose the same data to an assigned tech.
const TECH_360_STRIPPED_KEYS = [
  'interactions', 'smsLog', 'payments', 'invoices', 'cards', 'billingSummary',
  'paymentMethodConsents', 'contracts', 'annualPrepayTerms', 'prepaidPlans',
  'annualPrepayEstimateSuggestion',
  'notificationPrefs', 'referralInfo', 'customerDiscounts', 'healthScore',
  'tags',
  // Sibling properties on the account: authorization is per-customer, so an
  // assignment at ONE property must not expose the addresses of the others.
  'accountProperties',
  // Other customers at the same street address (spouses, other units):
  // cross-customer names/addresses — same per-customer authorization rule.
  'addressNeighbors',
  // Estimate rows carry permanent public bearer tokens (customer-facing
  // accept/decline actions) plus decline data — office-only. No tech
  // surface reads estimates from the 360 payload.
  'estimates',
];
const TECH_360_STRIPPED_CUSTOMER_FIELDS = [
  'payerId', 'billingMode', 'monthlyRate', 'annualValue', 'lifetimeRevenue',
  'pipelineStage', 'churnReasonCode', 'leadScore', 'leadSource', 'leadSourceDetail',
  'landingPageUrl', 'lastContactDate', 'nextFollowUp', 'followUpNotes',
  'crmNotes', 'referralCode', 'hasLeftGoogleReview', 'reviewMarkedAt',
  // Billing pause: a failed-autopay state and its reason. Same class as
  // monthlyRate/billingMode — office-only. A technician opening Customer 360
  // for a visit they're assigned must not see "autopay failed three times"
  // (and the Resume control is admin-gated in the client anyway, so the
  // fields would only render an alert they cannot act on).
  'servicePausedAt', 'servicePausedOn', 'servicePauseReason',
];

// Access codes, free-text access notes, and absence/blackout dates. The visit
// card (schedule feed) is the only place a technician sees them (owner
// 2026-10-05, 2026-11-04); Customer 360 reaches any customer with a visit from
// 7 days back to any future date, so it never carries them to a technician.
const TECH_360_STRIPPED_PREFERENCE_FIELDS = [
  'property_gate_code', 'neighborhood_gate_code', 'garage_code', 'lockbox_code',
  'side_gate_access', 'parking_notes', 'access_notes', 'special_instructions',
  'away_mode_until', 'blackout_start', 'blackout_end',
];

// Technician Customer 360 is a field-context view, not a raw database-row
// export. Keep the service-history fields its three live consumers render and
// exclude report credentials plus the job-cost columns on service_records.
const TECH_360_SERVICE_FIELDS = [
  'id', 'customer_id', 'technician_id', 'scheduled_service_id', 'service_id',
  'service_date', 'service_type', 'service_line', 'status',
  'technician_notes', 'notes', 'products_used', 'areas_treated', 'technician_name',
  'soil_temp', 'thatch_measurement', 'soil_ph', 'soil_moisture', 'areas_serviced',
  'customer_interaction', 'is_callback', 'completion_source',
  'protocol_defaults_used', 'protocol_name', 'tech_attestation_text',
  'customer_interaction_source', 'service_tier', 'service_tier_source',
  'visit_number', 'started_at', 'arrived_at', 'actual_start_time', 'check_in_time',
  'ended_at', 'completed_at', 'actual_end_time', 'check_out_time',
  'created_at', 'updated_at',
];

// Customer 360 appointment consumers need identity, timing, assignment and
// recurrence context. Pricing, payer/prepay/discount state, estimate lineage,
// and prep-page credentials remain office-only and are deliberately absent.
const TECH_360_SCHEDULED_FIELDS = [
  'id', 'customer_id', 'technician_id', 'property_id', 'service_id', 'visit_id',
  'scheduled_date', 'window_start', 'window_end', 'service_type',
  'service_key_snapshot', 'service_category_snapshot', 'status', 'notes',
  'customer_confirmed', 'confirmed_at', 'field_confirmed_at',
  'technician_name', 'tech_name', 'is_recurring', 'recurring_parent_id',
  'recurring_pattern', 'recurring_ongoing', 'recurring_nth',
  'recurring_weekday', 'recurring_interval_days', 'skip_weekends',
  'weekend_shift', 'zone', 'route_order', 'estimated_duration_minutes',
  'service_address_line1', 'service_address_line2', 'service_address_city',
  'service_address_state', 'service_address_zip', 'lat', 'lng',
  'actual_start_time', 'actual_end_time', 'completed_at', 'created_at', 'updated_at',
];

function pickFields(source, fields) {
  if (!source || typeof source !== 'object') return {};
  return Object.fromEntries(fields.filter((field) => Object.prototype.hasOwnProperty.call(source, field))
    .map((field) => [field, source[field]]));
}

function techSafeAuditRecord(record) {
  if (!record || typeof record !== 'object') return null;
  const safe = pickFields(record, [
    'advisory', 'reasonCode', 'note', 'approvedByRole', 'approvedAt',
    'recordedByRole', 'recordedAt', 'notRecorded', 'missing',
    'cleanoutCompleted', 'cleanoutMethod', 'lastProductInTank', 'equipmentName',
  ]);
  if (Array.isArray(record.blocks)) {
    safe.blocks = record.blocks.map((block) => pickFields(block, [
      'code', 'message', 'source', 'productId', 'productName',
    ]));
  }
  if (Array.isArray(record.warnings)) {
    safe.warnings = record.warnings.map((warning) => pickFields(warning, ['code', 'message']));
  }
  return safe;
}

function techSafeInventoryDeduction(item) {
  return pickFields(item, [
    'productId', 'productName', 'amount', 'amountUnit', 'status', 'warning',
    'deductedAmount', 'inventoryUnit',
    // Older stored snapshots use snake_case; the live renderer supports both.
    'product_id', 'product_name', 'amount_unit', 'deducted_amount', 'inventory_unit',
  ]);
}

function techSafeStructuredNotes(value) {
  let notes = value;
  if (typeof notes === 'string') {
    try { notes = JSON.parse(notes); } catch { return {}; }
  }
  if (!notes || typeof notes !== 'object' || Array.isArray(notes)) return {};
  const safe = pickFields(notes, ['projectCompletion', 'projectType', 'portalAttached']);
  for (const field of [
    'waveguardManagerApproval', 'waveguardBlackoutApproval',
    'waveguardNLimitApproval', 'waveguardInventoryAdvisory', 'waveguardTankCleanout',
  ]) {
    if (notes[field]) safe[field] = techSafeAuditRecord(notes[field]);
  }
  if (Array.isArray(notes.inventoryDeductions)) {
    safe.inventoryDeductions = notes.inventoryDeductions.map(techSafeInventoryDeduction);
  }
  return safe;
}

function techSafeServiceRecord(record, knownCodes = null) {
  const safe = pickFields(record, TECH_360_SERVICE_FIELDS);
  const { redactFreeTextAccessCodes } = require('../services/technician-visit-scope');
  if (typeof safe.technician_notes === 'string') safe.technician_notes = redactFreeTextAccessCodes(safe.technician_notes, knownCodes);
  if (typeof safe.notes === 'string') safe.notes = redactFreeTextAccessCodes(safe.notes, knownCodes);
  if (record && Object.prototype.hasOwnProperty.call(record, 'structured_notes')) {
    safe.structured_notes = techSafeStructuredNotes(record.structured_notes);
  }
  return safe;
}

function techSafeScheduledService(service, knownCodes = null) {
  const safe = pickFields(service, TECH_360_SCHEDULED_FIELDS);
  if (typeof safe.notes === 'string') {
    const { redactFreeTextAccessCodes } = require('../services/technician-visit-scope');
    safe.notes = redactFreeTextAccessCodes(safe.notes, knownCodes);
  }
  return safe;
}

// Appointment history for the customer-detail payload (`scheduled`): past +
// future, all statuses, capped to the rows NEAREST ET-today (ties: newest
// first). Consumers (ScheduleCustomerSidebar, MobileCustomerDetailSheet,
// SchedulePage history) sort client-side; upcoming lists read
// `upcomingScheduled` instead. A plain ASC/DESC order under a cap returned
// only the oldest rows (long-tenured customers) or only the farthest-future
// rows (24-visit fixed series) — proximity keeps the current visit and the
// recent past in every case.
const SCHEDULED_HISTORY_LIMIT = 50;
function customerScheduledHistoryQuery(dbConn, customerId, today = etDateString(), { technicianId = null } = {}) {
  const q = dbConn('scheduled_services')
    .where({ customer_id: customerId });
  if (technicianId) q.where({ technician_id: technicianId });
  return q
    .orderByRaw('abs(scheduled_date - ?::date) asc', [today])
    .orderBy('scheduled_date', 'desc')
    .orderBy('window_start', 'desc')
    .limit(SCHEDULED_HISTORY_LIMIT);
}

// `?focusServiceId=` — the visit the admin has open. A customer with more
// than the cap's worth of nearer rows would otherwise drop it from
// `scheduled` and the drawer loses its "Current" row, so it is fetched
// explicitly (same customer only) and appended when the window missed it.
async function customerScheduledHistory(dbConn, customerId, { today = etDateString(), focusServiceId = null, technicianId = null, req = null } = {}) {
  const scopedTechId = technicianId || (req?.techRole === 'technician' ? req.technicianId : null);
  const rows = await customerScheduledHistoryQuery(dbConn, customerId, today, { technicianId: scopedTechId });
  if (!focusServiceId || rows.some((r) => String(r.id) === String(focusServiceId))) return rows;
  const focusQ = dbConn('scheduled_services').where({ id: focusServiceId, customer_id: customerId });
  if (scopedTechId) focusQ.where({ technician_id: scopedTechId });
  const focus = await focusQ.first();
  return focus ? [...rows, focus] : rows;
}

function techSafe360Payload(payload, { technicianId = null } = {}) {
  const { collectStoredAccessCodes, redactFreeTextAccessCodes } = require('../services/technician-visit-scope');
  const knownCodes = collectStoredAccessCodes(payload.preferences, payload.customer);
  const out = { ...payload };
  for (const key of TECH_360_STRIPPED_KEYS) delete out[key];
  out.customer = { ...payload.customer };
  for (const field of TECH_360_STRIPPED_CUSTOMER_FIELDS) delete out.customer[field];
  // Away Watch (GATE_AWAY_WATCH): the leave and back days say when a home stands empty. The assigned visit's job card
  // carries what the tech needs ("member away until ..."), so the 360 view never shows the window to a technician.
  delete out.awayWatchEnabled;
  if (payload.preferences) {
    out.preferences = AwayWatch.stripAwayWatchDates(payload.preferences);
    for (const field of TECH_360_STRIPPED_PREFERENCE_FIELDS) delete out.preferences[field];
    if (typeof out.preferences.pets_secured_plan === 'string') {
      out.preferences.pets_secured_plan = redactFreeTextAccessCodes(out.preferences.pets_secured_plan, knownCodes);
    }
    if (typeof out.preferences.pet_details === 'string') {
      out.preferences.pet_details = redactFreeTextAccessCodes(out.preferences.pet_details, knownCodes);
    }
    if (typeof out.preferences.chemical_sensitivity_details === 'string') {
      out.preferences.chemical_sensitivity_details = redactFreeTextAccessCodes(out.preferences.chemical_sensitivity_details, knownCodes);
    }
  }
  out.services = (payload.services || []).map((r) => techSafeServiceRecord(r, knownCodes));
  const ownOnly = (rows) => (technicianId
    ? (rows || []).filter((s) => String(s?.technician_id || '') === String(technicianId))
    : (rows || []));
  out.scheduled = ownOnly(payload.scheduled).map((s) => techSafeScheduledService(s, knownCodes));
  out.upcomingScheduled = ownOnly(payload.upcomingScheduled).map((s) => techSafeScheduledService(s, knownCodes));
  return out;
}

function dateOnlyForApi(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  return String(value).split('T')[0].slice(0, 10);
}

// Membership-state predicate lives in services/membership-state.js (one
// copy — the lawn-email gap check consults the same rule these lifecycle
// emails key off).
const { NON_MEMBERSHIP_TIER_KEYS, membershipTierKey, hasMembership } = require('../services/membership-state');

function comparableMembershipTier(value) {
  const tierKey = membershipTierKey(value);
  return NON_MEMBERSHIP_TIER_KEYS.has(tierKey) ? '' : tierKey;
}

function comparableMonthlyRate(value) {
  const n = Number(value || 0);
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

function membershipDetailsChanged(before = {}, after = {}) {
  return comparableMembershipTier(before.waveguard_tier ?? before.tier) !== comparableMembershipTier(after.waveguard_tier ?? after.tier)
    || comparableMonthlyRate(before.monthly_rate ?? before.monthlyRate) !== comparableMonthlyRate(after.monthly_rate ?? after.monthlyRate);
}

function membershipChangeFingerprint(before = {}, after = {}) {
  return [
    comparableMembershipTier(before.waveguard_tier ?? before.tier) || 'none',
    comparableMonthlyRate(before.monthly_rate ?? before.monthlyRate),
    comparableMembershipTier(after.waveguard_tier ?? after.tier) || 'none',
    comparableMonthlyRate(after.monthly_rate ?? after.monthlyRate),
  ].join(':');
}

function adminMembershipDailyIdempotencyKey(eventType, customerId, source, eventAt = new Date()) {
  return `${eventType}:${customerId}:${source}:${etDateString(eventAt)}`;
}

function adminMembershipStartIdempotencyKey(customerId, before = {}, after = {}, eventAt = new Date()) {
  const eventStamp = eventAt instanceof Date && !Number.isNaN(eventAt.getTime())
    ? eventAt.toISOString()
    : new Date().toISOString();
  return `membership.started:${customerId}:admin:${etDateString(eventAt)}:${eventStamp}:${membershipChangeFingerprint(before, after)}`;
}

// Full legal stage list lives in the canonical customer-stages service so
// every writer (this route, IB single+bulk) validates the same set.
const CUSTOMER_STAGES = require('../services/customer-stages').ALL_PIPELINE_STAGES;
const CUSTOMER_STAGE_SET = new Set(CUSTOMER_STAGES);

const SERVICE_KEY_ALIASES = {
  pest_control: ['pest_general_quarterly'],
  pest_initial_roach: ['pest_initial_cleanout'],
  german_roach: ['pest_initial_cleanout'],
  german_roach_initial: ['pest_initial_cleanout'],
  lawn_care: ['lawn_care_6week', 'lawn_care_monthly'],
  tree_shrub: ['tree_shrub_program'],
  mosquito: ['mosquito_monthly'],
  termite_bait: ['termite_bait'],
  termite_bait_installation: ['termite_bait'],
  rodent_bait: ['rodent_bait_quarterly', 'rodent_monitoring'],
  rodent_bait_station: ['rodent_bait_quarterly', 'rodent_monitoring'],
  rodent_bait_stations: ['rodent_bait_quarterly', 'rodent_monitoring'],
  rodent_monitoring: ['rodent_monitoring'],
  rodent_trapping: ['rodent_exclusion'],
  rodent_exclusion: ['rodent_exclusion'],
  trenching: ['termite_liquid'],
  termite_liquid: ['termite_liquid'],
  wdo: ['wdo_inspection'],
  wdo_inspection: ['wdo_inspection'],
  flea: ['flea_tick'],
  flea_exterior: ['flea_tick'],
  fire_ant: ['fire_ant'],
  bee_wasp: ['bee_wasp_removal'],
  bee_wasp_removal: ['bee_wasp_removal'],
  palm_injection: ['palm_treatment'],
  palm_treatment: ['palm_treatment'],
};

function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function moneyOrNull(...values) {
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue;
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) return Math.round(n * 100) / 100;
  }
  return null;
}

function normalizeServiceKey(value) {
  return String(value || '')
    .trim()
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function cadenceFromEstimateLine(line, fallback = 'one_time') {
  // The full shared cadence-field vocabulary (codex r18 pre-push P0):
  // reading only frequency/freq/cadence let a valid
  // { frequencyKey: 'semiannual' } palm line pass catalog validation but
  // prefill the quarterly fallback — the modal would create a quarterly
  // series on the two-application service. First non-blank wins, same
  // precedence as the converter's readers; `freq` is this reader's own
  // legacy alias.
  const frequency = String(
    line?.frequency || line?.freq || line?.cadence
    || line?.frequencyKey || line?.frequency_key
    || line?.recurringPattern || line?.recurring_pattern
    || line?.cadenceKey || line?.cadence_key
    || line?.planFrequency || line?.plan_frequency
    || ''
  ).toLowerCase();
  const frequencyKey = frequency.replace(/[-_\s]+/g, '');
  const visits = Number(line?.visitsPerYear ?? line?.visits_per_year ?? line?.visits ?? line?.apps);
  // Seasonal mosquito (9 visits): its quote rows carry frequency
  // 'every_6_weeks' (the estimate-public tier map), but nine mosquito visits
  // have exactly ONE valid cadence — the Feb–Oct walk. Without this the modal
  // pre-fill books a custom 42-day series (including winter visits), and the
  // converter's forced resolver never runs because the booking route creates
  // the series itself (skipAutoSchedule). Same rule as
  // converterFollowUpSeedingPattern / annualPrepayCoverageCadence.
  const RecurringAppointmentSeeder = require('../services/recurring-appointment-seeder');
  if (RecurringAppointmentSeeder.serviceKeyFor(line || {}) === 'mosquito' && visits === 9) {
    return RecurringAppointmentSeeder.SEASONAL_FEB_OCT;
  }
  // Before the month-based buckets: an every-6-weeks plan (9 visits/year) has
  // no month-based cadence — without this it fell to the quarterly fallback,
  // so a 6-week quote pre-filled the modal as quarterly and the prepay
  // cadence-match preflight downgraded the booking (codex P2). The caller
  // translates this to the scheduler's custom/42-day representation.
  // Explicitly one-time spellings resolve 'one_time' — never the recurring
  // fallback (codex r18 P1): a { frequency: 'one_time' } palm row in the
  // recurring list kept its one-time catalog match (r17) but then
  // prefilled cadence 'quarterly' here, and the modal trusts the server
  // cadence ahead of billingType — saving would create a quarterly series
  // linked to the one-time service. The SHARED vocabulary
  // (explicitlyOneTimeCadence) covers every cadence-field spelling
  // (frequencyKey, recurring_pattern, planFrequency, …); the local token
  // check additionally covers this reader's own `freq` alias, which the
  // converter vocabulary does not carry.
  try {
    const { explicitlyOneTimeCadence } = require('../services/estimate-converter');
    if (explicitlyOneTimeCadence(line || {})) return 'one_time';
  } catch { /* fall through to the local token check */ }
  if (['onetime', 'once', 'single'].includes(frequencyKey)) return 'one_time';
  if (frequencyKey.includes('every6week')) return 'every_6_weeks';
  if (frequencyKey.includes('bimonthly') || frequencyKey.includes('every2month') || frequencyKey.includes('everyothermonth')) return 'bimonthly';
  if (frequencyKey.includes('triannual') || frequencyKey.includes('every4month')) return 'triannual';
  if (frequencyKey.includes('semiannual') || frequencyKey.includes('biannual') || frequencyKey.includes('every6month')) return 'semiannual';
  if (frequencyKey.includes('quarter') || frequencyKey.includes('every3month')) return 'quarterly';
  if (frequencyKey.includes('monthly') || frequencyKey === 'month') return 'monthly';
  if (frequencyKey.includes('annual') || frequencyKey.includes('year')) return 'annual';
  if (visits === 12) return 'monthly';
  if (visits === 9) return 'every_6_weeks';
  if (visits === 6) return 'bimonthly';
  if (visits === 4) return 'quarterly';
  if (visits === 3) return 'triannual';
  if (visits === 2) return 'semiannual';
  if (visits === 1 && fallback !== 'one_time') return 'annual';
  return fallback;
}

function indexServicesForSchedule(rows = []) {
  const byKey = new Map();
  const byName = new Map();
  for (const row of rows) {
    if (row.service_key) byKey.set(normalizeServiceKey(row.service_key), row);
    if (row.name) byName.set(normalizeServiceKey(row.name), row);
    if (row.short_name) byName.set(normalizeServiceKey(row.short_name), row);
  }
  return { byKey, byName, rows };
}

// An area add-on line names its catalog row by the key frozen on the estimate
// (area_addon_<key>), never by its display name: the name is admin-editable,
// one engine key serves six rows, and "Fire Ant Yard Treatment" reads as the
// generic fire ant or lawn service to a name matcher. No row for the key
// means unmatched, not a guess (the visit then carries no add-on identity
// and the job card withholds its governed rate). Every other line goes to the
// name and key matcher below.
const {
  reconcileLawnMosquitoMatch,
  fallbackCadenceFields: computeFallbackCadenceFields,
  resolveScheduleCatalogMatch: resolveCatalogMatchForSchedule,
} = require('../services/estimate-lawn-mosquito-match');

function serviceCatalogMatch(line, serviceIndex, opts = {}) {
  if (normalizeServiceKey(line?.service || '') === 'area_addon') {
    return serviceIndex.byKey.get(normalizeServiceKey(line?.catalogServiceKey || '')) || null;
  }
  return reconcileLawnMosquitoMatch(line, lineServiceCatalogMatch(line, serviceIndex), serviceIndex, opts, {
    cadenceFromEstimateLine, orderedLawnKeysForLine,
  });
}

function fallbackCadenceFields(matched, fallbackIsRecurring) {
  return computeFallbackCadenceFields(matched, fallbackIsRecurring, cadenceFromEstimateLine);
}

function resolveScheduleCatalogMatch(line, name, isRecurring, serviceIndex, state = null, opts = {}) {
  return resolveCatalogMatchForSchedule(line, name, isRecurring, serviceIndex, state, opts, {
    serviceCatalogMatch, normalizeServiceKey,
  });
}

function orderedLawnKeysForLine(line) {
  const cadence = cadenceFromEstimateLine(line, null);
  if (cadence === 'monthly') return ['lawn_care_monthly'];
  if (cadence === 'every_6_weeks') return ['lawn_care_6week'];
  if (cadence === 'bimonthly') return ['lawn_care_recurring'];
  if (cadence === 'quarterly') return ['lawn_care_quarterly'];
  if (cadence === 'one_time') return ['lawn_care_one_time', 'one_time_lawn'];
  if (cadence) return [];
  return ['lawn_care_6week', 'lawn_care_monthly'];
}

function aliasCandidatesForKey(key, line) {
  return key === 'lawn_care'
    ? orderedLawnKeysForLine(line)
    : (SERVICE_KEY_ALIASES[key] || []);
}

function lineServiceCatalogMatch(line, serviceIndex) {
  // The explicit serviceKey is its own candidate, tried FIRST (codex r17
  // P2): an accepted seasonal selection is restamped as { service:
  // 'mosquito', serviceKey: 'mosquito_seasonal' }, and folding serviceKey
  // into a service-wins fallback made the exact seasonal row unreachable —
  // the fuzzy matcher then returned mosquito_monthly.
  // service_key (snake) joined the explicit vocabulary (codex r22
  // pre-push P0) — persisted lines carry it, and missing it bypassed the
  // fail-closed palm contradiction guards.
  const explicitKey = normalizeServiceKey(line?.serviceKey || line?.service_key || line?.key || '');
  const rawKey = normalizeServiceKey(line?.service || '');
  const labelKey = normalizeServiceKey(line?.name || line?.label || line?.displayName || '');
  const candidates = [
    explicitKey,
    rawKey,
    labelKey,
    ...aliasCandidatesForKey(explicitKey, line),
    ...aliasCandidatesForKey(rawKey, line),
    ...aliasCandidatesForKey(labelKey, line),
  ].filter(Boolean);

  // Recurring palm (owner ruling 2026-08-11, codex #3349 r3 P1): the
  // estimator's two-application palm line carries service 'palm_injection',
  // whose exact-key match is the active ONE-TIME row — an admin-booked
  // semiannual palm plan would inherit its one-time billing and token_only
  // completion posture. Gate on the converter's OWN seeding resolver (the
  // same gate the converter paths use) so a semiannual line routes to the
  // recurring row while 1x and cadence-less palm lines keep the one-time
  // match. No explicitKey guard needed: an explicit serviceKey selection
  // stays candidate #1 ahead of this, mirroring the seasonal-mosquito rule.
  // An EXPLICIT one-time palm selection beside recurring evidence is a
  // contradiction (codex r18 pre-push P0): the exact-key match would carry
  // the one-time id while the prefilled cadence (inferred from the visit
  // count) submits a RECURRING series on it — recurring-plan work
  // completing with one-time billing/token-only posture. Reject to
  // unmatched; the operator resolves which program was actually sold. An
  // explicit one-time key on a genuinely one-time line (1 visit,
  // count-less) keeps its exact match.
  if (explicitKey === 'palm_injection') {
    try {
      const {
        visitsPerYearForRecurringService, visitCountFieldsConflict,
        visitCountFieldsInvalid, explicitCadenceFieldForService,
        explicitlyOneTimeCadence,
      } = require('../services/estimate-converter');
      const visits = visitsPerYearForRecurringService(line || {});
      const contradictsOneTime = visitCountFieldsConflict(line || {})
        || visitCountFieldsInvalid(line || {})
        || (visits != null && visits > 1)
        || (!!explicitCadenceFieldForService(line || {}) && !explicitlyOneTimeCadence(line || {}));
      if (contradictsOneTime) {
        logger.warn('[admin-customers] explicit one-time palm key beside recurring evidence — leaving line unmatched (fail closed)');
        return null;
      }
    } catch (resolveErr) {
      logger.warn(`[admin-customers] explicit palm key validation failed (${resolveErr.message}) — leaving palm line unmatched (fail closed)`);
      return null;
    }
  }
  // The symmetric contradiction (codex r18 pre-push P0): an explicit
  // SEMIANNUAL palm key whose line data resolves anything other than a
  // valid semiannual program ({ frequency: 'monthly', visitsPerYear: 2 })
  // would pair the semiannual service id with a mismatched prefill
  // cadence — the modal trusts the cadence and could create a 12-visit
  // series on a two-application per-application program. Reject to
  // unmatched when cadence DATA is present but invalid; a bare explicit
  // selection (no line cadence data to contradict it) keeps the
  // operator's choice.
  // An explicit key that resolves NO catalog row is inert — computed here
  // (hoisted, codex r24 P1) so BOTH palm validation branches treat an
  // unresolved explicit alias ({ serviceKey: 'legacy_palm', … }) as
  // absent, exactly as the fallback matching does.
  const explicitKeyResolves = explicitKey
    && !!(serviceIndex.byKey.get(explicitKey) || serviceIndex.byName.get(explicitKey));
  // The raw `service` field carries the key too (codex r23 P1): a stored
  // { service: 'palm_injection_semiannual', frequency: 'monthly' } line
  // has no explicit key or name, but the candidate loop would match the
  // semiannual row — same validation applies, including under an
  // unresolved explicit alias (codex r24 P1).
  if (explicitKey === 'palm_injection_semiannual'
    || ((!explicitKey || !explicitKeyResolves) && rawKey === 'palm_injection_semiannual')) {
    try {
      const {
        converterFollowUpSeedingPattern, visitsPerYearForRecurringService,
        visitCountFieldsConflict, visitCountFieldsInvalid,
        explicitCadenceFieldForService,
      } = require('../services/estimate-converter');
      const lineName = line?.name || line?.label || line?.displayName || 'Palm Injection';
      const hasCadenceData = !!explicitCadenceFieldForService(line || {})
        || visitsPerYearForRecurringService(line || {}) != null
        || visitCountFieldsConflict(line || {})
        || visitCountFieldsInvalid(line || {});
      if (hasCadenceData
        && converterFollowUpSeedingPattern(line || {}, { service_type: lineName }, undefined) !== 'semiannual') {
        logger.warn('[admin-customers] explicit semiannual palm key with data that does not resolve a valid semiannual program — leaving line unmatched (fail closed)');
        return null;
      }
    } catch (resolveErr) {
      logger.warn(`[admin-customers] explicit semiannual palm key validation failed (${resolveErr.message}) — leaving palm line unmatched (fail closed)`);
      return null;
    }
  }
  // An explicit key that resolves NO catalog row is inert — the fallback
  // matching below governs the outcome, so palm validation must apply as
  // if no explicit key existed (codex r18 pre-push P0: a legacy
  // { serviceKey: 'palm' } spelling otherwise bypassed validation and the
  // candidate loop matched the one-time row for a 2-visit line). Explicit
  // keys that DO resolve are the operator's recognized choice: the two
  // palm identities are validated above, and any other resolved key wins
  // in the candidate loop as before.
  if ((!explicitKey || !explicitKeyResolves) && (rawKey === 'palm_injection' || /palm/.test(labelKey))) {
    try {
      const {
        converterFollowUpSeedingPattern, isPalmInjectionFamily,
        visitsPerYearForRecurringService, visitCountFieldsConflict,
        visitCountFieldsInvalid, explicitCadenceFieldForService,
        explicitlyOneTimeCadence,
      } = require('../services/estimate-converter');
      const lineName = line?.name || line?.label || line?.displayName || 'Palm Injection';
      if (converterFollowUpSeedingPattern(line || {}, { service_type: lineName }, undefined) === 'semiannual') {
        // FAIL CLOSED (codex #3349 r15 pre-push P0): a detected semiannual
        // palm line books the RECURRING row or nothing. Falling through to
        // the one-time palm_injection candidate would give an admin-booked
        // recurring program one-time billing and completion posture — with
        // per-application pricing on the plan, that is a money bug. An
        // unmatched line stays unmatched for the operator to resolve.
        return serviceIndex.byKey.get(normalizeServiceKey('palm_injection_semiannual'))
          || serviceIndex.byName.get(normalizeServiceKey('palm_injection_semiannual'))
          || null;
      }
      // A REAL palm line with recurring EVIDENCE that did not resolve a
      // valid semiannual program — contradictory ({ frequency: 'monthly',
      // visitsPerYear: 2 }), conflicting, unrecognized, or commercial data
      // — also fails closed (codex r16 pre-push P0): it is not
      // definitively one-time, and the one-time completion profile would
      // invoice work billed as a recurring plan. Only definitively
      // one-application (1 visit) or cadence-less+count-less lines keep
      // the one-time match. seedingFamilyKey gates this to real palm —
      // 'Palmetto…' labels (here via the bare /palm/ substring) classify
      // palm_substring_mismatch and keep their normal matching path.
      if (isPalmInjectionFamily(line || {}, { service_type: lineName })) {
        const visits = visitsPerYearForRecurringService(line || {});
        // An EXPLICITLY one-time cadence ('one_time'/'once') is not
        // recurring evidence (codex r17 P2) — the unrecognized-cadence
        // sentinel would otherwise strip a genuine one-time palm booking
        // of its catalog match (and its 60-minute catalog duration). A
        // one-time spelling beside a >1 visit count still fails closed
        // via the count check.
        const recurringEvidence = visitCountFieldsConflict(line || {})
          // Populated-but-invalid counts (0, negative, text) are malformed
          // recurring data, not definitively one-time (codex r18 pre-push
          // P1) — same reader the converter's gates use.
          || visitCountFieldsInvalid(line || {})
          || (visits != null && visits > 1)
          || (!!explicitCadenceFieldForService(line || {}) && !explicitlyOneTimeCadence(line || {}));
        if (recurringEvidence) {
          logger.warn(`[admin-customers] palm line has recurring evidence but no valid semiannual resolution — leaving unmatched (fail closed)`);
          return null;
        }
      }
    } catch (resolveErr) {
      // Resolver UNCERTAINTY also fails closed for REAL palm lines (codex
      // r15 pre-push P0): falling through would book the one-time row for
      // what may be a recurring plan. Word-boundary scope keeps
      // 'Palmetto…' labels (which reach here via the bare /palm/ substring
      // test above) on their normal matching path.
      const labelText = String(line?.name || line?.label || line?.displayName || '');
      if (rawKey === 'palm_injection' || /\bpalms?\b|palm\s*injection|palm\s*tree/i.test(labelText)) {
        logger.warn(`[admin-customers] palm catalog resolution failed (${resolveErr.message}) — leaving palm line unmatched (fail closed)`);
        return null;
      }
    }
  }

  for (const key of candidates) {
    const exact = serviceIndex.byKey.get(normalizeServiceKey(key)) || serviceIndex.byName.get(normalizeServiceKey(key));
    if (exact) return exact;
  }

  const text = `${rawKey} ${labelKey}`.replace(/_/g, ' ');
  const pick = (...keys) => keys.map((key) => serviceIndex.byKey.get(key)).find(Boolean);
  if (/rodent|rat|mouse/.test(text) && /monitor|monthly/.test(text)) return pick('rodent_monitoring');
  if (/rodent|rat|mouse/.test(text) && /bait|station/.test(text)) return pick('rodent_bait_quarterly') || pick('rodent_monitoring');
  if (/rodent|rat|mouse|exclusion|trapping/.test(text)) return pick('rodent_exclusion');
  if (/termite|wdo|subterranean|sentricon/.test(text) && /install|station|bait/.test(text)) return pick('termite_bait');
  if (/termite|wdo/.test(text) && /inspect|letter/.test(text)) return pick('wdo_inspection');
  if (/termite|trench|liquid/.test(text)) return pick('termite_liquid');
  if (/tree|shrub|ornamental/.test(text)) return pick('tree_shrub_program');
  if (/mosquito/.test(text)) return pick('mosquito_monthly');
  if (/lawn|turf|weed|fertil/.test(text)) return pick(...orderedLawnKeysForLine(line));
  // flea_tick is flea-only ("Flea Control Service") since the 2026-07 rebrand;
  // tick-only lines go to the separate tick_control service. Flea is tested
  // first so a combined "flea and tick" line keeps resolving to flea_tick.
  if (/flea/.test(text)) return pick('flea_tick');
  if (/tick/.test(text)) return pick('tick_control') || pick('flea_tick');
  if (/fire\s*ant/.test(text)) return pick('fire_ant');
  if (/bee|wasp|hornet|yellow/.test(text)) return pick('bee_wasp_removal');
  if (/pest|roach|ant|spider/.test(text)) {
    if (/monthly/.test(text)) return pick('pest_general_monthly');
    return pick('pest_general_quarterly') || pick('pest_initial_cleanout');
  }
  return null;
}

function isSchedulableOneTimeEstimateLine(line) {
  const kind = String(line?.kind || '').toLowerCase();
  const status = String(line?.status || '').toLowerCase();
  if (kind === 'discount' || kind === 'quote_required' || line?.quoteRequired === true || status === 'quote_required') return false;

  const rawAmount = [
    line?.priceAfterDiscount,
    line?.amountAfterDiscount,
    line?.totalAfterDiscount,
    line?.price,
    line?.amount,
    line?.total,
  ].find((value) => value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)));
  if (rawAmount != null && Number(rawAmount) < 0) return false;

  const service = normalizeServiceKey(line?.service || line?.serviceKey || line?.key || '');
  const label = normalizeServiceKey(line?.displayName || line?.label || line?.name || line?.serviceName || '');
  const detail = normalizeServiceKey(line?.detail || line?.description || '');
  const text = `${service} ${label} ${detail}`;

  if (service === 'waveguard_setup') return false;
  // Billing-only rows: the rodent bait-station setup fee is invoiced, never
  // visited — the recurring rodent_bait row is the schedulable program. Left
  // in, serviceCatalogMatch keys "bait station" to the quarterly bait
  // program and Customer 360 could schedule it twice (codex #3591 r8).
  if (service === 'rodent_bait_setup') return false;
  if (text.includes('membership_setup_fee')) return false;
  return !(text.includes('waveguard') && (text.includes('setup') || text.includes('membership')));
}

function formatEstimateLine(line, { kind, estimate, serviceIndex, parentRecurringDiscounted = false, includeSourceLines = false, durationState = null }) {
  const name = String(line?.displayName || line?.label || line?.name || line?.serviceName || line?.service || '').trim();
  if (!name) return null;
  // Per-VISIT fields first; the monthly fields are a last resort and carry
  // provenance (Codex P1): a price recovered from `mo`/`monthly` is a
  // normalized monthly figure, and client copy labeling it "/application"
  // would misstate the charge (per-month copy audit rule).
  const perVisitPrice = kind === 'recurring'
    ? moneyOrNull(
        line?.perTreatment,
        line?.perApp,
        line?.perVisit,
        line?.pricePerVisit,
        line?.priceAfterDiscount,
        line?.amountAfterDiscount,
        line?.totalAfterDiscount,
        line?.price,
        line?.amount,
        line?.total,
      )
    : moneyOrNull(line?.priceAfterDiscount, line?.amountAfterDiscount, line?.totalAfterDiscount, line?.price, line?.amount, line?.total);
  const monthlyFallbackPrice = kind === 'recurring' && perVisitPrice == null
    ? moneyOrNull(line?.mo, line?.monthly)
    : null;
  const price = perVisitPrice != null ? perVisitPrice : monthlyFallbackPrice;
  if (kind !== 'recurring' && price == null) return null;

  const { omit, matched: rawMatched } = resolveScheduleCatalogMatch({ ...line, name }, name, kind === 'recurring', serviceIndex, durationState);
  if (omit) return null;
  // The matched catalog row's own cadence beats the hardcoded quarterly
  // fallback (codex r18 pre-push P0): a bare explicit semiannual palm
  // selection carries no line cadence data, and a quarterly prefill on a
  // two-application identity would book four visits. Preferring the
  // identity's frequency keeps service id and cadence agreeing whenever
  // the line itself is silent; lines WITH cadence data are untouched.
  const catalogCadence = kind === 'recurring' && rawMatched?.frequency
    ? cadenceFromEstimateLine({ frequency: rawMatched.frequency }, null)
    : null;
  const cadence = kind === 'recurring' ? cadenceFromEstimateLine(line, catalogCadence || 'quarterly') : 'one_time';
  // Never stamp the monthly catalog identity on a seasonal mosquito line
  // (codex r16 P2): the seasonal row is normally in the index (queried
  // explicitly despite is_active=false), but a fuzzy hit on mosquito_monthly
  // would make catalog-first consumers classify the plan as 12-visit
  // monthly. Fail to NO identity rather than the wrong one.
  const matched = cadence === 'seasonal_feb_oct' && rawMatched?.service_key === 'mosquito_monthly'
    ? null
    : rawMatched;
  // The scheduler (and Schedule modal) have no native every_6_weeks cadence —
  // they represent it as a custom 42-day interval. Translate here so the
  // modal pre-fill books the series the quote actually sold; intervalDays is
  // carried on the line because the modal's own inference can't recover it
  // once the catalog match rewrites `frequency`.
  const schedulerCadence = cadence === 'every_6_weeks' ? 'custom' : cadence;
  // Canonical service identity for the billing-unit gates (Codex #3173 r3):
  // legacy/name-only rows carry no `service` key, but the catalog match
  // resolves one — a name-only "Termite Station Rental" must still hit the
  // monthly-billed exemption, never stamp $31/application.
  // Engine key wins; the catalog key is the fallback for name-only legacy
  // rows — but catalog keys are ALIASES of engine keys (a rodent-bait line
  // matches the catalog's `rodent_bait_quarterly`, Codex #3173 r5), so they
  // are normalized back before any billing-unit decision. Unknown catalog
  // keys pass through unchanged.
  const CATALOG_TO_ENGINE_KEY = {
    rodent_bait_quarterly: 'rodent_bait',
    rodent_bait_monthly: 'rodent_bait',
    commercial_rodent_bait_quarterly: 'commercial_rodent_bait',
    termite_station_rental_quarterly: 'termite_station_rental',
    commercial_termite_bait_quarterly: 'commercial_termite_bait',
  };
  const rawServiceKey = String(line?.service || matched?.service_key || '').trim();
  const resolvedServiceKey = CATALOG_TO_ENGINE_KEY[rawServiceKey] || rawServiceKey;
  const durationFields = require('../services/pricing-engine/service-duration')
    .resolveAdminScheduleLineDuration(line, matched, estimate, kind, durationState);
  return {
    serviceId: matched?.id || null,
    serviceKey: matched?.service_key || line?.service || null,
    name: matched?.name || name,
    estimateLabel: name,
    category: matched?.category || null,
    billingType: matched?.billing_type || (kind === 'recurring' ? 'recurring' : 'one_time'),
    frequency: matched?.frequency || line?.frequency || null,
    visitsPerYear: matched?.visits_per_year || line?.visitsPerYear || null,
    ...durationFields,
    price,
    cadence: schedulerCadence,
    intervalDays: cadence === 'every_6_weeks' ? 42 : null,
    source: kind,
    estimateId: estimate.id,
    ...(monthlyFallbackPrice != null ? { derived: 'estimate_totals_fallback' } : {}),
    // Accepted NET one-time price (Codex #3173 r4): a manual discount
    // allocated to one-time work leaves the row's price/priceAfterDiscount
    // GROSS and stores the accepted net in manualFinalOneTime — display
    // copy and comparisons must use the net; `price` keeps its pre-fill
    // semantics.
    ...(kind !== 'recurring' && moneyOrNull(line?.manualFinalOneTime) != null
      ? { acceptedOneTimePrice: moneyOrNull(line?.manualFinalOneTime) } : {}),
    // EXPLICIT per-application provenance (Codex P1): the canonical
    // public-quote derivation owns the rules — explicit per-app signal +
    // visit count, DISCOUNTED annual preferred over the list rate, and
    // genuinely monthly-billed keys (rodent bait, station rental) excluded
    // by design. These are ENGINE result rows, not wizard lineItems, so a
    // thin field adapter feeds the one shared derivation (never a second
    // parser): perTreatment is the engine's explicit per-application
    // signal, and priceAfterDiscount is its per-treatment-after-discount.
    // Display copy keys off THIS field; `price` above keeps its historical
    // pre-fill semantics untouched. Absent = no provable per-application
    // charge, and clients keep legacy copy.
    // Explicit MONTHLY provenance ONLY for genuinely monthly-billed service
    // keys (Codex #3173 r4): every per-application row also carries `mo` as
    // a normalized list figure — stamping it would let a discount-suppressed
    // pest row fall through to an undiscounted "$X/mo". The canonical key
    // set is public-quote's (the same one that refuses per-app for them).
    ...(kind === 'recurring' && moneyOrNull(line?.mo, line?.monthly) != null && (() => {
      try {
        // Commercial recurring bills MONTHLY by rule (AGENTS.md: commercial
        // is exempt from the per-application unit — Codex #3173 r2), on top
        // of the canonical monthly-billed key set. Resolved key covers
        // name-only legacy rows (r3).
        if (resolvedServiceKey.startsWith('commercial_')) return true;
        const { MONTHLY_BILLED_SERVICE_KEYS, rodentBaitLineBillsMonthly } = require('./public-quote')._internals;
        // Legacy rodent bait plans bill monthly; 2026-08-29+ rows carry the
        // perApplicationBilled marker and bill per application instead.
        if (rodentBaitLineBillsMonthly({ ...line, service: resolvedServiceKey })) return true;
        return MONTHLY_BILLED_SERVICE_KEYS.has(resolvedServiceKey);
      } catch { return false; }
    })()
      ? { monthlyPrice: moneyOrNull(line?.mo, line?.monthly) } : {}),
    ...(kind === 'recurring' ? (() => {
      try {
        // V1-legacy-mapper rows are PRE-discount by convention and carry no
        // discounted fields — stamping their list perTreatment would
        // overstate what a discounted customer accepted (Codex #3173 r2).
        // Refuse per-application provenance for such lines; legacy totals
        // (which ARE net) tell the truth until the mapper carries net
        // per-service amounts.
        // Commercial recurring is EXEMPT from the per-application unit rule
        // (AGENTS.md; the public quote path gates on commercialDetected the
        // same way — Codex #3173 r2): it bills monthly, so its perTreatment
        // must never stamp per-application provenance. Resolved key covers
        // name-only legacy rows (r3).
        if (resolvedServiceKey.startsWith('commercial_')) return {};
        const manualAnnualValue = line?.manualFinalAnnual;
        const manualAnnual = (typeof manualAnnualValue === 'number'
          || (typeof manualAnnualValue === 'string' && manualAnnualValue.trim() !== ''))
          ? moneyOrNull(manualAnnualValue) : null;
        const appliedPct = Number(line?.discount?.appliedDiscountPercent
          ?? line?.discount?.effectiveDiscount ?? 0);
        // Line-level OR parent-level (result.recurring.discount /
        // manualDiscount — Codex #3173 r3) discount with only list figures
        // on the row: refuse provenance rather than overstate.
        if ((appliedPct > 0 || parentRecurringDiscounted)
          && moneyOrNull(line?.priceAfterDiscount) == null
          && manualAnnual === null
          && !(Number(line?.annualAfterDiscount) > 0)
          && !(Number(line?.finalAnnual) > 0)) {
          return {};
        }
        const { perApplicationForLine } = require('./public-quote')._internals;
        const cadenceFields = {
          visitsPerYear: line?.visitsPerYear,
          visits: line?.visits,
          appsPerYear: line?.appsPerYear,
          frequency: line?.frequency,
        };
        // priceAfterDiscount IS per-treatment-after-discount — when present
        // it must win outright, so the LIST annual is withheld (the
        // canonical fn would otherwise prefer annual/visits and resurrect
        // the undiscounted rate).
        const discountedPerApp = moneyOrNull(line?.priceAfterDiscount);
        // manualFinalAnnual is the accepted POST-manual-discount annual —
        // annualAfterDiscount is only pre-manual/WaveGuard (Codex #3173
        // r4). It outranks every other annual in both branches.
        // PRESENCE, not positivity (Codex #3173 r5): a fixed/100% manual
        // discount that consumes the whole base stamps manualFinalAnnual: 0
        // — an accepted ZERO must win over the pre-manual annual, not be
        // rejected into it.
        const acceptedAnnual = manualAnnual !== null
          ? manualAnnual
          : (Number(line?.annualAfterDiscount) > 0 ? Number(line.annualAfterDiscount) : undefined);
        // An accepted annual of ZERO means the discount consumed the whole
        // base — there is no per-application CHARGE to quote, and the
        // canonical helper would fall back to the LIST rate here (its
        // discountedAnnual > 0 test). Refuse: the net totals tell the truth.
        if (acceptedAnnual === 0 && !includeSourceLines) return {};
        // The rodent billing-unit marker must ride the adapter objects
        // (codex #3591 r5 P1): rodentBaitLineBillsMonthly inside the
        // canonical helper reads it off the LINE it receives — a fresh
        // object without it reclassifies a new per-application rodent row
        // as legacy monthly and returns no provenance.
        const billingMarker = line?.perApplicationBilled === true ? { perApplicationBilled: true } : {};
        // Completion can represent a fully discounted application. Prove
        // its unit/cadence through the canonical mapper using the original
        // per-application base; a monthly line must never become free work.
        if (includeSourceLines && (acceptedAnnual === 0 || discountedPerApp === 0)) {
          const basis = perApplicationForLine({ service: resolvedServiceKey,
            perApp: moneyOrNull(line?.perApp, line?.perTreatment), perVisit: line?.perVisit,
            ...cadenceFields, ...billingMarker });
          return basis ? { perApplicationPrice: 0 } : {};
        }
        const pa = perApplicationForLine(discountedPerApp != null
          ? {
            service: resolvedServiceKey,
            perApp: discountedPerApp,
            ...cadenceFields,
            annualAfterDiscount: acceptedAnnual,
            ...billingMarker,
          }
          : {
            service: resolvedServiceKey,
            perApp: moneyOrNull(line?.perApp, line?.perTreatment) || undefined,
            perVisit: line?.perVisit,
            ...cadenceFields,
            annualAfterDiscount: acceptedAnnual,
            finalAnnual: line?.finalAnnual,
            annual: line?.annual ?? line?.ann,
            ...billingMarker,
          });
        return pa?.amount > 0 ? { perApplicationPrice: pa.amount } : {};
      } catch { return {}; }
    })() : {}),
  };
}

// The scheduler cadence for an authored count of visits a year: a named cadence the New Appointment modal books, else an
// even custom interval.
const PROPOSAL_CADENCE_FOR_VISITS = Object.freeze({
  52: 'weekly', 26: 'biweekly', 12: 'monthly', 6: 'bimonthly', 4: 'quarterly', 3: 'triannual', 2: 'semiannual', 1: 'annual',
});
function proposalCadence(visitsPerYear) {
  const named = PROPOSAL_CADENCE_FOR_VISITS[visitsPerYear];
  return named ? { cadence: named, intervalDays: null } : { cadence: 'custom', intervalDays: Math.round(365 / visitsPerYear) };
}

// An authored commercial proposal (estimate_data.proposal, services/estimate-proposal.js) is the agreement, and it
// prices its own visits: a program bills its price per application at its visits a year, a building line bills its
// amount once per period, and corrective work is one-time. The engine rows read below never see any of it, so a
// programs-only proposal fell to the totals fallback: one quarterly line at the MONTHLY average, and a $300 application
// prefilled at $100 (pipeline audit 2026-10-30, item 2). Commercial visits stay off the residential catalog (no service
// id or key, as services/commercial-first-visit.js books them). Null when the estimate has no authored proposal.
function authoredProposalScheduleLines(estimate) {
  const { normalizeProposal, OCCURRENCES_PER_YEAR } = require('../services/estimate-proposal');
  const proposal = normalizeProposal(estimate);
  if (proposal.enabled !== true || proposal.synthesized === true) return null;
  const line = ({ name, price, recurring, visitsPerYear = null, cadence = null, minutes = null, unitPrice = {} }) => ({
    serviceId: null,
    serviceKey: null,
    name,
    estimateLabel: name,
    category: null,
    billingType: recurring ? 'recurring' : 'one_time',
    frequency: null,
    visitsPerYear,
    duration: minutes,
    price,
    ...(recurring ? cadence : { cadence: 'one_time', intervalDays: null }),
    source: recurring ? 'recurring' : 'one_time',
    estimateId: estimate.id,
    ...unitPrice,
  });
  const lines = (proposal.programs || []).map((program) => line({
    name: program.label,
    price: program.pricePerApplication,
    recurring: true,
    visitsPerYear: program.frequencyPerYear,
    cadence: proposalCadence(program.frequencyPerYear),
    minutes: program.visitMinutes || null,
    unitPrice: { perApplicationPrice: program.pricePerApplication },
  }));
  const multiBuilding = proposal.buildings.length > 1;
  for (const building of proposal.buildings) {
    for (const item of building.lineItems) {
      if (!(item.amount > 0)) continue;
      const name = `${multiBuilding ? `${building.name} — ` : ''}${item.description || 'Service'}`;
      if (item.frequency === 'one_time') {
        lines.push(line({ name, price: item.amount, recurring: false }));
      } else if (item.frequency === 'per_application') {
        if (!(item.visitsPerYear > 0)) continue;
        lines.push(line({ name, price: item.amount, recurring: true, visitsPerYear: item.visitsPerYear,
          cadence: proposalCadence(item.visitsPerYear), unitPrice: { perApplicationPrice: item.amount } }));
      } else {
        lines.push(line({ name, price: item.amount, recurring: true, visitsPerYear: OCCURRENCES_PER_YEAR[item.frequency] || null,
          cadence: { cadence: item.frequency, intervalDays: null },
          unitPrice: item.frequency === 'monthly' ? { monthlyPrice: item.amount } : {} }));
      }
    }
  }
  for (const work of proposal.correctiveWork || []) {
    if (work.amount > 0) lines.push(line({ name: work.label || 'Corrective work', price: work.amount, recurring: false }));
  }
  return lines;
}

function scheduleLinesFromEstimate(estimate, serviceIndex, { includeSourceLines = false } = {}) {
  const authoredLines = authoredProposalScheduleLines(estimate);
  if (authoredLines) return authoredLines;
  const estData = parseJsonObject(estimate.estimate_data);
  let recurringSvcList = [];
  let oneTimeList = [];
  try {
    const lists = acceptanceServiceLists(estData, { preserveDuplicates: includeSourceLines });
    recurringSvcList = lists.recurringSvcList || [];
    oneTimeList = lists.oneTimeList || [];
  } catch {
    recurringSvcList = [];
    oneTimeList = [];
  }
  // Parent-level recurring discount (Codex #3173 r3): persisted engine
  // estimates commonly store the WaveGuard/manual discount at
  // result.recurring.discount while service rows keep LIST perTreatment
  // values — per-application provenance must be refused for those rows or
  // the UI would present undiscounted figures as the accepted price.
  let parentRecurringDiscounted = false;
  try {
    const rec = estData?.result?.recurring || estData?.recurring || {};
    // Manual discounts persist at result.manualDiscount /
    // result.totals.manualDiscount / summary.manualDiscount (Codex #3173
    // r4) — resolve them through the SAME normalizer the estimate page
    // uses, plus the recurring-scoped legacy spots.
    const { normalizeManualDiscountSummary } = require('./estimate-public');
    const recManual = rec?.manualDiscount || null;
    // Only the discount's RECURRING slice suppresses recurring provenance
    // (Codex #3173 r3): a fixed discount redirected entirely to one-time
    // work persists amount > 0 with recurringAmount: 0, and the recurring
    // lines' charges are unchanged. Same fallback rule as
    // manualDiscountMonthlyAmount: recurringAmount ?? amount.
    const manual = normalizeManualDiscountSummary(estData);
    const manualHitsRecurring = !!manual && Number(manual.recurringAmount ?? manual.amount) > 0;
    const recManualHitsRecurring = !!recManual
      && Number(recManual.recurringAmount ?? recManual.amount ?? recManual.value) > 0;
    parentRecurringDiscounted = Number(rec?.discount) > 0
      || manualHitsRecurring
      || recManualHitsRecurring;
  } catch { parentRecurringDiscounted = false; }
  const schedulableOneTimeList = oneTimeList.filter(isSchedulableOneTimeEstimateLine);
  const monthlyTotal = Number(estimate.monthly_total || 0);
  const annualTotal = Number(estimate.annual_total || 0);
  const hasRecurringEstimateTotal = monthlyTotal > 0 || annualTotal > 0;
  const onlyFilteredBillingRows = recurringSvcList.length === 0
    && oneTimeList.length > 0
    && schedulableOneTimeList.length === 0;
  const suppressFallback = onlyFilteredBillingRows && !hasRecurringEstimateTotal;

  const durationState = { exclusionAllocated: false };
  const lines = [
    ...recurringSvcList.map((line, index) => {
      const formatted = formatEstimateLine(line, { kind: 'recurring', estimate, serviceIndex, parentRecurringDiscounted, includeSourceLines, durationState });
      return formatted && includeSourceLines
        ? { ...formatted, sourceLine: line, sourceLineKey: `recurring:${index}`, parentRecurringDiscounted }
        : formatted;
    }),
    ...schedulableOneTimeList.map((line, index) => {
      const formatted = formatEstimateLine(line, { kind: 'one_time', estimate, serviceIndex, durationState });
      return formatted && includeSourceLines
        ? { ...formatted, sourceLine: line, sourceLineKey: `one_time:${index}` }
        : formatted;
    }),
  ].filter(Boolean);

  // Completion must distinguish two otherwise identical sold lines and must
  // never promote a quote-total fallback into this job's accepted price.
  // Raw source lines remain server-internal; existing scheduling responses
  // retain their display deduplication and fallback behavior below.
  if (includeSourceLines) return lines;

  if (lines.length === 1 && lines[0].price == null && !durationState.omittedConflict) {
    lines[0].price = moneyOrNull(estimate.onetime_total, estimate.monthly_total);
    // Same provenance rule as the zero-line fallback below: this price came
    // from the estimate's bare totals, not a per-visit quote line.
    if (lines[0].price != null) {
      lines[0].derived = 'estimate_totals_fallback';
      // The recovered figure is monthly when it came from monthly_total —
      // explicit monthly provenance keeps mixed-unit labels honest.
      if (lines[0].source === 'recurring' && Number(estimate.monthly_total) > 0 && lines[0].monthlyPrice == null) {
        lines[0].monthlyPrice = Number(estimate.monthly_total);
      }
    }
  }

  if (lines.length === 0 && !suppressFallback) {
    const annualMonthlyEquivalent = annualTotal > 0
      ? annualTotal / 12
      : null;
    const fallbackPrice = hasRecurringEstimateTotal
      ? moneyOrNull(monthlyTotal > 0 ? monthlyTotal : null, annualMonthlyEquivalent)
      : moneyOrNull(estimate.onetime_total, estimate.monthly_total);
    const fallbackName = estimate.service_interest || estimate.waveguard_tier || 'Accepted estimate';
    const fallbackIsRecurring = hasRecurringEstimateTotal;
    const { omit, matched } = resolveScheduleCatalogMatch(
      { name: fallbackName }, fallbackName, fallbackIsRecurring, serviceIndex, durationState, { isFallback: true },
    );
    if (omit) return lines;
    const { serviceDurationMinutes } = require('../services/service-library');
    lines.push({
      serviceId: matched?.id || null,
      serviceKey: matched?.service_key || null,
      name: matched?.name || fallbackName,
      estimateLabel: fallbackName,
      category: matched?.category || null,
      billingType: matched?.billing_type || (fallbackIsRecurring ? 'recurring' : 'one_time'),
      frequency: matched?.frequency || null,
      visitsPerYear: matched?.visits_per_year || null,
      duration: matched ? serviceDurationMinutes(matched, matched.default_duration_minutes || null) : null,
      price: fallbackPrice,
      ...fallbackCadenceFields(matched, fallbackIsRecurring),
      source: fallbackIsRecurring ? 'recurring' : 'one_time',
      estimateId: estimate.id,
      // This price came from the estimate's MONTHLY/one-time totals, not a
      // real per-visit quote line — client copy must not label it
      // "/application" (the per-month audit rule).
      derived: 'estimate_totals_fallback',
      ...(fallbackIsRecurring && monthlyTotal > 0 ? { monthlyPrice: monthlyTotal } : {}),
    });
  }

  const seen = new Set();
  return lines.filter((line) => {
    const key = `${line.serviceId || line.name}|${line.price ?? ''}|${line.cadence}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

let healthScoreColumnsCache = null;

async function getHealthScoreColumns() {
  if (healthScoreColumnsCache) return healthScoreColumnsCache;
  try {
    const exists = await db.schema.hasTable('customer_health_scores');
    if (!exists) {
      healthScoreColumnsCache = new Set();
      return healthScoreColumnsCache;
    }
    const result = await db.raw(
      "SELECT column_name FROM information_schema.columns WHERE table_name = 'customer_health_scores'"
    );
    healthScoreColumnsCache = new Set((result.rows || []).map(r => r.column_name));
    return healthScoreColumnsCache;
  } catch (err) {
    logger.warn(`[customers] health score column detection failed: ${err.message}`);
    healthScoreColumnsCache = new Set();
    return healthScoreColumnsCache;
  }
}

// The same latest recorded row supplies directory display and filter predicates.
// Column alternatives cover existing schema versions; missing data stays NULL.
function latestHealthValueRaw(columns, field) {
  const candidates = {
    score: ['overall_score', 'health_score'],
    grade: ['score_grade'],
    risk: ['churn_risk', 'churn_risk_level'],
    probability: ['churn_probability'],
  };
  const column = candidates[field].find((name) => columns.has(name));
  if (!column) return db.raw('NULL');
  const orderCol = ['scored_at', 'score_date', 'created_at', 'id'].find((name) => columns.has(name)) || 'id';
  return db.raw(`(
    SELECT ?? FROM customer_health_scores
    WHERE customer_health_scores.customer_id = customers.id
    ORDER BY ?? DESC NULLS LAST, id DESC LIMIT 1
  )`, [column, orderCol]);
}

const customerHealthFilterSchema = Joi.object({
  healthGrade: Joi.string().valid('A', 'B', 'C', 'D', 'F', 'ungraded'),
  healthRisk: Joi.string().valid('low', 'moderate', 'high', 'critical', 'at_risk'),
  minHealthScore: Joi.number().integer().min(0).max(100),
  maxHealthScore: Joi.number().integer().min(Joi.ref('minHealthScore', { adjust: (value) => value ?? 0 })).max(100),
  minChurnProbability: Joi.number().min(0).max(100),
  retention: Joi.string().valid('outreach_sent', 'saved', 'revenue_saved', 'upsell_accepted', 'upsell_revenue'),
});

function applyCustomerHealthFilters(query, filters, columns) {
  const { healthGrade, healthRisk, minHealthScore, maxHealthScore, minChurnProbability, retention } = filters;
  if (healthGrade === 'ungraded') query.whereNull(latestHealthValueRaw(columns, 'grade'));
  else if (healthGrade) query.where(latestHealthValueRaw(columns, 'grade'), healthGrade);
  const riskValues = {
    low: ['low', 'healthy'], moderate: ['moderate', 'watch'],
    high: ['high', 'at_risk'], critical: ['critical'],
    at_risk: ['high', 'at_risk', 'critical'],
  };
  if (healthRisk) query.whereIn(latestHealthValueRaw(columns, 'risk'), riskValues[healthRisk]);
  if (minHealthScore != null) query.where(latestHealthValueRaw(columns, 'score'), '>=', minHealthScore);
  if (maxHealthScore != null) query.where(latestHealthValueRaw(columns, 'score'), '<=', maxHealthScore);
  if (minChurnProbability != null) query.where(latestHealthValueRaw(columns, 'probability'), '>=', minChurnProbability / 100);
  if (retention) {
    // Match the existing RetentionEngine.getMetrics(30) creation cohort.
    // EXISTS returns each customer once even with several matching records.
    const upsell = retention.startsWith('upsell_');
    const table = upsell ? 'upsell_opportunities' : 'retention_outreach';
    const records = db(table).select('customer_id')
      .whereRaw('??.customer_id = customers.id', [table])
      .where('created_at', '>', filters.retentionSince);
    if (upsell) records.where('status', 'accepted');
    else if (retention === 'outreach_sent') records.whereIn('status', ['sent', 'completed', 'customer_responded', 'save_successful', 'save_failed']);
    else records.where(function () { this.where('outcome', 'retained').orWhere('status', 'save_successful'); });
    if (retention === 'revenue_saved') records.where('revenue_saved', '>', 0);
    if (retention === 'upsell_revenue') records.where('estimated_monthly_value', '>', 0);
    query.whereExists(records);
  }
  return query;
}

async function latestHealthScoreForCustomer(customerId) {
  const columns = await getHealthScoreColumns();
  if (!columns.size) return null;
  const orderCol = columns.has('scored_at')
    ? 'scored_at'
    : columns.has('score_date')
      ? 'score_date'
      : columns.has('created_at')
        ? 'created_at'
        : 'id';
  return db('customer_health_scores')
    .where({ customer_id: customerId })
    .orderBy(orderCol, 'desc')
    .first()
    .catch(e => {
      logger.warn(`[customers:${customerId}] health_scores: ${e.message}`);
      return null;
    });
}

const {
  normalizeIrrigationEmailContacts,
  optedInIrrigationContactRecipients,
  validateOptedInContactsForSave,
} = require('../services/irrigation-email-contacts');

// PUT /:id fields whose change emits a `customer.update_sensitive` audit
// event (contact identity, address, money/lane, and the payer/occupant
// classification — contact_role is as operationally significant as the
// service_contact*_role slots already listed).
const SENSITIVE_CUSTOMER_FIELDS = Object.freeze([
  'email', 'phone', 'secondary_phone', 'address_line1', 'address_line2', 'city', 'state', 'zip',
  'monthly_rate', 'active', 'pipeline_stage',
  'service_contact_name', 'service_contact_phone', 'service_contact_email',
  'service_contact2_name', 'service_contact2_phone', 'service_contact2_email',
  'service_contact3_name', 'service_contact3_phone', 'service_contact3_email',
  'service_contact_role', 'service_contact2_role', 'service_contact3_role',
  'payer_id', 'billing_mode', 'contact_role',
  // Routes every inbound text from a shared phone (codex #6268 r1).
  'sms_primary_for_shared_phone',
  'irrigation_email_contacts',
]);

function isValidStage(stage) {
  return !stage || CUSTOMER_STAGE_SET.has(stage);
}

// Codex round-8 audit P1 (#4131): sendViaSMSAndEmail resolves
// { ok: true, settled_zero_due: true } (or covered_by_credit) for an
// invoice fully offset by live account credit at send time — genuine
// success, but NOTHING was texted or emailed. Named + exported so the
// annual-prepay-invoice route's settledByDepositCredit reuse is testable
// in isolation.
function deliverySettledLiveCredit(delivery) {
  return !!(delivery?.settled_zero_due || delivery?.covered_by_credit);
}

// Lifecycle field stamps on pipeline_stage change now live in the canonical
// customer-stages service (single source of truth for member_since /
// churned_at / active consistency, shared with the Intelligence Bar paths) —
// imported at top; still re-exported below for this route's test suite.

function mapPipelineCustomer(c, stage = c.pipeline_stage) {
  return {
    id: c.id,
    firstName: c.first_name || '',
    lastName: c.last_name || '',
    name: `${c.first_name || ''} ${c.last_name || ''}`.trim(),
    accountId: c.account_id,
    profileLabel: c.profile_label,
    address: formatAddress({
      line1: c.address_line1,
      line2: c.address_line2,
      city: c.city,
      state: c.state,
      zip: c.zip,
    }),
    phone: c.phone,
    tier: c.waveguard_tier,
    monthlyRate: parseFloat(c.monthly_rate || 0),
    leadScore: c.lead_score,
    leadSource: c.lead_source,
    pipelineStage: stage,
    stageEnteredAt: c.pipeline_stage_changed_at,
    pipelineStageChangedAt: c.pipeline_stage_changed_at,
    nextFollowUp: c.next_follow_up_date,
  };
}

function toCoordinate(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

// The newest person touch (contactTouchSql) replaces the stored customers.last_contact_date, which only web forms
// and quotes write. Read-only.
function lastTouchSql() {
  return require('../services/customer-intelligence/quiet-customers').contactTouchSql('customers');
}

// The directory's last_contact ORDER BY: the person touch with NULLS LAST both ways.
function lastContactOrderSql(touchSql, dir) {
  return `${touchSql} ${dir} NULLS LAST`;
}

// The detail screen's last contact. A failed read keeps the stored value.
async function servedLastContactDate(c) {
  const touchSql = lastTouchSql();
  try {
    const touch = await db('customers').where('customers.id', c.id).first(db.raw(`${touchSql} as last_touch_at`));
    return touch ? touch.last_touch_at : null;
  } catch (e) {
    logger.warn(`[customers:${c.id}] last_touch: ${e.message}`);
    return c.last_contact_date;
  }
}

const COMPACT_OMITTED_AGGREGATE_FIELDS = [
  'lastContactDate',
  'lifetimeRevenue',
  'totalServices',
  'lastServiceDate',
  'nextServiceDate',
  'serviceTypes',
  'serviceCount',
  'lastRating',
  'tags',
  'balanceOwed',
  'overdueInvoiceCount',
  'healthScore',
  'healthGrade',
  'cardsOnFile',
];

function stripCompactAggregateFields(row) {
  const out = { ...row };
  for (const field of COMPACT_OMITTED_AGGREGATE_FIELDS) delete out[field];
  return out;
}

function mapCustomerListRow(c) {
  return {
    id: c.id, firstName: c.first_name, lastName: c.last_name,
    ...(c.matched_home_address ? { matchedHomeAddress: c.matched_home_address } : {}),
    accountId: c.account_id, profileLabel: c.profile_label,
    isPrimaryProfile: !!c.is_primary_profile,
    contactRole: c.contact_role || null,
    email: c.email, phone: c.phone, city: c.city,
    secondaryPhone: c.secondary_phone,
    secondaryContactName: c.secondary_contact_name,
    serviceContactName: c.service_contact_name, serviceContactRole: c.service_contact_role,
    serviceContactPhone: c.service_contact_phone,
    serviceContactEmail: c.service_contact_email,
    serviceContact2Name: c.service_contact2_name, serviceContact2Role: c.service_contact2_role,
    serviceContact2Phone: c.service_contact2_phone,
    serviceContact2Email: c.service_contact2_email,
    serviceContact3Name: c.service_contact3_name, serviceContact3Role: c.service_contact3_role,
    serviceContact3Phone: c.service_contact3_phone,
    serviceContact3Email: c.service_contact3_email,
    address: formatAddress({ line1: c.address_line1, line2: c.address_line2, city: c.city, state: c.state, zip: c.zip }),
    // Stored coordinates (customers.latitude/longitude, filled by create/edit
    // geocoding and the hourly sweep). The Map view places markers from these
    // only; null means "not located yet". Numeric columns arrive as strings.
    lat: toCoordinate(c.latitude), lng: toCoordinate(c.longitude),
    tier: c.waveguard_tier, monthlyRate: parseFloat(c.monthly_rate || 0),
    // The server's canonical membership verdict (tier, or a positive rate with
    // no tier; Commercial and the sentinel tiers are not members). Clients
    // that need "is a member" read this instead of copying the predicate.
    hasActivePlan: hasMembership(c),
    memberSince: c.member_since, active: c.active,
    pipelineStage: c.pipeline_stage, leadScore: c.lead_score,
    churnReasonCode: c.churn_reason_code,
    leadSource: c.lead_source, leadSourceDetail: c.lead_source_detail,
    landingPageUrl: c.landing_page_url, companyName: c.company_name,
    propertyType: c.property_type,
    // The list query selects last_touch_at (newest person touch); a row from a query that does not falls back to the stored column.
    lastContactDate: 'last_touch_at' in c ? c.last_touch_at : c.last_contact_date, lastContactType: c.last_contact_type,
    nextFollowUp: c.next_follow_up_date,
    // lifetime_revenue_net is the payments-derived net computed by the list
    // query; the bare column is a writer-less legacy fallback for callers
    // that don't select it.
    lifetimeRevenue: parseFloat(c.lifetime_revenue_net ?? c.lifetime_revenue ?? 0),
    totalServices: parseInt(c.total_services || c.services_count || 0),
    lastServiceDate: c.last_service_date, nextServiceDate: c.next_service_date,
    serviceTypes: c.service_types || '',
    serviceCount: parseInt(c.service_type_count || 0),
    lastRating: c.last_rating != null ? parseInt(c.last_rating) : null,
    tags: (c.tags_str || '').split(',').filter(Boolean),
    balanceOwed: parseFloat(c.balance_owed || 0),
    overdueInvoiceCount: Number(c.overdue_invoice_count || 0),
    healthScore: c.health_score != null ? parseInt(c.health_score) : null,
    healthGrade: c.health_grade || null,
    cardsOnFile: parseInt(c.cards_on_file || 0),
    // Active saved properties. Callers that don't select property_count
    // (quick-add echoes, detail mappers) read 0 — never a guess of 1: a row
    // may legitimately have no customer_properties row yet (pre-06-29
    // customers whose sole-property anchor has not been written).
    propertyCount: parseInt(c.property_count || 0),
  };
}

// role travels WITH its slot through compaction — otherwise compacting slot 2
// into slot 1 would leave slot 1 wearing slot 1's old role.
const SERVICE_CONTACT_SLOT_FIELDS = [
  ['service_contact_name', 'service_contact_phone', 'service_contact_email', 'service_contact_role'],
  ['service_contact2_name', 'service_contact2_phone', 'service_contact2_email', 'service_contact2_role'],
  ['service_contact3_name', 'service_contact3_phone', 'service_contact3_email', 'service_contact3_role'],
];

function compactServiceContactSlots(updates, before = {}) {
  const hasServiceContactUpdate = SERVICE_CONTACT_SLOT_FIELDS
    .flat()
    .some((field) => Object.prototype.hasOwnProperty.call(updates, field));
  if (!hasServiceContactUpdate) return updates;

  const normalizedValue = (value) => {
    if (value === undefined || value === null) return null;
    if (typeof value === 'string' && value.trim() === '') return null;
    return value;
  };

  // Roles belong to PEOPLE, not slot positions. The edit form submits only
  // name/phone/email (echoing every field on every save), so each slot's
  // role is re-derived by matching the slot's resulting identity against
  // the slots stored BEFORE the save (phone, then email, then exact name):
  // the same person — even shifted to a different slot by a delete —
  // keeps their pipeline-recorded role, and a genuinely new person never
  // inherits the old one (codex rounds 2/3/5).
  const normKey = (v) => String(v == null ? '' : v).trim().toLowerCase();
  const phoneKey = (v) => String(v == null ? '' : v).replace(/\D/g, '').slice(-10);
  const beforeSlots = SERVICE_CONTACT_SLOT_FIELDS.map(([nameCol, phoneCol, emailCol, roleCol]) => ({
    name: before[nameCol], phone: before[phoneCol], email: before[emailCol], role: normalizedValue(before[roleCol]),
  }));
  const roleForIdentity = ([name, phone, email]) => {
    const match = beforeSlots.find((b) => phoneKey(phone) && phoneKey(phone) === phoneKey(b.phone))
      || beforeSlots.find((b) => normKey(email) && normKey(email) === normKey(b.email))
      || beforeSlots.find((b) => normKey(name) && normKey(name) === normKey(b.name));
    return match ? match.role : null;
  };

  const compacted = SERVICE_CONTACT_SLOT_FIELDS
    .map((fields) => {
      const identity = fields.slice(0, 3).map((field) => (
        Object.prototype.hasOwnProperty.call(updates, field)
          ? normalizedValue(updates[field])
          : normalizedValue(before[field])
      ));
      // An explicit role in the payload wins (the pipeline's own writes);
      // otherwise the role follows the person.
      const role = Object.prototype.hasOwnProperty.call(updates, fields[3])
        ? normalizedValue(updates[fields[3]])
        : roleForIdentity(identity);
      return [...identity, role];
    })
    // Survival is judged on name/phone/email only — a role with no person
    // attached must not keep a ghost slot alive.
    .filter((slot) => slot.slice(0, 3).some((value) => value !== null));

  SERVICE_CONTACT_SLOT_FIELDS.forEach((fields, index) => {
    const slot = compacted[index] || fields.map(() => null);
    fields.forEach((field, fieldIndex) => {
      updates[field] = slot[fieldIndex];
    });
  });

  // Consent artifact sync (#2948): the consent stamp describes the exact
  // people stored when it was recorded. If this save changes any slot's
  // identity (name/phone/email), the old stamp no longer describes the
  // stored list — clear it rather than leave one person's consent attached
  // to another. Admin saves have no attestation flow, so clearing (never
  // restamping) is the only honest write here; identity-preserving saves
  // (role-only updates, echoed unchanged fields) keep the stamp.
  const consentCompareValue = (value) => {
    const normalized = normalizedValue(value);
    return typeof normalized === 'string' ? normalized.trim() : normalized;
  };
  const identityChanged = SERVICE_CONTACT_SLOT_FIELDS
    .flatMap((fields) => fields.slice(0, 3))
    .some((field) => consentCompareValue(updates[field]) !== consentCompareValue(before[field]));
  if (identityChanged) {
    updates.service_contacts_consent_at = null;
    updates.service_contacts_consent_source = null;
    updates.service_contacts_consent_text_version = null;
  }

  return updates;
}

const SERVICE_CONTACT_ALL_COLS = SERVICE_CONTACT_SLOT_FIELDS.flat();

function snapshotServiceContactPatch(updates, ibRoles) {
  const raw = Object.fromEntries(
    SERVICE_CONTACT_ALL_COLS.filter((col) => updates[col] !== undefined).map((col) => [col, updates[col]]),
  );
  const active = Object.keys(raw).length > 0 || Object.keys(ibRoles || {}).length > 0;
  return { raw, active };
}

function assertPartialSlotIdentityUnchanged(contactPatch, before, lockedBefore) {
  if (!before || !lockedBefore) return;
  for (const [n, p, e] of SERVICE_CONTACT_SLOT_FIELDS) {
    const provided = [n, p, e].filter((col) => contactPatch.raw[col] !== undefined);
    if (provided.length === 0) continue;
    const norm = (row) => [row[n], row[p], row[e]].map((v) => String(v || '').trim().toLowerCase());
    if (JSON.stringify(norm(before)) !== JSON.stringify(norm(lockedBefore))) {
      throw Object.assign(new Error('Service contact slots changed while saving. Reload the customer and try again.'), {
        statusCode: 409, isOperational: true, code: 'contact_slot_changed',
      });
    }
  }
}

function applyLockedServiceContactCompaction(updates, contactPatch, ibRoles, lockedBefore, preLockBefore = null) {
  if (!contactPatch.active) return;
  assertPartialSlotIdentityUnchanged(contactPatch, preLockBefore, lockedBefore);
  for (const col of SERVICE_CONTACT_ALL_COLS) {
    if (contactPatch.raw[col] !== undefined) updates[col] = contactPatch.raw[col];
    else delete updates[col];
  }
  delete updates.service_contacts_consent_at;
  delete updates.service_contacts_consent_source;
  delete updates.service_contacts_consent_text_version;
  Object.assign(updates, ibRoles);
  compactServiceContactSlots(updates, lockedBefore);
  const CustomerContact = require('../services/customer-contact');
  const survivingPhones = CustomerContact.getServiceContactSlots({ ...lockedBefore, ...updates })
    .map((s) => s.phone).filter(Boolean);
  const prunedPrefs = CustomerContact.pruneRemovedUnconsentedSlotKeys(lockedBefore, survivingPhones, null);
  if (prunedPrefs) updates.service_preferences = JSON.stringify(prunedPrefs);
}

function applyCustomerListFilters(query, filters, healthColumns) {
  const { search, stage, tier, tag, source, area, city, cards, hasBalance, hasEmail, lastVisited, homeNotes, searchHomes, searchContacts } = filters;
  if (search) {
    query = applyCustomerSearchFilter(query, search, {
      homes: searchHomes === true,
      secondaryContacts: searchContacts === true,
    });
  }
  if (['1', 'true', true].includes(hasEmail)) {
    query = query.whereRaw("NULLIF(BTRIM(COALESCE(customers.email, '')), '') IS NOT NULL");
  }
  if (stage) query = query.where('pipeline_stage', stage);
  if (tier === 'none') query = query.whereNull('waveguard_tier');
  else if (tier) query = query.where('waveguard_tier', tier);
  if (city) query = query.whereILike('city', `%${city}%`);
  if (source) query = query.where('lead_source', source);
  if (area) query = query.whereILike('city', `%${area}%`);
  if (tag) query = query.whereExists(function () {
    this.select('*').from('customer_tags').whereRaw('customer_tags.customer_id = customers.id').where('tag', tag);
  });
  if (cards === 'has') {
    query = query.whereExists(function () {
      this.select(db.raw('1')).from('payment_methods').whereRaw('payment_methods.customer_id = customers.id');
    });
  } else if (cards === 'none') {
    query = query.whereNotExists(function () {
      this.select(db.raw('1')).from('payment_methods').whereRaw('payment_methods.customer_id = customers.id');
    });
  }
  if (homeNotes === 'missing' || homeNotes === 'has') {
    query = require('../services/home-note').applyHomeNotesFilter(query, homeNotes);
  }
  if (hasBalance === 'true' || hasBalance === true) {
    const { applyOpenSelfPayPredicates } = require('../services/open-balance');
    query = query.whereExists(function () {
      applyOpenSelfPayPredicates(
        this.select('invoices.customer_id').from('invoices')
          .whereRaw('invoices.customer_id = customers.id'),
      );
    });
  }
  if (lastVisited && lastVisited !== 'all') {
    if (lastVisited === 'never') {
      query = query.whereNotExists(function () {
        this.select(db.raw('1')).from('service_records').whereRaw('service_records.customer_id = customers.id')
          .whereRaw("COALESCE(service_records.status, 'completed') = 'completed'");
      });
    } else {
      const days = parseInt(lastVisited, 10);
      if (Number.isFinite(days) && days >= 0) {
        query = query.whereExists(function () {
          // Last COMPLETED visit, the same rule as the list's last_service_date.
          this.select('customer_id').from('service_records')
            .whereRaw('service_records.customer_id = customers.id')
            .whereRaw("COALESCE(service_records.status, 'completed') = 'completed'")
            .groupBy('customer_id')
            .havingRaw('MAX(service_date) >= ?::date - (? * INTERVAL \'1 day\')', [etDateString(), days]);
        });
      }
    }
  }
  return applyCustomerHealthFilters(query, filters, healthColumns);
}

async function auditCustomerMutation(req, action, customerId, metadata = {}, critical = false, trx = null) {
  await recordAuditEvent({
    actor_type: 'technician',
    actor_id: req.technicianId || null,
    action,
    resource_type: 'customer',
    resource_id: customerId,
    metadata,
    ip_address: req.ip,
    user_agent: req.get('user-agent') || null,
    critical,
    trx,
  });
}

function phoneLast10(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

// The contact families on a row are re-judged after a save that rewrites a
// slot field OR the holder's own number (codex #6363 r35 P2): a number the
// holder now owns is no contact's — contactSessionFor refuses it — so the
// family minted for it ends with this edit, not on some later slot save.
function contactIdentityEdited(updates, before) {
  return SERVICE_CONTACT_SLOT_FIELDS.flat().some((field) => Object.prototype.hasOwnProperty.call(updates, field))
    || (updates.phone !== undefined && phoneLast10(updates.phone) !== phoneLast10(before.phone));
}

function cleanText(value) {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

function cleanOptionalText(value) {
  const cleaned = cleanText(value);
  return cleaned || null;
}

function cleanEmail(value) {
  const cleaned = cleanText(value).toLowerCase();
  return cleaned || null;
}

function isEmailLike(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail(value) || '');
}

function comparableEmail(value) {
  return String(value || '').trim().toLowerCase();
}

// Service-contact slots on PUT /:id, with their column widths
// (20260422000002 / 20260611000004 migrations).
const SERVICE_CONTACT_SLOTS = [
  { column: 'service_contact', field: 'serviceContact', label: 'Service contact' },
  { column: 'service_contact2', field: 'serviceContact2', label: 'Service contact 2' },
  { column: 'service_contact3', field: 'serviceContact3', label: 'Service contact 3' },
];
const SERVICE_CONTACT_PARTS = [
  { part: 'name', suffix: 'Name', max: 100 },
  { part: 'phone', suffix: 'Phone', max: 20 },
  { part: 'email', suffix: 'Email', max: 150 },
];

// Normalizes in `updates` each service-contact value that differs from the
// stored row (the editor posts every slot; an unchanged stored value is not a
// new write and never blocks an unrelated save). A blank value clears and is
// always allowed. A phone takes the primary phone's normalization and NANP
// check and must read as a phone number; an email takes the primary email's
// normalization and must look like an address. Returns the first problem as
// { error, field } (field = the request body key), else null.
function normalizeChangedServiceContacts(updates, before) {
  const { isLikelyE164 } = require('../utils/phone');
  for (const slot of SERVICE_CONTACT_SLOTS) {
    for (const { part, suffix, max } of SERVICE_CONTACT_PARTS) {
      const column = `${slot.column}_${part}`;
      const value = updates[column];
      if (value === undefined || String(value ?? '') === String(before[column] ?? '')) continue;
      const field = `${slot.field}${suffix}`;
      if (value !== null && typeof value !== 'string') return { error: `${slot.label} ${part} must be text.`, field };
      if (!cleanText(value)) continue;
      if (part === 'phone') {
        const problem = contactPhoneProblem(value);
        if (problem) return { error: problem, field };
        updates[column] = normalizeContactPhone(value);
        if (!isLikelyE164(updates[column])) return { error: `${cleanText(value)} is not a valid phone number for ${slot.label}.`, field };
      } else if (part === 'email') {
        updates[column] = normalizeContactEmail(value);
        if (!isEmailLike(updates[column])) return { error: `Enter a valid email address for ${slot.label}.`, field };
      }
      if (updates[column].length > max) return { error: `${slot.label} ${part} must be ${max} characters or fewer.`, field };
    }
  }
  return null;
}

const ADMIN_NOTIFICATION_PREF_BOOLEAN_FIELDS = [
  ['autoFlipEnRoute', 'auto_flip_en_route'],
  ['paymentConfirmationSms', 'payment_confirmation_sms'],
  ['appointmentNotifyPrimary', 'appointment_notify_primary'],
  ['serviceReportNotifyPrimary', 'service_report_notify_primary'],
  ['serviceReportNotifyBilling', 'service_report_notify_billing'],
];

const ANNUAL_PREPAY_PAYMENT_METHODS = new Set(['cash', 'check', 'zelle', 'venmo', 'paypal', 'card_present', 'other']);

const { ANNUAL_TEMPLATE_KEY: TERMITE_ANNUAL_TEMPLATE_KEY } = require('../services/termite-annual-activation');

// Advisory-lock namespace for serializing per-customer annual-prepay creation,
// so hashtext(customerId) can't collide with locks taken elsewhere.
const ANNUAL_PREPAY_LOCK_NS = 0x4150;

// Statuses that still represent a binding annual-prepay commitment for overlap
// checks: payment_pending / active / renewal_pending / renewed / switch_plan,
// PLUS a renewal-LAPSED term (status='cancelled' with renewal_decision='cancel')
// whose already-paid coverage runs through term_end — matching
// AnnualPrepayRenewals.getActivelyCoveredCustomerIds. A refund sets
// status='cancelled' with a NULL renewal_decision and is intentionally NOT
// treated as overlapping (it re-enables a fresh prepay).
function annualPrepayOverlapStatusClause() {
  return function overlapStatus() {
    this.whereIn('status', ['payment_pending', 'active', 'renewal_pending', 'renewed', 'switch_plan'])
      .orWhere(function lapsedRenewalStillInTerm() {
        this.where('status', 'cancelled').andWhere('renewal_decision', 'cancel');
      });
  };
}

// Acquire a per-customer advisory lock (released at txn commit/rollback) and
// re-check for an overlapping annual-prepay term INSIDE the transaction. The
// pre-flight check before the txn is a fast UX path only; without this guard two
// concurrent submissions (double-click, or two admins) can both pass that check
// and create duplicate invoices/terms/payments. Throws a tagged error the route
// translates to a 409. Statuses mirror the pre-flight overlap query.
async function lockAndAssertNoAnnualPrepayOverlap(trx, customerId, termStart, allowOverlap, errorPrefix, excludeEstimateId = null) {
  await trx.raw('SELECT pg_advisory_xact_lock(?, hashtext(?))', [ANNUAL_PREPAY_LOCK_NS, String(customerId)]);
  if (allowOverlap === true) return;
  const activeTerm = await trx('annual_prepay_terms')
    .where({ customer_id: customerId })
    .where(annualPrepayOverlapStatusClause())
    .orderBy('term_end', 'desc')
    .first();
  const activeTermEnd = dateOnlyForApi(activeTerm?.term_end);
  if (activeTermEnd && termStart <= activeTermEnd) {
    const message = `${errorPrefix} ${activeTermEnd}. Use a start date after ${activeTermEnd}.`;
    const err = new Error(message);
    err.annualPrepayOverlap = { error: message, activeTermId: activeTerm.id, activeTermEnd };
    throw err;
  }
  // Sign-before-pay overlap (termite annual-plan restructure): a termite
  // annual-plan estimate parked awaiting the customer's signature is a
  // binding commitment too, even though it has no annual_prepay_terms row
  // yet (estimate-converter.js's parkTermiteAnnualPlanAccept defers that
  // row until signature) — without this check, under the SAME per-customer
  // lock this function already holds, a second annual estimate for the
  // same customer could park while the first is still awaiting signature,
  // and signing BOTH would double-bill the year. excludeEstimateId lets a
  // retry of the SAME estimate (already awaiting_signature) pass through
  // rather than self-block.
  // Codex round-3 P2: the commitment lasts only while it can still turn
  // into a plan — its annual agreement is signed (activation pending), or
  // still signable (draft/sent/viewed with an open or not-yet-minted share
  // window), or not drafted yet at all (agreement prep runs just after the
  // accept). Once every agreement drafted for it is cancelled, voided or
  // expired, the abandoned park no longer blocks a new annual plan.
  let awaitingSignatureQuery = trx('estimates as e')
    .where({ 'e.customer_id': customerId, 'e.annual_plan_activation_status': 'awaiting_signature' })
    .where(function liveAnnualAgreement() {
      const linkedAgreements = (q) => q.select(trx.raw('1'))
        .from('customer_contracts as cc')
        .where('cc.document_template_key', TERMITE_ANNUAL_TEMPLATE_KEY)
        .whereRaw("cc.document_variables_snapshot -> 'estimate' ->> 'id' = e.id::text");
      this.whereNotExists(function noAgreementYet() { linkedAgreements(this); })
        .orWhereExists(function signedOrSignable() {
          linkedAgreements(this).where(function liveStatus() {
            this.where('cc.status', 'signed')
              .orWhere(function openShareWindow() {
                this.whereIn('cc.status', ['draft', 'sent', 'viewed'])
                  .where(function unexpired() {
                    this.whereNull('cc.share_token_expires_at').orWhere('cc.share_token_expires_at', '>', trx.fn.now());
                  });
              });
          });
        });
    });
  if (excludeEstimateId) awaitingSignatureQuery = awaitingSignatureQuery.whereNot('e.id', excludeEstimateId);
  const awaitingSignatureEstimate = await awaitingSignatureQuery.first('e.id');
  if (awaitingSignatureEstimate) {
    const message = `This account already has a termite annual agreement (estimate #${awaitingSignatureEstimate.id}) awaiting the customer's signature. Sign or cancel it before accepting another annual plan.`;
    const err = new Error(message);
    err.annualPrepayOverlap = { error: message, awaitingSignatureEstimateId: awaitingSignatureEstimate.id };
    throw err;
  }
}

// The annual rate review's renewal consumer (services/rate-review-apply.js
// noticedRenewalAmountConflict): null when the gate is off, no noticed
// successor amount applies, or the amount matches. Read at call time.
// Called inside the write transaction, under the customer's annual-prepay
// lock, with the EXACT amount the new term records (the invoice total, tax
// included, minus the setup share) — the noticed amount is that figure.
// The candidate term rows are locked too, so the nightly apply's write of
// next_term_prepay_amount serializes against it.
async function noticedRenewalAmountConflictFor(customerId, amount, { coverageServiceType, termStart, visitCount = null, trx }) {
  if (!require('../config/feature-gates').rateReviewLive()) return null;
  return require('../services/rate-review-apply').noticedRenewalAmountConflict(trx, { customerId, amount, coverageServiceType, termStart, visitCount, today: etDateString(), lock: true });
}

// The 409 the in-transaction check throws (the handlers' catch returns
// err.noticedRenewalAmount as 409).
function noticedRenewalAmountError(conflict) {
  return require('../services/rate-review-apply').noticedRenewalAmountError(conflict);
}

function parseAnnualPrepayAmount(value) {
  const amount = Number(value);
  if (!Number.isFinite(amount) || amount <= 0) {
    return { error: 'amount must be greater than 0' };
  }
  return { amount: Math.round((amount + 1e-9) * 100) / 100 };
}

function parseAnnualPrepayVisitCount(value) {
  const count = Number.parseInt(value, 10);
  if (!Number.isInteger(count) || count <= 0) {
    return { error: 'visitCount must be greater than 0' };
  }
  return { visitCount: Math.min(count, 24) };
}

// Retired-for-sale plans (quarterly T&S) prepay only for a customer already
// on that plan — the shared booking gate (codex r16 on #4786). The labels
// handed to it: the posted service type and plan label, plus the plan AS THE
// TERM WILL RUN IT — inferCoverageCadence over the same three fields
// createTermForAnnualPrepay stores. An omitted visitCount defaults to 4 and
// four stored "Tree & Shrub Care" visits infer a quarterly schedule, so the
// effective count and cadence must reach the gate, never only the posted
// ones (codex r17 P1). Both prepay endpoints (invoice and recorded payment)
// read this one helper.
function annualPrepayRetiredPlanLabels({ coverageServiceType, planLabel, coverageCadence, visitCount }) {
  const { inferCoverageCadence } = require('../services/annual-prepay-renewals');
  const effectiveCadence = inferCoverageCadence({
    coverage_cadence: coverageCadence,
    coverage_service_type: coverageServiceType,
    coverage_visit_count: visitCount,
  });
  // The synthesized label carries the cadence the term will actually run at
  // (explicit, else the label's, else the visit count's — a defaulted
  // four-visit T&S term reads quarterly), never the raw count token: "4x"
  // under an explicit bimonthly override is not the retired plan (codex r27).
  return [coverageServiceType, planLabel, `${coverageServiceType} ${effectiveCadence}`];
}

function parseDateOnlyInput(value, field) {
  if (value === undefined || value === null || value === '') return { date: null };
  const text = String(value).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) {
    return { error: `${field} must be YYYY-MM-DD` };
  }
  const d = new Date(`${text}T12:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== text) {
    return { error: `${field} must be a valid date` };
  }
  return { date: text };
}

function addDaysDateOnly(value, days) {
  const text = dateOnlyForApi(value) || etDateString();
  const d = new Date(`${text}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + Number(days || 0));
  return d.toISOString().slice(0, 10);
}

function addMonthsDateOnly(value, months) {
  const text = dateOnlyForApi(value) || etDateString();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const monthIndex = month - 1 + Number(months || 0);
  const targetYear = year + Math.floor(monthIndex / 12);
  const targetMonthIndex = ((monthIndex % 12) + 12) % 12;
  const targetMonth = targetMonthIndex + 1;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth, 0, 12)).getUTCDate();
  return `${targetYear}-${String(targetMonth).padStart(2, '0')}-${String(Math.min(day, lastDay)).padStart(2, '0')}`;
}

function defaultAnnualPrepayTermStart(activeTerm, today = etDateString()) {
  const termEnd = dateOnlyForApi(activeTerm?.term_end || activeTerm?.termEnd);
  // Mirror the client default (Customer360ProfileV2 defaultAnnualPrepayStart) on
  // the server so a direct/API call without termStart can't bypass it: a
  // payment_pending term that STILL covers today is sent-but-unpaid, so a new
  // term must cover that same window (its term_start) rather than advancing to
  // term_end + 1 — advancing past an unpaid term would slip past
  // lockAndAssertNoAnnualPrepayOverlap (which counts payment_pending) and stack a
  // second paid term beyond the open invoice. An EXPIRED pending window (term_end
  // before today) is moot, so fall through to the term_end+1/today default and
  // don't block a fresh prepay on a stale unpaid row.
  if (activeTerm && activeTerm.status === 'payment_pending' && termEnd && termEnd >= today) {
    return dateOnlyForApi(activeTerm.term_start || activeTerm.termStart) || today;
  }
  if (termEnd && termEnd >= today) return addDaysDateOnly(termEnd, 1);
  return today;
}

function mapAnnualPrepayTerm(term) {
  if (!term) return null;
  return {
    id: term.id,
    customerId: term.customer_id,
    sourceEstimateId: term.source_estimate_id,
    prepayInvoiceId: term.prepay_invoice_id,
    prepayInvoiceNumber: term.prepay_invoice_number,
    prepayInvoiceStatus: term.prepay_invoice_status,
    prepayInvoiceTotal: term.prepay_invoice_total != null ? Number(term.prepay_invoice_total) : null,
    prepayInvoiceSubtotal: term.prepay_invoice_subtotal != null ? Number(term.prepay_invoice_subtotal) : null,
    // One-time setup share inside that subtotal (immutable claim ledger) —
    // renewal defaults subtract it (codex #3591 r72 P1).
    prepaySetupFeeAmount: term.prepay_setup_fee_amount != null ? Number(term.prepay_setup_fee_amount) : null,
    planLabel: term.plan_label,
    monthlyRate: term.monthly_rate != null ? Number(term.monthly_rate) : null,
    prepayAmount: term.prepay_amount != null ? Number(term.prepay_amount) : null,
    // The successor term's amount the annual rate review noticed the customer
    // for (services/rate-review-apply.js); NULL until a review applies. Read-
    // only here — the renewal records it when the next term is created.
    nextTermPrepayAmount: term.next_term_prepay_amount != null ? Number(term.next_term_prepay_amount) : null,
    coverageServiceType: term.coverage_service_type || null,
    coverageVisitCount: term.coverage_visit_count != null ? Number(term.coverage_visit_count) : null,
    coverageCadence: term.coverage_cadence || null,
    termStart: dateOnlyForApi(term.term_start),
    termEnd: dateOnlyForApi(term.term_end),
    status: term.status,
    lastScheduledServiceId: term.last_scheduled_service_id,
    lastScheduledServiceDate: dateOnlyForApi(term.last_scheduled_service_date),
    lastScheduledServiceType: term.last_scheduled_service_type,
    notice30SentAt: term.notice_30_sent_at,
    notice15SentAt: term.notice_15_sent_at,
    notice7SentAt: term.notice_7_sent_at,
    renewalContactedAt: term.renewal_contacted_at,
    renewalContactedBy: term.renewal_contacted_by,
    renewalDecision: term.renewal_decision,
    renewalDecisionAt: term.renewal_decision_at,
    renewalNotes: term.renewal_notes,
    createdAt: term.created_at,
    updatedAt: term.updated_at,
  };
}

function adminNotificationPrefsDbUpdates(body = {}, existing = {}) {
  const dbUpdates = {};

  for (const [bodyField, dbField] of ADMIN_NOTIFICATION_PREF_BOOLEAN_FIELDS) {
    if (body[bodyField] === undefined) continue;
    if (typeof body[bodyField] !== 'boolean') {
      return { error: `${bodyField} must be true or false.` };
    }
    dbUpdates[dbField] = body[bodyField];
  }

  if (body.billingEmail !== undefined) {
    const billingEmail = cleanEmail(body.billingEmail);
    if (billingEmail && !isEmailLike(billingEmail)) {
      return { error: 'Enter a valid billing recipient email.' };
    }
    if (billingEmail && billingEmail.length > 200) {
      return { error: 'Billing recipient email must be 200 characters or fewer.' };
    }
    dbUpdates.billing_email = billingEmail || null;
    const emailChanged = comparableEmail(billingEmail) !== comparableEmail(existing.billing_email);
    if (!billingEmail || (emailChanged && body.billingContactName === undefined)) {
      dbUpdates.billing_contact_name = null;
    }
  }
  if (body.billingContactName !== undefined) {
    const billingContactName = cleanOptionalText(body.billingContactName);
    const effectiveBillingEmail = dbUpdates.billing_email !== undefined
      ? dbUpdates.billing_email
      : cleanEmail(existing.billing_email);
    if (effectiveBillingEmail) {
      dbUpdates.billing_contact_name = billingContactName
        ? billingContactName.slice(0, 120)
        : null;
    }
  }

  return { dbUpdates };
}

function cleanOptionalState(value) {
  const cleaned = cleanText(value).toUpperCase();
  return cleaned ? cleaned.slice(0, 2) : null;
}

// normalizeAdminAddressInput moved to utils/intake-normalize (shared with
// the contact-correction lane) — imported above; _private still exposes it.

// Canonical implementation lives in services/customer-default-rows (route
// modules re-export it for existing importers; services require it directly).
const { createDefaultCustomerRows } = require('../services/customer-default-rows');

async function attachMatchedCustomerToAccount(trx, customer) {
  if (!customer) return null;
  if (customer.account_id) return customer.account_id;

  // Shared write (Codex #4737 r9 P1) — see services/customer-account-attach.js.
  const { attachCustomerToNewAccount } = require('../services/customer-account-attach');
  return attachCustomerToNewAccount(trx, customer);
}

// Phone-first account match (last-10 digits). `matchEmail` (default OFF —
// every existing caller stays phone-only) additionally matches a normalized
// email against live customers when the phone finds nothing; the lead→customer
// conversion opts in so a lead whose email belongs to an existing account
// attaches as an additional property instead of splitting history/autopay
// across a second primary profile. Same return shape either way.
// Email is NOT proof of account ownership (an attacker can submit a lead with
// their phone + a victim's email). An email match therefore never attaches on
// its own: it is returned with `requiresConfirmation: true` and NO write,
// and only attaches when the caller passes `confirmEmailAccountId` equal to
// the account the email resolves to RIGHT NOW (admin-confirmed selection).
function maskPhone(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 4 ? `***-***-${digits.slice(-4)}` : '***';
}

function maskEmail(email) {
  const [local = '', domain = ''] = String(email || '').split('@');
  return `${local.slice(0, 1)}***@${domain}`;
}

// Attach-path fence (utils/customer-comms-lock.js contract): callers such as
// the lead convert already hold a lead FOR UPDATE when they reach here, and
// attachMatchedCustomerToAccount UPDATES the matched customer row — the
// merge-undo takes comms-lock/customer-row FIRST then repoints the lead, so a
// blocking lock here could deadlock. Use the NON-BLOCKING variant and fail
// closed when refused (undo in flight on that exact customer).
//
// `fenceAttach` (default false) turns the fence + re-resolve ON. Only the
// lead-convert path (routes/admin-leads.js, always inside its transaction)
// passes true. A transaction-scoped advisory lock taken via the ROOT knex
// releases at statement end, so callers that pass `db` (booking.js,
// lead-webhook.js, public-quote.js, twilio-webhook.js, ...) cannot be fenced
// this way — for them the behavior is exactly pre-#3453 (no try-lock, no
// re-resolve); that pre-existing contract gap is out of scope here.
async function fenceMatchedCustomer(trx, customer) {
  const { tryLockCustomerComms } = require('../utils/customer-comms-lock');
  return tryLockCustomerComms(trx, customer.id);
}

function assertFenceTransaction(trx) {
  // Same trx-detection idiom as services/autopay-enrollment.js /
  // service-photos.js (`isTransaction === true`). A root knex here is a
  // programming error — fail closed before any read or write.
  if (!trx || trx.isTransaction !== true) {
    throw new Error('findAccountByContact: fenceAttach requires a knex transaction (got root knex) — the comms fence would not span the attach');
  }
}

function isNonNanpAccountPhone(phone) {
  const trimmed = String(phone || '').trim();
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return false;
  if (trimmed.startsWith('+')) return !/^1\d{10}$/.test(digits);
  return /^0\d{9,14}$/.test(digits) || digits.length >= 12 || (digits.length === 11 && digits[0] !== '1');
}

function normalizeAccountPhone(phone) {
  const trimmed = String(phone || '').trim();
  if (!trimmed) return null;
  if (isNonNanpAccountPhone(trimmed)) {
    const digits = trimmed.replace(/\D/g, '');
    return trimmed.startsWith('+') ? `+${digits}` : digits;
  }
  return normalizeContactPhone(trimmed) || null;
}

function accountPhoneMatchClause(phone, exactUsPhone) {
  const trimmed = String(phone || '').trim();
  const rawDigits = trimmed.replace(/\D/g, '');
  if (!rawDigits) return null;
  if (isNonNanpAccountPhone(trimmed)) {
    const prefixGuard = trimmed.startsWith('+')
      ? " AND TRIM(COALESCE(phone, '')) LIKE '+%' AND TRIM(COALESCE(phone, '')) NOT LIKE '+1%'"
      : (/^0\d{9,14}$/.test(rawDigits)
        ? " AND TRIM(COALESCE(phone, '')) LIKE '0%'"
        : " AND (TRIM(COALESCE(phone, '')) NOT LIKE '+1%' AND TRIM(COALESCE(phone, '')) NOT LIKE '0%')");
    return {
      sql: `regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') = ?${prefixGuard}`,
      bindings: [rawDigits],
    };
  }
  const digits = phoneLast10(phone);
  if (!digits) return null;
  if (exactUsPhone) {
    return {
      sql: "regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') IN (?, ?) AND (TRIM(COALESCE(phone, '')) NOT LIKE '+%' OR TRIM(COALESCE(phone, '')) LIKE '+1%')",
      bindings: [digits, `1${digits}`],
    };
  }
  return {
    sql: "regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') LIKE ?",
    bindings: [`%${digits}`],
  };
}

async function findAccountByContact(trx, {
  phone, email, matchEmail = false, confirmEmailAccountId = null, fenceAttach = false,
  forceNewAccount = false, ignorePhoneMatch = false, exactUsPhone,
}) {
  if (fenceAttach) assertFenceTransaction(trx);
  const phoneClause = accountPhoneMatchClause(phone, exactUsPhone);
  const lookupByPhone = () => (phoneClause
    ? trx('customers')
      .whereRaw(phoneClause.sql, phoneClause.bindings)
      .whereNull('deleted_at')
      .orderBy('is_primary_profile', 'desc')
      .orderBy('created_at', 'asc')
      .first()
    : Promise.resolve(null));

  // forceNewAccount (admin-only, lead-convert "create a SEPARATE customer"):
  // bypass BOTH phone and email matching and create a fresh account — but
  // fail closed on the phone side: a live phone match that exists right now
  // is surfaced (PHONE_MATCH_CONFIRM, trimmed payload, no write) unless the
  // admin also passed ignorePhoneMatch. Never a silent duplicate.
  if (forceNewAccount) {
    const byCustomerPhone = await lookupByPhone();
    if (byCustomerPhone && !ignorePhoneMatch) {
      return {
        accountId: null,
        existingCustomer: null,
        matchType: 'phone',
        requiresConfirmation: true,
        phoneMatch: true,
        match: {
          accountId: String(byCustomerPhone.account_id || byCustomerPhone.id),
          name: [byCustomerPhone.first_name, byCustomerPhone.last_name].filter(Boolean).join(' '),
          phoneMasked: maskPhone(byCustomerPhone.phone),
        },
      };
    }
    return null;
  }

  // Unconfirmed path: phone-first precedence, unchanged.
  if (!confirmEmailAccountId) {
    const byCustomerPhone = await lookupByPhone();
    if (byCustomerPhone) {
      const busy = () => {
        const err = new Error('That customer record is being updated — retry in a moment.');
        err.statusCode = 409;
        err.status = 409;
        err.isOperational = true;
        err.code = 'CUSTOMER_BUSY';
        return err;
      };
      let fresh = byCustomerPhone;
      if (fenceAttach) {
        if (!(await fenceMatchedCustomer(trx, byCustomerPhone))) throw busy();
        // resolve → lock → RE-RESOLVE (comms-lock contract): an undo that
        // committed between the read and the fence leaves the try-lock holding
        // a stale row. Re-run the same live lookup and require the identical
        // row + account; anything else (archived, re-pointed, different row
        // now wins) fails closed with zero writes.
        fresh = await lookupByPhone();
        if (!fresh || String(fresh.id) !== String(byCustomerPhone.id)
          || String(fresh.account_id || '') !== String(byCustomerPhone.account_id || '')) {
          throw busy();
        }
      }
      const accountId = await attachMatchedCustomerToAccount(trx, fresh);
      return { accountId, existingCustomer: { ...fresh, account_id: accountId }, matchType: 'phone' };
    }
  }

  const normalizedEmail = matchEmail ? cleanEmail(email) : null;
  if (confirmEmailAccountId && !(normalizedEmail && isEmailLike(normalizedEmail))) {
    // Confirmed retry with no usable email: the admin's selection cannot be
    // revalidated at all — never fall through to phone/creation.
    return { accountId: null, existingCustomer: null, matchType: 'email', requiresConfirmation: true, matchChanged: true, match: null };
  }
  if (normalizedEmail && isEmailLike(normalizedEmail)) {
    // Shared household/business emails are a supported shape (migration
    // 20260417000010_allow_duplicate_customer_emails). Only reuse when EVERY
    // live row with this email resolves to ONE account — if they span
    // accounts we cannot know which household this is, so fail closed (no
    // match → caller creates a fresh account) rather than attach to the
    // wrong one. Unlinked rows resolve to their own id (attach semantics).
    const resolveEmailAccountSet = async () => {
      const rows = await trx('customers')
        .whereRaw('LOWER(TRIM(COALESCE(email, \'\'))) = ?', [normalizedEmail])
        .whereNull('deleted_at')
        .orderBy('is_primary_profile', 'desc')
        .orderBy('created_at', 'asc');
      const keys = new Set((rows || []).map((row) => String(row.account_id || row.id)));
      return { rows: rows || [], keys };
    };
    const { rows: byCustomerEmail, keys: accountKeys } = await resolveEmailAccountSet();
    const keyOf = (row) => String(row.account_id || row.id);
    const trimmed = (row) => ({
      // Trimmed to what the confirm dialog shows — no customer id, label,
      // or street address (this payload can reach a tech-scoped caller).
      accountId: keyOf(row),
      name: [row.first_name, row.last_name].filter(Boolean).join(' '),
      emailMasked: maskEmail(row.email),
    });
    const sameKeySet = (a, b) => a.size === b.size && [...a].every((k) => b.has(k));
    const changedResult = (extra = {}) => ({
      accountId: null, existingCustomer: null, matchType: 'email', requiresConfirmation: true, matchChanged: true, match: null, ...extra,
    });

    let match = null;
    let resolvedAccountId = null;
    if (confirmEmailAccountId) {
      // The admin explicitly chose to ATTACH. The chosen account must be one
      // the email resolves to RIGHT NOW (the unique match, or one of the
      // ambiguous candidates); anything else — row deleted/edited, account
      // no longer in the set — is a changed world. Never let an explicit
      // attach silently become a fresh account.
      const chosen = String(confirmEmailAccountId);
      match = byCustomerEmail.find((row) => keyOf(row) === chosen) || null;
      if (!match) return changedResult();
      resolvedAccountId = chosen;
    } else if (byCustomerEmail.length && accountKeys.size === 1) {
      return {
        accountId: null,
        existingCustomer: null,
        matchType: 'email',
        requiresConfirmation: true,
        match: trimmed(byCustomerEmail[0]),
      };
    } else if (byCustomerEmail.length) {
      // Shared household/business emails are a supported shape (migration
      // 20260417000010_allow_duplicate_customer_emails). Ambiguity is NOT
      // "no match": surface one trimmed candidate per account (max 5) for
      // an admin to pick from, or to create a separate customer explicitly.
      const seen = new Set();
      const candidates = [];
      for (const row of byCustomerEmail) {
        const k = keyOf(row);
        if (seen.has(k)) continue;
        seen.add(k);
        candidates.push(trimmed(row));
        if (candidates.length >= 5) break;
      }
      return {
        accountId: null,
        existingCustomer: null,
        matchType: 'email',
        requiresConfirmation: true,
        ambiguous: true,
        match: null,
        candidates,
      };
    }

    if (match) {
      // Confirmed retry: the admin chose the EMAIL-selected account. A
      // phone match that now points at a DIFFERENT account (appeared
      // between the first request and the confirmation) means the world
      // changed under the admin — never attach to either; re-confirm.
      const byCustomerPhone = await lookupByPhone();
      if (byCustomerPhone && keyOf(byCustomerPhone) !== resolvedAccountId) {
        return changedResult({ phoneConflict: true });
      }
      let freshMatch = match;
      if (fenceAttach) {
        if (!(await fenceMatchedCustomer(trx, match))) {
          return changedResult({ busy: true });
        }
        // resolve → lock → RE-RESOLVE (comms-lock contract): re-run the whole
        // live-email account-set resolution (and the phone-conflict check)
        // under the fence. The account set must be IDENTICAL and the chosen
        // account's winning row unchanged; otherwise the world moved between
        // read and fence — reject with zero writes.
        const again = await resolveEmailAccountSet();
        freshMatch = again.rows.find((row) => keyOf(row) === resolvedAccountId) || null;
        const changed = !freshMatch
          || !sameKeySet(again.keys, accountKeys)
          || String(freshMatch.id) !== String(match.id)
          || String(freshMatch.account_id || '') !== String(match.account_id || '');
        if (changed) return changedResult();
        const phoneAgain = await lookupByPhone();
        if (phoneAgain && keyOf(phoneAgain) !== resolvedAccountId) {
          return changedResult({ phoneConflict: true });
        }
      }
      const accountId = await attachMatchedCustomerToAccount(trx, freshMatch);
      return { accountId, existingCustomer: { ...freshMatch, account_id: accountId }, matchType: 'email' };
    }
  }

  return null;
}

// codex #5196 P1-A: lockPhone (default false) fences customer CREATION
// against call-booking-link-text.js's own phone-locked handoff
// (utils/customer-comms-lock.js lockSmsPhone, the SAME key/namespace) — a
// customer minted for a phone the handoff is mid-send on now waits for the
// handoff's transaction to finish instead of landing invisibly in the gap
// between the handoff's own candidate-customer snapshot and its provider
// call. Taken FIRST, before findAccountByContact's own duplicate/phone
// lookup — the same "before the lookup and insert" contract quick-add's
// Codex round documented, so an attach onto an existing account is fenced
// too, not only a fresh mint.
//
// Only opt-in callers that hold NO other lock before reaching here may pass
// this (asserted below): lockSmsPhone is a plain blocking advisory lock, and
// a caller that already holds a row lock or another advisory lock the
// handoff itself acquires AFTER its own phone lock (the handoff's own order
// is estimate-lock -> customer-comms -> phone -> leads/call_log row locks,
// see call-booking-link-text.js) would invert that order and risk a genuine
// deadlock. admin-customers.js's quick-add and POST / routes call
// ensureCustomerAccount as literally the first statement of their own
// transaction, so there is nothing to invert against — they pass
// lockPhone: true. admin-leads.js's lead-conversion path already holds an
// occupancy lock and a `leads` row FOR UPDATE before it can reach the
// needsCustomer branch (the exact inverse of the handoff's own order), so it
// does NOT pass this flag — see the comment at that call site.
function assertLockPhoneTransaction(trx) {
  if (!trx || trx.isTransaction !== true) {
    throw new Error('ensureCustomerAccount: lockPhone requires a knex transaction (got root knex) — the phone fence would not span the create');
  }
}

async function ensureCustomerAccount(trx, input) {
  if (input.lockPhone) {
    assertLockPhoneTransaction(trx);
    await lockSmsPhone(trx, input.phone);
  }
  const existing = await findAccountByContact(trx, input);
  if (existing?.accountId) return existing;
  if (existing?.requiresConfirmation && existing.phoneMatch) {
    const err = new Error('A customer with this phone already exists — confirm whether to create a separate customer anyway.');
    err.statusCode = 409;
    err.status = 409;
    err.isOperational = true;
    err.code = 'PHONE_MATCH_CONFIRM';
    err.match = existing.match;
    throw err;
  }
  if (existing?.requiresConfirmation && existing.ambiguous) {
    const err = new Error("This lead's email matches customers in several accounts — pick one or create a separate customer.");
    err.statusCode = 409;
    err.status = 409;
    err.isOperational = true;
    err.code = 'EMAIL_MATCH_AMBIGUOUS';
    err.candidates = existing.candidates || [];
    throw err;
  }
  if (existing?.requiresConfirmation) {
    // Fail closed: never silently create OR attach on an unconfirmed email
    // match — the caller must surface the choice to the admin.
    const err = new Error(existing.busy
      ? 'That customer record is being updated — re-open the lead and try again in a moment.'
      : existing.phoneConflict
      ? "This lead's phone now matches a customer in a DIFFERENT account than the one you confirmed — re-open the lead and try again."
      : existing.matchChanged
        ? "The customer this lead's email matched has changed since you confirmed — re-open the lead and try again."
        : "This lead's email matches an existing customer — confirm whether to attach to that account or create a separate customer.");
    err.statusCode = 409;
    err.status = 409;
    err.isOperational = true;
    err.code = 'EMAIL_MATCH_CONFIRM';
    err.match = existing.match;
    throw err;
  }

  // Canonical-format the account row here so callers that pass raw lead data
  // (e.g. admin-leads lead→customer conversion) still create a normalized
  // account, matching the linked customer row. Idempotent for callers that
  // already normalized their input (admin create / quick-add).
  const [account] = await trx('customer_accounts').insert({
    first_name: normalizeContactName(input.firstName),
    last_name: normalizeContactName(input.lastName),
    phone: normalizeAccountPhone(input.phone),
    email: input.email ? normalizeContactEmail(input.email) : null,
    company_name: input.companyName || null,
  }).returning('*');

  // `created: true` ONLY on this mint path: a caller that rolls an account
  // back on a refused request must not infer "minted here" from a null
  // matchType, which an existing profile-less account satisfies too
  // (pre-push audit P1 on #4667).
  return { accountId: account.id, existingCustomer: null, matchType: null, created: true };
}

async function accountPropertySummary(accountId, excludeCustomerId = null) {
  if (!accountId) return [];
  let query = db('customers')
    .where({ account_id: accountId })
    .whereNull('deleted_at')
    .select('id', 'profile_label', 'address_line1', 'address_line2', 'city', 'state', 'zip', 'pipeline_stage', 'monthly_rate', 'is_primary_profile')
    .orderBy('is_primary_profile', 'desc')
    .orderBy('created_at', 'asc');
  if (excludeCustomerId) query = query.whereNot({ id: excludeCustomerId });
  return query;
}

// New-customer create on a live phone match — admin-confirm gate (#3453's
// lead-convert pattern extended to the direct create paths). Before this,
// POST / and quick-add silently minted a second "Rental property" profile on
// the phone-matched account with no address comparison and no confirmation —
// an office re-key of an existing customer (same phone + same address) split
// history across two rows. Called INSIDE the create transaction, after
// ensureCustomerAccount resolved a phone match (and possibly wrote the
// legacy-row attach) — throwing here rolls that write back.
//  - submitted street key matches a live profile on the account → 409
//    DUPLICATE_PROFILE unless the admin passed confirmDuplicate:true;
//  - genuinely different (or missing) address → the attach itself still
//    requires confirmAttach:true — otherwise 409 PHONE_MATCH_CONFIRM.
// streetKey (services/customer-properties) is suffix-canonical and
// unit-stripped, so "123 Main St" keys with "123 Main Street" but not with
// "123 Main Ave". Both flags are admin-parsed at the route (requireAdmin
// already guards these routes, so the match payload never reaches a tech).
// Add-Property from a specific profile passes the originating customer id
// (admin-only, codex #3469 r3 P1): multiple live accounts can legitimately
// share a phone (admin-created separate accounts), and the phone-first
// `.first()` pick could resolve a DIFFERENT account than the profile the
// admin started from — splitting history again. The explicit origin wins,
// but only when its live row still matches the submitted phone (all inside
// the create transaction); otherwise the hint is ignored and the standard
// visible confirm flow applies.
async function resolveExplicitAttachTarget(trx, account, attachToCustomerId, submittedPhone, forceNewAccount = false) {
  // "Create separate account" outranks the origin hint (codex #3469 r4 P1):
  // Add-Property always carries attachToCustomerId, so a retry that adds
  // forceNewAccount would otherwise mint the fresh account and then
  // immediately re-pin to the origin — attaching against the admin's
  // explicit choice and committing an orphan account row.
  if (forceNewAccount) return account;
  if (!attachToCustomerId) return account;
  const origin = await trx('customers').where({ id: attachToCustomerId }).whereNull('deleted_at').first();
  if (!origin) return account;
  const digits = phoneLast10(submittedPhone);
  if (!digits || phoneLast10(origin.phone) !== digits) return account;
  const originKey = String(origin.account_id || origin.id);
  if (account?.accountId && String(account.accountId) === originKey) return account;
  const accountId = await attachMatchedCustomerToAccount(trx, origin);
  return { accountId, existingCustomer: { ...origin, account_id: accountId }, matchType: 'phone' };
}

async function assertPhoneAttachConfirmed(trx, account, { streetLine1, confirmDuplicate, confirmAttach, confirmMatchedAccountId }) {
  if (!account?.existingCustomer || account.matchType !== 'phone') return;
  // Row-lock the matched customer BEFORE relying on the match (codex #3469
  // r3 P2): the advisory comms fence only stops writers that take that lock
  // — a phone-only PUT /:id does not. FOR UPDATE serializes against any
  // update of the matched row for the rest of this transaction, and the
  // locked re-read verifies the row still carries the matched phone and
  // account; any drift fails closed with zero writes.
  const matched = account.existingCustomer;
  const lockedRow = await trx('customers').where({ id: matched.id }).whereNull('deleted_at').forUpdate().first();
  if (!lockedRow
    || String(lockedRow.account_id || lockedRow.id) !== String(account.accountId)
    || phoneLast10(lockedRow.phone) !== phoneLast10(matched.phone)) {
    const busyErr = new Error('That customer record is being updated — retry in a moment.');
    busyErr.statusCode = 409;
    busyErr.status = 409;
    busyErr.isOperational = true;
    busyErr.code = 'CUSTOMER_BUSY';
    throw busyErr;
  }
  // A confirm flag is honored only for the account the admin actually saw:
  // the 409 payload carries match.accountId, the client echoes it back as
  // confirmMatchedAccountId, and it is re-checked here against the account
  // the phone resolves to NOW (inside this transaction). A changed phone or
  // a concurrent edit that moves the match to a different account gets a
  // fresh 409 instead of silently attaching to an unapproved account.
  const confirmedThisAccount = confirmMatchedAccountId != null
    && String(confirmMatchedAccountId) === String(account.accountId);
  const { streetKey } = require('../services/customer-properties');
  const profiles = await trx('customers')
    .where({ account_id: account.accountId })
    .whereNull('deleted_at')
    .select('id', 'first_name', 'last_name', 'phone', 'address_line1', 'address_line2', 'city', 'state', 'zip')
    .orderBy('is_primary_profile', 'desc')
    .orderBy('created_at', 'asc');
  const rows = profiles.length ? profiles : [account.existingCustomer];
  const raise = (code, message, row) => {
    const err = new Error(message);
    err.statusCode = 409;
    err.status = 409;
    err.isOperational = true;
    err.code = code;
    err.match = {
      accountId: String(account.accountId),
      customerId: row.id,
      name: [row.first_name, row.last_name].filter(Boolean).join(' '),
      phoneMasked: maskPhone(row.phone || account.existingCustomer.phone),
      address: formatAddress({ line1: row.address_line1, line2: row.address_line2, city: row.city, state: row.state, zip: row.zip }) || null,
    };
    throw err;
  };
  const submittedKey = streetKey(streetLine1);
  const dupe = submittedKey ? rows.find((row) => streetKey(row.address_line1) === submittedKey) : null;
  if (dupe) {
    if (confirmDuplicate && confirmedThisAccount) return;
    raise('DUPLICATE_PROFILE', 'This phone belongs to an existing customer with a profile at this address — confirm before creating a duplicate profile.', dupe);
  }
  if (confirmAttach && confirmedThisAccount) return;
  raise('PHONE_MATCH_CONFIRM', 'This phone belongs to an existing customer — confirm attaching this as an additional property on their account, or create a separate account.', rows[0]);
}

async function findCrossAccountContactConflict(customerId, accountId, updates) {
  const normalizedAccountId = accountId ? String(accountId) : null;
  const conflicts = [];

  if (updates.phone !== undefined) {
    const digits = phoneLast10(updates.phone);
    if (digits) {
      const rows = await db('customers')
        .whereNull('deleted_at')
        .whereNot({ id: customerId })
        .whereRaw("regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g') LIKE ?", [`%${digits}`])
        .select('id', 'account_id', 'first_name', 'last_name', 'phone');
      const conflict = rows.find((row) => String(row.account_id || row.id) !== normalizedAccountId);
      if (conflict) conflicts.push({ field: 'phone', customer: conflict });
    }
  }

  if (updates.email !== undefined) {
    const email = cleanEmail(updates.email);
    if (email) {
      // One predicate for every operator email writer (the triage read-back
      // confirm reuses it under the address key): services/customer-email-write.js.
      const conflict = await require('../services/customer-email-write')
        .findCrossAccountEmailConflict(db, { customerId, accountId: normalizedAccountId, email });
      if (conflict) conflicts.push({ field: 'email', customer: conflict });
    }
  }

  return conflicts[0] || null;
}

// --- Static POST routes (must be registered before /:id handlers to avoid route shadowing) ---

// POST /api/admin/customers/fix-tiers — Recalculate tiers from service count
router.post('/fix-tiers', requireAdmin, async (req, res, next) => {
  try {
    const customers = await db('customers')
      .select('customers.id', 'customers.waveguard_tier')
      .whereIn('customers.pipeline_stage', ['active_customer', 'won'])
      .whereNull('deleted_at');

    let updated = 0;
    for (const c of customers) {
      // Never rewrite an explicit non-member tier (e.g. the flat-commercial
      // 'Commercial' sentinel, or 'One-Time') from scheduled-service count —
      // doing so would re-enable WaveGuard membership/discount behavior on a
      // customer that was intentionally marked non-member.
      if (NON_MEMBERSHIP_TIER_KEYS.has(membershipTierKey(c.waveguard_tier))) continue;
      const services = await db('scheduled_services')
        .where({ customer_id: c.id })
        .whereIn('status', ['scheduled', 'confirmed', 'completed'])
        .countDistinct('service_type as count')
        .first();

      const count = parseInt(services?.count || 0);
      let newTier = null;
      if (count === 0) newTier = null;
      else if (count === 1) newTier = 'Bronze';
      else if (count === 2) newTier = 'Silver';
      else if (count === 3) newTier = 'Gold';
      else newTier = 'Platinum';

      if (newTier !== c.waveguard_tier) {
        // Tier writes participate in the customer-comms serialization
        // (codex #3426 r5 P2): the previsit backstop sweep holds
        // `customer-comms:<id>` through its membership recheck AND the SMS
        // dispatch, so a membership-making tier write here either commits
        // before the sweep's in-lock recheck reads (excluding the customer)
        // or waits until after the send. Comms lock BEFORE the customers
        // row lock (customer-comms-lock.js contract), and the skip/no-op
        // decisions are re-derived from the LOCKED row — the pre-loop
        // snapshot may be stale by the time this customer's turn comes.
        const wrote = await withCustomerCommsLock(db, c.id, async (trx) => {
          const locked = await trx('customers')
            .where({ id: c.id })
            .whereNull('deleted_at')
            .forUpdate()
            .first();
          if (!locked) return false;
          if (NON_MEMBERSHIP_TIER_KEYS.has(membershipTierKey(locked.waveguard_tier))) return false;
          if (locked.waveguard_tier === newTier) return false;
          await trx('customers').where({ id: c.id }).update({ waveguard_tier: newTier });
          return true;
        });
        if (wrote) updated++;
      }
    }

    logger.info(`[customers] Fix tiers: ${updated} of ${customers.length} customers updated`);
    res.json({ success: true, updated, total: customers.length });
  } catch (err) { next(err); }
});

// POST /api/admin/customers/backfill-review-status — flip has_left_google_review = true
// for any customer who already has a matched (non-_stats) row in google_reviews.
// One-shot helper for the ~170 historical reviewers; safe to re-run (idempotent —
// preserves the original review_marked_at on rows that are already true).
router.post('/backfill-review-status', requireAdmin, async (req, res, next) => {
  try {
    const dryRun = req.body?.dryRun === true;
    const matchedIds = await db('google_reviews')
      .whereNotNull('customer_id')
      .where('reviewer_name', '!=', '_stats')
      .distinct('customer_id')
      .pluck('customer_id');

    if (matchedIds.length === 0) {
      return res.json({ success: true, matched: 0, updated: 0, alreadyFlagged: 0, dryRun });
    }

    const candidates = await db('customers')
      .whereIn('id', matchedIds)
      .whereNull('deleted_at')
      .select('id', 'has_left_google_review');

    const toFlip = candidates.filter(c => !c.has_left_google_review).map(c => c.id);
    const alreadyFlagged = candidates.length - toFlip.length;

    if (!dryRun && toFlip.length > 0) {
      await db('customers')
        .whereIn('id', toFlip)
        .update({ has_left_google_review: true, review_marked_at: new Date() });
    }

    logger.info(`[customers] Review-status backfill: ${toFlip.length} flipped, ${alreadyFlagged} already flagged${dryRun ? ' (dry run)' : ''}`);
    res.json({ success: true, matched: candidates.length, updated: dryRun ? 0 : toFlip.length, alreadyFlagged, dryRun });
  } catch (err) { next(err); }
});

// POST /api/admin/customers/quick-add — minimal customer creation from appointment modal
router.post('/quick-add', requireAdmin, async (req, res, next) => {
  try {
    const { firstName, lastName, phone, email, address, addressLine1, addressLine2, city, state, zip, profileLabel, leadSource, pipelineStage, tags, notes } = req.body;
    if (!firstName || !phone) {
      return res.status(400).json({ error: 'firstName and phone required' });
    }
    const quickAddPhoneProblem = contactPhoneProblem(phone);
    if (quickAddPhoneProblem) return res.status(400).json({ error: quickAddPhoneProblem, code: 'INVALID_PHONE' });
    const normalizedAddress = normalizeAdminAddressInput({ address, addressLine1, addressLine2, city, state, zip });
    if (normalizedAddress.unitConflict) {
      return res.status(400).json({ error: 'Address unit conflicts with the unit included in Address Line 1' });
    }
    const normalized = {
      firstName: normalizeContactName(cleanText(firstName)),
      lastName: normalizeContactName(cleanText(lastName)),
      phone: normalizeContactPhone(cleanText(phone)),
      email: cleanEmail(email),
      address: normalizedAddress.addressLine1,
      addressLine2: normalizedAddress.addressLine2,
      city: normalizedAddress.city,
      state: normalizedAddress.state,
      zip: normalizedAddress.zip,
      profileLabel: cleanOptionalText(profileLabel),
      leadSource: cleanOptionalText(leadSource) || 'admin_manual',
      pipelineStage: cleanText(pipelineStage) || 'new_lead',
      notes: cleanOptionalText(notes),
    };
    if (!normalized.firstName || !normalized.phone) {
      return res.status(400).json({ error: 'firstName and phone required' });
    }
    if (!isValidStage(normalized.pipelineStage)) return res.status(400).json({ error: 'Invalid pipeline stage' });

    // Same admin-parsed confirm flags as POST / below (#3453's pattern).
    const isAdmin = req.techRole === 'admin';
    const confirmDuplicate = isAdmin && req.body.confirmDuplicate === true;
    const confirmAttach = isAdmin && req.body.confirmAttach === true;
    const forceNewAccount = isAdmin && req.body.forceNewAccount === true;
    const ignorePhoneMatch = isAdmin && req.body.ignorePhoneMatch === true;
    const confirmMatchedAccountId = isAdmin && typeof req.body.confirmMatchedAccountId === 'string' && req.body.confirmMatchedAccountId.trim()
      ? req.body.confirmMatchedAccountId.trim() : null;
    const attachToCustomerId = isAdmin && typeof req.body.attachToCustomerId === 'string' && req.body.attachToCustomerId.trim()
      ? req.body.attachToCustomerId.trim() : null;

    const customer = await db.transaction(async (trx) => {
      // fenceAttach: same concurrency fence as POST / below — lock + re-
      // resolve the matched row inside this transaction, CUSTOMER_BUSY on
      // any drift.
      // codex #5196 P1-A: lockPhone: true — this route's own insert
      // transaction, first statement, nothing held before it (see
      // ensureCustomerAccount's own comment for the full contract).
      let account = await ensureCustomerAccount(trx, { ...normalized, forceNewAccount, ignorePhoneMatch, fenceAttach: true, lockPhone: true });
      account = await resolveExplicitAttachTarget(trx, account, attachToCustomerId, normalized.phone, forceNewAccount);
      await assertPhoneAttachConfirmed(trx, account, { streetLine1: normalized.address, confirmDuplicate, confirmAttach, confirmMatchedAccountId });
      const siblingCount = await trx('customers').where({ account_id: account.accountId }).whereNull('deleted_at').count('* as count').first();
      const [created] = await trx('customers').insert({
        account_id: account.accountId,
        is_primary_profile: !account.existingCustomer,
        profile_label: normalized.profileLabel || (account.existingCustomer ? 'Rental property' : 'Primary'),
        first_name: normalized.firstName,
        last_name: normalized.lastName || null,
        phone: normalized.phone,
        email: normalized.email,
        address_line1: normalized.address,
        address_line2: normalized.addressLine2 || null,
        city: normalized.city,
        state: normalized.state,
        zip: normalized.zip,
        pipeline_stage: normalized.pipelineStage,
        pipeline_stage_changed_at: new Date(),
        lead_source: normalized.leadSource,
        crm_notes: normalized.notes,
        active: true,
      }).returning('*');
      await createDefaultCustomerRows(trx, created.id);
      if (Array.isArray(tags) && tags.length) {
        for (const tag of tags) {
          const cleanTag = cleanText(tag);
          if (cleanTag) {
            await trx('customer_tags').insert({ customer_id: created.id, tag: cleanTag }).onConflict(['customer_id', 'tag']).ignore();
          }
        }
      }
      return { ...created, _attachedToExistingAccount: !!account.existingCustomer, _existingCustomer: account.existingCustomer, _propertyCount: Number(siblingCount?.count || 0) + 1 };
    });

    logger.info(`[customers] Quick-add created customer_id=${customer.id} account_id=${customer.account_id || customer.id}`);

    res.status(201).json({
      customer: {
        id: customer.id,
        firstName: customer.first_name,
        lastName: customer.last_name,
        phone: customer.phone,
        accountId: customer.account_id,
        profileLabel: customer.profile_label,
        attachedToExistingAccount: customer._attachedToExistingAccount,
        existingCustomerId: customer._existingCustomer?.id || null,
        existingCustomerName: customer._existingCustomer ? [customer._existingCustomer.first_name, customer._existingCustomer.last_name].filter(Boolean).join(' ') : null,
        propertyCount: customer._propertyCount,
        address: formatAddress({ line1: customer.address_line1, line2: customer.address_line2, city: customer.city, state: customer.state, zip: customer.zip }),
        city: customer.city,
        state: customer.state,
        zip: customer.zip,
        tier: customer.waveguard_tier,
      },
    });
  } catch (err) {
    if (err && (err.code === 'DUPLICATE_PROFILE' || err.code === 'PHONE_MATCH_CONFIRM')) {
      return res.status(409).json({ error: err.message, code: err.code, match: err.match || null });
    }
    next(err);
  }
});

// Sound-alike rows: when the exact search found fewer than 3
// customers and reads as a name, "Did you mean" rows follow the exact ones on page 1. The
// exact rows, `total` and the paging do not change; `approximateCount` says how many rows at
// the end of `customers` carry `approximate: true`. `unsearched()` is the directory query with
// its filters and the technician's assigned-visit scope but no text search, so the survivors are
// read back through the same limits. Without `suggest=1` or a search, the rows come back untouched and `extra` is empty.
// Opt-in per caller (`suggest=1`): only a screen that marks the rows as suggestions asks for them;
// every other consumer (bulk actions, plain pickers) gets today's exact rows (Codex pre-push).
async function appendApproximateCustomers({ page, search, totalCount, exactRows, mappedRows, unsearched, withListColumns, suggest = false, compact = false }) {
  if (!search || !suggest) return { rows: mappedRows, extra: {} };
  let approximate = [];
  // Every exact match must be on this page, so none can come back as a suggestion here and
  // as an exact row on a later page (Codex r3; a small page limit would split them).
  if (page === 1 && exactRows.length >= totalCount && shouldSearchSoundAlike(search, totalCount, exactRows)) {
    const scopeQuery = unsearched();
    const ranked = await findSoundAlikeCustomers(db, search, { scopeQuery, exactIds: exactRows.map((row) => row.id) });
    if (ranked.length) {
      const rank = new Map(ranked.map((entry, at) => [entry.id, at]));
      const found = await withListColumns(scopeQuery.clone())
        .select(matchedHomeAddressSql(db, undefined))
        .whereIn('customers.id', ranked.map((entry) => entry.id));
      approximate = found
        .sort((a, b) => rank.get(a.id) - rank.get(b.id))
        .map((row) => ({ ...(compact ? stripCompactAggregateFields(mapCustomerListRow(row)) : mapCustomerListRow(row)), approximate: true, matchReasons: ranked[rank.get(row.id)].reasons || [] }));
    }
  }
  return { rows: approximate.length ? [...mappedRows, ...approximate] : mappedRows, extra: { approximateCount: approximate.length } };
}

async function loadCustomerDirectoryFacets(loadFacets) {
  if (!loadFacets) {
    return { pipelineCounts: {}, filters: { tags: [], sources: [], areas: [] } };
  }
  const [pipelineCounts, allTags, allSources, allAreas] = await Promise.all([
    db('customers').whereNull('deleted_at').select('pipeline_stage').count('* as count').groupBy('pipeline_stage'),
    db('customer_tags').select('tag').groupBy('tag').orderBy('tag'),
    db('customers').whereNull('deleted_at').select('lead_source').whereNotNull('lead_source').groupBy('lead_source'),
    db('customers').whereNull('deleted_at').select('city').whereNotNull('city').where('city', '!=', '').groupBy('city').orderBy('city'),
  ]);
  const pipelineMap = {};
  pipelineCounts.forEach((p) => { pipelineMap[p.pipeline_stage || 'unknown'] = parseInt(p.count); });
  return {
    pipelineCounts: pipelineMap,
    filters: {
      tags: allTags.map((t) => t.tag),
      sources: allSources.map((s) => s.lead_source).filter(Boolean),
      areas: allAreas.map((a) => a.city).filter(Boolean),
    },
  };
}

function buildCustomerListColumnSelector({ compactEligible, touchSql, healthColumns }) {
  if (compactEligible) {
    return (base) => base.select(
      'customers.*',
      // ACTIVE saved properties (customer_properties) — required by autocomplete
      // dropdowns to show the "N properties" chip before booking.
      db.raw("(SELECT COUNT(*) FROM customer_properties WHERE customer_properties.customer_id = customers.id AND customer_properties.active = TRUE) as property_count"),
    );
  }
  return (base) => base.select(
    'customers.*',
    db.raw(`${touchSql} as last_touch_at`),
    // Completed visits (days) only, like the customer-detail visitStats: an
    // incomplete record is not a visit and not the customer's last visit.
    db.raw("(SELECT COUNT(DISTINCT service_date) FROM service_records WHERE service_records.customer_id = customers.id AND COALESCE(service_records.status, 'completed') = 'completed') as services_count"),
    db.raw("(SELECT MAX(service_date) FROM service_records WHERE service_records.customer_id = customers.id AND COALESCE(service_records.status, 'completed') = 'completed') as last_service_date"),
    db.raw("(SELECT MIN(scheduled_date) FROM scheduled_services WHERE scheduled_services.customer_id = customers.id AND scheduled_date >= ? AND status NOT IN ('cancelled','canceled','completed','rescheduled','skipped','no_show')) as next_service_date", [etDateString()]),
    db.raw("(SELECT string_agg(tag, ',') FROM customer_tags WHERE customer_tags.customer_id = customers.id) as tags_str"),
    db.raw("(SELECT string_agg(DISTINCT service_type, ',') FROM service_records WHERE service_records.customer_id = customers.id) as service_types"),
    db.raw("(SELECT COUNT(DISTINCT service_type) FROM scheduled_services WHERE scheduled_services.customer_id = customers.id AND status NOT IN ('cancelled')) as service_type_count"),
    // rating column may not exist — use satisfaction_rating from treatment_outcomes or skip
    db.raw("(SELECT NULL) as last_rating"),
    db.raw(`(SELECT COALESCE(SUM(GREATEST(total - COALESCE(credit_applied, 0) - COALESCE(amount_paid, 0), 0)), 0) FROM invoices WHERE invoices.customer_id = customers.id AND ${require('../services/open-balance').OPEN_SELF_PAY_SQL}) as balance_owed`),
    // Open self-pay overdue invoices only (excludes third-party payer/statement bills).
    db.raw(`(SELECT COUNT(*) FROM invoices WHERE invoices.customer_id = customers.id AND ${require('../services/open-balance').OPEN_SELF_PAY_SQL} AND GREATEST(total - COALESCE(credit_applied, 0) - COALESCE(amount_paid, 0), 0) > 0 AND ?) as overdue_invoice_count`, [invoiceOverdueSql(db)]),
    db.raw('? as health_score', [latestHealthValueRaw(healthColumns, 'score')]),
    db.raw('? as health_grade', [latestHealthValueRaw(healthColumns, 'grade')]),
    db.raw("(SELECT COUNT(*) FROM payment_methods WHERE payment_methods.customer_id = customers.id) as cards_on_file"),
    // ACTIVE saved properties (customer_properties) — the same rows the New
    // Appointment service-address picker offers. The search dropdowns
    // render a "N properties" chip from it so the office sees a
    // multi-property customer BEFORE picking them, instead of discovering
    // the second house only after the primary was booked (owner report
    // 2026-09-08). Retired rows (active=false) are not counted.
    db.raw("(SELECT COUNT(*) FROM customer_properties WHERE customer_properties.customer_id = customers.id AND customer_properties.active = TRUE) as property_count"),
    // Lifetime revenue (customer-lifetime-revenue.js: paid payments net of
    // refunds + estimate deposits), the same figure the customer-detail
    // endpoint shows. customers.lifetime_revenue has NO production writer.
    db.raw(`${LIFETIME_REVENUE_SQL} as lifetime_revenue_net`),
  );
}

// GET /api/admin/customers — directory + pipeline
router.get('/', async (req, res, next) => {
  try {
    // Default sort: last name, then first name, ascending (phonebook
    // alphabetical). The old default was lead_score desc + limit 100,
    // which meant the client's local alphabetical re-sort only covered
    // the top-100-by-lead-score slice. Anything beyond that fell off
    // the end of the list — looked like "not alphabetical" to operators
    // working large customer bases.
    const {
      search, stage, tier, tag, source, area, city,
      cards, hasBalance, hasEmail, lastVisited, homeNotes,
      sort = 'name', order = 'asc',
    } = req.query;
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(500, Math.max(1, parseInt(req.query.limit) || 100));

    if (stage && !isValidStage(stage)) return res.status(400).json({ error: 'Invalid pipeline stage' });

    // Technician tokens must not be able to enumerate the customer base:
    // the directory (list + count) is limited to customers with a visit
    // assigned to the requesting tech, rows are trimmed below
    // (techSafeListRow), and the drivable filters/sorts are reduced to the
    // identity/service-safe set (techSafeListFilters / techSafeSort).
    // Admin requests are unscoped.
    const isTechRequest = req.techRole === 'technician';
    const scopeTechAssigned = (q) => {
      if (isTechRequest) {
        q.whereIn('customers.id', technicianCurrentVisitFilter(
          req,
          db('scheduled_services').select('customer_id'),
        ));
      }
      return q;
    };

    const healthInput = Object.fromEntries(['healthGrade', 'healthRisk', 'minHealthScore', 'maxHealthScore', 'minChurnProbability', 'retention']
      .filter((key) => req.query[key] !== undefined).map((key) => [key, req.query[key]]));
    const healthValidation = customerHealthFilterSchema.validate(isTechRequest ? {} : healthInput);
    if (healthValidation.error) return res.status(400).json({ error: 'Invalid health or retention filter' });
    // searchHomes + searchContacts: an office search also matches a customer's
    // other homes and secondary/service-contact numbers; techSafeListFilters
    // drops both (a tech must never see sibling homes or secondary contacts).
    const allFilters = { searchHomes: true, searchContacts: true, search, stage, tier, tag, source, area, city, cards, hasBalance, hasEmail, lastVisited, homeNotes, ...healthValidation.value, retentionSince: new Date(Date.now() - 30 * 86400000) };
    const filters = isTechRequest ? techSafeListFilters(allFilters) : allFilters;
    const effectiveSort = isTechRequest ? techSafeSort(sort) : sort;
    const healthColumns = await getHealthScoreColumns();
    const isCompactView = req.query.view === 'compact';
    const compactEligible = isCompactView && !['revenue', 'last_contact'].includes(effectiveSort);

    const touchSql = lastTouchSql();
    const withListColumns = buildCustomerListColumnSelector({ compactEligible, touchSql, healthColumns });
    let query = withListColumns(scopeTechAssigned(applyCustomerListFilters(db('customers').whereNull('customers.deleted_at'), filters, healthColumns)));

    // Keep first-name browsing and explicit metric sorts; when searching by
    // name, prefer close identity matches to incidental address/email hits.
    const dir = order === 'desc' ? 'desc' : 'asc';
    const sortSql = new Map([
      ['revenue', `lifetime_revenue_net ${dir}`],
      ['lead_score', `lead_score ${dir}`],
      ['rate', `monthly_rate ${dir}`],
      ['last_contact', lastContactOrderSql(touchSql, dir)],
    ]).get(effectiveSort);
    query = sortSql
      ? applyStableCustomerOrder(query.orderByRaw(sortSql))
      : applyCustomerNameOrder(query, filters.search, dir, { secondaryContacts: filters.searchContacts === true });

    const offset = (page - 1) * limit;
    // A customer found through a second home shows that home (the access-code
    // link picker names the address the text gave).
    query = query.select(matchedHomeAddressSql(db, filters.search, { homes: filters.searchHomes }));

    const loadFacets = !isTechRequest && !compactEligible;
    const [total, customers, facets] = await Promise.all([
      scopeTechAssigned(applyCustomerListFilters(
        db('customers').whereNull('customers.deleted_at'),
        filters, healthColumns,
      )).count('* as count').first(),
      query.limit(limit).offset(offset),
      loadCustomerDirectoryFacets(loadFacets),
    ]);
    const totalCount = parseInt(total?.count || 0);

    // Technician tokens get trimmed rows (no financial/CRM fields) and no
    // pipeline/marketing aggregates — same response shape so the shared
    // search UIs keep working.
    const mappedRows = customers.map((row) => {
      const mapped = compactEligible ? stripCompactAggregateFields(mapCustomerListRow(row)) : mapCustomerListRow(row);
      if (!isTechRequest && filters.search) {
        const matchedContact = resolveMatchedContact(row, filters.search);
        if (matchedContact) mapped.matchedContact = matchedContact;
      }
      return mapped;
    });

    // Sound-alike rows after the exact ones (see appendApproximateCustomers).
    const fuzzy = await appendApproximateCustomers({
      page, search: filters.search, totalCount, exactRows: customers, mappedRows,
      // The directory's own filters and the technician's scope, no text search.
      unsearched: () => scopeTechAssigned(applyCustomerListFilters(
        db('customers').whereNull('customers.deleted_at'),
        { ...filters, search: undefined, searchHomes: false }, healthColumns,
      )),
      withListColumns,
      suggest: req.query.suggest === '1',
      compact: compactEligible,
    });
    const listRows = fuzzy.rows;
    res.json({
      customers: isTechRequest ? listRows.map(techSafeListRow) : listRows,
      ...fuzzy.extra,
      total: totalCount, page, limit,
      totalPages: Math.max(1, Math.ceil(totalCount / limit)),
      pipelineCounts: facets.pipelineCounts,
      filters: facets.filters,
    });
  } catch (err) { next(err); }
});

// GET /api/admin/customers/pipeline — kanban view
router.get('/pipeline/view', requireAdmin, async (req, res, next) => {
  try {
    const limitPerStage = Math.min(500, Math.max(1, parseInt(req.query.limitPerStage) || 100));
    const result = {};
    const flatCustomers = [];

    for (const stage of CUSTOMER_STAGES) {
      const stageQuery = db('customers')
        .where({ pipeline_stage: stage })
        .whereNull('deleted_at');
      const [countRow, revenueRow] = await Promise.all([
        stageQuery.clone().count('* as count').first(),
        stageQuery.clone().sum('monthly_rate as total').first(),
      ]);
      const customers = await db('customers')
        .where({ pipeline_stage: stage })
        .whereNull('deleted_at')
        .select('*')
        .orderBy('lead_score', 'desc')
        .limit(limitPerStage);

      const mappedCustomers = customers.map(c => mapPipelineCustomer(c, stage));
      flatCustomers.push(...mappedCustomers);

      result[stage] = {
        count: parseInt(countRow?.count || 0),
        monthlyRevenue: parseFloat(revenueRow?.total || 0),
        customers: mappedCustomers,
      };
    }

    res.json({ pipeline: result, customers: flatCustomers });
  } catch (err) { next(err); }
});

// GET /api/admin/customers/:id/cards — just the saved payment methods.
// Lightweight endpoint so the MobilePaymentSheet's Card on File picker
// doesn't have to load the full customer profile (tags, interactions,
// services, etc.) every time the tech opens the payment sheet.
// People a caller named for the visit texts on this customer (owner 2026-11-24 PM, 2026-11-27 "yes"): staff see the
// list and can stop or restart each one. Admin only (techs see no contact lists of this kind). A stop is a mark,
// never a delete (services/call-visit-recipient.js setReminderContactStopped).
const REMINDER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.get('/:id/reminder-contacts', requireAdmin, async (req, res, next) => {
  try {
    if (!REMINDER_ID.test(String(req.params.id))) return res.status(400).json({ error: 'Invalid customer id' });
    const exists = await db('customers').where({ id: req.params.id }).whereNull('deleted_at').first('id');
    if (!exists) return res.status(404).json({ error: 'Customer not found' });
    const VisitRecipient = require('../services/call-visit-recipient');
    res.json({ reminderContacts: await VisitRecipient.listReminderContacts(req.params.id) });
  } catch (err) { next(err); }
  return undefined;
});

for (const [action, stopped] of [['stop', true], ['restart', false]]) {
  router.post(`/:id/reminder-contacts/:reminderId/${action}`, requireAdmin, async (req, res, next) => {
    try {
      if (!REMINDER_ID.test(String(req.params.id)) || !REMINDER_ID.test(String(req.params.reminderId))) {
        return res.status(400).json({ error: 'Invalid id' });
      }
      const VisitRecipient = require('../services/call-visit-recipient');
      // The change and its audit row commit together (a restart clears stopped_by, so the audit row is the only record).
      const entry = await db.transaction(async (trx) => {
        // A profile a merge retired (a screen opened before the merge) is refused under its row lock, the lock a merge
        // takes: clearing its stop would reach the account that took it over.
        const profile = await trx('customers').where({ id: req.params.id }).forUpdate().first('id', 'deleted_at');
        if (!profile) return null;
        if (profile.deleted_at) return 'retired';
        const changed = await VisitRecipient.setReminderContactStopped({ customerId: req.params.id, id: req.params.reminderId, stopped, by: 'staff', conn: trx });
        if (!changed) return null;
        // Audit only a real change: a stale screen's repeat Stop must not record that staff stopped someone the customer did.
        if (!changed.changed) return changed;
        await recordAuditEvent({
          actor_type: 'technician',
          actor_id: req.technicianId || null,
          action: stopped ? 'customer.reminder_contact_stopped' : 'customer.reminder_contact_restarted',
          resource_type: 'customer',
          resource_id: req.params.id,
          metadata: { reminder_contact_id: req.params.reminderId },
          ip_address: req.ip,
          user_agent: req.get('user-agent') || null,
          critical: true,
          trx,
        });
        return changed;
      });
      if (entry === 'retired') return res.status(409).json({ error: 'This customer record was merged into another one', code: 'CUSTOMER_RETIRED' });
      if (!entry) return res.status(404).json({ error: 'Not found' });
      res.json({ reminderContact: entry });
    } catch (err) { next(err); }
    return undefined;
  });
}

// =========================================================================
// Contact full access (GATE_CONTACT_FULL_ACCESS, owner 2026-12-18):
// Owner/admin-only Customer 360 read & update for added contacts' app access
// (none | view_only | full_access). Technicians are NEVER admitted (requireAdmin).
// Grants require verified primary-holder confirmation (call_back or
// primary_email_reply) + note, log to audit_log & activity_log with masked
// identifiers, revoke refresh sessions on downgrade/revoke, and email the
// primary holder when granting full access.
// =========================================================================
router.get('/:id/contact-access', requireAdmin, async (req, res, next) => {
  try {
    if (!REMINDER_ID.test(String(req.params.id))) return res.status(400).json({ error: 'Invalid customer id' });
    const enabled = Boolean(require('../config/feature-gates').contactFullAccessLive?.());
    const customer = await db('customers').where({ id: req.params.id }).whereNull('deleted_at').first();
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    const CustomerContact = require('../services/customer-contact');
    const hydrated = CustomerContact.isSecondaryProfile(customer)
      ? await CustomerContact.withAccountPrimaryContact(customer)
      : customer;
    const { contactAccessSummary, ADMIN_VERIFICATION_METHODS } = require('../services/contact-access-grants');
    return res.json({
      enabled,
      verificationMethods: ADMIN_VERIFICATION_METHODS,
      contacts: contactAccessSummary(hydrated),
    });
  } catch (err) { next(err); }
  return undefined;
});

router.put('/:id/contact-access', requireAdmin, async (req, res, next) => {
  try {
    if (!REMINDER_ID.test(String(req.params.id))) return res.status(400).json({ error: 'Invalid customer id' });
    if (!require('../config/feature-gates').contactFullAccessLive?.()) {
      return res.status(404).json({ enabled: false, error: 'Contact full access is not enabled.' });
    }
    const schema = Joi.object({
      phone: Joi.string().trim().min(7).max(25).required(),
      accessLevel: Joi.string().valid('none', 'view_only', 'full_access').required(),
      verificationMethod: Joi.string().valid('call_back', 'primary_email_reply').allow(null, '').optional(),
      note: Joi.string().trim().max(300).allow(null, '').optional(),
    });
    const body = await schema.validateAsync(req.body || {});
    const ContactGrants = require('../services/contact-access-grants');
    const outcome = await db.transaction((trx) => ContactGrants.applyAdminContactAccessChange(trx, {
      customerId: req.params.id,
      body,
      adminUserId: req.technicianId || null,
      ip: req.ip,
      userAgent: req.get('user-agent') || null,
      recordAuditEvent,
    }));
    if (outcome.status !== 200) return res.status(outcome.status).json(outcome.body);
    if (outcome.plan.nextLevel === 'full_access') {
      void ContactGrants.notifyHolderOfContactAction({
        customer: outcome.customer,
        contact: outcome.plan.slot,
        actionSummary: 'was granted full app access by the Waves office',
        detail: body.verificationMethod === 'primary_email_reply'
          ? 'This update was completed after verifying your reply from the primary email on file.'
          : 'This update was completed after verifying with you by phone.',
      });
    }
    return res.json({ success: true, accessLevel: outcome.plan.nextLevel, contacts: outcome.contacts });
  } catch (err) {
    if (err?.contactAccessError) return res.status(err.statusCode || 400).json({ error: err.message, code: err.code });
    next(err);
  }
  return undefined;
});

router.get('/:id/cards', async (req, res, next) => {
  try {
    const isTech = req.techRole === 'technician';
    if (isTech) {
      // Technicians see saved cards ONLY while GATE_TECH_CARD_ON_FILE is live,
      // only for a live (non-deleted) customer with a visit assigned to them
      // today (ET), and only card methods (never ACH bank accounts).
      const { techCardOnFileLive } = require('../config/feature-gates');
      if (!techCardOnFileLive()) {
        return res.status(403).json({ error: 'Admin access required' });
      }
      const { TECH_DEAD_ASSIGNMENT_STATUSES } = require('../services/technician-visit-scope');
      const ownToday = await db('scheduled_services')
        .join('customers', 'scheduled_services.customer_id', 'customers.id')
        .where({
          'scheduled_services.customer_id': req.params.id,
          'scheduled_services.technician_id': req.technicianId,
          'scheduled_services.scheduled_date': etDateString(),
        })
        .whereNotIn('scheduled_services.status', TECH_DEAD_ASSIGNMENT_STATUSES)
        .whereNull('customers.deleted_at')
        .first('scheduled_services.id');
      if (!ownToday) return res.status(404).json({ error: 'Customer not found' });
    }
    const query = db('payment_methods')
      .where({ customer_id: req.params.id })
      .orderBy('is_default', 'desc')
      .orderBy('created_at', 'desc');
    if (isTech) query.whereRaw("LOWER(COALESCE(method_type, '')) = 'card'");
    const cards = await query;
    res.json({
      cards: cards.map((c) => ({
        id: c.id,
        method_type: c.method_type,
        brand: c.card_brand,
        last_four: c.last_four,
        exp_month: c.exp_month,
        exp_year: c.exp_year,
        ...(isTech ? {} : { bank_name: c.bank_name }),
        is_default: !!c.is_default,
      })),
    });
  } catch (err) { next(err); }
});

// GET /api/admin/customers/:id/payment-methods/:methodId/removal-preview —
// read-only facts the Remove dialog discloses before staff confirm: the
// future secured visit this card holds, if any (same lookup as the portal's
// removal notice). The verified-bank warning needs no lookup — the dialog
// reads method_type / ach_status from the row it already has.
router.get('/:id/payment-methods/:methodId/removal-preview', requireAdmin, async (req, res, next) => {
  try {
    const { removalPreview } = require('../services/payment-method-removal');
    const preview = await removalPreview({ customerId: req.params.id, methodId: req.params.methodId });
    if (!preview) return res.status(404).json({ error: 'Payment method not found' });
    res.json(preview);
  } catch (err) { next(err); }
});

// DELETE /api/admin/customers/:id/payment-methods/:methodId — staff removal
// of a saved card/bank. Same removal path as the customer portal, with the
// Auto Pay guard always on: the method Auto Pay is using → 409
// autopay_method_in_use (switch or turn off Auto Pay first); staff removal
// never turns Auto Pay off as a side effect.
router.delete('/:id/payment-methods/:methodId', requireAdmin, async (req, res, next) => {
  try {
    const { removePaymentMethod } = require('../services/payment-method-removal');
    const { auditStaffPaymentMethodRemoval } = require('../services/payment-method-removal-audit');
    const { status, body, removedMethod } = await removePaymentMethod({
      customerId: req.params.id,
      methodId: req.params.methodId,
      guard: true,
      source: 'admin_delete',
    });
    if (removedMethod) {
      // The detach is already final at Stripe — a lost audit row must not
      // turn a completed removal into an error.
      void auditStaffPaymentMethodRemoval({
        actorId: req.technicianId, ip: req.ip, userAgent: req.get('user-agent') || null,
        customerId: req.params.id, removedMethod,
      }).catch(() => {});
    }
    res.status(status).json(body);
  } catch (err) { next(err); }
});

// POST /api/admin/customers/:id/dunning-schedule/{send-now,pause,resume,release}
// — staff controls for the customer's open customer-level overdue reminder
// schedule (dunning consolidation §8; services/customer-dunning/wiring.js).
// send-now sends the schedule's CURRENT step and only while the live gate
// covers the customer; a send already in flight is a 409.
const dunningScheduleControl = (control) => async (req, res, next) => {
  try {
    const { controlCustomerSchedule } = require('../services/customer-dunning/wiring');
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 200) : '';
    const { status, body } = await controlCustomerSchedule(req.params.id, control, {
      adminId: req.technicianId || null, reason: reason || null,
    });
    res.status(status).json(body);
  } catch (err) { next(err); }
};
router.post('/:id/dunning-schedule/send-now', requireAdmin, dunningScheduleControl('send-now'));
router.post('/:id/dunning-schedule/pause', requireAdmin, dunningScheduleControl('pause'));
router.post('/:id/dunning-schedule/resume', requireAdmin, dunningScheduleControl('resume'));
router.post('/:id/dunning-schedule/release', requireAdmin, dunningScheduleControl('release'));

// GET /api/admin/customers/:id/collection-holds — active collections holds
// (B10). A dispute hold ("stops_charges") halts every off-session charge and
// the customer was told billing follow-up is on hold; this is how staff see it.
router.get('/:id/collection-holds', requireAdmin, async (req, res, next) => {
  try {
    const { listCollectionHolds } = require('../services/collections/collection-hold-admin');
    res.json({ holds: await listCollectionHolds(req.params.id) });
  } catch (err) { next(err); }
});

// POST /api/admin/customers/:id/collection-holds/release — lift the hold after
// the dispute is resolved. Body { holdId } (the id GET returned) releases
// exactly that row, only while it is still active for this customer; a stale
// or mismatched id is a 409 so a release can never lift a different (newer)
// hold than the one staff were looking at. Audited; every charge lane resumes
// on its next attempt.
router.post('/:id/collection-holds/release', requireAdmin, async (req, res, next) => {
  try {
    const { releaseCollectionHold } = require('../services/collections/collection-hold-admin');
    const holdId = typeof req.body?.holdId === 'string' ? req.body.holdId.trim() : '';
    if (!holdId) {
      return res.status(400).json({ error: 'holdId is required', code: 'HOLD_ID_REQUIRED' });
    }
    const conflict = () => Object.assign(new Error('This hold changed — reload'), {
      statusCode: 409, status: 409, isOperational: true, code: 'HOLD_CHANGED',
    });
    // A non-uuid id can never match a hold row: stale/foreign, not a server fault.
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(holdId)) throw conflict();
    // The release and its CRITICAL audit row commit together: a failed audit
    // write rolls the release back and the request errors.
    const result = await db.transaction(async (trx) => {
      const released = await releaseCollectionHold(req.params.id, { holdId, trx });
      if (!released.ok) throw Object.assign(new Error('Could not release the hold'), { statusCode: 500 });
      if (released.released < 1) throw conflict();
      await recordAuditEvent({
        actor_type: 'technician',
        actor_id: req.technicianId || null,
        action: 'customer.collection_hold_released',
        resource_type: 'customer',
        resource_id: req.params.id,
        metadata: { released: released.released, hold_id: holdId, ...(released.fallbackRestored ? { fallback_restored: true } : {}) },
        ip_address: req.ip,
        user_agent: req.get('user-agent') || null,
        critical: true,
        trx,
      });
      return released;
    });
    res.json({
      released: result.released,
      // The dispute was released but an earlier wrong-number / wrong-party hold on the
      // same row stays active (all-channel outreach block); Customer 360 says so.
      ...(result.fallbackRestored ? { fallbackRestored: true, message: 'Dispute released; the earlier wrong-number/wrong-party hold stays.' } : {}),
    });
  } catch (err) { next(err); }
});

// GET /api/admin/customers/:id/properties — multi-property list (Phase 1).
// Lazily backfills a primary property for customers created after the migration.
// requireAdmin: returns every active property address on the account — a
// per-customer assignment must not reveal sibling addresses, and no tech
// surface calls this (the property writes below were already admin-only).
// Canonical WaveGuard-qualifying service families on an account (the same
// loader estimate conversion feeds into priorQualifyingServices). The admin
// estimator's CLIENT_FALLBACK engine reads this to decide the rodent
// bait-station setup waiver from an OTHER qualifying family, never from the
// account-level tier/rate (codex #3591 r13 P1: a rodent-only Bronze account
// still owes the setup on a second rodent quote, exactly as generateEstimate
// decides).
router.get('/:id/waveguard-qualifying-services', requireAdmin, async (req, res, next) => {
  try {
    const { loadExistingQualifyingServiceKeys, resolveCustomerQualifyingEvidence } = require('../services/waveguard-existing-services');
    // ?street= scopes the TIER evidence to the quoted address through the
    // SAME resolver the authoritative save uses (codex #3591 r52/r54 local
    // P1 — raw strings never reach the normalized street comparison), so
    // the preview counts exactly the families the save will. Without a
    // street the account-wide list serves as before (setup-waiver evidence).
    const street = cleanOptionalText(req.query?.street) || null;
    if (street) {
      const evidence = await resolveCustomerQualifyingEvidence(db, {
        customerId: req.params.id,
        address: street,
        logger,
      });
      return res.json({ keys: Array.isArray(evidence?.tierKeys) ? evidence.tierKeys : [] });
    }
    // No street: the client consumes this as ACCOUNT-WIDE SETUP-WAIVER
    // evidence, so it must read like the waiver everywhere else (codex
    // #3591 r77 P1): planGate: false (qualifying families, never the
    // membership stamp — an unstamped qualifying row still waives) and
    // strict (a failed read 500s retryably instead of previewing a $99 the
    // authoritative save waives).
    const keys = await loadExistingQualifyingServiceKeys(db, req.params.id, { strict: true, planGate: false });
    res.json({ keys: Array.isArray(keys) ? keys : [] });
  } catch (err) { next(err); }
});

// "Same family" link (owner 2026-11-04): staff group customer profiles so the 10% Multi-Home Discount counts them as one
// family. It never writes customers.has_multi_home, sends nothing and changes no price. Admin only.
router.get('/:id/multi-home-family', requireAdmin, async (req, res, next) => {
  try {
    const family = require('../services/multi-home-family');
    if (!family.isUuid(req.params.id)) return res.status(400).json({ error: 'Invalid customer id' });
    return res.json(await family.familyMembers(db, req.params.id));
  } catch (err) { next(err); }
});

router.post('/:id/multi-home-family', requireAdmin, async (req, res, next) => {
  try {
    const family = require('../services/multi-home-family');
    const otherCustomerId = req.body?.otherCustomerId;
    if (!family.isUuid(req.params.id) || !family.isUuid(otherCustomerId)) return res.status(400).json({ error: 'otherCustomerId must be a customer id' });
    return res.json(await family.linkFamily(db, { customerId: req.params.id, otherCustomerId, actorId: req.technicianId }));
  } catch (err) { next(err); }
});

router.delete('/:id/multi-home-family', requireAdmin, async (req, res, next) => {
  try {
    const family = require('../services/multi-home-family');
    if (!family.isUuid(req.params.id)) return res.status(400).json({ error: 'Invalid customer id' });
    return res.json(await family.unlinkFamily(db, { customerId: req.params.id, actorId: req.technicianId }));
  } catch (err) { next(err); }
});

router.get('/:id/properties', requireAdmin, async (req, res, next) => {
  try {
    const customerProperties = require('../services/customer-properties');
    await customerProperties.ensurePrimaryProperty(req.params.id).catch(() => {});
    const properties = await customerProperties.listProperties(req.params.id);
    res.json({
      // canChangeAppointmentAddress stays true for Schedule tabs opened before the gate came out (they hide the picker without it).
      properties, canChangeAppointmentAddress: true, canChangePrimary: require('../config/feature-gates').gateEnvValue('GATE_IB_PLATFORM'),
      // Read once here so the panel mounts per-row area editors only when on.
      propertyServiceAreas: require('../services/property-service-areas').propertyServiceAreasEnabled(),
      // Always true. A staff tab opened before the reclaimed-water gate left the code still reads this key to show the
      // reclaimed-water control and to send the picker's coordinates. The current panel does not read it.
      reclaimedWater: true,
    });
  } catch (err) { next(err); }
});

// Property writes share the domain operation and audit with the Intelligence Bar.
router.post('/:id/properties', requireAdmin, async (req, res, next) => {
  try {
    const result = await require('../services/customer-properties').addManualProperty(req.params.id, req.body || {}, { actorId: req.technicianId });
    return res.status(201).json(result);
  } catch (err) { next(err); }
});

router.patch('/:id/properties/:propertyId', requireAdmin, async (req, res, next) => {
  try {
    const result = await require('../services/customer-properties').editManualProperty(req.params.id, req.params.propertyId, req.body || {}, { actorId: req.technicianId });
    return res.json(result);
  } catch (err) { next(err); }
});

// The office says a property's water is reclaimed (true), not (false), or hands it back to the automatic
// county meter match (null). The office value always wins over the county's. It changes a nitrogen dose, so it goes through the same
// audited, locked domain writer as the other property edits (editManualProperty: customer comms lock, row locks, a critical audit event
// with the actor, a verified read-back); answers with the list, like the PATCH above.
router.put('/:id/properties/:propertyId/reclaimed-water', requireAdmin, async (req, res, next) => {
  try {
    const value = req.body?.reclaimed;
    if (value !== null && typeof value !== 'boolean') return res.status(400).json({ error: 'reclaimed must be true, false or null' });
    const result = await require('../services/customer-properties').editManualProperty(req.params.id, req.params.propertyId, { reclaimed_water: value }, { actorId: req.technicianId });
    return res.json(result);
  } catch (err) { next(err); }
});

router.get('/:id/properties/:propertyId/primary-preview', requireAdmin, async (req, res, next) => {
  if (!require('../config/feature-gates').gateEnvValue('GATE_IB_PLATFORM')) return res.status(404).json({ error: 'Not found' });
  try {
    const preview = await require('../services/customer-properties').previewManualPropertyChange(req.params.id, 'primary', {}, req.params.propertyId);
    return res.json(preview);
  } catch (err) { next(err); }
});

router.post('/:id/properties/:propertyId/primary', requireAdmin, async (req, res, next) => {
  if (!require('../config/feature-gates').gateEnvValue('GATE_IB_PLATFORM')) return res.status(404).json({ error: 'Not found' });
  try {
    const result = await require('../services/customer-properties').changePrimaryProperty(req.params.id, req.params.propertyId, {
      actorId: req.technicianId, expectedVersion: req.body?.expectedVersion,
    });
    return res.json(result);
  } catch (err) { next(err); }
});

// GET /api/admin/customers/:id/timeline — unified customer timeline
router.get('/:id/timeline', requireAdmin, async (req, res, next) => {
  try {
    const customerId = req.params.id;
    const customer = await db('customers').where({ id: customerId }).whereNull('deleted_at').first();
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    const history = require('../services/customer-history');
    res.json(await history.listCustomerTimeline(db, customerId, req.query || {}));
  } catch (err) {
    if (err?.status === 400) return res.status(400).json({ error: err.message });
    next(err);
  }
});

// GET /api/admin/customers/:id/activity — read-only "what they were sent and
// what they did" feed. requireAdmin: it shows message previews, link clicks
// and page views. Read-only. Query: before (ISO cursor from the previous page), limit.
router.get('/:id/activity', requireAdmin, async (req, res, next) => {
  try {
    const { getCustomerActivity } = require('../services/customer-activity-timeline');
    const { before, limit } = req.query || {};
    const result = await getCustomerActivity(req.params.id, {
      before: typeof before === 'string' && before ? before : null,
      limit,
    });
    if (!result) return res.status(404).json({ error: 'Customer not found' });
    // `enabled: true` stays for admin tabs opened before this deploy: their old bundle drops the feed without it.
    res.json({ enabled: true, ...result });
  } catch (err) {
    if (err?.status === 400) return res.status(400).json({ error: err.message });
    next(err);
  }
});

// GET /api/admin/customers/:id/comms — unified per-customer SMS + voice
// thread (PR 3 of comms unification). Replaces the SMS-only feed that
// fed the Comms tab from `data.smsLog`. Email lands in PR 5.
router.get('/:id/comms', requireAdmin, async (req, res, next) => {
  try {
    const customerId = req.params.id;
    const customer = await db('customers').where({ id: customerId }).whereNull('deleted_at').first();
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    const history = require('../services/customer-history');
    res.json(await history.listCustomerComms(db, customer, req.query || {}));
  } catch (err) {
    if (err?.status === 400) return res.status(400).json({ error: err.message });
    next(err);
  }
});

// { reminder24hOn, reminder24hByProperty } for ONE customer (appointment-reminders.loadBookingReminder24hAnswers, the senders'
// own rule, read-only): the customer row's answer, and while property texts are enforced each saved property's own. {} on a failed read: the client reads a missing field as "the reminder will not go out", which is what the senders
// do with unreadable preferences.
async function reminder24hField(customerId) {
  try {
    const answers = await require('../services/appointment-reminders').loadBookingReminder24hAnswers(db, customerId);
    return { reminder24hOn: answers.customer, reminder24hByProperty: answers.properties };
  } catch {
    return {};
  }
}

// GET /api/admin/customers/:id/schedule-estimates — bookable estimates
// formatted for the New Appointment modal. Surfaces accepted estimates plus
// still-open quotes the customer has been sent (sent / viewed) so a phone
// acceptance ("he called and accepted") can be booked before anyone has
// formally marked the estimate accepted in the system. Each row carries its
// `status` so the UI can show whether it's accepted yet. This keeps the UI
// from guessing at estimate_data shapes and returns service-library ids when
// we can match the quoted line to a schedulable service.
// requireAdmin: office booking data — sent/accepted quote pricing, payment
// posture, and permanent estimate bearer tokens. Its only consumer is
// CreateAppointmentModal, and appointment creation is already admin-only.
router.get('/:id/schedule-estimates', requireAdmin, async (req, res, next) => {
  try {
    const customer = await db('customers')
      .where({ id: req.params.id })
      .whereNull('deleted_at')
      .first('id', 'phone', 'email');
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    // Mirror the booking route's estimateContactMatchesCustomer guard: lead
    // quotes may still be unowned before acceptance. Match captured contact,
    // never a name, and never include a quote owned by another customer.
    // Only discover pending quotes this way: accepted quotes auto-select in
    // the UI, so a shared household contact must not silently claim one.
    const phoneLast10 = String(customer.phone || '').replace(/\D/g, '').slice(-10);
    const email = String(customer.email || '').trim().toLowerCase();
    const [estimates, serviceRows] = await Promise.all([
      db('estimates')
        .where((owned) => owned.where({ customer_id: customer.id })
          .orWhere((unowned) => unowned.whereNull('customer_id').whereIn('status', ['sent', 'viewed']).whereRaw(
            "(right(regexp_replace(coalesce(customer_phone, ''), '[^0-9]', '', 'g'), 10) = ? OR lower(trim(customer_email)) = ?)",
            [phoneLast10.length === 10 ? phoneLast10 : null, email || null],
          )))
        .whereNull('archived_at')
        // Accepted estimates always qualify. Open quotes (sent / viewed)
        // qualify too — that's the phone-acceptance case — but only while
        // they're still live, so an expired quote's stale price doesn't show
        // up as bookable (and can't hit the doomed auto-accept path).
        .where((qb) => qb
          .where('status', 'accepted')
          .orWhere((open) => open
            .whereIn('status', ['sent', 'viewed'])
            .andWhere((live) => live
              .whereNull('expires_at')
              .orWhere('expires_at', '>=', db.fn.now()))))
        // Accepted estimates float to the top; open quotes follow, each set
        // newest-first (accepted_at is null for sent/viewed, so those fall
        // through to created_at).
        .orderByRaw("CASE WHEN status = 'accepted' THEN 0 ELSE 1 END")
        .orderBy('accepted_at', 'desc')
        .orderBy('created_at', 'desc')
        .select(
          'id', 'customer_id', 'status', 'token', 'service_interest', 'estimate_data',
          'estimate_slug', 'monthly_total', 'annual_total', 'onetime_total', 'waveguard_tier',
          'bill_by_invoice', 'show_one_time_option', 'created_at', 'accepted_at', 'property_id',
          // Read-only inputs for `bookable` and the booking-win notice.
          'sent_at', 'source', 'pricing_authority', 'price_locked_at', 'category', 'address',
        ),
      db('services')
        // mosquito_seasonal is active as of 20260805000010, making the
        // orWhere idempotent — it is RETAINED as a safety net so a seasonal
        // QUOTE keeps its catalog identity even if the row is ever
        // deactivated again: without it the fuzzy match stamps
        // mosquito_monthly's service_id on a seasonal booking and
        // catalog-first consumers classify the plan as 12-visit monthly
        // (codex r16 P2). Widening here only affects the schedule-modal
        // pre-fill's identity resolution; it never makes an inactive
        // service bookable elsewhere.
        .where((q) => q.where({ is_active: true }).orWhere({ service_key: 'mosquito_seasonal' }))
        .select(
          'id', 'service_key', 'name', 'short_name', 'category', 'billing_type',
          'frequency', 'visits_per_year', 'default_duration_minutes', 'min_duration_minutes',
          'base_price', 'price_range_min', 'price_range_max',
        )
        .catch(() => []),
    ]);

    const estimateIds = estimates.map((e) => e.id);
    const linkedByEstimate = new Map();
    if (estimateIds.length) {
      const linkedRows = await db('scheduled_services')
        .whereIn('source_estimate_id', estimateIds)
        .whereNotIn('status', ['cancelled', 'rescheduled'])
        .orderBy('scheduled_date', 'asc')
        .orderBy('window_start', 'asc')
        .select('id', 'source_estimate_id', 'scheduled_date', 'window_start', 'service_type', 'status');
      for (const row of linkedRows) {
        if (!linkedByEstimate.has(row.source_estimate_id)) linkedByEstimate.set(row.source_estimate_id, row);
      }
    }

    const serviceIndex = indexServicesForSchedule(serviceRows);
    const { summarizeEstimateDeposit } = require('../services/estimate-deposits');
    const out = await Promise.all(estimates.map(async (estimate) => {
      const lines = scheduleLinesFromEstimate(estimate, serviceIndex);
      const linked = linkedByEstimate.get(estimate.id) || null;
      const monthlyTotal = estimate.monthly_total != null ? Number(estimate.monthly_total) : null;
      const annualTotal = estimate.annual_total != null ? Number(estimate.annual_total) : null;
      const onetimeTotal = estimate.onetime_total != null ? Number(estimate.onetime_total) : null;
      // Quoted figure compared against a single visit's price: the recurring
      // period charge (monthly, or annual only when there's no monthly) plus
      // any one-time. annual_total is the annualized form of monthly_total
      // (monthly * 12), so summing both would double-count the recurring plan.
      const quotedTotal = (monthlyTotal || annualTotal || 0) + (onetimeTotal || 0);
      // Deposit read is fail-soft inside summarizeEstimateDeposit, but guard
      // the await too so one bad estimate can't 500 the whole list.
      let deposit = null;
      try {
        // Scope the deposit summary to the actual linked appointment (when one
        // exists) so the payer-billed / prepay_annual scope is recovered even
        // after the visit leaves the pending/confirmed window that the
        // linked-upcoming fallback covers.
        deposit = await summarizeEstimateDeposit(
          estimate,
          linked ? { scheduledServiceId: linked.id, useLinkedFallback: false } : {},
        );
      } catch { deposit = null; }
      // Exact payment posture (annual prepay paid/pending, setup-fee invoice)
      // for the same provenance card — fail-soft like the deposit read.
      // Deliberately NOT scoped to the linked appointment: this payload feeds
      // the New Appointment modal, which books a NEW visit — visit-level
      // coverage from an OLD linked visit must not transfer ("do not collect"
      // would be wrong for a new booking completion billing will invoice).
      // With no visit in scope, coversThisVisit stays null and the card makes
      // no collection claim.
      let payment = null;
      try {
        const { buildEstimatePaymentContext } = require('../services/estimate-payment-context');
        payment = await buildEstimatePaymentContext(estimate, {});
      } catch { payment = null; }
      // Whether the Schedule modal may offer one-step annual prepay for this
      // quote + the exact amount the prepay invoice would bill (discount +
      // floor applied). Server-derived so the modal never offers a billing
      // term the accept would reject. Fail-soft: no prepay offer on error.
      let prepay = { eligible: false, invoiceTotal: null };
      try {
        const e = await require('../services/estimate-manual-acceptance').prepayBookingEligibility(estimate);
        prepay = { eligible: !!e.eligible, invoiceTotal: e.invoiceTotal != null ? Number(e.invoiceTotal) : null };
      } catch { prepay = { eligible: false, invoiceTotal: null }; }
      return {
        id: estimate.id,
        token: estimate.token,
        // Human-facing estimate number (EST-YYYY-NNNN) — same reference the
        // customer sees on the public quote page, cited by the provenance card.
        estimateSlug: estimate.estimate_slug || null,
        // The quoted property (estimates.property_id, nullable) — the New
        // Appointment modal narrows the estimate list to the address being
        // booked; an unlinked quote stays offered at every property.
        // The quote's owner (null = an unowned lead quote), so the modal can
        // drop a pinned quote owned by a different customer on a switch.
        customerId: estimate.customer_id || null,
        propertyId: estimate.property_id || null,
        status: estimate.status,
        serviceInterest: estimate.service_interest,
        acceptedAt: estimate.accepted_at,
        createdAt: estimate.created_at,
        // When it went out: the booking modal offers to link a quote sent in
        // the last 60 days so the booking records the win.
        sentAt: estimate.sent_at || null,
        // Would a staff booking accept this quote? Same row refusals as POST
        // /admin/schedule (plan-start, unwon bill-by-invoice proposal, gated or
        // dropped add-ons, retired T&S cadence). An accepted row runs the helper's accepted branch; a quote with no schedulable line (quote-required-only items) is not bookable.
        bookable: require('../services/estimate-staff-booking-eligibility').estimateBookableByStaff(estimate, { schedulableLineCount: lines.length }),
        // Whether the quote carries a street of its own (the text itself is not sent). A quote tied to no property
        // that carries one may be for another address, so the booking form offers no link for it.
        hasQuotedAddress: !!String(estimate.address || '').trim(),
        monthlyTotal,
        annualTotal,
        onetimeTotal,
        quotedTotal,
        waveguardTier: estimate.waveguard_tier,
        lines,
        deposit,
        payment,
        prepay,
        linkedAppointment: linked ? {
          id: linked.id,
          scheduledDate: linked.scheduled_date,
          windowStart: linked.window_start,
          serviceType: linked.service_type,
          status: linked.status,
        } : null,
      };
    }));
    // GATE_DAY_ONLY_PROMISE part E: will this customer's 24-hour reminder go out? The booking window's phone-script hint needs
    // it (a day-only promise is made only when that text will go out).
    res.json({ estimates: out, ...(await reminder24hField(customer.id)) });
  } catch (err) { next(err); }
});

// GET /api/admin/customers/:id/estimates-summary — compact payload for the
// Estimates page's customer slide-over. Returns customer basics, the full
// estimate history for that customer, aggregate conversion stats, and the
// most recent comms touchpoint. Much cheaper than /api/admin/customers/:id
// which pulls 16 parallel tables; this endpoint is the 4 we actually need.
router.get('/:id/estimates-summary', async (req, res, next) => {
  try {
    if (!(await technicianServicesCustomer(req, req.params.id))) {
      return res.status(404).json({ error: 'Customer not found' });
    }
    const customer = await db('customers')
      .where({ id: req.params.id })
      .whereNull('deleted_at')
      .select(
        'id', 'first_name', 'last_name', 'phone', 'email',
        'address_line1', 'city', 'state', 'zip',
        'waveguard_tier', 'active', 'created_at',
        'property_type', 'company_name',
        'lead_source', 'lead_source_detail',
      )
      .first();
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    // Technician tokens: the tech CreateProjectModal consumes only
    // `customer`. Office analytics — estimate history (with bearer tokens
    // and decline reasons), conversion stats, the last-SMS preview — and
    // lead attribution stay office-only, same boundary as /comms.
    if (req.techRole === 'technician') {
      const { lead_source, lead_source_detail, ...techCustomer } = customer;
      return res.json({ customer: techCustomer, estimates: [], stats: null, lastContact: null });
    }

    const [estimates, lastMessage] = await Promise.all([
      // Same list as the customer record (office only here).
      require('../services/call-commitments').whereEstimateOnCustomerRecord(db('estimates'), customer)
        .orderBy('created_at', 'desc')
        .select(
          'id', 'status', 'token', 'service_interest', 'decline_reason',
          'monthly_total', 'annual_total', 'onetime_total', 'waveguard_tier',
          'created_at', 'sent_at', 'viewed_at', 'accepted_at', 'declined_at', 'expires_at', 'archived_at',
        ),
      db('messages')
        .leftJoin('conversations', 'messages.conversation_id', 'conversations.id')
        .where('conversations.customer_id', customer.id)
        .whereIn('messages.channel', ['sms', 'voice'])
        .orderBy('messages.created_at', 'desc')
        .select('messages.channel', 'messages.direction', 'messages.created_at', 'messages.body')
        .first()
        .catch(() => null),
    ]);

    // Conversion math. "Decided" = accepted + declined. Pipeline count
    // includes draft/sent/viewed/expired so the rate isn't inflated by
    // still-open quotes. Accepted lifetime monthly is the sum of monthly
    // totals at acceptance time — useful proxy for recurring CLV.
    const accepted = estimates.filter((e) => e.status === 'accepted');
    const declined = estimates.filter((e) => e.status === 'declined');
    const acceptedLifetimeMonthly = accepted.reduce((s, e) => s + Number(e.monthly_total || 0), 0);
    const decided = accepted.length + declined.length;
    const stats = {
      total: estimates.length,
      accepted: accepted.length,
      declined: declined.length,
      open: estimates.filter((e) => !e.archived_at && ['draft', 'sent', 'viewed'].includes(e.status)).length,
      conversionRate: decided > 0 ? Math.round((accepted.length / decided) * 100) / 100 : null,
      acceptedLifetimeMonthly: Math.round(acceptedLifetimeMonthly * 100) / 100,
    };

    res.json({
      customer,
      estimates,
      stats,
      lastContact: lastMessage ? {
        channel: lastMessage.channel,
        direction: lastMessage.direction,
        at: lastMessage.created_at,
        preview: lastMessage.body ? String(lastMessage.body).slice(0, 140) : null,
      } : null,
    });
  } catch (err) { next(err); }
});

router.get('/:id/latest-scheduled-service', async (req, res, next) => {
  try {
    if (!(await technicianServicesCustomer(req, req.params.id))) {
      return res.status(404).json({ error: 'Customer not found' });
    }
    const service = await db('scheduled_services')
      .where({ customer_id: req.params.id })
      .whereNotIn('status', ['cancelled', 'canceled', 'rescheduled', 'skipped', 'no_show'])
      // Same predicate as the existence gate: the prefill must be the
      // TECH'S OWN latest visit — without this, an office-scheduled
      // follow-up assigned to another tech leaks into the project modal.
      .modify((q) => {
        technicianCurrentVisitFilter(req, q);
      })
      .orderBy('scheduled_date', 'desc')
      .orderBy('created_at', 'desc')
      .first('id', 'service_type', 'scheduled_date', 'status');

    res.json({
      service: service ? {
        id: service.id,
        serviceType: service.service_type,
        scheduledDate: dateOnlyForApi(service.scheduled_date),
        status: service.status,
      } : null,
    });
  } catch (err) { next(err); }
});

// GET /api/admin/customers/:id — full detail
// Customers whose primary or property address is the same street address
// (unit-aware — see services/customer-address-match.js). Feeds the estimate
// builder's link suggestions. Office-only: the rows name other customers.
// Registered above /:id so the literal path is not read as a customer id.
// POST with the address in the body — a street address is PII and a GET
// query string would land in the Morgan request log (AGENTS.md P1).
router.post('/at-address', requireAdmin, async (req, res, next) => {
  try {
    const address = String(req.body?.address || '').trim();
    const exclude = req.body?.excludeCustomerId ? String(req.body.excludeCustomerId) : null;
    if (address.length < 6) return res.json({ customers: [] });
    const found = await findCustomersAtAddress(db, address, { excludeCustomerId: exclude });
    // Typed phone/email (lead prefill, or entered before lookup) picks the
    // household member the operator means — that row leads the list.
    const rows = rankByContact(found, { phone: req.body?.phone, email: req.body?.email });
    res.json({
      customers: rows.map((c) => ({
        id: c.id,
        firstName: c.first_name,
        lastName: c.last_name,
        phone: c.phone,
        email: c.email,
        tier: c.waveguard_tier,
        monthlyRate: parseFloat(c.monthly_rate || 0),
        hasActivePlan: hasMembership(c),
        address: formatAddress({ line1: c.address_line1, line2: c.address_line2, city: c.city, state: c.state, zip: c.zip }),
        // Street + unit on one line for the suggestion row (formatAddress
        // comma-separates line2, so a first-comma split would drop the unit).
        streetLine: [c.address_line1, c.address_line2].filter(Boolean).join(" "),
        matchedVia: c.matchedVia,
        contactMatch: c.contactMatch,
      })),
    });
  } catch (err) { next(err); }
});

// Fallback provenance for the immutable one-time setup share riding an
// annual-prepay term's invoice (codex round-2 P0 follow-up): an
// ESTIMATE-origin on-site switch prepay deliberately never ledgers a
// setup_fee_claims row on its first cycle (the superseded accept invoice's
// marker re-mint is the sole restore mechanism there — invoice.js
// retireRodentSetupObligationForRevivedPrepay), so the setup_fee_claims LEFT
// JOIN a term row otherwise reads this from (codex #3591 r72 P1) is null for
// that shape even though the prepay invoice's OWN line items still carry the
// $99 setup line. Without this, the renewal default
// (annualPrepayPretaxBase, client Customer360ProfileV2.jsx) sees no setup
// share to subtract from the pre-tax subtotal and silently re-charges the
// one-time fee as recurring coverage on the next renewal. Only used when the
// claims-ledger join found nothing; mutates and returns the same row.
function annualPrepayTermSetupFeeFallback(row) {
  if (!row || row.prepay_setup_fee_amount != null) return row;
  // The repository's existing positive one-time setup-fee line matcher
  // (estimate-first-application-invoice.js, Codex P0 pre-push round 17):
  // description mentions "setup fee" but explicitly rejects "waiv" language.
  // A broad /setup fee/i substring test alone false-matches the converter's
  // OWN annual-prepay line ("WaveGuard Membership — 12 months prepaid (setup
  // fee waived)"), so a $500 annual + $99 setup invoice whose annual line
  // happens to sort first would expose $500 as the setup share instead of
  // $99 (codex round-3 P1).
  const { positiveSetupFeeLineAmount } = require('../services/estimate-first-application-invoice');
  const lineAmount = positiveSetupFeeLineAmount({ line_items: row.prepay_invoice_line_items });
  if (Number.isFinite(lineAmount) && lineAmount > 0) {
    row.prepay_setup_fee_amount = Math.round(lineAmount * 100) / 100;
  }
  return row;
}

router.get('/:id', async (req, res, next) => {
  try {
    // The 360 payload below includes billing history, stored payment
    // methods, consents, and contracts — a technician token gets it only
    // for customers whose visits are assigned to them.
    if (!(await technicianServicesCustomer(req, req.params.id))) {
      return res.status(404).json({ error: 'Customer not found' });
    }
    const c = await db('customers').where({ id: req.params.id }).whereNull('deleted_at').first();
    if (!c) return res.status(404).json({ error: 'Customer not found' });
    // ?view=booking: only the fields the New appointment form's customer box takes (Dispatch
    // "Book it", owner 2026-11-01). The full profile below reads ~28 sources; on a real tap it
    // took 4.5 s, and the form waits for it. Same values the full profile returns for them.
    if (req.query.view === 'booking') {
      return res.json({
        customer: {
          id: c.id, firstName: c.first_name, lastName: c.last_name, phone: c.phone,
          address: { line1: c.address_line1, line2: c.address_line2, city: c.city, state: c.state, zip: c.zip },
          tier: c.waveguard_tier,
        },
      });
    }

    const currentYear = Number(etDateString().slice(0, 4));
    const focusServiceId = typeof req.query.focusServiceId === 'string' && req.query.focusServiceId.trim() ? req.query.focusServiceId.trim() : null;
    const annualPrepayTermsPromise = db.schema.hasTable('annual_prepay_terms')
      .then((exists) => exists
        ? db('annual_prepay_terms as apt')
          .leftJoin('invoices as inv', 'apt.prepay_invoice_id', 'inv.id')
          // The immutable one-time setup share riding the prepay invoice
          // (codex #3591 r72 P1): renewals default from the pre-tax
          // subtotal, and the $99 setup inside it is NOT renewal coverage.
          .leftJoin('setup_fee_claims as sfc', 'apt.prepay_invoice_id', 'sfc.invoice_id')
          .leftJoin('scheduled_services as ss', 'apt.last_scheduled_service_id', 'ss.id')
          .where('apt.customer_id', c.id)
          .select(
            'apt.*',
            'inv.invoice_number as prepay_invoice_number',
            'inv.status as prepay_invoice_status',
            'inv.total as prepay_invoice_total',
            'inv.subtotal as prepay_invoice_subtotal',
            'sfc.amount as prepay_setup_fee_amount',
            'inv.line_items as prepay_invoice_line_items',
            'ss.service_type as last_scheduled_service_type',
          )
          .orderBy('apt.term_end', 'desc')
          .limit(5)
        : [])
      .then((rows) => (Array.isArray(rows)
        ? rows.map((row) => { annualPrepayTermSetupFeeFallback(row); delete row.prepay_invoice_line_items; return row; })
        : rows))
      .catch(e => { logger.warn(`[customers:${c.id}] annual_prepay_terms: ${e.message}`); return []; });

    // The COMPLETE consumed-estimate set for the prefill exclusion — the
    // display list above is capped at 5, and an estimate linked to an older
    // term must still never suggest again. A read failure poisons the set
    // (null) so the suggestion is skipped entirely rather than built from an
    // incomplete exclusion list.
    const consumedEstimateIdsPromise = db.schema.hasTable('annual_prepay_terms')
      .then((exists) => exists
        ? db('annual_prepay_terms')
          .where({ customer_id: c.id })
          .whereNotNull('source_estimate_id')
          .pluck('source_estimate_id')
        : [])
      .catch(e => { logger.warn(`[customers:${c.id}] annual_prepay_consumed_estimates: ${e.message}`); return null; });

    const [tags, interactions, prefs, services, estimates, payments, paymentsTotal, scheduled, upcomingScheduled, smsLog, healthScore, invoices, cards, paymentMethodConsents, contracts, photos, notificationPrefs, referralInfo, complianceRecords, customerDiscounts, nutrientLedgerRows, nutrientLedgerSummary, accountProperties, annualPrepayTerms, prepaidPlans, addressNeighborRows, balanceSummary, visitStatsRow] = await Promise.all([
      db('customer_tags').where({ customer_id: c.id }).select('tag'),
      db('customer_interactions').where({ customer_id: c.id }).orderBy('created_at', 'desc').limit(30),
      db('property_preferences').where({ customer_id: c.id }).first(),
      db('service_records')
        .where({ 'service_records.customer_id': c.id })
        .leftJoin('technicians', 'service_records.technician_id', 'technicians.id')
        .select('service_records.*', 'technicians.name as technician_name')
        .orderBy('service_records.service_date', 'desc')
        .limit(20),
      // Office: owned estimates, plus an unowned one typed with this
      // customer's phone. A technician token keeps the linked ones only.
      (req.techRole === 'technician'
        ? db('estimates').where({ customer_id: c.id })
        : require('../services/call-commitments').whereEstimateOnCustomerRecord(db('estimates'), c)
      ).orderBy('created_at', 'desc'),
      // Each payment's own brand/last-four snapshot first (as getPaymentHistory): a card the
      // account updater replaced keeps its old number on earlier payments.
      db('payments').where({ 'payments.customer_id': c.id }).leftJoin('payment_methods', 'payments.payment_method_id', 'payment_methods.id').select('payments.*', db.raw('COALESCE(payments.card_brand, payment_methods.card_brand) as card_brand'), db.raw('COALESCE(payments.card_last_four, payment_methods.last_four) as last_four')).orderBy('payment_date', 'desc').limit(20),
      lifetimeRevenueFor(db, c.id).then(net => ({ net })).catch(e => { logger.warn(`[customers:${c.id}] payments_sum: ${e.message}`); return { net: 0 }; }),
      customerScheduledHistory(db, c.id, { focusServiceId, req }),
      // Upcoming, active-only — drives Customer 360's next appointment.
      db('scheduled_services as ss')
        .leftJoin('technicians as tech', 'ss.technician_id', 'tech.id')
        .select('ss.*', 'tech.name as technician_name')
        .where('ss.customer_id', c.id)
        .modify((q) => { if (req.techRole === 'technician' && req.technicianId) q.where('ss.technician_id', req.technicianId); })
        .where('ss.scheduled_date', '>=', etDateString())
        .whereNotIn('ss.status', ['cancelled', 'canceled', 'completed', 'rescheduled', 'skipped', 'no_show'])
        .orderBy('ss.scheduled_date')
        .orderBy('ss.window_start')
        .limit(20),
      // Unresolved review-ask reservations excluded BEFORE the limit (Codex
      // #4331 P2): the in-flight placeholder must not displace a real
      // message out of this bounded history — a resolved row still shows.
      excludeUnresolvedSendReservations(db('sms_log').where({ customer_id: c.id }))
        .orderBy('created_at', 'desc').limit(20),
      latestHealthScoreForCustomer(c.id),
      db('invoices').where({ customer_id: c.id }).orderBy('created_at', 'desc').limit(10).catch(e => { logger.warn(`[customers:${c.id}] invoices: ${e.message}`); return []; }),
      db('payment_methods').where({ customer_id: c.id }).catch(e => { logger.warn(`[customers:${c.id}] payment_methods: ${e.message}`); return []; }),
      db('payment_method_consents as pmc')
        .leftJoin('payment_methods as pm', 'pmc.payment_method_id', 'pm.id')
        .where('pmc.customer_id', c.id)
        .select(
          'pmc.id',
          'pmc.payment_method_id',
          'pmc.stripe_payment_method_id',
          'pmc.source',
          'pmc.consent_text_version',
          'pmc.consent_text_snapshot',
          'pmc.ip',
          'pmc.user_agent',
          'pmc.created_at',
          'pm.method_type',
          'pm.card_brand',
          'pm.last_four',
          'pm.exp_month',
          'pm.exp_year',
          'pm.bank_name',
          'pm.bank_last_four',
          'pm.is_default',
          'pm.autopay_enabled'
        )
        .orderBy('pmc.created_at', 'desc')
        .limit(20)
        .catch(e => { logger.warn(`[customers:${c.id}] payment_method_consents: ${e.message}`); return []; }),
      db('customer_contracts as cc')
        .leftJoin('payment_methods as pm', 'cc.payment_method_id', 'pm.id')
        .leftJoin('document_templates as dt', 'cc.document_template_id', 'dt.id')
        .where('cc.customer_id', c.id)
        .select(
          'cc.*',
          'pm.method_type',
          'pm.card_brand',
          'pm.last_four',
          'pm.bank_name',
          'pm.bank_last_four',
          'dt.requires_signature as document_template_requires_signature',
          'dt.category as document_template_category',
          'dt.document_type as document_template_document_type'
        )
        .orderBy('cc.created_at', 'desc')
        .limit(20)
        .catch(e => { logger.warn(`[customers:${c.id}] customer_contracts: ${e.message}`); return []; }),
      db('service_photos')
        .join('service_records', 'service_photos.service_record_id', 'service_records.id')
        .where('service_records.customer_id', c.id)
        .select(
          'service_photos.id',
          'service_photos.s3_key',
          'service_photos.s3_url',
          'service_photos.caption',
          'service_photos.service_record_id',
          'service_photos.created_at'
        )
        .orderBy('service_photos.created_at', 'desc')
        .limit(12)
        .catch(e => { logger.warn(`[customers:${c.id}] service_photos: ${e.message}`); return []; }),
      db('notification_prefs').where({ customer_id: c.id }).first().catch(e => { logger.warn(`[customers:${c.id}] notification_prefs: ${e.message}`); return null; }),
      db('referral_promoters').where({ customer_id: c.id }).first().catch(e => { logger.warn(`[customers:${c.id}] referral_promoters: ${e.message}`); return null; }),
      db('property_application_history')
        .leftJoin('products_catalog', 'property_application_history.product_id', 'products_catalog.id')
        .leftJoin('technicians', 'property_application_history.technician_id', 'technicians.id')
        .where({ 'property_application_history.customer_id': c.id })
        .whereNull('property_application_history.retracted_at')
        .select(
          'property_application_history.*',
          'products_catalog.name as product_name',
          'technicians.name as technician_name',
        )
        .orderBy('property_application_history.application_date', 'desc')
        .limit(10)
        .catch(e => { logger.warn(`[customers:${c.id}] property_application_history: ${e.message}`); return []; }),
      db('customer_discounts').where({ 'customer_discounts.customer_id': c.id }).leftJoin('discounts', 'customer_discounts.discount_id', 'discounts.id').select('customer_discounts.*', 'discounts.name as discount_name', 'discounts.discount_type', 'discounts.amount as discount_value').catch(e => { logger.warn(`[customers:${c.id}] customer_discounts: ${e.message}`); return []; }),
      db('property_nutrient_ledger')
        .where({ customer_id: c.id, application_year: currentYear })
        .orderBy('application_date', 'desc')
        .orderBy('created_at', 'desc')
        .limit(25)
        .catch(e => { logger.warn(`[customers:${c.id}] property_nutrient_ledger: ${e.message}`); return []; }),
      // Summed through the shared ledger summary (nutrient-ledger.js), which
      // weights a partial-area row by its coverage of the saved lawn — the
      // same figure the planner's annual budget and closeout advisory use.
      Promise.all([
        db('property_nutrient_ledger')
          .where({ customer_id: c.id, application_year: currentYear })
          .select('n_applied_per_1000', 'p_applied_per_1000', 'k_applied_per_1000', 'lawn_sqft'),
        db('customer_turf_profiles').where({ customer_id: c.id, active: true }).first('lawn_sqft'),
      ]).then(([rows, turf]) => summarizeLedgerRows(rows, currentYear, { lawnSqft: turf?.lawn_sqft }))
        .catch(e => { logger.warn(`[customers:${c.id}] property_nutrient_ledger_summary: ${e.message}`); return null; }),
      accountPropertySummary(c.account_id, c.id).catch(e => { logger.warn(`[customers:${c.id}] account_properties: ${e.message}`); return []; }),
      annualPrepayTermsPromise,
      listCustomerPrepaidPlans(db, c.id).catch(e => { logger.warn(`[customers:${c.id}] prepaid_plans: ${e.message}`); return []; }),
      // Other customers at this street address (spouses quoting separately,
      // other units). Same-account rows are the customer's own other
      // profiles and already render under accountProperties.
      findCustomersAtAddress(db, [c.address_line1, c.address_line2, c.city, c.zip].filter(Boolean).join(', '), { excludeCustomerId: c.id })
        .then(rows => rows.filter(r => !(c.account_id && r.account_id === c.account_id)))
        .catch(e => { logger.warn(`[customers:${c.id}] address_neighbors: ${e.message}`); return []; }),
      req.techRole === 'technician' ? null : openBalanceSummary(c.id, { displayLimit: 0 })
        .catch(e => { logger.warn(`[customers:${c.id}] balance_summary: ${e.message}`); return null; }),
      // Visit stats count trips to the property, not service_records rows:
      // one stop can carry several appointments (pest + lawn) and one
      // appointment can carry sibling records from different completion
      // rails, and scheduled / in_progress / incomplete / cancelled rows are
      // not visits. A completed record per ET service day is one visit, over
      // the whole history (the `services` list above is capped at 20).
      db('service_records')
        .where({ customer_id: c.id })
        .whereRaw("COALESCE(service_records.status, 'completed') = 'completed'") // NULL = legacy completed
        .whereNotNull('service_date')
        .first(
          db.raw('COUNT(DISTINCT service_date)::int AS count'),
          db.raw('MIN(service_date) AS first_date'),
          db.raw('MAX(service_date) AS last_date'),
        )
        .catch(e => { logger.warn(`[customers:${c.id}] visit_stats: ${e.message}`); return null; }),
    ]);

    // The newest person touch (servedLastContactDate).
    const lastContactDate = await servedLastContactDate(c);

    // The invoices table stores the billed amount as `total`; the frontend reads
    // `amount_due`/`amount_paid`. Only collectible statuses contribute to
    // amount_due — draft/void must not inflate Balance Owed (frontend filters
    // by `status !== 'paid'`).
    const COLLECTIBLE_STATUSES = new Set(['sent', 'viewed', 'overdue', 'paid']);
    const mappedInvoices = (invoices || []).map(inv => {
      // Amount DUE / cash PAID both net out applied account credit (cents-safe
      // via invoiceAmountDue) — a partial credit reduces what's owed and the
      // cash collected, so the gross `total` would overstate both. A paid
      // invoice's cash includes any part payment (amount_paid), so it is priced
      // with amount_paid 0; an open one reports the part payment it holds.
      const amountDue = invoiceAmountDue(inv);
      const isPaid = inv.status === 'paid' || inv.status === 'prepaid';
      const isCollectible = COLLECTIBLE_STATUSES.has(inv.status);
      return {
        ...inv,
        amount_due: isCollectible ? amountDue : 0,
        amount_paid: isPaid ? invoiceAmountDue({ ...inv, amount_paid: 0 }) : Number(inv.amount_paid) || 0,
      };
    });
    // Lifetime revenue is the net of all paid payments (Stripe + Zelle/manual),
    // minus refunds, plus estimate deposits (customer-lifetime-revenue.js).
    // customers.lifetime_revenue isn't kept in sync, and summing
    // paid-invoice totals from the limit(10) query above would underreport for
    // long-tenured customers and miss off-gateway payments without invoices.
    const lifetimeRevenue = parseFloat(paymentsTotal?.net || 0);

    const signedPhotos = await Promise.all((photos || []).map(async (p) => {
      if (!p.s3_key) return { ...p, url: null, s3_url: null };
      try {
        return { ...p, url: await PhotoService.getViewUrl(p.s3_key, 300), s3_url: null };
      } catch (err) {
        logger.warn(`[customers:${c.id}] service photo presign failed: ${err.message}`);
        return { ...p, url: null, s3_url: null };
      }
    }));

    const payload = {
      billingSummary: balanceSummary ? {
        openBalance: balanceSummary.complete ? balanceSummary.total : null,
        overdueBalance: balanceSummary.complete ? balanceSummary.overdueTotal : null,
        overdueCount: balanceSummary.complete ? balanceSummary.overdueCount : null,
        complete: balanceSummary.complete,
        asOf: balanceSummary.asOf,
      } : null,
      customer: {
        id: c.id, firstName: c.first_name, lastName: c.last_name,
        accountId: c.account_id,
        payerId: c.payer_id || null,
        profileLabel: c.profile_label,
        isPrimaryProfile: !!c.is_primary_profile,
        email: c.email, phone: c.phone, secondaryPhone: c.secondary_phone,
        secondaryContact: c.secondary_contact_name, companyName: c.company_name,
        contactRole: c.contact_role || null,
        serviceContactName: c.service_contact_name, serviceContactRole: c.service_contact_role,
        serviceContactPhone: c.service_contact_phone,
        serviceContactEmail: c.service_contact_email,
        serviceContact2Name: c.service_contact2_name, serviceContact2Role: c.service_contact2_role,
        serviceContact2Phone: c.service_contact2_phone,
        serviceContact2Email: c.service_contact2_email,
        serviceContact3Name: c.service_contact3_name, serviceContact3Role: c.service_contact3_role,
        serviceContact3Phone: c.service_contact3_phone,
        serviceContact3Email: c.service_contact3_email,
        address: { line1: c.address_line1, line2: c.address_line2, city: c.city, state: c.state, zip: c.zip },
        property: { type: c.property_type, lawnType: c.lawn_type, sqft: c.property_sqft, lotSqft: c.lot_sqft, palmCount: c.palm_count },
        tier: c.waveguard_tier, monthlyRate: parseFloat(c.monthly_rate || 0),
        billingMode: c.billing_mode || null,
        // Billing pause. Set when autopay's 3-retry ladder exhausts
        // (billing-cron); until now nothing in the product ever showed it on
        // the customer record or cleared it, so a paused customer's dues
        // stopped permanently and the only fix was editing the row by hand.
        servicePausedAt: c.service_paused_at || null,
        // The ET calendar date the pause landed on. The raw timestamp above
        // renders in the BROWSER's timezone, which puts an evening pause on
        // the wrong day for anyone west of ET; this is the one the UI shows.
        servicePausedOn: c.service_paused_at ? etDateString(new Date(c.service_paused_at)) : null,
        servicePauseReason: c.service_pause_reason || null,
        memberSince: c.member_since, active: c.active,
        pipelineStage: c.pipeline_stage, leadScore: c.lead_score,
        churnReasonCode: c.churn_reason_code,
        leadSource: c.lead_source, leadSourceDetail: c.lead_source_detail,
        landingPageUrl: c.landing_page_url,
        assignedTo: c.assigned_to, lastContactDate,
        nextFollowUp: c.next_follow_up_date, followUpNotes: c.follow_up_notes,
        lifetimeRevenue,
        annualValue: parseFloat(c.monthly_rate || 0) * 12,
        totalServices: c.total_services,
        referralCode: c.referral_code, crmNotes: c.crm_notes,
        satelliteUrl: c.satellite_url,
        hasLeftGoogleReview: !!c.has_left_google_review,
        reviewMarkedAt: c.review_marked_at,
        smsPrimaryForSharedPhone: !!c.sms_primary_for_shared_phone,
      },
      accountProperties: accountProperties.map(p => ({
        id: p.id,
        profileLabel: p.profile_label,
        address: { line1: p.address_line1, line2: p.address_line2, city: p.city, state: p.state, zip: p.zip },
        pipelineStage: p.pipeline_stage,
        monthlyRate: parseFloat(p.monthly_rate || 0),
        isPrimaryProfile: !!p.is_primary_profile,
      })),
      addressNeighbors: addressNeighborRows.map(n => ({
        id: n.id,
        firstName: n.first_name,
        lastName: n.last_name,
        phone: n.phone,
        pipelineStage: n.pipeline_stage,
        matchedVia: n.matchedVia,
        address: { line1: n.address_line1, line2: n.address_line2, city: n.city, state: n.state, zip: n.zip },
      })),
      tags: tags.map(t => t.tag),
      // GATE_AWAY_WATCH: Customer 360 shows the Away Watch dates only for a WaveGuard member while the gate is live.
      ...(AwayWatch.awayWatchOpenFor(c) ? { awayWatchEnabled: true } : {}),
      interactions, preferences: AwayWatch.awayWatchFieldsFor(c, prefs), services, payments, scheduled, upcomingScheduled, smsLog,
      visitStats: visitStatsRow ? {
        count: Number(visitStatsRow.count || 0),
        firstDate: dateOnlyForApi(visitStatsRow.first_date),
        lastDate: dateOnlyForApi(visitStatsRow.last_date),
      } : null,
      // Reference the stored quote through the existing net-price mapper.
      // No live catalog or current plan repricing belongs in historical quotes.
      estimates: estimates.map((estimate) => ({
        ...estimate,
        priceReferences: scheduleLinesFromEstimate(estimate, indexServicesForSchedule([]), { includeSourceLines: true })
          .filter((line) => line.source === 'recurring')
          .map(({ estimateLabel, perApplicationPrice, monthlyPrice }) => ({
            name: estimateLabel, perApplicationPrice: perApplicationPrice ?? null, monthlyPrice: monthlyPrice ?? null,
          })),
      })),
      healthScore: healthScore || null,
      invoices: mappedInvoices,
      cards: cards || [],
      paymentMethodConsents: (paymentMethodConsents || []).map((consent) => ({
        id: consent.id,
        paymentMethodId: consent.payment_method_id,
        stripePaymentMethodId: consent.stripe_payment_method_id,
        source: consent.source,
        consentTextVersion: consent.consent_text_version,
        consentTextSnapshot: consent.consent_text_snapshot,
        ip: consent.ip,
        userAgent: consent.user_agent,
        createdAt: consent.created_at,
        methodType: consent.method_type,
        cardBrand: consent.card_brand,
        lastFour: consent.last_four || consent.bank_last_four,
        expMonth: consent.exp_month,
        expYear: consent.exp_year,
        bankName: consent.bank_name,
        isDefault: !!consent.is_default,
        autopayEnabled: !!consent.autopay_enabled,
      })),
      contracts: (contracts || []).map((contract) => ({
        id: contract.id,
        customerId: contract.customer_id,
        paymentMethodId: contract.payment_method_id,
        createdBy: contract.created_by,
        contractType: contract.contract_type,
        title: contract.title,
        status: contract.status,
        recipientName: contract.recipient_name,
        recipientEmail: contract.recipient_email,
        recipientPhone: contract.recipient_phone,
        serviceName: contract.service_name,
        renewalDate: contract.renewal_date,
        cancellationDeadline: contract.cancellation_deadline,
        autoRenewalNoticeRequired: !!contract.auto_renewal_notice_required,
        autoRenewalNoticeSentAt: contract.auto_renewal_notice_sent_at,
        consentTextVersion: contract.consent_text_version,
        consentTextSnapshot: contract.consent_text_snapshot,
        contractTextSnapshot: contract.contract_text_snapshot,
        esignDisclosureSnapshot: contract.esign_disclosure_snapshot,
        documentTemplateId: contract.document_template_id,
        documentTemplateVersionId: contract.document_template_version_id,
        documentTemplateKey: contract.document_template_key,
        documentTemplateCategory: contract.document_template_category,
        documentTemplateDocumentType: contract.document_template_document_type,
        // Prefer the per-contract requires_signature_snapshot (frozen when the
        // document was sent) over the live template flag, matching
        // contracts.js serialization so historical contracts don't flip if the
        // template's signature requirement later changes.
        requiresSignature: contract.contract_type === 'document_template'
          ? documentRequiresSignature(contract)
          : true,
        documentVariablesSnapshot: contract.document_variables_snapshot || {},
        documentRenderSummary: contract.document_render_summary || {},
        shareTokenExpiresAt: contract.share_token_expires_at,
        sharedAt: contract.shared_at,
        viewedAt: contract.viewed_at,
        signedAt: contract.signed_at,
        signedName: contract.signed_name,
        recipientInitials: contract.recipient_initials,
        signerIp: contract.signer_ip,
        signerUserAgent: contract.signer_user_agent,
        cancelledAt: contract.cancelled_at,
        cancelledReason: contract.cancelled_reason,
        createdAt: contract.created_at,
        updatedAt: contract.updated_at,
        methodType: contract.method_type,
        cardBrand: contract.card_brand,
        lastFour: contract.last_four || contract.bank_last_four,
        bankName: contract.bank_name,
      })),
      annualPrepayTerms: (annualPrepayTerms || []).map(mapAnnualPrepayTerm),
      // Cancel-flow C3: the Customer 360 "Cancel plan…" control renders only
      // while GATE_CANCEL_FLOW_V2 is on (its endpoints 404 otherwise).
      cancelPlanEnabled: require('../services/cancellation-resolution').cancelFlowV2Enabled(),
      // Prefill hint for the "Record collected annual prepay" modal — which
      // estimate this prepay most credibly comes from and the amount its own
      // accept-as-prepay lane would invoice. Suggestion-only; never blocks
      // the 360 payload.
      annualPrepayEstimateSuggestion: await (async () => {
        try {
          // A null consumed set means the exclusion read failed — skip the
          // suggestion rather than build it from an incomplete list.
          const consumedEstimateIds = await consumedEstimateIdsPromise;
          if (consumedEstimateIds === null) return null;
          return await require('../services/annual-prepay-estimate-suggestion')
            .buildAnnualPrepayEstimateSuggestion(estimates, {
              // Estimates already consumed by ANY term priced a PRIOR year.
              excludeEstimateIds: consumedEstimateIds,
              resolveLineCadence: cadenceFromEstimateLine,
              db,
            });
        } catch (e) {
          logger.warn(`[customers:${c.id}] annual_prepay_estimate_suggestion: ${e.message}`);
          return null;
        }
      })(),
      prepaidPlans: (prepaidPlans || []).map((plan) => ({
        ...plan,
        paidAt: plan.paidAt instanceof Date ? plan.paidAt.toISOString() : plan.paidAt,
        nextVisitDate: dateOnlyForApi(plan.nextVisitDate),
      })),
      photos: signedPhotos,
      notificationPrefs: notificationPrefs || null,
      referralInfo: referralInfo || null,
      complianceRecords: complianceRecords || [],
      nutrientLedger: {
        year: currentYear,
        summary: {
          year: currentYear,
          nApplied: Number(Number(nutrientLedgerSummary?.nApplied || 0).toFixed(3)),
          pApplied: Number(Number(nutrientLedgerSummary?.pApplied || 0).toFixed(3)),
          kApplied: Number(Number(nutrientLedgerSummary?.kApplied || 0).toFixed(3)),
          totalN: Number(Number(nutrientLedgerSummary?.nApplied || 0).toFixed(3)),
          totalP: Number(Number(nutrientLedgerSummary?.pApplied || 0).toFixed(3)),
          totalK: Number(Number(nutrientLedgerSummary?.kApplied || 0).toFixed(3)),
          entries: Number(nutrientLedgerSummary?.entries || 0),
          source: 'property_nutrient_ledger',
        },
        rows: nutrientLedgerRows || [],
      },
      customerDiscounts: customerDiscounts || [],
    };
    res.json(req.techRole === 'technician' ? techSafe360Payload(payload, { technicianId: req.technicianId }) : payload);
  } catch (err) { next(err); }
});

// POST /api/admin/customers — create
router.post('/', requireAdmin, async (req, res, next) => {
  try {
    const { firstName, lastName, phone, email, address, addressLine1, addressLine2, city, state, zip, tier, monthlyRate, billingMode, leadSource, pipelineStage, tags, notes, companyName, propertyType, profileLabel, contactRole } = req.body;
    if (!firstName || !phone) return res.status(400).json({ error: 'First name and phone required' });
    const createPhoneProblem = contactPhoneProblem(phone);
    if (createPhoneProblem) return res.status(400).json({ error: createPhoneProblem, code: 'INVALID_PHONE' });
    const normalizedAddress = normalizeAdminAddressInput({ address, addressLine1, addressLine2, city, state, zip });
    if (normalizedAddress.unitConflict) {
      return res.status(400).json({ error: 'Address unit conflicts with the unit included in Address Line 1' });
    }
    const normalized = {
      firstName: normalizeContactName(cleanText(firstName)),
      lastName: normalizeContactName(cleanText(lastName)),
      phone: normalizeContactPhone(cleanText(phone)),
      email: cleanEmail(email),
      addressLine1: normalizedAddress.addressLine1,
      addressLine2: normalizedAddress.addressLine2,
      city: normalizedAddress.city,
      state: normalizedAddress.state,
      zip: normalizedAddress.zip,
      tier: cleanOptionalText(tier),
      monthlyRate: monthlyRate === '' || monthlyRate === undefined || monthlyRate === null ? 0 : parseFloat(monthlyRate) || 0,
      leadSource: cleanOptionalText(leadSource),
      pipelineStage: cleanText(pipelineStage) || 'new_lead',
      notes: cleanOptionalText(notes),
      companyName: cleanOptionalText(companyName),
      propertyType: canonicalStoredPropertyType(cleanOptionalText(propertyType)),
      profileLabel: cleanOptionalText(profileLabel),
      contactRole: normalizeContactRole(contactRole),
    };
    if (!normalized.contactRole.ok) return res.status(400).json({ error: 'Invalid contact role' });
    if (!normalized.firstName || !normalized.phone) {
      return res.status(400).json({ error: 'First name and phone required' });
    }
    if (!isValidStage(normalized.pipelineStage)) return res.status(400).json({ error: 'Invalid pipeline stage' });

    // Phone-match confirm flags — parsed exactly like the lead-convert flags
    // in admin-leads.js (#3453): strict `=== true`, admin-only. requireAdmin
    // already guards this route; the predicate keeps the parse shape
    // identical to the tech-collapse pattern there.
    const isAdmin = req.techRole === 'admin';
    const confirmDuplicate = isAdmin && req.body.confirmDuplicate === true;
    const confirmAttach = isAdmin && req.body.confirmAttach === true;
    // "Create a separate account anyway" — reuses findAccountByContact's
    // existing forceNewAccount/ignorePhoneMatch lane (built for lead-convert).
    const forceNewAccount = isAdmin && req.body.forceNewAccount === true;
    const ignorePhoneMatch = isAdmin && req.body.ignorePhoneMatch === true;
    // Binds a confirm flag to the account the 409 displayed (parsed like
    // admin-leads.js's attachToAccountId).
    const confirmMatchedAccountId = isAdmin && typeof req.body.confirmMatchedAccountId === 'string' && req.body.confirmMatchedAccountId.trim()
      ? req.body.confirmMatchedAccountId.trim() : null;
    // Add-Property origin: which profile the admin pressed "Add Property"
    // on — see resolveExplicitAttachTarget.
    const attachToCustomerId = isAdmin && typeof req.body.attachToCustomerId === 'string' && req.body.attachToCustomerId.trim()
      ? req.body.attachToCustomerId.trim() : null;

    // Billing lane at create (#3140 resolution — the inferred-monthly
    // vector): a create with a real membership tier + a positive rate and
    // NO lane used to mint a NULL-mode row the lane resolver infers into
    // monthly_membership — invisible to lane audits and, for a
    // mis-created row, wrongfully dues-charged on the 1st. Callers may now
    // pass an explicit billingMode; absent one, the inference is stamped
    // explicitly (identical billing behavior, but visible and frozen) and
    // a review notification surfaces it for the owner.
    const { BILLING_MODES, impliedMonthlyStampForWrite } = require('../services/billing-lane');
    const explicitBillingMode = (billingMode === undefined || billingMode === null || billingMode === '') ? null : billingMode;
    if (explicitBillingMode) {
      if (!BILLING_MODES.includes(explicitBillingMode)) {
        return res.status(400).json({ error: 'Invalid billing mode' });
      }
      // Same lane prerequisites as the profile editor (PUT /:id): never
      // create a customer in a lane whose visits then complete unbilled.
      if (explicitBillingMode === 'monthly_membership' && !(normalized.monthlyRate > 0)) {
        return res.status(400).json({ error: 'Set a monthly rate before selecting Monthly membership — dues cannot collect at $0' });
      }
      if (explicitBillingMode === 'per_application') {
        return res.status(400).json({ error: 'Per application requires the acceptance-stamped fee — create the customer, then set the fee and lane in the profile editor (or let an estimate acceptance stamp both)' });
      }
      if (explicitBillingMode === 'annual_prepay') {
        return res.status(400).json({ error: 'Annual prepay requires a PAID term covering today — the lane stamps automatically when the annual invoice is paid' });
      }
    }
    const impliedLaneStamp = explicitBillingMode
      ? null
      : impliedMonthlyStampForWrite({}, {
          billing_mode: null,
          waveguard_tier: normalized.tier,
          monthly_rate: normalized.monthlyRate,
        });
    const billingModeForCreate = explicitBillingMode || impliedLaneStamp;

    const code = 'WAVES-' + Array.from({ length: 4 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[Math.floor(Math.random() * 32)]).join('');

    const customer = await db.transaction(async (trx) => {
      // fenceAttach (comms-lock try-lock + re-resolve, #3453's lane): a
      // concurrent phone/account edit between lookup and insert fails closed
      // with CUSTOMER_BUSY instead of attaching on stale match data. Safe
      // here because this caller always runs inside db.transaction.
      // codex #5196 P1-A: lockPhone: true — same contract as quick-add above.
      let account = await ensureCustomerAccount(trx, { ...normalized, forceNewAccount, ignorePhoneMatch, fenceAttach: true, lockPhone: true });
      account = await resolveExplicitAttachTarget(trx, account, attachToCustomerId, normalized.phone, forceNewAccount);
      await assertPhoneAttachConfirmed(trx, account, { streetLine1: normalized.addressLine1, confirmDuplicate, confirmAttach, confirmMatchedAccountId });
      const siblingCount = await trx('customers').where({ account_id: account.accountId }).whereNull('deleted_at').count('* as count').first();
      const [created] = await trx('customers').insert({
        account_id: account.accountId,
        is_primary_profile: !account.existingCustomer,
        profile_label: normalized.profileLabel || (account.existingCustomer ? 'Rental property' : 'Primary'),
        first_name: normalized.firstName, last_name: normalized.lastName || null, phone: normalized.phone, email: normalized.email,
        address_line1: normalized.addressLine1 || null, address_line2: normalized.addressLine2 || null, city: normalized.city || null, state: normalized.state, zip: normalized.zip || null,
        waveguard_tier: normalized.tier, monthly_rate: normalized.monthlyRate,
        // Explicit lane, or the stamped inference — see the billing-lane
        // block above. NULL only when the row isn't rate-bearing-membered.
        billing_mode: billingModeForCreate,
        // Human-chosen tier at create: 'manual' provenance keeps the
        // auto-tier machinery off it (migration 20260728000001).
        waveguard_tier_source: normalized.tier ? 'manual' : null,
        member_since: etDateString(),
        referral_code: code, lead_source: normalized.leadSource,
        pipeline_stage: normalized.pipelineStage,
        ...stageLifecycleStamps(null, normalized.pipelineStage, {}, { today: etDateString() }),
        assigned_to: req.technicianId,
        company_name: normalized.companyName, property_type: normalized.propertyType, contact_role: normalized.contactRole.value, crm_notes: normalized.notes,
      }).returning('*');

      if (Number(normalized.monthlyRate) > 0) {
        // A rate-bearing customer minted AFTER the one-time ledger backfill
        // must carry attribution from birth (codex #3245 r12) — an
        // unattributed component equal to the rate, so their first gate-on
        // same-family re-quote never reaches the empty-ledger whole-scalar
        // replace. Gate-aware error policy lives in the helper.
        await require('../services/plan-rate-ledger')
          .syncScalarWriteToLedger(trx, created.id, normalized.monthlyRate, { source: 'admin_create' });
      }

      await createDefaultCustomerRows(trx, created.id);

      if (tags?.length) {
        for (const tag of tags) {
          const cleanTag = cleanText(tag);
          if (cleanTag) {
            await trx('customer_tags').insert({ customer_id: created.id, tag: cleanTag }).onConflict(['customer_id', 'tag']).ignore();
          }
        }
      }
      return { ...created, _attachedToExistingAccount: !!account.existingCustomer, _existingCustomer: account.existingCustomer, _propertyCount: Number(siblingCount?.count || 0) + 1 };
    });

    // The transaction already saved the chosen stage (default: new_lead).
    // Replaying lead_created here would overwrite an explicit stage choice.
    // Derived scoring can lag the response and must not roll back creation.
    void LeadScorer.calculateScore(customer.id)
      .catch(err => logger.warn(`[customers:${customer.id}] lead score failed: ${err.message}`));
    await auditCustomerMutation(req, 'customer.create', customer.id, {
      fields: ['first_name', 'last_name', 'phone', 'email', 'address', 'tier', 'monthly_rate', 'lead_source', 'pipeline_stage', 'tags', 'billing_mode', 'contact_role'],
      // The role the profile was BORN with — a sensitive audited field on
      // updates, so the create event records it too (same reasoning as
      // billing_mode below).
      contactRole: normalized.contactRole.value,
      // Initial billing lane + provenance (codex #3271 r2): billing_mode is
      // a sensitive audited field on updates, but the create audit omitted
      // it — once the lane later changed, the lane the customer was BORN in
      // (and whether the caller chose it or the stamp inferred it) could not
      // be reconstructed from the audit trail.
      billingMode: billingModeForCreate || null,
      billingModeSource: explicitBillingMode ? 'explicit' : (impliedLaneStamp ? 'inferred' : null),
    });

    // Fire-and-forget geocoding (don't block the create response)
    if (normalized.addressLine1) {
      require('../services/geocoder').ensureCustomerGeocoded(customer.id).catch(() => {});
    }

    if (impliedLaneStamp) {
      try {
        const { raiseAdminAlert } = require('../services/admin-alert-compose');
        const name = [customer.first_name, customer.last_name].filter(Boolean).join(' ').trim().slice(0, 28) || 'New customer';
        void raiseAdminAlert('billing', {
          area: 'Billing',
          severity: 'needs-you',
          who: 'person',
          subject: { type: 'customer', id: String(customer.id) },
          doneWhen: 'billing_lane_reviewed',
          action: 'Review billing lane on new customer',
          why: `${name} was stamped monthly without an explicit lane.`,
          link: `/admin/customers?customerId=${customer.id}`,
        }, {
          bell: true,
          dedupeKey: `billing-lane-review:create:${customer.id}`,
          dedupeOpenOnly: true,
          detail: `Tier: ${normalized.tier || 'none'}, Monthly rate: $${Number(normalized.monthlyRate).toFixed(2)}. Verify before the next dues run whether this customer bills monthly or per visit.`,
          metadata: { customerId: customer.id, stamped: impliedLaneStamp, source: 'admin_customer_create' },
        }).catch((err) => logger.warn(`[customers] billing-lane review alert failed for ${customer.id}: ${err.message}`));
      } catch (err) {
        logger.warn(`[customers] billing-lane review alert setup failed for ${customer.id}: ${err.message}`);
      }
    }

    // hasMembership is tier-only, so a one_time create with a real tier
    // passes it — sendMembershipStarted's lane gate suppresses the welcome
    // for the one_time lane (codex #3271 r2: no recurring billing
    // relationship means no "membership is active" email), and the explicit
    // billingLane below is what that gate reads.
    if (hasMembership(normalized)) {
      void AccountMembershipEmail.sendMembershipStarted({
        customerId: customer.id,
        effectiveDate: customer.member_since || new Date(),
        membershipTier: normalized.tier,
        monthlyRate: normalized.monthlyRate,
        billingLane: billingModeForCreate || null,
        sourceId: `admin_customer_create:${customer.id}`,
      }).catch(err => logger.warn(`[customers] membership.started email failed for ${customer.id}: ${err.message}`));
    }

    res.status(201).json({
      id: customer.id,
      referralCode: code,
      accountId: customer.account_id,
      profileLabel: customer.profile_label,
      attachedToExistingAccount: customer._attachedToExistingAccount,
      propertyCount: customer._propertyCount,
      existingCustomerId: customer._existingCustomer?.id || null,
      existingCustomerName: customer._existingCustomer ? `${customer._existingCustomer.first_name} ${customer._existingCustomer.last_name}` : null,
    });
  } catch (err) {
    if (err && (err.code === 'DUPLICATE_PROFILE' || err.code === 'PHONE_MATCH_CONFIRM')) {
      // Same 409 shape as admin-leads.js's convert confirms: the client
      // resubmits with the confirm flag after the admin's explicit choice.
      return res.status(409).json({ error: err.message, code: err.code, match: err.match || null });
    }
    next(err);
  }
});

function parseChurnReasonCodeInput(raw) {
  if (raw === undefined || raw === null || raw === '') return { ok: true, code: undefined };
  const code = normalizeChurnReasonCode(raw, { allowUnclassified: false });
  return code ? { ok: true, code } : { ok: false, error: 'Invalid churnReasonCode' };
}

function assertFreshChurnTransitionReason(lockedStage, nextStage, churnReasonCode) {
  if (nextStage === 'churned' && lockedStage !== 'churned' && !churnReasonCode) {
    throw Object.assign(
      new Error('A cancellation reason is required when marking a customer Churned.'),
      { churnReasonRequired: true },
    );
  }
}

function sendChurnTxError(e, res) {
  if (e && e.churnBlocked) { res.status(409).json(e.payload); return true; }
  if (e && e.churnReasonRequired) { res.status(400).json({ error: e.message, code: 'churn_reason_required' }); return true; }
  return false;
}

function applyStageChurnStamps(updates, before, body, churnReasonCode) {
  const nextStage = updates.pipeline_stage !== undefined ? updates.pipeline_stage : before.pipeline_stage;
  if (updates.pipeline_stage !== undefined && updates.pipeline_stage !== before.pipeline_stage) {
    Object.assign(updates, stageLifecycleStamps(before.pipeline_stage, updates.pipeline_stage, before, {
      today: etDateString(), churnReason: body.churnReason, churnReasonCode,
    }));
  } else if (nextStage === 'churned' && (body.churnReason || churnReasonCode)) {
    Object.assign(updates, stageLifecycleStamps('churned', 'churned', before, {
      today: etDateString(), churnReason: body.churnReason, churnReasonCode,
    }));
  }
}

function reconcileLockedStageChurnStamps(updates, before, lockedBefore, body, churnReasonCode) {
  assertFreshChurnTransitionReason(lockedBefore.pipeline_stage, updates.pipeline_stage, churnReasonCode);
  if (lockedBefore.pipeline_stage === before.pipeline_stage) return;
  for (const k of ['pipeline_stage_changed_at', 'churned_at', 'churn_reason', 'churn_reason_code', 'churn_episode_id', 'member_since']) {
    delete updates[k];
  }
  applyStageChurnStamps(updates, lockedBefore, body, churnReasonCode);
  if (updates.pipeline_stage === 'churned') delete updates.active;
}

// GET /api/admin/customers/:id/irrigation-email-contacts
router.get('/:id/irrigation-email-contacts', requireAdmin, async (req, res, next) => {
  try {
    const customer = await db('customers').where({ id: req.params.id }).whereNull('deleted_at').first();
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    res.json({ irrigationEmailContacts: optedInIrrigationContactRecipients(customer).map((r) => r.email) });
  } catch (err) { next(err); }
});

// PUT /api/admin/customers/:id/irrigation-email-contacts
router.put('/:id/irrigation-email-contacts', requireAdmin, async (req, res, next) => {
  try {
    const result = await db.transaction(async (trx) => {
      await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['property-preferences', String(req.params.id)]);
      const customer = await trx('customers').where({ id: req.params.id }).whereNull('deleted_at').forUpdate().first();
      if (!customer) return { status: 404, body: { error: 'Customer not found' } };
      const checked = await validateOptedInContactsForSave(trx, customer, req.body?.irrigationEmailContacts);
      if (!checked.ok) return { status: 400, body: { error: checked.error } };
      const beforeEmails = normalizeIrrigationEmailContacts(customer.irrigation_email_contacts);
      if (JSON.stringify(beforeEmails) !== JSON.stringify(checked.emails)) {
        await trx('customers').where({ id: customer.id }).update({ irrigation_email_contacts: JSON.stringify(checked.emails), updated_at: trx.fn.now() });
        await auditCustomerMutation(req, 'customer.update_sensitive', customer.id, { fields: ['irrigation_email_contacts'], sensitiveFieldsChanged: ['irrigation_email_contacts'] }, true, trx);
      }
      return { status: 200, body: { irrigationEmailContacts: checked.emails } };
    });
    res.status(result.status).json(result.body);
  } catch (err) { next(err); }
});

// PUT /api/admin/customers/:id
// Named so the Intelligence Bar's set_customer_bill_to card (setCustomerBillToFromBar, below) runs this very handler.
const customerUpdateHandler = async (req, res, next) => {
  try {
    const fields = { firstName: 'first_name', lastName: 'last_name', email: 'email', phone: 'phone', profileLabel: 'profile_label', addressLine1: 'address_line1', addressLine2: 'address_line2', city: 'city', state: 'state', zip: 'zip', tier: 'waveguard_tier', monthlyRate: 'monthly_rate', active: 'active', leadSource: 'lead_source', companyName: 'company_name', propertyType: 'property_type', crmNotes: 'crm_notes', nextFollowUpDate: 'next_follow_up_date', followUpNotes: 'follow_up_notes', secondaryPhone: 'secondary_phone', secondaryContactName: 'secondary_contact_name', pipelineStage: 'pipeline_stage', serviceContactName: 'service_contact_name', serviceContactPhone: 'service_contact_phone', serviceContactEmail: 'service_contact_email', serviceContact2Name: 'service_contact2_name', serviceContact2Phone: 'service_contact2_phone', serviceContact2Email: 'service_contact2_email', serviceContact3Name: 'service_contact3_name', serviceContact3Phone: 'service_contact3_phone', serviceContact3Email: 'service_contact3_email', hasLeftGoogleReview: 'has_left_google_review', payerId: 'payer_id', billingMode: 'billing_mode', contactRole: 'contact_role', smsPrimaryForSharedPhone: 'sms_primary_for_shared_phone' };
    const before = await db('customers').where({ id: req.params.id }).whereNull('deleted_at').first();
    if (!before) return res.status(404).json({ error: 'Customer not found' });
    if (req.body.pipelineStage !== undefined && !isValidStage(req.body.pipelineStage)) {
      return res.status(400).json({ error: 'Invalid pipeline stage' });
    }
    const parsedChurnCode = parseChurnReasonCodeInput(req.body.churnReasonCode);
    if (!parsedChurnCode.ok) return res.status(400).json({ error: parsedChurnCode.error });
    // contact_role: '' / null clears; anything else must be a known role.
    const contactRole = req.body.contactRole !== undefined ? normalizeContactRole(req.body.contactRole) : null;
    if (contactRole && !contactRole.ok) {
      return res.status(400).json({ error: 'Invalid contact role' });
    }
    // Shared by the explicit per-visit prerequisite AND the clear-to-NULL
    // path below: future pending/confirmed visits with no positive price,
    // which complete unbilled in a per-visit lane. The query, its exemptions
    // and its fail-open policy live in services/billing-mode-rules.js, shared
    // with the Intelligence Bar's update_customer.
    const BillingModeRules = require('../services/billing-mode-rules');
    // The billing-type refusal for this save, judged against `row` (the
    // customer's stored rates/tier) with reads on `conn`. It runs twice: here,
    // before any lock, and again inside the transaction below on the LOCKED
    // row, after the customer comms lock a Schedule booking holds while it
    // inserts visits — so a visit booked between this read and the write is
    // seen there and refuses the save (Customers audit C01).
    const billingModeChangeRefusal = async (conn, row) => {
      const unpricedFutureBillableVisits = (customerOverride) => BillingModeRules.unpricedFutureBillableVisits(conn, req.params.id, { customerOverride });
      if (req.body.billingMode !== undefined && req.body.billingMode !== null && req.body.billingMode !== '') {
        // Lane prerequisites (monthly rate, per-application fee, live annual
        // term, priced upcoming visits) — one copy, services/billing-mode-rules.js,
        // so the Intelligence Bar refuses exactly what this save refuses.
        return BillingModeRules.billingModeRefusal(req.body.billingMode, {
          requestedMonthlyRate: req.body.monthlyRate,
          loadRates: async () => row,
          loadLiveAnnualTerm: () => BillingModeRules.liveAnnualPrepayTerm(conn, req.params.id),
          loadUnpricedFutureVisits: unpricedFutureBillableVisits,
        });
      }
      if (req.body.billingMode === undefined) return null;
      // Clearing the selector to "Not set" re-enters legacy inference — a
      // tier-less or sentinel-tier customer with a lingering rate RESOLVES
      // per_visit, and completion refuses the monthly-rate fallback for
      // that lane, so the same unpriced-visit guard applies to the clear
      // (Codex r10). Resolve against the EFFECTIVE tier/rate this same
      // save produces (tier and monthlyRate may change in the same PUT).
      const { resolveBillingLane } = require('../services/billing-lane');
      const effectiveTier = req.body.tier !== undefined ? req.body.tier : row.waveguard_tier;
      const effectiveRateForClear = req.body.monthlyRate !== undefined
        ? (req.body.monthlyRate === '' ? 0 : parseFloat(req.body.monthlyRate) || 0)
        : (parseFloat(row.monthly_rate) || 0);
      const resolvedOnClear = resolveBillingLane({
        billing_mode: null, waveguard_tier: effectiveTier, monthly_rate: effectiveRateForClear,
      });
      if (resolvedOnClear.mode === 'monthly_membership') return null;
      const billable = await unpricedFutureBillableVisits({ billing_mode: null, waveguard_tier: effectiveTier, monthly_rate: effectiveRateForClear });
      if (billable.length === 0) return null;
      const plural = billable.length !== 1;
      return `Not set resolves this customer to per-visit billing — ${billable.length} upcoming visit${plural ? 's' : ''} (first ${billable[0].scheduled_date}) ${plural ? 'have' : 'has'} no price and would complete unbilled. Price or cancel ${plural ? 'them' : 'it'}, or pick an explicit lane.`;
    };
    const billingRefusal = await billingModeChangeRefusal(db, before);
    if (billingRefusal) return res.status(400).json({ error: billingRefusal });
    const updates = {};
    for (const [k, v] of Object.entries(fields)) {
      if (req.body[k] !== undefined) {
        // Handle empty strings for numeric/date fields
        if (v === 'waveguard_tier') {
          updates[v] = req.body[k];
          // A changed (or cleared) tier is a human decision: record 'manual'
          // provenance so the auto-tier machinery never moves it. The locked
          // row below distinguishes that from a full-form echo of an unchanged
          // auto-derived label, whose factual provenance must be preserved.
          updates.waveguard_tier_source = req.body[k] ? 'manual' : null;
        }
        else if (v === 'monthly_rate') { updates[v] = req.body[k] === '' ? 0 : parseFloat(req.body[k]) || 0; }
        else if (v === 'next_follow_up_date') { updates[v] = req.body[k] || null; }
        else if (v === 'has_left_google_review') { updates[v] = !!req.body[k]; }
        else if (v === 'sms_primary_for_shared_phone') { updates[v] = req.body[k] === true || req.body[k] === 'true' || req.body[k] === 1; }
        else if (v === 'payer_id') { updates[v] = (req.body[k] === '' || req.body[k] == null) ? null : (parseInt(req.body[k], 10) || null); }
        else if (v === 'billing_mode') { updates[v] = (req.body[k] === '' || req.body[k] == null) ? null : req.body[k]; }
        else if (v === 'contact_role') { updates[v] = contactRole.value; }
        else if (v === 'email') { updates[v] = cleanEmail(req.body[k]); }
        else if (v === 'phone') { updates[v] = cleanText(req.body[k]); }
        else if (v === 'last_name') { updates[v] = cleanOptionalText(req.body[k]); }
        else if (v === 'state') { updates[v] = cleanOptionalState(req.body[k]); }
        else if (v === 'address_line2') { updates[v] = normalizeUnitLine(cleanText(req.body[k])) || null; }
        else if (v === 'property_type') { updates[v] = canonicalStoredPropertyType(req.body[k]); }
        else { updates[v] = req.body[k]; }
      }
    }
    // Proper-case names, E.164 phone, abbreviated/clean street, title-case city,
    // 5-digit zip on edits too — same canonical formatting as customer creation,
    // and applied before the cross-account conflict check so dedup compares the
    // stored format.
    Object.assign(updates, normalizeContactRecord(updates));
    // An unchanged stored number echoed by a full-form save is not a new write;
    // only a number the operator is entering now is refused.
    if (updates.phone && updates.phone !== before.phone) {
      const phoneProblem = contactPhoneProblem(updates.phone);
      if (phoneProblem) return res.status(400).json({ error: phoneProblem, code: 'INVALID_PHONE' });
    }
    // The additional service contacts get the same treatment (Customers audit
    // C13): each value this save changes is normalized like the primary's and
    // refused as a field error when it is not text, not a phone number / email
    // address, or longer than its column.
    const serviceContactProblem = normalizeChangedServiceContacts(updates, before);
    if (serviceContactProblem) return res.status(400).json({ ...serviceContactProblem, code: 'INVALID_SERVICE_CONTACT' });
    // A changed number drops the shared-phone texting mark unless this save
    // sets it (intake-normalize.clearSharedPhoneMarkOnPhoneChange, codex #6268).
    require('../utils/intake-normalize').clearSharedPhoneMarkOnPhoneChange(updates, before);
    if (req.body.addressLine1 !== undefined || req.body.addressLine2 !== undefined) {
      const normalizedAddress = normalizeAdminAddressInput({
        addressLine1: req.body.addressLine1 !== undefined ? req.body.addressLine1 : before.address_line1,
        addressLine2: req.body.addressLine2 !== undefined ? req.body.addressLine2 : before.address_line2,
        city: req.body.city !== undefined ? req.body.city : before.city,
        state: req.body.state !== undefined ? req.body.state : before.state,
        zip: req.body.zip !== undefined ? req.body.zip : before.zip,
      });
      if (normalizedAddress.unitConflict) {
        return res.status(400).json({ error: 'Address unit conflicts with the unit included in Address Line 1' });
      }
      // Rewrite both street fields together so agreeing inline/dedicated units
      // collapse to one canonical representation and can never drift apart.
      updates.address_line1 = normalizedAddress.addressLine1 || null;
      updates.address_line2 = normalizedAddress.addressLine2;
    }
    // Stamp when the review flag flips so admins can see who/when later.
    if (updates.has_left_google_review !== undefined) {
      updates.review_marked_at = updates.has_left_google_review ? new Date() : null;
    }
    // ADMIN-BUG-R10: Customer 360's Stage=Churned save used to stamp only
    // churned_at — active/autopay/next_charge_date stayed live so the dues
    // cron kept charging and the tech kept getting dispatched. Set BEFORE
    // stageLifecycleStamps() so a refusal here never runs that (unrelated,
    // unchanged) helper's side effects, and so the churn wind-down suppresses
    // the automatic membership.canceled email below — this is a stage-flip,
    // not an operator-initiated cancellation, and no customer comm may fire
    // as a side effect of it (owner standing rule).
    // ADMIN-BUG-R10 (round 3): the guard/wind-down now runs on EVERY write
    // that sets pipeline_stage to 'churned' — including a re-save of Churned
    // on an already-churned row — not only an actual stage transition, so a
    // pre-fix residue row (still billing-live under a Churned label) self-
    // heals the next time anyone saves that stage, exactly like
    // cancellation-processor.js's own churn write self-heals admin
    // stage-flip residue on a repeat run.
    let suppressChurnMembershipEmail = false;
    if (updates.pipeline_stage === 'churned') {
      // The guard + wind-down themselves run INSIDE the transaction below,
      // after the row lock (pre-push audit P1 on 04edd43204): the guard's
      // disarm is a real write, and a combined churn+contact edit that a
      // later 409 refuses must roll that write back too, not report "save
      // failed" with billing already disabled. `active` is an editable
      // field on this route — never let a payload's active=true ride over
      // the disarm in the same UPDATE.
      delete updates.active;
      // autopay_enabled / next_charge_date are NOT in this route's field
      // allowlist (see `fields` above), so a form payload cannot carry
      // them — dropped anyway so the disarm can never be overridden by a
      // future allowlist change (pre-push audit P1 on edda4f74b1).
      delete updates.autopay_enabled;
      delete updates.next_charge_date;
      suppressChurnMembershipEmail = true;
    }
    // Same lifecycle stamps as PUT /:id/stage — Customers 360 saves stage
    // edits through this endpoint, so member_since/churned_at/churn_reason_code
    // stay consistent here too.
    applyStageChurnStamps(updates, before, req.body, parsedChurnCode.code);
    // Snapshot raw contact slot fields before pre-lock compaction so the
    // locked transaction below can re-compact deterministically against
    // lockedBefore instead of a stale pre-lock read (P1-E3).
    const contactPatch = snapshotServiceContactPatch(updates, req.ibServiceContactRoles);
    // req.ibServiceContactRoles is set only by setServiceContactsFromBar (never an HTTP field): the relationship the bar
    // card recorded, as role columns ({ service_contact2_role: 'tenant' }), applied before compaction so it travels with
    // its person, as the call pipeline's explicit role does.
    Object.assign(updates, req.ibServiceContactRoles);
    compactServiceContactSlots(updates, before);
    // If the primary phone is changing, drop the stale line_type cache so the
    // SMS landline guard re-evaluates the new number instead of acting on the
    // old number's marker.
    clearLineTypeOnPhoneChange(updates, before);
    // Close the inferred-monthly vector (#3140 resolution): a save that
    // TRANSITIONS the row into (NULL lane + real membership tier + positive
    // rate) mints an implicit monthly member the lane audits can't see —
    // the shape that wrongfully queued a mis-created duplicate for dues.
    // Stamp the inference explicitly in the SAME write (identical billing
    // behavior — the resolver already infers monthly_membership) and
    // surface a review notification after commit. A save carrying an
    // explicit billingMode (even a clear-to-NULL, which the guard above
    // already vetted) is the operator's own lane decision — never restamp.
    // The decision itself is made UNDER the row lock inside the
    // transaction below (pre-push codex P0): deciding from the
    // pre-transaction snapshot could overwrite an explicit lane a
    // concurrent save committed between our read and the lock.
    let impliedLaneStamp = null;
    // Locked pre-save snapshot, hoisted for the post-commit contact audit:
    // the timeline diff must describe the actual DB transition, and the
    // pre-lock `before` can be stale if a concurrent edit committed first.
    // (The audit only fires when slot fields are in `updates`, which
    // guarantees the locking transaction below ran and reassigned this.)
    let contactAuditBefore = before;
    let contactAuditAt = null;
    // Membership lifecycle and sensitive-audit decisions must describe the
    // transition that actually committed. The initial read is validation/UI
    // context only; an overlapping save can commit while this request waits
    // for the customer row lock.
    let committedBefore = before;
    let committedAfter = { ...before, ...updates };
    const laneStampEligible = req.body.billingMode === undefined && updates.billing_mode === undefined;
    if (Object.keys(updates).length) {
      const contactConflict = await findCrossAccountContactConflict(
        req.params.id,
        before.account_id || before.id,
        updates
      );
      if (contactConflict) {
        const c = contactConflict.customer;
        return res.status(409).json({
          error: 'contact_exists_on_another_account',
          field: contactConflict.field,
          message: `That ${contactConflict.field} is already used by ${c.first_name || ''} ${c.last_name || ''}`.trim(),
          existingCustomerId: c.id,
        });
      }

      const sensitiveFields = SENSITIVE_CUSTOMER_FIELDS;
      const changed = Object.keys(updates).filter(field => before && before[field] !== updates[field]);
      // PRESENCE-triggered, not diff-triggered — matching the IB update path
      // (and the geocode block below): resaving an unchanged address must
      // still self-heal a primary-property mirror or lead/estimate snapshot
      // left stale by a pre-fix edit; both sync helpers are idempotent.
      const addressChanged = ['address_line1', 'address_line2', 'city', 'state', 'zip']
        .some((f) => updates[f] !== undefined);
      // Phase 1 multi-property: an admin address edit must reach the primary
      // customer_properties row too — ATOMICALLY, so a unique address-index
      // collision rolls back the customer edit (and surfaces a 409) instead of
      // leaving customers.address_* and the property's dedup key desynced. NOT
      // gated on GATE_CUSTOMER_PROPERTIES: the table is migration-backfilled
      // regardless of the flag; syncPrimaryAddress is a no-op when no primary
      // row exists.
      let emailSync = null;
      let applySessionRelease = null;
      try {
        await db.transaction(async (trx) => {
          // Membership-affecting edits participate in the customer-comms
          // serialization (codex #3426 r4 P2): the previsit backstop sweep
          // holds `customer-comms:<id>` through its membership recheck AND
          // the SMS dispatch, so a tier/rate write that makes this customer
          // a plan member either commits before the sweep's in-lock recheck
          // reads (and excludes them) or waits until after the send. Rung-6
          // ordering: BEFORE the customers row lock below (customer-comms-
          // lock.js contract — revertMerge takes comms first, then
          // FOR-UPDATEs rows; row-lock-first-then-wait-here would deadlock).
          // Property-preferences advisory lock FIRST — one global order
          // (prefs advisory → comms → combined → customers row → prefs row)
          // shared with executeMerge and the portal autosave: any path that
          // takes it after another of these locks forms an AB-BA deadlock
          // with a path taking them the other way (codex #3565 gh-r38/r39).
          await trx.raw(
            'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
            ['property-preferences', String(req.params.id)],
          );
          // A billing-type change takes it too: a Schedule booking inserts its
          // visits under this lock, so the in-lock billing recheck below sees
          // a visit booked after the pre-transaction check, and a booking
          // that waits here re-reads the new type before it books (Customers
          // audit C01).
          if (updates.waveguard_tier !== undefined || updates.monthly_rate !== undefined || updates.billing_mode !== undefined) {
            await lockCustomerComms(trx, req.params.id);
          }
          // Combined-session lock BEFORE the customer row lock (codex #3427
          // r16 P1): /setup acquires pay.combined.customer and then reads/
          // writes customer state on other connections — taking the row
          // lock first here and waiting on the advisory lock inside the
          // release helper forms an application-level deadlock PostgreSQL
          // can't fully see. Advisory-then-rows puts both paths in one
          // order (comms → combined → rows here); the later release call
          // re-acquires re-entrantly.
          if (updates.payer_id) {
            await require('../services/pay-combined').lockCombinedCustomers(trx, [String(req.params.id)]);
          }
          // Serialize overlapping address edits on the same customer: the row
          // lock makes a second editor WAIT, and before/after are re-derived
          // from the locked row — a pre-transaction 'before' from the losing
          // editor would no longer match snapshots the first edit already
          // moved, stranding them.
          // A customer archived after the read above refuses the edit rather than
          // rewriting the archived row (Customers audit C11).
          const lockedBefore = await trx('customers').where({ id: req.params.id }).whereNull('deleted_at').forUpdate().first();
          if (!lockedBefore) throw Object.assign(new Error('Customer not found'), { customerNotFound: true });
          // The billing-type rules again, on the locked row and this
          // transaction's reads (C01): nothing has been written yet.
          const lockedBillingRefusal = await billingModeChangeRefusal(trx, lockedBefore);
          if (lockedBillingRefusal) throw Object.assign(new Error(lockedBillingRefusal), { billingRefusal: lockedBillingRefusal });
          contactAuditBefore = lockedBefore;
          // req.ibExpectedPayerId is set only by setCustomerBillToFromBar (never an HTTP field): the Bill-To
          // the bar card showed as current. Judged on the LOCKED row, so an edit that landed after the
          // card's re-check still refuses here and nothing is written.
          if (req.ibExpectedPayerId !== undefined && String(lockedBefore.payer_id ?? '') !== String(req.ibExpectedPayerId ?? '')) {
            throw Object.assign(new Error('The Bill-To changed after the card was shown.'), {
              statusCode: 409, isOperational: true, code: 'preview_changed',
            });
          }
          // req.ibVerifyPlan is set only by the bar's in-process cards (runCustomerUpdateFromBar; never an HTTP field): it
          // re-derives the bar card inside this transaction over held rows (bill-to-tools.js lockedPlanCheck: every open
          // invoice FOR UPDATE; service-contact-tools.js lockedPlanCheck: the locked contact slots) and throws
          // preview_changed on any difference, before any Bill-To step reads or clears a checkout stamp.
          if (req.ibVerifyPlan) await req.ibVerifyPlan(trx);
          // Re-compact service contact slots against the LOCKED row (P1-E3) and
          // prune removed keys from unconsented_slot_phone_keys (P1-E2) so
          // concurrent saves never lose roles or leave stale unconsented keys.
          applyLockedServiceContactCompaction(updates, contactPatch, req.ibServiceContactRoles, lockedBefore, before);
          // REBUILD the shared-phone mark clear from the locked row (codex #6268
          // r4/r8): the pre-lock pass may have derived `false` from a stale
          // phone; a save that moved the number and marked it since keeps its
          // mark when this write no longer changes the identity. Only a derived
          // value is dropped — a mark this request sets explicitly stands.
          if (req.body.smsPrimaryForSharedPhone === undefined) delete updates.sms_primary_for_shared_phone;
          require('../utils/intake-normalize').clearSharedPhoneMarkOnPhoneChange(updates, lockedBefore);
          // An explicit mark is a choice for the number the operator SAW. If a
          // concurrent save changed this row's phone identity before the lock
          // and this request does not set the phone itself, the mark would
          // bind to a number nobody chose it for (codex #6268 r13): refuse,
          // the operator re-reads and marks again.
          if (updates.sms_primary_for_shared_phone === true && updates.phone === undefined
            && phoneLast10(lockedBefore.phone) !== phoneLast10(before.phone)) {
            throw Object.assign(new Error('This customer\'s phone number changed while you were editing. Reload the record, then set the texting mark again.'), {
              statusCode: 409, isOperational: true, code: 'phone_changed_since_read',
            });
          }
          contactAuditAt = new Date();
          reconcileLockedStageChurnStamps(updates, before, lockedBefore, req.body, parsedChurnCode.code);
          // ADMIN-BUG-R10 (round 3): on EVERY write of pipeline_stage=
          // 'churned' — including a re-save on an already-churned row, so a
          // pre-fix residue row self-heals — refuse while a future visit, an
          // active prepay term or an unpaid pending prepay invoice is still
          // on file, otherwise churnGuardForRow winds billing down through
          // the canonical cancellation-processor.js write ON THIS
          // TRANSACTION, under the row lock, so any later refusal (the
          // catch below maps this one to its 409) rolls the disarm back
          // with everything else.
          if (updates.pipeline_stage === 'churned') {
            const decision = await LifecycleGuard.churnGuardOrRepair(trx, req.params.id, lockedBefore);
            if (decision.blocked) {
              const err = new Error('customer_still_billing_or_scheduled');
              err.churnBlocked = true;
              err.payload = {
                error: 'customer_still_billing_or_scheduled',
                message: decision.liveVisit
                  ? `${LifecycleGuard.describeLiveVisit(decision.liveVisit)}. Use "Cancel plan…" to wind down billing and visits together, then mark Churned.`
                  : decision.liveTerm
                    ? 'This customer still has an active prepay term. Use "Cancel plan…" to wind down billing and coverage together, then mark Churned.'
                    : `This customer ${decision.error}.`,
                liveVisit: decision.liveVisit,
                liveTerm: decision.liveTerm,
                pendingPrepayInvoice: decision.pendingPrepayInvoice,
              };
              throw err;
            }
          }
          // Directory saves submit the complete form, including an unchanged
          // tier. An auto-derived label stays auto when the LOCKED row confirms
          // the submitted tier is unchanged; only an actual tier choice earns
          // manual/null provenance. Compare against the committed tier seen
          // under the lock, rather than the earlier validation read.
          if (updates.waveguard_tier !== undefined
            && lockedBefore.waveguard_tier_source === 'auto'
            && membershipTierKey(updates.waveguard_tier) === membershipTierKey(lockedBefore.waveguard_tier)) {
            delete updates.waveguard_tier_source;
          }
          // Implied-monthly stamp (#3140), decided from the LOCKED row: only
          // when this lane-less save still transitions the locked state into
          // the inferred-monthly shape — a concurrent explicit lane
          // committed before our lock leaves billing_mode set and the stamp
          // off. Mutating `updates` here also rides into lockedAfter and the
          // UPDATE below; `changed` is recomputed post-commit.
          if (laneStampEligible) {
            const { impliedMonthlyStampForWrite } = require('../services/billing-lane');
            impliedLaneStamp = impliedMonthlyStampForWrite(lockedBefore, { ...lockedBefore, ...updates });
            if (impliedLaneStamp) updates.billing_mode = impliedLaneStamp;
          }
          const lockedAfter = { ...lockedBefore, ...updates };
          committedBefore = lockedBefore;
          committedAfter = lockedAfter;
          // Assigning an email serializes against a customer-merge UNDO
          // checking whether that address is claimed (customer-dedupe.js
          // revertMerge — customers.email has NO unique constraint, so only
          // this shared lock keeps the check honest between its read and
          // its commit). KEY DERIVATION (must stay byte-identical to
          // customer-dedupe.js and intelligence-bar/tools.js — extend ALL
          // in the same commit): pg_advisory_xact_lock(hashtextextended(
          //   'customer-email:' || lower(trim(<email>)), 0)).
          // Every assigned address (the primary and the service-contact
          // slots) takes the key: the bounce recovery's ownership check reads
          // all of them (utils/customer-comms-lock.js lockAssignedCustomerEmails).
          await require('../utils/customer-comms-lock').lockAssignedCustomerEmails(trx, updates);
          if (updates.email) {
            // Serialization ONLY — deliberately NO claimant refusal (r23):
            // customers.email is intentionally non-unique (migration
            // 20260417000010 dropped the constraint so spouses and shared
            // household/business addresses work), so an operator assigning
            // a shared address is a SUPPORTED act, not a conflict. What
            // the undo needs is exactly this lock: its own claim probe
            // runs under the same key, so an assignment either commits
            // before the undo (and its probe sees it) or waits its turn.
            // The automated-intake guard keeps its drop-the-email posture
            // — unauthenticated input never gets to claim a live
            // customer's mailbox; an operator can.
          }
          // EVERY refusal is decided BEFORE the first Stripe cancel (Codex
          // #4311 r28 P2): the send-in-flight check below used to run after
          // the session release, so a Bill-To edit rejected for an in-flight
          // combined-visit send had already cancelled the customer's live
          // pay-page session — and a Stripe cancel does not roll back with
          // this transaction. Judged against the LOCKED snapshot, not the
          // pre-transaction read: a payer cleared by another edit and
          // restored by this stale request is still a change while a
          // self-pay send is in flight.
          // The write this route is about to make, for the visit-linked invoices' before/after owner
          // (an unchanged payer, even resubmitted by the full form, moves nothing).
          const customerPayerPending = updates.payer_id !== undefined
            ? { customerPatch: { customerId: req.params.id, payer_id: updates.payer_id || null } } : null;
          if (updates.payer_id !== undefined && String(updates.payer_id ?? '') !== String(lockedBefore.payer_id ?? '')) {
            if (await require('../services/visit-completion-packets').packetInvoiceSendInFlight({ customerId: req.params.id }, trx, { pending: customerPayerPending })) {
              throw Object.assign(new Error('A combined-visit invoice for this customer is being delivered. Retry the Bill-To change in a moment.'), {
                statusCode: 409, isOperational: true, code: 'invoice_send_in_flight',
              });
            }
          } else if (updates.payer_id !== undefined) {
            // Unchanged payer: nothing to refuse, but remember each linked invoice's owner so the
            // withdrawal below acts only on what moves.
            await require('../services/visit-linked-invoice-withdrawal').recordOwnerPlan(trx, { customerId: req.params.id }, customerPayerPending);
          }
          // Assigning a DEFAULT payer must first release any unconfirmed
          // combined pay-page session on this customer's invoices (codex
          // #3427 r8 P1, same fence as the scheduled-service payer writer):
          // live payer resolution reads this column, and the browser can
          // confirm a combined ACH PI with no later server seam. Fail-closed
          // — an unreleasable session aborts this transaction.
          if (updates.payer_id !== undefined && updates.payer_id) {
            const payerRelease = await require('../services/pay-combined')
              .releaseUnconfirmedCombinedSessionsForCustomer(trx, req.params.id, {
                invalidateLinked: true, pending: customerPayerPending, deferApply: true,
                // The bar card promises no checkout is touched: pin the empty set, so any stamped session refuses
                // (previewChanged) before a stamp is cleared or a Stripe call is made.
                ...(req.ibExpectNoMove ? { expectedPaymentIntentIds: [] } : {}),
              });
            // In-flight combined money DEFERS the payer edit (codex r30
            // P1, same contract as the merge fence): the eventual combined
            // settlement never re-resolves ownership, so committing now
            // would settle the homeowner's authorized debit against debt
            // this edit says belongs to third-party AP.
            if (payerRelease.inFlight > 0) {
              throw new Error('A combined bank payment for this customer is still in flight — retry the payer change after it settles or fails');
            }
            // Planned and refused here; the Stripe cancels run as the LAST step of this transaction.
            applySessionRelease = payerRelease.apply || null;
          }
          await require('../services/stripe-email-sync').lockStripeEmailSyncOnEmailChange(
            trx, req.params.id, lockedBefore.email, updates.email,
          );
          await trx('customers').where({ id: req.params.id }).update(updates);
          // A contact-slot rewrite from the admin editor is the same identity
          // mutation as the portal's contact save (codex #6363 r7 P2): a
          // removed phone's own notification choices and portal sessions go
          // with it, a kept phone that lost its email loses its email-only
          // choices; a holder-phone change ends the family of a number the
          // holder now owns. Contact login, GATE_CONTACT_LOGIN.
          if (contactIdentityEdited(updates, lockedBefore)) {
            const slotsAfter = require('../services/customer-contact').getServiceContactSlots(lockedAfter)
              .filter((slot) => slot.phone || slot.email).map((slot) => ({ phone: slot.phone, email: slot.email }));
            await require('../services/contact-notification-prefs').pruneContactNotificationPrefs(trx, req.params.id, slotsAfter);
            await require('../middleware/auth').revokeRemovedContactRefreshSessions(trx, req.params.id, slotsAfter.map((slot) => slot.phone));
          }
          // Deactivating the account from the editor (active true → false)
          // ends every contact family on the row (codex #6363 r16 P2) — the
          // same revocation the cancellation processor's disarm makes — so a
          // dormant contact device's refresh token cannot come back valid on
          // a later reactivation without a new code.
          if (updates.active === false && lockedBefore.active !== false) {
            await require('../middleware/auth').revokeContactRefreshFamilies(trx, req.params.id);
          }
          // An edited property type also lands on the primary property row,
          // in this transaction, so property-scoped readers agree with the
          // account. Only an ACTUAL change (the editor posts the whole form).
          if (updates.property_type !== undefined
            && String(updates.property_type ?? '') !== String(lockedBefore.property_type ?? '')) {
            await require('../services/customer-properties')
              .syncPrimaryPropertyType(req.params.id, updates.property_type, trx);
          }
          // A Bill-To edit that can make a withdrawn combined-visit invoice
          // self-pay again (payer cleared) requeues it through the shared
          // reconciliation, inside this same transaction.
          if (updates.payer_id !== undefined) {
            const Packets = require('../services/visit-completion-packets');
            await Packets.reconcileWithdrawnPacketInvoices(trx, { customerId: req.params.id });
            // The opposite transition (a payer assigned) withdraws every
            // self-pay combined-visit invoice this customer now owes to AP,
            // including one the homeowner already holds a pay link for.
            if (updates.payer_id) {
              const withdrawn = await Packets.withdrawPacketInvoicesForOwner(trx, { customerId: req.params.id });
              // req.ibExpectNoMove is set only by setCustomerBillToFromBar: the bar card is offered only when no
              // invoice moves. Any withdrawal here means the customer's invoices changed after the card, so the
              // whole edit rolls back (before any Stripe cancel: they run last).
              if (req.ibExpectNoMove && withdrawn.length) {
                throw Object.assign(new Error('An invoice would move to the payer, which the card did not show.'), { statusCode: 409, isOperational: true, code: 'preview_changed' });
              }
            }
          }
          // Coordinates cleared ATOMICALLY with the address (and the move
          // stamp the fan-out writes in this same transaction): a committed
          // move must never leave the former home's lat/lng readable beside
          // the new address — the weekly watering sweep would fetch the old
          // premise's rainfall under the new home (codex #3565 gh-r46). The
          // async re-geocode below refills them.
          if (['address_line1', 'city', 'state', 'zip'].some((f) => updates[f] !== undefined)) {
            await trx('customers').where({ id: req.params.id }).update({ latitude: null, longitude: null });
          }
          // Only an ACTUAL rate change invalidates the attribution (codex
          // #3245 r4): the directory editor posts the whole form on every
          // save, so a presence check would wipe the seeded components on a
          // routine name/phone/stage edit and leave one unattributed blob.
          const rateActuallyChanged = updates.monthly_rate !== undefined
            && Math.round((Number(lockedBefore?.monthly_rate) || 0) * 100)
              !== Math.round((Number(updates.monthly_rate) || 0) * 100);
          if (rateActuallyChanged) {
            // A blind admin rate edit invalidates any finer per-family
            // attribution — reset the plan-rate ledger to a single
            // unattributed component matching the new scalar (cleared when
            // the rate is zeroed). Gate-aware error policy lives in the
            // helper (codex #3245 r2): advisory failures warn; failures
            // while the ledger has scalar authority FAIL the edit, because
            // committing a new scalar over stale authoritative components
            // would let the next accept resurrect the old sum.
            await require('../services/plan-rate-ledger')
              .syncScalarWriteToLedger(trx, req.params.id, updates.monthly_rate, { source: 'admin_edit' });
          }
          if (addressChanged) {
            await require('../services/customer-properties').syncPrimaryAddress(lockedAfter, trx, {
              // A line-1 edit also rewrites line 2 from the normalized address:
              // propagate its null on a street move instead of retaining a
              // stale unit from the former primary-property row.
              explicitLine2: updates.address_line2 !== undefined,
            });
            // Open leads/estimates snapshot the address at creation and never
            // re-read customers.* — sync the copies that still match the old
            // address (matching rules in the fan-out service header).
            await require('../services/customer-address-fanout').propagateCustomerAddressChange({ before: lockedBefore, after: lockedAfter }, trx);
          }
          if (updates.email !== undefined) {
            // Email has the same snapshot problem (leads.email,
            // estimates.customer_email, the newsletter subscription), and a
            // CHANGED email also answers any open email read-back card for
            // this customer's calls. Diff-gated inside the service — an
            // unchanged resave is a no-op, so an incidental full-form save
            // never resolves a review card by accident.
            emailSync = await require('../services/customer-email-fanout').propagateCustomerEmailChange(
              { before: lockedBefore, after: lockedAfter, source: 'Customer 360 edit' }, trx
            );
          }
          // Name and phone have the same snapshot problem (leads, estimates,
          // contracts, promoter, booking recovery, automation greetings) —
          // both diff-gated inside the service, so an unchanged full-form
          // resave is a no-op.
          if (updates.first_name !== undefined || updates.last_name !== undefined) {
            await require('../services/customer-contact-fanout').propagateCustomerNameChange(
              { before: lockedBefore, after: lockedAfter }, trx
            );
          }
          if (updates.phone !== undefined) {
            await require('../services/customer-contact-fanout').propagateCustomerPhoneChange(
              { before: lockedBefore, after: lockedAfter }, trx
            );
          }
          // Every refusal has passed: only now do the planned session cancels (external, not rollback-able) run.
          if (applySessionRelease) await applySessionRelease();
        });
      } catch (e) {
        if (sendChurnTxError(e, res)) return;
        if (e && e.customerNotFound) return res.status(404).json({ error: 'Customer not found' });
        if (e && e.billingRefusal) return res.status(400).json({ error: e.billingRefusal });
        if (e && e.code === '23505') {
          return res.status(409).json({
            error: 'address_matches_existing_property',
            message: 'That address already exists as another property on this customer.',
          });
        }
        return next(e);
      }
      // Refresh the pre-lock audit diff from the authoritative locked
      // transition. This retains the existing audit/lane behavior while
      // preventing a stale editor from auditing or messaging a transition
      // another request already committed.
      changed.splice(0, changed.length, ...Object.keys(updates)
        .filter((field) => committedBefore[field] !== committedAfter[field]));
      if (emailSync?.heldNewsletterResume) {
        // Deferred held-newsletter DOI (2026-07-30 lane) — execute now that
        // the edit committed. Fire-and-forget WITH an owner (Codex #3084
        // r47): the helper catches its own failures by contract, but an
        // unexpected escape must land in a logged rejection handler, never
        // an unhandled rejection. Sanitized code only.
        require('../services/lead-first-touch-resume').resumeHeldNewsletterPostCommit(emailSync.heldNewsletterResume)
          .catch((err) => logger.error(`[customers] deferred held-newsletter resume failed: ${err.code || err.name || 'resume_failed'}`));
      }
      if (emailSync?.pendingConfirmation) {
        // The moved DOI row's confirmation went to the old typo — re-send to
        // the corrected address now that the edit is committed (same
        // fire-and-forget-with-owner contract, r47).
        require('../services/customer-email-fanout').resendPendingConfirmation(emailSync.pendingConfirmation)
          .catch((err) => logger.error(`[customers] deferred DOI re-send failed: ${err.code || err.name || 'resend_failed'}`));
      }
      if (changed.some(field => sensitiveFields.includes(field))) {
        await auditCustomerMutation(req, 'customer.update_sensitive', req.params.id, {
          fields: changed,
          sensitiveFieldsChanged: changed.filter(field => sensitiveFields.includes(field)),
        }, true);
      }
      if (impliedLaneStamp) {
        try {
          const { raiseAdminAlert } = require('../services/admin-alert-compose');
          const name = [before.first_name, before.last_name].filter(Boolean).join(' ').trim().slice(0, 28) || 'Customer';
          void raiseAdminAlert('billing', {
            area: 'Billing',
            severity: 'needs-you',
            who: 'person',
            subject: { type: 'customer', id: String(req.params.id) },
            doneWhen: 'billing_lane_reviewed',
            action: 'Review billing lane on edited customer',
            why: `${name} was stamped monthly after a profile edit.`,
            link: `/admin/customers?customerId=${req.params.id}`,
          }, {
            bell: true,
            dedupeKey: `billing-lane-review:update:${req.params.id}`,
            dedupeOpenOnly: true,
            detail: 'Profile edit left a WaveGuard tier and positive monthly rate with no explicit billing lane — stamped monthly_membership. Verify before the next dues run whether they bill per visit.',
            metadata: { customerId: req.params.id, stamped: impliedLaneStamp, source: 'admin_customer_update' },
          }).catch((err) => logger.warn(`[customers] billing-lane review alert failed for ${req.params.id}: ${err.message}`));
        } catch (err) {
          logger.warn(`[customers] billing-lane review alert setup failed for ${req.params.id}: ${err.message}`);
        }
      }
      // EFFECTIVE membership for lifecycle emails: an auto-derived tier
      // LABEL (waveguard_tier_source = 'auto', no positive rate, label-only
      // lane) is not a membership the customer knows about — deactivating,
      // reactivating, or clearing it must not send membership.canceled /
      // reactivated / started emails (Codex #3011 r8 P1: the tier stamp is
      // contractually comms-silent). A label that transitions to a REAL
      // membership in this same save (rate/lane set) correctly counts as a
      // membership start, because the label side evaluates to non-member.
      const { isAutoDerivedTierLabelRow } = require('../services/self-booking-plan-sync');
      const beforeHasMembership = hasMembership(committedBefore) && !isAutoDerivedTierLabelRow(committedBefore);
      const afterHasMembership = hasMembership(committedAfter) && !isAutoDerivedTierLabelRow(committedAfter);
      const membershipFieldChanged = membershipDetailsChanged(committedBefore, committedAfter);
      const membershipEventAt = new Date();
      // A rate/tier correction or a triage "Mark handled" is routine data
      // hygiene, not an operator decision to contact the customer — it must
      // not silently email them (owner no-unintended-comms directive). The
      // UI opts in per save with notifyCustomer:true; absent that, a
      // deactivation ("Account deactivated") or a membership-detail change
      // ("Tier"/"Monthly rate" updated) stays comms-silent. Genuinely
      // starting or reactivating a membership is unaffected — that welcome
      // is the existing, wanted lifecycle send (Codex #3011/#1859).
      // A stage-flip churn (suppressChurnMembershipEmail) stays silent even
      // when the UI opted in — it is not an operator-initiated cancellation.
      // suppressChurnMembershipEmail gates the WHOLE chain, not just the
      // canceled branch (GitHub Codex r4 P1): a Churned save combined with a
      // tier/rate edit still carries membership fields in committedAfter,
      // so the started/updated branches could otherwise email a customer
      // who was just churned. `false` is the only way to skip the chain
      // entirely — no stage-flip churn sends any plan email.
      const notifyCustomer = req.body.notifyCustomer === true && !suppressChurnMembershipEmail;
      if (suppressChurnMembershipEmail) {
        // No membership email of any kind on a stage-flip churn.
      } else if (notifyCustomer && updates.active === false && committedBefore.active !== false && beforeHasMembership) {
        void AccountMembershipEmail.sendMembershipCanceled({
          customerId: req.params.id,
          effectiveDate: membershipEventAt,
          reason: req.body.churnReason || 'Account deactivated',
          membershipTier: committedBefore.waveguard_tier,
          monthlyRate: committedBefore.monthly_rate,
          idempotencyKey: adminMembershipDailyIdempotencyKey('membership.canceled', req.params.id, 'admin', membershipEventAt),
        }).catch(err => logger.warn(`[customers] membership.canceled email failed for ${req.params.id}: ${err.message}`));
      } else if (updates.active === true && committedBefore.active === false && afterHasMembership) {
        void AccountMembershipEmail.sendMembershipReactivated({
          customerId: req.params.id,
          effectiveDate: membershipEventAt,
          idempotencyKey: adminMembershipDailyIdempotencyKey('membership.reactivated', req.params.id, 'admin', membershipEventAt),
        }).catch(err => logger.warn(`[customers] membership.reactivated email failed for ${req.params.id}: ${err.message}`));
      } else if (!beforeHasMembership && afterHasMembership) {
        // Effective-membership transition alone is the trigger (Codex #3011
        // r9): an auto label can become a REAL membership without its tier
        // changing when this save establishes a paid rate/lane, while
        // membershipDetailsChanged compares only tier and rate.
        void AccountMembershipEmail.sendMembershipStarted({
          customerId: req.params.id,
          effectiveDate: membershipEventAt,
          membershipTier: committedAfter.waveguard_tier,
          monthlyRate: committedAfter.monthly_rate,
          // Explicit lane from this save's own outcome — the send is
          // fire-and-forget, so the row-fallback could race a concurrent
          // edit; null rides the resolver fallback (#3140).
          billingLane: committedAfter.billing_mode || null,
          sourceId: `admin_membership_start:${req.params.id}:${etDateString(membershipEventAt)}`,
          idempotencyKey: adminMembershipStartIdempotencyKey(req.params.id, committedBefore, committedAfter, membershipEventAt),
        }).catch(err => logger.warn(`[customers] membership.started email failed for ${req.params.id}: ${err.message}`));
      } else if (notifyCustomer && beforeHasMembership && !afterHasMembership) {
        void AccountMembershipEmail.sendMembershipCanceled({
          customerId: req.params.id,
          effectiveDate: membershipEventAt,
          reason: 'Membership removed',
          membershipTier: committedBefore.waveguard_tier,
          monthlyRate: committedBefore.monthly_rate,
          idempotencyKey: adminMembershipDailyIdempotencyKey('membership.canceled', req.params.id, 'admin_membership_removed', membershipEventAt),
        }).catch(err => logger.warn(`[customers] membership.canceled email failed for ${req.params.id}: ${err.message}`));
      } else if (notifyCustomer && membershipFieldChanged && afterHasMembership) {
        // Never send the "your plan pricing was updated" notice for a rate
        // that lane never bills: when the ONLY membership field that moved
        // is monthly_rate and the lane isn't monthly_membership, nothing the
        // customer is actually charged changed (157 of 159 per-application
        // customers carry a stale rate they are never billed — audit
        // 2026-08-01), so skip the send even though the operator opted in
        // to notifying. Both sides must resolve OFF the monthly lane, and
        // the stored billing_mode must not have moved either — an inferred
        // monthly member (billing_mode NULL, a real tier, a positive rate)
        // whose rate drops to zero would otherwise flip resolveBillingLane's
        // inference to per_visit on the AFTER side alone and wrongly read as
        // "rate-only on an unbilled lane", suppressing a real dues change to
        // zero for a customer who WAS billed monthly.
        const tierUnchanged = comparableMembershipTier(committedBefore.waveguard_tier) === comparableMembershipTier(committedAfter.waveguard_tier);
        const billingModeUnchanged = (committedBefore.billing_mode || null) === (committedAfter.billing_mode || null);
        const { resolveBillingLane } = require('../services/billing-lane');
        const resolvedLaneBefore = resolveBillingLane(committedBefore).mode;
        const resolvedLaneAfter = resolveBillingLane(committedAfter).mode;
        const rateOnlyOnUnbilledLane = tierUnchanged
          && billingModeUnchanged
          && resolvedLaneBefore !== 'monthly_membership'
          && resolvedLaneAfter !== 'monthly_membership';
        if (!rateOnlyOnUnbilledLane) {
          void AccountMembershipEmail.sendMembershipUpdated({
            customerId: req.params.id,
            before: committedBefore,
            after: committedAfter,
            effectiveDate: membershipEventAt,
          }).catch(err => logger.warn(`[customers] membership.updated email failed for ${req.params.id}: ${err.message}`));
        }
      }
    }

    // Address normalization deliberately rewrites line 1 for a line-2 edit;
    // retain the existing presence-triggered clear/re-geocode self-heal.
    const addressChanged = ['address_line1', 'city', 'state', 'zip'].some(f => updates[f] !== undefined);
    if (addressChanged) {
      // The guarded helper compares the full address snapshot before writing
      // and mirrors customer/property coordinates in one transaction, so a
      // slow response for an older edit cannot overwrite a newer address.
      void require('../services/geocoder').regeocodeCustomerAddressGuarded(req.params.id)
        .catch(() => {});
    }

    // The automated cancellation-save SMS sequence no longer fires on
    // deactivation (owner ruling 2026-08-29: it promised a "retention offer"
    // and a waived setup fee that were never defined; win-back is a manual
    // send by the owner). The workflow module and its templates stay for
    // sequences already in flight.

    // Contact change events for the 360 timeline — post-commit, best-effort
    // (the recorder never throws). Compaction above puts every slot column in
    // `updates` whenever any contact field was touched, so merging `updates`
    // over the locked pre-save row is the full post-save slot state, and
    // diffing against that same locked row records the actual DB transition
    // even when a concurrent edit committed between the pre-lock `before`
    // read and this save's lock.
    if (SERVICE_CONTACT_SLOT_FIELDS.flat().some((field) => field in updates)) {
      const { recordServiceContactChanges } = require('../services/service-contact-events');
      // Awaited: the recorder never throws (a failure only warns), so this
      // cannot fail the save — it just guarantees the event row is committed
      // before the save reports done.
      await recordServiceContactChanges({
        customerId: req.params.id,
        before: contactAuditBefore,
        after: { ...contactAuditBefore, ...updates },
        source: 'admin',
        adminUserId: req.technicianId || null,
        occurredAt: contactAuditAt,
      });
    }

    res.json({ success: true });
  } catch (err) {
    if (err.message?.includes('customers_email_unique') || err.message?.includes('duplicate key')) {
      return res.status(400).json({ error: 'That email is already in use by another customer.' });
    }
    next(err);
  }
};
router.put('/:id', requireAdmin, customerUpdateHandler);

// PUT /api/admin/customers/:id/notification-prefs
//
// Admin override for a customer's notification_prefs row. Keep this narrow:
// ops needs auto-flip control and recipient-routing fields for landlord /
// tenant / AP-contact workflows.
//
// Creates the prefs row if it doesn't exist (defaults to all TRUE).
router.put('/:id/notification-prefs', requireAdmin, async (req, res, next) => {
  try {
    const existing = await db('notification_prefs')
      .where({ customer_id: req.params.id })
      .first();
    const { dbUpdates, error } = adminNotificationPrefsDbUpdates(req.body, existing || {});
    if (error) {
      return res.status(400).json({ error });
    }
    if (Object.keys(dbUpdates).length === 0) {
      return res.status(400).json({ error: 'No supported fields provided.' });
    }
    dbUpdates.updated_at = new Date();

    // Row → address key, like every customer address writer: a billing
    // address assigned here contends with a bearer-link handoff that read
    // it as unowned, so the handoff commits first or re-judges ownership.
    const found = await db.transaction(async (trx) => {
      // A live customer only, its row held first so an archive cannot commit
      // in between; a missing or archived id seeds no rows (Customers audit C12).
      const live = await trx('customers').where({ id: req.params.id }).whereNull('deleted_at').forUpdate().first('id');
      if (!live) return false;
      if (!existing) {
        // Create through the canonical helper (marketing flags NULL), then
        // apply exactly the admin-named fields — a bare insert would take the
        // legacy true defaults and mint marketing consent as a side effect.
        await createDefaultCustomerRows(trx, req.params.id);
      }
      await trx('notification_prefs').where({ customer_id: req.params.id }).forUpdate().first('customer_id');
      await require('../utils/customer-comms-lock').lockAssignedCustomerEmails(trx, dbUpdates);
      await trx('notification_prefs')
        .where({ customer_id: req.params.id })
        .update(dbUpdates);
      if (dbUpdates.appointment_notify_primary !== undefined) {
        await require('../services/recipient-optin').noteHolderSetNotifyPrimary(trx, req.params.id);
      }
      return true;
    });
    if (!found) return res.status(404).json({ error: 'Customer not found' });

    const prefs = await db('notification_prefs')
      .where({ customer_id: req.params.id })
      .first();
    const loggedFields = Object.keys(dbUpdates)
      .filter((field) => field !== 'updated_at')
      .sort();
    logger.info(`[customers] notification_prefs updated for ${req.params.id}: ${JSON.stringify({ fields: loggedFields })}`);
    res.json({ success: true, notificationPrefs: prefs });
  } catch (err) { next(err); }
});

// =========================================================================
// On-location contacts' OWN notification choices (contact login,
// GATE_CONTACT_LOGIN; service_contact_notification_prefs). Customer 360 reads
// every slot with its effective choices and may narrow them (turn a purpose
// off, pick a delivery) exactly as the contact can in the app. The
// contact's consent attestation is theirs alone: staff never stamp it, and —
// as in the app — turning texts ON for a contact who has not attested is
// refused. Gate off: rows are shown and saved but the senders ignore them
// (`live: false`).
// =========================================================================
// The email on file for a contact PHONE: the first address among the slots
// carrying that number (choices rows are keyed by phone, so two slots with
// one number share one row). '' when none.
function contactEmailOnFile(slots, phoneKey) {
  if (!phoneKey) return '';
  const { phoneKeyOf } = require('../services/customer-contact');
  const slot = slots.find((s) => s.phone && phoneKeyOf(s.phone) === phoneKey && String(s.email || '').trim());
  return slot ? String(slot.email).trim() : '';
}

async function contactNotificationChoices(customerId) {
  const ContactPrefs = require('../services/contact-notification-prefs');
  const { getServiceContactSlots, withAccountPrimaryContact, slotWithheldFromReports, phoneKeyOf } = require('../services/customer-contact');
  const customer = await db('customers').where({ id: customerId }).whereNull('deleted_at').first();
  if (!customer) return null;
  const [accountRow, rows, optins] = await Promise.all([
    db('notification_prefs').where({ customer_id: customerId }).first().catch(() => null),
    ContactPrefs.loadContactPrefRows(customerId),
    db('recipient_optin').where({ customer_id: customerId }).select('phone_key', 'status').catch(() => []),
  ]);
  const optinByKey = new Map((optins || []).map((r) => [String(r.phone_key), r.status]));
  const forReports = await withAccountPrimaryContact(customer);
  const allSlots = getServiceContactSlots(customer);
  const contacts = allSlots
    .map((slot, i) => ({ ...slot, slot: i + 1 }))
    .filter((slot) => slot.name || slot.phone || slot.email)
    .map((slot) => {
      const key = phoneKeyOf(slot.phone);
      const own = key ? rows.get(key) || null : null;
      // Choices are keyed by phone, so an address counts when ANY slot
      // carrying this number has one — the rule the portal card and the
      // holder's prune apply (codex #6364 r1 P2).
      const emailAvailable = !!contactEmailOnFile(allSlots, key);
      return {
        slot: slot.slot,
        name: slot.name,
        phone: slot.phone,
        email: slot.email,
        contactRole: slot.contactRole,
        ...ContactPrefs.effectiveContactPreferences(accountRow, own, { emailAvailable }),
        hasOwnChoices: !!own,
        emailAvailable,
        reportsWithheld: slotWithheldFromReports(forReports, slot),
        consentAttestedAt: own?.consent_attested_at || null,
        smsOptin: key ? optinByKey.get(key) || 'none' : 'none',
      };
    });
  return { contacts, live: ContactPrefs.contactPrefsLive() };
}

router.get('/:id/contact-notification-prefs', async (req, res, next) => {
  try {
    // Contact names, numbers and addresses: a technician reads them only
    // for a customer with a visit assigned to them, as the profile and
    // cards reads do (codex #6364 security r1).
    if (!(await technicianServicesCustomer(req, req.params.id))) {
      return res.status(404).json({ error: 'Customer not found' });
    }
    const payload = await contactNotificationChoices(req.params.id);
    if (!payload) return res.status(404).json({ error: 'Customer not found' });
    res.json(payload);
  } catch (err) { next(err); }
});

router.put('/:id/contact-notification-prefs/:slot', requireAdmin, async (req, res, next) => {
  try {
    const ContactPrefs = require('../services/contact-notification-prefs');
    const { getServiceContactSlots, phoneKeyOf } = require('../services/customer-contact');
    const slotNo = Number(req.params.slot);
    if (![1, 2, 3].includes(slotNo)) return res.status(400).json({ error: 'slot must be 1, 2 or 3' });

    const schema = Joi.object({
      ...Object.fromEntries(Object.values(ContactPrefs.CONTACT_PREF_KEY_BY_COLUMN).map((key) => [key, Joi.boolean()])),
      ...Object.fromEntries(Object.values(ContactPrefs.CONTACT_CHANNEL_KEY_BY_COLUMN).map((key) => [key, Joi.string().valid(...ContactPrefs.CONTACT_CHANNEL_VALUES)])),
      smsEnabled: Joi.boolean(),
      emailEnabled: Joi.boolean(),
      expectedPhoneKey: Joi.string().trim().max(32).allow('', null),
    }).min(1);
    const { value: updates, error } = schema.validate(req.body || {});
    if (error) return res.status(400).json({ error: error.message });
    const { expectedPhoneKey, ...prefUpdates } = updates;
    if (!Object.keys(prefUpdates).length) return res.status(400).json({ error: 'At least one notification preference must be provided' });
    const patch = ContactPrefs.contactPrefPatchFromBody(prefUpdates);
    const asksEmailOnly = Object.values(patch).includes('email');
    const asksEmailOn = prefUpdates.emailEnabled === true;
    // Every input the save depends on is read under the comms lock, as the
    // contact's own PUT reads it (codex #6364 r1 P2): the slot (a holder
    // replacing it meanwhile must not have the pruned row recreated), the
    // email on file, the existing row and the account row the consent
    // decision reads.
    const outcome = await withCustomerCommsLock(db, req.params.id, async (trx) => {
      const customer = await trx('customers').where({ id: req.params.id }).whereNull('deleted_at').forUpdate().first();
      if (!customer) return { code: 'not_found' };
      const slots = getServiceContactSlots(customer);
      const slot = slots[slotNo - 1];
      if (!slot || !slot.phone) return { code: 'no_slot' };
      if (expectedPhoneKey && phoneKeyOf(slot.phone) !== phoneKeyOf(expectedPhoneKey)) return { code: 'slot_changed' };
      if ((asksEmailOnly || asksEmailOn) && !contactEmailOnFile(slots, phoneKeyOf(slot.phone))) return { code: 'email_unavailable' };
      const [existing, accountRow] = await Promise.all([
        ContactPrefs.getContactPrefRow(req.params.id, slot.phone, { dbh: trx }),
        trx('notification_prefs').where({ customer_id: req.params.id }).first().catch(() => null),
      ]);
      // Same rule as the contact's own save: only a change that OPENS a text
      // path needs the contact's attestation.
      if (ContactPrefs.textPathsOpened(accountRow, existing, patch) && !existing?.consent_attested_at) return { code: 'consent_required' };
      await ContactPrefs.upsertContactNotificationPrefs(trx, req.params.id, slot.phone, patch);
      await auditCustomerMutation(req, 'customer.contact_notification_prefs.update', req.params.id,
        { slot: slotNo, fields: Object.keys(prefUpdates).sort() }, false, trx);
      return { code: 'saved' };
    });
    if (outcome.code === 'not_found') return res.status(404).json({ error: 'Customer not found' });
    if (outcome.code === 'no_slot') return res.status(404).json({ error: 'No contact with a phone number in that slot' });
    if (outcome.code === 'slot_changed') {
      return res.status(409).json({ error: 'That contact slot changed while saving. Reload the customer and try again.' });
    }
    if (outcome.code === 'email_unavailable') {
      return res.status(400).json({ error: 'This contact has no email address on file, so email notifications or email-only delivery cannot be chosen.' });
    }
    if (outcome.code === 'consent_required') {
      return res.status(400).json({
        error: 'This contact has not agreed to texts in the app yet. Staff can turn their notifications off, but only the contact can turn them on.',
        code: 'CONSENT_REQUIRED',
      });
    }
    logger.info(`[customers] contact notification prefs updated for ${req.params.id} slot ${slotNo}: ${JSON.stringify({ fields: Object.keys(updates).sort() })}`);
    res.json({ success: true, ...(await contactNotificationChoices(req.params.id)) });
  } catch (err) { next(err); }
});

// GET / PUT /api/admin/customers/:id/home-note   body { body, expectedUpdatedAt }   (admin only; a technician is 403)
// The office's way to write "About this home" (services/home-note.js) with no visit open. The same one note per customer
// the technician reads at the top of the Visit Brief. A stale save is 409 with the current note. Staff only: never in a customer or token payload.
const homeNoteCustomer = async (req, res) => {
  const id = String(req.params.id);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    res.status(404).json({ error: 'Customer not found' });
    return null;
  }
  const customer = await db('customers').where({ id }).whereNull('deleted_at').first('id');
  if (!customer) res.status(404).json({ error: 'Customer not found' });
  return customer ? { customer_id: customer.id } : null;
};
router.get('/:id/home-note', requireAdmin, async (req, res, next) => {
  try {
    const HomeNote = require('../services/home-note');
    const row = await homeNoteCustomer(req, res);
    if (row) HomeNote.sendHomeNote(res, await HomeNote.readHomeNote(row));
  } catch (err) { next(err); }
});
router.put('/:id/home-note', requireAdmin, require('../services/home-note').homeNoteLimiter, async (req, res, next) => {
  try {
    const HomeNote = require('../services/home-note');
    const row = await homeNoteCustomer(req, res);
    if (!row) return;
    HomeNote.sendHomeNote(res, await HomeNote.saveHomeNote(row, { ...HomeNote.saveInput(req), actor: HomeNote.homeNoteActor(req) }));
  } catch (err) { next(err); }
});

// PUT /api/admin/customers/:id/property-preferences
//
// Staff-facing counterpart to the customer portal's PUT /api/property/
// preferences (server/routes/property.js): lets office staff view AND edit
// a customer's Access & Preferences (gate/lockbox codes, pets, scheduling,
// irrigation, mowing, HOA, access/special notes) from Customer 360 →
// Property. Shares the SAME field schemas, ALLOWED_FIELDS allowlist and
// per-field validator as the portal route (services/property-preferences-
// schema.js) so the two writers can never accept or reject a field
// differently — plus two staff-only fields the portal never exposes
// (chemical sensitivity is collected at intake/by a technician, not
// self-served).
//
// Deliberately narrower than the portal PUT:
//   - No customer notification of any kind (no account.updated email) —
//     this is staff correcting/recording the file, not the customer
//     editing their own preferences.
//   - irrigation_confirmed_fields ledger: the OPPOSITE direction from the
//     portal — a staff overwrite of a sizing field or rain_sensor is not
//     the CUSTOMER re-affirming the new value is right for the current
//     home, so a genuinely changed value is stripped from the confirmed
//     set (unconfirmedFieldsRaw) rather than left carrying a stale
//     confirmation stamped for whatever number used to be there.
//   - Field names only in the log/audit trail, never gate/lockbox/garage
//     code VALUES in the clear.
// sodLaidOn / sodCovers / sodArea: the new-sod record (Waves does not install
// sod; the office records sod someone else laid, and lawn visits then hold some
// products while it roots, server/services/lawn-sod-holds.js). Staff-only like
// the sensitivities: the customer portal never accepts them, and sod_rooted_on
// is not accepted from any route. The schemas below check each field alone; the
// rules that need the stored row (covers defaults to whole, area is required for
// part and dropped for whole, clearing the date clears the rest, a new date
// resets the rooted day) run inside the locked write (resolveSodRecord).
// sodLaidOn is a plain YYYY-MM-DD string, never a Joi date (a Date would bind as
// a timestamp).
const ADMIN_ONLY_PREFS_FIELD_SCHEMAS = {
  chemicalSensitivities: Joi.boolean(),
  chemicalSensitivityDetails: prefsLongText,
  sodLaidOn: Joi.string().trim().allow('', null).empty('').default(null).custom((value, helpers) => {
    const checked = validateSodLaidOn(value, etDateString());
    return checked.ok ? checked.value : helpers.message(checked.message);
  }),
  sodCovers: Joi.string().trim().valid('whole', 'part').allow(null).empty('').default(null),
  sodArea: Joi.string().trim().max(SOD_AREA_MAX).allow(null).empty('').default(null),
};
const SOD_PREFS_INPUT_FIELDS = NEW_SOD_COLUMNS.filter((c) => c !== 'sod_rooted_on');
const SOD_PREFS_INPUT_CAMEL = ['sodLaidOn', 'sodCovers', 'sodArea'];

// A sod record is a fact about one home. A move clears it under the same
// advisory lock this write takes, so a form rendered BEFORE the move that waits
// out the lock would re-read the cleared row and write the old home's sod onto
// the new one: the lock orders the writes but says nothing about when the form
// was rendered. Setting a sod date after a move on record therefore needs the
// matching render stamp (an absent one fails closed). Clearing a record that exists needs it too.
const SOD_STALE_HOME = Object.freeze({
  ok: false,
  field: 'sodLaidOn',
  message: 'The home on this customer changed. Reload the customer, then make the sod change again.',
});
function sodWriteIsFresh(current, sodInput, renderStamp) {
  // A clear with no record on the row changes nothing, so it is always fresh. A clear of a record that exists
  // faces the same stamp as a set: a form rendered before a move must not delete the new home's record.
  const clears = 'sod_laid_on' in sodInput && sodInput.sod_laid_on == null;
  if (clears && !current?.sod_laid_on) return true;
  return renderedAgainstCurrentHome(current, renderStamp);
}

// The sod record saves whole or not at all: one rejected sod field drops the
// other sod fields of the batch too (a valid date with a bad covers value must
// not persist as a whole-lawn record). Other fields still save.
// A sod record the stored row could not accept joins `rejected`. So does a sprinkler timer on file, which follows
// the same contract (services/controller-timer.js). Returns the 400 message when those were the only things in the
// batch (nothing was written), else null.
function settleMovedHomeAccessWrite(row, fresh) {
  if (fresh) return [];
  const { MOVED_HOME_ACCESS_COLUMNS } = require('../services/customer-address-fanout');
  const rejected = [];
  for (const col of MOVED_HOME_ACCESS_COLUMNS) {
    if (col in row) {
      delete row[col];
      rejected.push({ field: prefsSnakeToCamel(col), message: 'This home moved since the page opened. Refresh before updating access details or gate codes.' });
    }
  }
  return rejected;
}

function recordsRejectedWithNothingSaved(outcome, rejected) {
  const refused = [outcome.sodRejected, ...(outcome.timerRejected || []), ...(outcome.accessRejected || [])].filter(Boolean);
  rejected.push(...refused);
  if (!refused.length || outcome.written.length) return null;
  return [...new Set(refused.map((r) => r.message))].join('; ');
}

// The field names a prefs write saved, for the audit trail (names only, sorted).
function savedPrefFieldNames(updates, outcome) {
  const rejectedAccess = new Set((outcome.accessRejected || []).map((r) => prefsCamelToSnake(r.field)));
  return Object.keys(updates)
    .filter((f) => !(outcome.sodRejected && SOD_PREFS_INPUT_FIELDS.includes(f)))
    .filter((f) => !(outcome.timerRejected?.length && CONTROLLER_TIMER_FIELDS.includes(f)))
    .filter((f) => !rejectedAccess.has(f))
    .sort();
}

function dropSodFieldsWhenOneIsRejected(updates, rejected) {
  if (!rejected.some((r) => SOD_PREFS_INPUT_CAMEL.includes(r.field))) return;
  SOD_PREFS_INPUT_FIELDS.forEach((f) => delete updates[f]);
}
const ADMIN_ONLY_PREFS_ALLOWED_FIELDS = ['chemical_sensitivities', 'chemical_sensitivity_details', ...SOD_PREFS_INPUT_FIELDS];
const ADMIN_PREFS_FIELD_SCHEMAS = { ...PREFS_FIELD_SCHEMAS, ...ADMIN_ONLY_PREFS_FIELD_SCHEMAS };
const ADMIN_PREFS_ALLOWED_FIELDS = [...PREFS_ALLOWED_FIELDS, ...ADMIN_ONLY_PREFS_ALLOWED_FIELDS];

const BLACKOUT_FIELDS = ['blackout_start', 'blackout_end'];

// Blackout window integrity (codex P2): both-or-neither, and start on or
// before end. The client always submits the pair together when either
// changes, so a lone field is a malformed call, not a UX case. Auto-dispatch
// only honors a complete, ordered window, so anything else would silently
// allow bookings inside the period staff meant to block.
function blackoutPairError(updates) {
  const sent = BLACKOUT_FIELDS.filter((f) => f in updates);
  if (!sent.length) return null;
  const [start, end] = BLACKOUT_FIELDS.map((f) => updates[f] ?? null);
  if (sent.length === 1 || (start === null) !== (end === null)) {
    return 'Blackout start and end dates must be set or cleared together.';
  }
  if (start !== null && new Date(start) > new Date(end)) {
    return 'Blackout end date must be on or after the start date.';
  }
  return null;
}

// The locked write. Returns false when the customer is missing or archived:
// checked under a row lock inside the transaction so an archive committing
// mid-request can't slip between the check and the upsert (codex r2/r4).
//
// The new-sod fields are settled here, against the stored row under the lock
// (resolveSodRecord): a record the stored row cannot accept is dropped from the
// write and its message reported through `outcome.sodRejected` ({ field, message }); `outcome.written`
// lists the columns that were written.
// The sprinkler timer on file is settled here too (settleControllerTimer): it saves whole, only from a form rendered
// against the current home, and only over the timer the form showed (`timerSeen`); its rejections come back in
// `outcome.timerRejected`.
async function writeAdminPreferences(customerId, updates, outcome = {}, { renderStamp = null, timerSeen = null, propertyId = null, adminUserId = null } = {}) {
  const PropertyPrefsStore = require('../services/property-preferences-store');
  return db.transaction(async (trx) => {
    // Same advisory-lock key/order the portal PUT and the customer-edit
    // route's address sync already take on this customer — one shared lock
    // order across every property_preferences writer avoids an AB-BA
    // deadlock between them (codex #3565 gh-r38/r39).
    await trx.raw(
      'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
      ['property-preferences', String(customerId)],
    );
    const liveCustomer = await trx('customers')
      .where({ id: customerId })
      .whereNull('deleted_at')
      .forShare()
      .first('id');
    if (!liveCustomer) return false;

    const target = await PropertyPrefsStore.resolveTargetProperty(trx, customerId, propertyId);
    if (target.error) {
      outcome.targetError = target;
      return true;
    }

    const current = await trx('property_preferences')
      .where({ customer_id: customerId })
      .first();
    if (target.isSecondary) {
      const effectiveCurrent = await PropertyPrefsStore.readEffectiveSecondaryForUpdate(
        trx,
        customerId,
        target.propertyId,
        current || null,
      );
      const row = PREFS_IRRIGATION_INPUT_FIELDS.some((f) => f in updates)
        ? { ...updates, irrigation_system: true }
        : { ...updates };
      outcome.timerRejected = settleControllerTimer(row, { fresh: true, stored: effectiveCurrent, seen: timerSeen });
      const awayRejected = [];
      for (const col of ['away_watch_from', 'away_watch_until']) {
        if (col in row) {
          delete row[col];
          awayRejected.push({
            field: col === 'away_watch_from' ? 'awayWatchFrom' : 'awayWatchUntil',
            message: 'Away Watch is tracked on the primary property only.',
          });
        }
      }
      if (awayRejected.length) outcome.accessRejected = awayRejected;
      if (SOD_PREFS_INPUT_FIELDS.some((f) => f in updates)) {
        for (const f of SOD_PREFS_INPUT_FIELDS) delete row[f];
        outcome.sodRejected = { field: 'sodLaidOn', message: 'New-sod holds are tracked on the primary property only.' };
      }
      outcome.written = Object.keys(row);
      if (!outcome.written.length) return true;
      await PropertyPrefsStore.writeSecondaryPreferences(trx, customerId, target.propertyId, row, {
        primaryRow: current || null,
        adminUserId,
      });
      return true;
    }
    // Irrigation is ON by default (owner ruling 2026-08-27: no toggle);
    // ANY genuine irrigation-field edit — including a staff correction —
    // is the row working a system that exists, mirroring the portal
    // writer (property.js `stampIrrigationOn`) so a legacy irrigation_
    // system=false row doesn't keep suppressing a figure staff just set
    // (report-data.js portalIrrigationInches, the weekly email).
    const row = PREFS_IRRIGATION_INPUT_FIELDS.some((f) => f in updates)
      ? { ...updates, irrigation_system: true }
      : { ...updates };
    const freshHome = renderedAgainstCurrentHome(current, renderStamp);
    outcome.accessRejected = settleMovedHomeAccessWrite(row, freshHome);
    outcome.timerRejected = settleControllerTimer(row, { fresh: freshHome, stored: current, seen: timerSeen });
    if (SOD_PREFS_INPUT_FIELDS.some((f) => f in updates)) {
      const sodInput = {};
      for (const f of SOD_PREFS_INPUT_FIELDS) {
        if (f in updates) sodInput[f] = updates[f];
        delete row[f];
      }
      const sod = sodWriteIsFresh(current, sodInput, renderStamp) ? resolveSodRecord(current, sodInput) : SOD_STALE_HOME;
      if (sod.ok) Object.assign(row, sod.columns);
      else outcome.sodRejected = { field: sod.field, message: sod.message };
    }
    outcome.written = Object.keys(row);
    if (!outcome.written.length) return true;
    if (!current) {
      await trx('property_preferences').insert({ customer_id: customerId, ...row });
      return true;
    }
    // Strip any sizing field / rain_sensor whose value actually CHANGES
    // from irrigation_confirmed_fields — a staff write is not the
    // customer's re-confirmation for the current home (see the module
    // comment above the route).
    const toUnconfirm = prefsChangedSizingFields(current, updates);
    if (toUnconfirm.length) {
      row.irrigation_confirmed_fields = prefsUnconfirmedFieldsRaw(trx, toUnconfirm);
    }
    await trx('property_preferences')
      .where({ customer_id: customerId })
      .update({ ...row, updated_at: trx.fn.now() });
    return true;
  });
}

router.get('/:id/property-preferences', requireAdmin, async (req, res, next) => {
  try {
    const customerId = req.params.id;
    const customer = await db('customers').where({ id: customerId }).whereNull('deleted_at').first('id', 'waveguard_tier', 'monthly_rate');
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    const PropertyPrefsStore = require('../services/property-preferences-store');
    const requestedPropertyId = req.query?.propertyId ? String(req.query.propertyId).trim() : null;
    const effective = await PropertyPrefsStore.readEffectivePreferences(db, customerId, requestedPropertyId);
    if (effective?.error) return res.status(effective.status || 400).json({ error: effective.error });
    const awayWatchCustomer = AwayWatch.awayWatchLive() ? customer : null;
    return res.json({
      preferences: effective.prefs ? AwayWatch.awayWatchFieldsFor(awayWatchCustomer, effective.prefs) : null,
      propertyId: effective.propertyId,
      inherited: Boolean(effective.inherited),
      isSecondary: Boolean(effective.isSecondary),
    });
  } catch (err) {
    next(err);
  }
});

router.put('/:id/property-preferences', requireAdmin, async (req, res, next) => {
  try {
    const customerId = req.params.id;
    // Away Watch is members-only (GATE_AWAY_WATCH): read the membership facts once while the gate is on, so a
    // non-member's dates are an unknown field and a member's saved dates still come back on every save.
    const awayWatchCustomer = AwayWatch.awayWatchLive()
      ? await db('customers').where({ id: customerId }).first('waveguard_tier', 'monthly_rate')
      : null;
    const prefsBody = AwayWatch.awayWatchOpenFor(awayWatchCustomer) ? req.body : AwayWatch.stripAwayWatchDates(req.body);
    // A mixed batch saves the valid fields and 200s with `rejected` (the
    // portal's per-field contract); nothing valid left is a 400 below.
    const { value, rejected } = validatePrefsBodyWithSchemas(ADMIN_PREFS_FIELD_SCHEMAS, prefsBody);
    const snakeBody = prefsTransformKeys(value, prefsCamelToSnake);
    const updates = {};
    for (const field of ADMIN_PREFS_ALLOWED_FIELDS) {
      if (field in snakeBody) updates[field] = snakeBody[field];
    }

    const blackoutError = blackoutPairError(updates);
    if (blackoutError) {
      rejected.push({ field: 'blackoutEnd', message: blackoutError });
      BLACKOUT_FIELDS.forEach((f) => delete updates[f]);
    }

    dropSodFieldsWhenOneIsRejected(updates, rejected);

    // Same Weekly-Inches eligibility gate as the portal write: never persist
    // a NEW irrigation_inches_per_week value for a customer who wouldn't
    // otherwise see the field (GH codex P2 on #3557 — a swallowed lookup
    // error must fail the save, not silently drop/clear the value with a
    // 200). An explicit clear (null) always goes through regardless of
    // eligibility — there is nothing ineligible about removing a number
    // (codex P2) — and an ineligible non-null value is reported back in
    // `rejected` instead of silently dropped.
    if ((updates.irrigation_inches_per_week ?? null) !== null) {
      let eligible;
      try {
        const customer = await db('customers').where({ id: customerId }).first();
        eligible = await customerQualifiesForLawnInches(customer || {});
      } catch (err) {
        logger.warn(`[customers:${customerId}] property_preferences lawn evidence lookup failed: ${err.message}`);
        return res.status(503).json({ error: "Couldn't verify this customer's lawn service just now — please try again." });
      }
      if (!eligible) {
        delete updates.irrigation_inches_per_week;
        rejected.push({
          field: 'irrigationInchesPerWeek',
          message: 'This customer is not eligible for weekly-inches tracking (no WaveGuard lawn tier and no recent lawn-service evidence on file).',
        });
      }
    }

    normalizePrefsUpdatesForStorage(updates);

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({
        error: rejected.map((r) => r.message).join('; ') || 'No valid fields to update',
        rejected,
      });
    }

    // Details on file mean a sensitivity exists: every tech-facing consumer
    // (nextstop-alerts, job-card, dispatch) gates the warning on the
    // boolean, so details saved without the flag would never reach the
    // technician (codex r2). An explicit flag in the same request wins.
    if (String(updates.chemical_sensitivity_details ?? '').trim() && !('chemical_sensitivities' in updates)) {
      updates.chemical_sensitivities = true;
    }

    // A missing or archived customer is a 404, not a foreign-key 500 on
    // the insert, and a stale tab must not edit a soft-deleted customer.
    const requestedPropertyId = (req.body?.propertyId ?? req.query?.propertyId)
      ? String(req.body?.propertyId ?? req.query?.propertyId).trim()
      : null;
    const outcome = {};
    if (!(await writeAdminPreferences(customerId, updates, outcome, {
      renderStamp: prefsRenderStamp(req.body),
      timerSeen: controllerTimerSeen(req.body),
      propertyId: requestedPropertyId,
      adminUserId: req.technicianId || null,
    }))) {
      return res.status(404).json({ error: 'Customer not found' });
    }
    if (outcome.targetError) {
      return res.status(outcome.targetError.status || 400).json({ error: outcome.targetError.error });
    }
    const nothingSaved = recordsRejectedWithNothingSaved(outcome, rejected);
    if (nothingSaved) {
      return res.status(400).json({ error: nothingSaved, rejected });
    }

    const PropertyPrefsStore = require('../services/property-preferences-store');
    const effective = await PropertyPrefsStore.readEffectivePreferences(db, customerId, requestedPropertyId);
    const preferences = effective?.prefs || null;

    const loggedFields = savedPrefFieldNames(updates, outcome);
    await recordAuditEvent({
      actor_type: 'technician',
      actor_id: req.technicianId || null,
      action: 'customer.property_preferences.updated',
      resource_type: 'customer',
      resource_id: customerId,
      // Field NAMES only — gate/lockbox/garage codes and other sensitive
      // values never ride in audit metadata or logs in the clear.
      metadata: { fields: loggedFields },
      ip_address: req.ip,
      user_agent: req.get('user-agent') || null,
    }).catch((err) => logger.warn(`[customers:${customerId}] property_preferences audit failed: ${err.message}`));
    logger.info(`[customers] property_preferences updated for ${customerId}: ${JSON.stringify({ fields: loggedFields })}`);

    res.json({ success: true, preferences: AwayWatch.awayWatchFieldsFor(awayWatchCustomer, preferences), saved: true, ...(rejected.length ? { rejected } : {}) });
  } catch (err) {
    if (err?.code === 'ACCESS_CODE_REJECTED') {
      const camelField = err.field ? err.field.replace(/_([a-z])/g, (_, l) => l.toUpperCase()) : 'accessCode';
      return res.status(err.status || 400).json({
        error: err.message,
        rejected: [{ field: camelField, message: err.message }],
      });
    }
    next(err);
  }
});

// GET /api/admin/customers/:id/new-sod — the read-only hold lines beside the
// new-sod fields in Customer 360 (office only; no write, no message to anyone):
//   holdLines  the plain hold lines for the saved sod record ([] when none)
//   lastPreEmergent  [{ line, warning, note }] | null: one entry for each pre-emergent product Waves put on
//              this home's lawn on the newest day it applied one. `warning` states that product's own label
//              wait (only for a registration the app holds, and only inside the wait, counted to the sod
//              date, or to today when no sod date is saved); `note` says to read the label when the app
//              holds no wait for it. Both are null once the sod is confirmed rooted. null = none, or unproven
// The form's render stamp for confirmedAsOf is the irrigation_home_changed_at
// that GET /:id already returns on `preferences`.
router.get('/:id/new-sod', requireAdmin, async (req, res, next) => {
  try {
    const customerId = req.params.id;
    const customer = await db('customers').where({ id: customerId }).whereNull('deleted_at').first('id');
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    const prefsRow = await db('property_preferences').where({ customer_id: customerId }).first();
    const todayEt = etDateString();
    const lastPreEmergent = await lastPreEmergentBlock({ knex: db, customerId, sodLaidOn: prefsRow?.sod_laid_on ?? null, sodRootedOn: prefsRow?.sod_rooted_on ?? null, todayEt });
    res.json({ newSod: { ...buildNewSodSummary({ prefsRow: prefsRow || null, todayEt }), lastPreEmergent } });
  } catch (err) { next(err); }
});

// PUT /api/admin/customers/:id/stage
router.put('/:id/stage', requireAdmin, async (req, res, next) => {
  try {
    const { stage, notes } = req.body;
    if (!isValidStage(stage)) return res.status(400).json({ error: 'Invalid pipeline stage' });
    const parsedChurnCode = parseChurnReasonCodeInput(req.body.churnReasonCode);
    if (!parsedChurnCode.ok) return res.status(400).json({ error: parsedChurnCode.error });
    const customer = await db('customers').where({ id: req.params.id }).whereNull('deleted_at').first();
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    // oldStage/stageUpdates are derived from the LOCKED row inside the
    // transaction below (GitHub Codex #4684 r5 P2): computed from this
    // unlocked read, a request that waited at the lock behind a Churned
    // transition would re-apply stamps for a stale same-stage no-op and
    // relabel the row active_customer over the committed active=false.
    let oldStage = customer.pipeline_stage;
    // ADMIN-BUG-R10 (round 3): runs on EVERY write of stage='churned' —
    // including a re-save on an already-churned row — not only an actual
    // transition, so a pre-fix residue row self-heals the next time anyone
    // saves that stage. Refuses while a future visit, an active prepay term,
    // or an unpaid pending prepay invoice is still on file (the operator
    // uses "Cancel plan…", which winds those down); otherwise
    // churnGuardForRow winds billing down itself through the canonical
    // cancellation-processor.js write (disarmCustomerBillingFields +
    // disarmPaymentRails), so a churn label can never coexist with a row
    // the dues cron, or a saved card's autopay flag, would still select.
    // The guard/disarm and the stage write commit TOGETHER under the row
    // lock (pre-push audit P1 on 1e776e385e): the disarm is a real write,
    // and a refusal or a failed stage write must roll it back rather than
    // leave a still-labelled row with billing disabled. The interaction
    // note below is deliberately outside — it is a log line, not lifecycle
    // state, and must not be able to undo a committed churn.
    try {
      await db.transaction(async (trx) => {
        // Archived after the read above: refuse, never relabel (or reactivate)
        // an archived row (Customers audit C11).
        const locked = await trx('customers').where({ id: req.params.id }).whereNull('deleted_at').forUpdate().first();
        if (!locked) throw Object.assign(new Error('Customer not found'), { customerNotFound: true });
        oldStage = locked.pipeline_stage;
        assertFreshChurnTransitionReason(oldStage, stage, parsedChurnCode.code);
        const stageUpdates = {
          pipeline_stage: stage,
          ...stageLifecycleStamps(oldStage, stage, locked, {
            today: etDateString(), churnReason: req.body.churnReason, churnReasonCode: parsedChurnCode.code,
          }),
        };
        if (stage === 'churned') {
          const decision = await LifecycleGuard.churnGuardOrRepair(trx, req.params.id, locked);
          if (decision.blocked) {
            const err = new Error('customer_still_billing_or_scheduled');
            err.churnBlocked = true;
            err.payload = {
              error: 'customer_still_billing_or_scheduled',
              message: decision.liveVisit
                ? `${LifecycleGuard.describeLiveVisit(decision.liveVisit)}. Use "Cancel plan…" to wind down billing and visits together, then mark Churned.`
                : decision.liveTerm
                  ? 'This customer still has an active prepay term. Use "Cancel plan…" to wind down billing and coverage together, then mark Churned.'
                  : `This customer ${decision.error}.`,
              liveVisit: decision.liveVisit,
              liveTerm: decision.liveTerm,
              pendingPrepayInvoice: decision.pendingPrepayInvoice,
            };
            throw err;
          }
        }
        await trx('customers').where({ id: req.params.id }).update(stageUpdates);
      });
    } catch (e) {
      if (sendChurnTxError(e, res)) return;
      if (e && e.customerNotFound) return res.status(404).json({ error: 'Customer not found' });
      throw e;
    }
    await db('customer_interactions').insert({
      customer_id: req.params.id, interaction_type: 'note',
      subject: `Stage changed: ${oldStage} → ${stage}`,
      body: notes || '', admin_user_id: req.technicianId,
    });

    // Stage moves to churned / at_risk no longer start the cancellation-save
    // SMS sequence (owner ruling 2026-08-29 — see the deactivation note above).

    // Fire-and-forget: update health score on stage change
    try {
      const customerHealth = require('../services/customer-health');
      if (customerHealth.scoreCustomer) {
        customerHealth.scoreCustomer(req.params.id).catch(err =>
          logger.error(`[customers] Health score update on stage change failed: ${err.message}`)
        );
      }
    } catch (err) {
      logger.error(`[customers] Customer health require failed: ${err.message}`);
    }

    res.json({ success: true });
  } catch (err) { next(err); }
});

/**
 * POST /api/admin/customers/:id/resume-service — clear a billing pause.
 *
 * billing-cron sets customers.service_paused_at + service_pause_reason when
 * autopay's 3-retry ladder exhausts, and the monthly cron then skips that
 * customer (.whereNull('service_paused_at')). Migration 20260418000002
 * described an admin action to unset it — that action was never built, so
 * the pause was permanent: dues stopped for good even after the customer
 * paid and fixed their card, and the only remedy was a hand-edited row.
 *
 * Resuming does NOT bill arrears. processMonthlyBilling charges only on the
 * customer's billing_day (isBillingDayMatch) and skips anyone already
 * charged for the current month key, so a customer paused for three months
 * is charged exactly once, on their next billing day. The unpaid obligation
 * from the original failure stays where it is — dunning owns that, not this.
 *
 * Deliberately manual: no automatic resume-on-payment. Whether a payment
 * should silently restart recurring billing is an owner policy call, not a
 * default this endpoint gets to make.
 *
 * Scope: this clears the pause and says NOTHING about whether dues will now
 * collect. An earlier revision returned a `blockers` array enumerating the
 * cron's other guards (autopay, lane, annual-prepay coverage...). That was a
 * second implementation of processMonthlyBilling's guard chain, and review
 * found a further missed guard on three consecutive rounds — evidence about
 * the approach, not just the code. The response no longer claims anything
 * about future collection, so it cannot be wrong about it; the cron's own
 * autopay_log skip reasons remain the authority on why a customer was not
 * charged.
 */
router.post('/:id/resume-service', requireAdmin, async (req, res, next) => {
  try {
    const customer = await db('customers').where({ id: req.params.id }).whereNull('deleted_at').first();
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    // Idempotent: clicking twice, or racing another admin, is a no-op rather
    // than a spurious audit entry.
    if (!customer.service_paused_at) {
      return res.json({ success: true, resumed: false, reason: 'not_paused', servicePausedAt: null });
    }

    const pausedAt = customer.service_paused_at;
    const pauseReason = customer.service_pause_reason || null;
    // ET, not UTC: toISOString() would file a pause applied at 8pm ET on the
    // FOLLOWING business day, and this date is what the audit trail and the
    // UI both read.
    const pausedSince = etDateString(new Date(pausedAt));

    // Clear the state and write its audit trail atomically. A money-affecting
    // admin action that succeeds with no durable record is worse than one
    // that fails loudly, so a failed insert rolls the resume back rather than
    // being swallowed.
    const resumed = await db.transaction(async (trx) => {
      // Compare-and-swap on THIS pause, not merely "some pause": billing-cron
      // runs on its own schedule, so between the SELECT above and this UPDATE
      // the original pause can be cleared and a NEWER failure applied. A
      // whereNotNull guard would silently wipe that new pause and quietly put
      // a customer with a dead card back into the billing run.
      const cleared = await trx('customers')
        .where({ id: req.params.id, service_paused_at: pausedAt })
        .whereNull('deleted_at')
        .update({ service_paused_at: null, service_pause_reason: null });
      if (!cleared) return false;

      await trx('customer_interactions').insert({
        customer_id: req.params.id,
        interaction_type: 'note',
        subject: 'Billing pause cleared',
        body: `Billing pause cleared (paused ${pausedSince}${pauseReason ? `, reason: ${pauseReason}` : ''}). `
          + 'This removes the pause block only — other billing guards (autopay state, '
          + 'plan type, prepaid coverage) still apply. The paused months are not back-billed.',
        admin_user_id: req.technicianId,
      });

      await recordAuditEvent({
        actor_type: 'admin',
        actor_id: req.technicianId || null,
        action: 'customer.billing_pause_cleared',
        resource_type: 'customer',
        resource_id: req.params.id,
        metadata: { paused_since: pausedSince, pause_reason: pauseReason },
        critical: true,
        trx,
      });

      return true;
    });

    if (!resumed) {
      // Either another admin got there first, or billing-cron re-paused this
      // customer. Both mean "the pause you saw is gone" — re-read before
      // acting again.
      return res.json({ success: true, resumed: false, reason: 'pause_changed' });
    }

    logger.info(`[customers] Billing pause cleared for customer ${req.params.id} (was paused ${pausedSince}, reason ${pauseReason || 'none'})`);

    res.json({ success: true, resumed: true, pausedSince, pauseReason, servicePausedAt: null });
  } catch (err) { next(err); }
});

// DELETE /api/admin/customers/:id — soft-delete a customer
router.delete('/:id', requireAdmin, customerArchiveHandler);
async function customerArchiveHandler(req, res, next) {
  try {
    const customer = await db('customers').where({ id: req.params.id }).whereNull('deleted_at').first();
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    // ADMIN-BUG-R14 (round 3): archiving used to stamp only deleted_at — the
    // future visit, the active prepay term, an unpaid pending prepay
    // invoice and autopay all stayed live, so a "deleted" customer still
    // got dispatched to, invoiced, autopay-charged and texted a completion
    // receipt (or had coverage silently re-activate if that pending invoice
    // was later paid). Refuse and name what is still live so the operator
    // cancels the plan first, rather than silently soft-deleting a
    // still-billing/still-scheduled account; otherwise churnGuardForRow
    // winds billing down through the SAME canonical write the churn path
    // uses (disarmCustomerBillingFields + disarmPaymentRails) — unconditional
    // and idempotent, so a repeated archive click self-heals too.
    // The guard/disarm runs INSIDE the archive transaction below, under the
    // row lock (pre-push audit P1 on 1e776e385e) — a relink or audit
    // failure rolls the disarm back with deleted_at, never leaving an
    // un-archived row with billing disabled.

    // Archive + newsletter relink + critical audit are one transaction: the
    // subscriber link must move to the live same-email twin (if any) in the
    // same commit that sets deleted_at, or the sender's archived-customer
    // anti-join silences the household between the two writes.
    // Keyed on the archived customer_id, not on customer.email: a subscriber's
    // stored email is a signup-time snapshot that may no longer match the
    // customer's current email, and those rows must move too (each to the
    // twin of its OWN email).
    const { relinkSubscribersFromArchivedCustomer } = require('../services/newsletter-subscribers');
    // Codex #4971 r15 P1: the same gate the self-service DELETE /account
    // route takes (withCustomerDeletionGate) — churnGuardForRow below
    // already refuses an active/payment_pending prepay term, but a live
    // termite renewal send holds this SAME gate through its ENTIRE
    // provider handoff, so wrapping the whole archive transaction in it
    // closes the remaining crash-adjacent window (a successor minted, or a
    // send already past its own reads, in the instant between that guard's
    // check and this transaction's commit).
    // r21: the gate opens the transaction itself and takes this customer's
    // termite keys as transaction-level locks on it (gate → customer row →
    // the rest, the ordering every termite writer follows) — no separate
    // lock session that could be lost while deleted_at commits.
    const { withCustomerDeletionGate } = require('../services/termite-annual-renewal-charge');
    const Family = require('../services/multi-home-family');
    let relink;
    try {
      relink = await withCustomerDeletionGate(req.params.id, async (trx) => {
        // Take the family-changes advisory lock BEFORE customers FOR UPDATE so
        // archive and link/unlink follow the same global lock order.
        await Family.lockFamilyChanges(trx);
        if (req.archiveAlsoLock) {
          // A caller that also depends on a second customer row (the bar's
          // duplicate delete reads its retained twin) locks both rows in ONE
          // statement, ascending id: the order the merge engine takes the
          // same two rows in (customer-dedupe.js), so a delete and a merge on
          // the pair cannot deadlock. The lock is held to commit.
          await trx('customers').whereIn('id', [req.params.id, req.archiveAlsoLock]).orderBy('id').forUpdate().select('id');
        } else {
          await trx('customers').where({ id: req.params.id }).forUpdate().first();
        }
        if (req.archivePrecheck) await req.archivePrecheck(trx);
        const churnDecision = await LifecycleGuard.churnGuardForRow(trx, req.params.id, { archive: true });
        if (churnDecision.blocked) {
          const err = new Error('customer_still_billing_or_scheduled');
          err.churnBlocked = true;
          err.payload = {
            error: 'customer_still_billing_or_scheduled',
            message: churnDecision.liveVisit
              ? `${LifecycleGuard.describeLiveVisit(churnDecision.liveVisit)}. Cancel the plan (visits, prepay term and autopay) before archiving.`
              : churnDecision.liveTerm
                ? 'This customer still has an active prepay term. Cancel the plan before archiving.'
                : `This customer ${churnDecision.error} before archiving.`,
            liveVisit: churnDecision.liveVisit,
            liveTerm: churnDecision.liveTerm,
            pendingPrepayInvoice: churnDecision.pendingPrepayInvoice,
          };
          throw err;
        }
        // Billing was just wound down by churnGuardForRow on this same
        // transaction — stamp deleted_at, close any live moving links so an
        // archived customer cannot keep opening /moving/:token or burning paid
        // Google Address Validation checks (P2-M2), and unlink any Same-Family
        // membership (cleaning up a 1-member orphan so surviving homes are not stranded).
        const archiveNow = new Date();
        await trx('customers').where({ id: req.params.id }).update({ deleted_at: archiveNow });
        await trx('customer_moves')
          .where({ customer_id: req.params.id })
          .whereIn('status', ['open', 'submitted'])
          .update({ status: 'closed', closed_reason: 'cancelled', closed_at: archiveNow, updated_at: archiveNow });
        const familyUnlink = await Family.unlinkMemberInExistingTx(trx, req.params.id, req.technicianId, { reason: 'customer_archived' });
        const result = await relinkSubscribersFromArchivedCustomer(trx, req.params.id);
        await auditCustomerMutation(req, 'customer.archive', req.params.id, {
          previousDeletedAt: customer.deleted_at || null,
          newsletterRelinked: result.relinked,
        }, true, trx);
        return { ...result, familyUnlink };
      });
    } catch (e) {
      if (e && e.churnBlocked) return res.status(409).json(e.payload);
      if (e && e.code === 'PARENT_DECISION_LOCK_TIMEOUT') {
        return res.status(409).json({
          error: 'termite_renewal_in_progress',
          message: 'A termite plan renewal action is in progress for this customer. Try again in a few minutes.',
        });
      }
      throw e;
    }
    if (relink.familyUnlink?.removed && relink.familyUnlink.formerMemberIds?.length) {
      await Family.alertFamilyDropBelowTwo(db, {
        formerMemberIds: relink.familyUnlink.formerMemberIds,
        departedCustomerId: req.params.id,
        reason: 'archived',
      });
    }
    logger.info(`[customers] Soft-deleted customer id=${req.params.id}` + (relink.relinked ? ` (newsletter subscribers relinked: ${relink.relinked})` : ''));
    res.json({ success: true });
  } catch (err) { next(err); }
}

// The customer-page delete without an HTTP request — the Intelligence Bar's
// delete_duplicate_customer tool (owner ruling 2026-10-07) runs this so the
// bar and the customer page soft-delete through the SAME handler (same
// billing wind-down guard, deletion gate, newsletter relink and audit row).
// It runs the handler with the only request fields it reads (params.id,
// technicianId, ip, user-agent) and a capture response, and resolves the
// reply it would send: { status, json }. An error passed to next() rejects.
// `precheck(trx)`, when given, runs inside the archive transaction right
// after the customer row lock and before any write; a throw rolls the
// archive back and rejects (the bar re-checks the pair and "still empty"
// there). `alsoLock` (a second customer id) is locked with the archived row,
// both in ascending id order, and held to commit. HTTP requests never carry
// either. Restore is PATCH /:id/restore below.
async function archiveCustomerAsAdmin({ customerId, actor = {}, precheck = null, alsoLock = null }) {
  const req = {
    archivePrecheck: precheck,
    archiveAlsoLock: alsoLock,
    params: { id: customerId },
    technicianId: actor.technicianId || null,
    ip: null,
    get: (name) => (String(name).toLowerCase() === 'user-agent' ? (actor.userAgent || 'intelligence-bar') : undefined),
  };
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(json) { resolve({ status: this.statusCode, json }); return this; },
    };
    customerArchiveHandler(req, res, reject).catch(reject);
  });
}

// PATCH /api/admin/customers/:id/restore — restore a soft-deleted customer (admin only)
router.patch('/:id/restore', requireAdmin, async (req, res, next) => {
  try {
    const customer = await db('customers').where({ id: req.params.id }).whereNotNull('deleted_at').first();
    if (!customer) return res.status(404).json({ error: 'Customer not found or not deleted' });

    // Symmetric to archive: restore clears deleted_at AND re-runs the
    // newsletter twin picker for this email in the same transaction, so a
    // restored primary profile takes its subscriber links back.
    const { relinkSubscribersForEmail } = require('../services/newsletter-subscribers');
    const relink = await db.transaction(async (trx) => {
      // ADMIN-BUG-R14 (round 3 → r6): restore clears deleted_at and NOTHING
      // else about the customer's state. Archive never touches `active`
      // (deleted_at alone removes the row from every charge/retry set), so
      // a customer comes back exactly as archived — a deliberately
      // deactivated, lost, dormant or churned row stays inactive, and the
      // cancelled-read allowance (auth.js isCancelledCustomerRow: active=
      // false + churned) is preserved (GitHub Codex #4684 r6 P1).
      //
      // Billing rails are disarmed FIRST, on this transaction, preserving
      // `active` (pre-push audit P0 on 1e776e385e): rows archived before
      // the archive-time disarm existed can still carry autopay_enabled /
      // next_charge_date / an Auto Pay card / an armed retry — restoring a
      // record is not re-establishing the plan; the office re-arms billing
      // explicitly. Idempotent, so a row this change archived is a no-op.
      const locked = await trx('customers').where({ id: req.params.id }).forUpdate().first() || customer;
      if (!locked.deleted_at) {
        const err = new Error('Customer not found or not deleted');
        err.restoreNotDeleted = true;
        throw err;
      }
      const { disarmCustomerBillingFields, disarmPaymentRails } = require('../services/cancellation-processor');
      await disarmCustomerBillingFields(trx, req.params.id, { preserveActive: true });
      await disarmPaymentRails(trx, req.params.id);
      await trx('customers').where({ id: req.params.id }).update({ deleted_at: null });
      const result = await relinkSubscribersForEmail(trx, customer.email);
      await auditCustomerMutation(req, 'customer.restore', req.params.id, {
        previousDeletedAt: customer.deleted_at || null,
        newsletterRelinkedTo: result.winnerId,
        newsletterRelinked: result.relinked,
      }, true, trx);
      return result;
    });
    logger.info(`[customers] Restored customer id=${req.params.id}` + (relink.relinked ? ` (newsletter subscribers relinked: ${relink.relinked})` : ''));
    // Restore never re-arms billing (see the disarm note above); say so to
    // the caller so the office knows Auto Pay is still off (#4684 deferred
    // r5 P2).
    res.json({
      success: true,
      billing_rearmed: false,
      message: 'Customer restored. Auto Pay and automatic charges stay off; re-enable Auto Pay from their profile if needed.',
    });
  } catch (err) {
    if (err && err.restoreNotDeleted) return res.status(404).json({ error: err.message });
    next(err);
  }
});

// GET /api/admin/customers/:id/deposit-credit — the customer's open
// (unapplied, unrefunded) estimate-deposit balance, if any. Used by the
// annual-prepay modal to preview the credit that will auto-apply to the
// invoice it mints, so the operator enters the FULL plan amount instead of
// hand-netting the deposit. Read-only; the authoritative read happens again
// inside the mint transaction.
router.get('/:id/deposit-credit', requireAdmin, async (req, res, next) => {
  try {
    const { pendingDepositCreditForCustomer } = require('../services/estimate-deposits');
    const credit = await pendingDepositCreditForCustomer(req.params.id);
    // InvoiceService.create deliberately skips deposit credit on payer-billed
    // invoices (wrong-party credit), so the preview must say so instead of
    // promising an application the mint will intentionally not perform
    // (Codex P2). resolveForInvoice never throws (falls back to self-pay);
    // keep the same fail-open shape here.
    let payerBilled = false;
    if (credit) {
      try {
        const PayerService = require('../services/payer');
        const resolvedPayer = await PayerService.resolveForInvoice({ customerId: req.params.id });
        payerBilled = !!resolvedPayer?.payerId;
      } catch (err) {
        logger.warn(`[customers:deposit-credit] payer resolve failed for ${req.params.id}: ${err.message}`);
      }
    }
    res.json({
      credit: credit
        ? {
          amount: credit.amount,
          estimateId: credit.estimateId,
          estimateSlug: credit.estimateSlug || null,
          payerBilled,
        }
        : null,
    });
  } catch (err) { next(err); }
});

function annualPrepayConflictPayload(err) {
  return err ? (err.annualPrepayOverlap || err.existingPlanConflict || null) : null;
}

function readAnnualPrepayScopeRequest(body) {
  return {
    allowOverlap: body?.allowOverlap === true,
    propertyId: body?.propertyId || null,
    scheduledServiceId: body?.scheduledServiceId || null,
  };
}

// POST /api/admin/customers/:id/annual-prepay-invoice - create and send an
// unpaid annual prepay invoice. The linked annual_prepay_terms row stays
// payment_pending until Stripe/manual payment marks the invoice paid; the
// payment lifecycle then activates the term and stamps covered visits prepaid.
router.post('/:id/annual-prepay-invoice', requireAdmin, async (req, res, next) => {
  try {
    const customer = await db('customers').where({ id: req.params.id }).whereNull('deleted_at').first();
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const hasAnnualTerms = await db.schema.hasTable('annual_prepay_terms');
    if (!hasAnnualTerms) {
      return res.status(500).json({ error: 'Annual prepay terms table is not available' });
    }

    const parsedAmount = parseAnnualPrepayAmount(req.body?.amount);
    if (parsedAmount.error) return res.status(400).json({ error: parsedAmount.error });
    const amount = parsedAmount.amount;
    // Optional one-time setup (rodent bait station setup) billed on the same
    // invoice as its own line. Relayed from the prepay-on-book preview's
    // mintPayload; excluded from the term's coverage basis below.
    // Whole cents with the SAME tolerance the pricing-config validator
    // applies (79.1 * 100 is 7909.999…; strict equality would 400 a fee the
    // preview legitimately offered — codex #3591 r29 P2), normalized to
    // exact cents.
    const setupFeeRaw = req.body?.setupFeeAmount;
    const setupFeeInput = setupFeeRaw === undefined || setupFeeRaw === null ? 0 : Number(setupFeeRaw);
    if (!Number.isFinite(setupFeeInput) || setupFeeInput < 0
      || Math.abs(setupFeeInput * 100 - Math.round(setupFeeInput * 100)) > 1e-6) {
      return res.status(400).json({ error: 'setupFeeAmount must be a non-negative amount in whole cents' });
    }
    const setupFeeAmount = Math.round(setupFeeInput * 100) / 100;
    // The committed series the setup belongs to (prepay-on-book relays the
    // preview's mintPayload). Required whenever a setup is billed — the mint
    // re-derives the fee from this row and ledgers the claim against the
    // prepay so a void/refund restores it (codex #3591 r36 P1).
    // Absent ONLY for a NEW rodent prepay with no series root yet (codex
    // #3591 r41 P1) — the mint then re-derives the obligation from the
    // coverage family under its transaction (retireCoverageOnlySetupClaim)
    // and ledgers the claim anchor-less; any other omission drifts → 409.
    const setupScheduledServiceId = cleanOptionalText(req.body?.scheduledServiceId) || null;

    const parsedVisitCount = parseAnnualPrepayVisitCount(req.body?.visitCount ?? 4);
    if (parsedVisitCount.error) return res.status(400).json({ error: parsedVisitCount.error });
    const visitCount = parsedVisitCount.visitCount;

    const coverageCadence = cleanOptionalText(req.body?.coverageCadence || req.body?.cadence) || null;
    const coverageServiceType = cleanOptionalText(req.body?.serviceType) || 'Quarterly Pest Control';
    // Lawn rounds is the lawn plan's own calendar: refuse it for any other
    // service before anything is written (Codex #7008 r6).
    const lawnRoundsRefusal = require('../services/prepay-cadence').lawnRoundsCoverageError(coverageCadence, coverageServiceType);
    if (lawnRoundsRefusal) return res.status(400).json(lawnRoundsRefusal);
    const planLabel = cleanOptionalText(req.body?.planLabel) || `${coverageServiceType} Annual Prepay`;
    // Retired-for-sale plans prepay only for a customer already on that plan
    // (annualPrepayRetiredPlanLabels — the effective count/cadence included).
    {
      const notHeldRetired = await require('../services/service-library').retiredServicesNotHeldBy({
        customerId: req.params.id,
        serviceTypes: annualPrepayRetiredPlanLabels({ coverageServiceType, planLabel, coverageCadence, visitCount }),
      });
      if (notHeldRetired.length) {
        return res.status(409).json({
          error: `${notHeldRetired.map((r) => r.name).join(', ')} is retired for new sales and this customer is not on that plan.`,
          code: 'RETIRED_SERVICE_NOT_SELLABLE',
        });
      }
    }
    // Omission is not a waiver (codex #3591 r37 P1): whenever no setup is
    // BILLED — including an anchor supplied with a zero/absent amount (codex
    // #3591 r43 P2) — derive the setup a LIVE direct rodent series matching
    // the coverage still owes and refuse (409, with the figure and anchor)
    // rather than mint a prepaid year without it — the dialog re-submits
    // with both. A lookup failure refuses retryably.
    if (!(setupFeeAmount > 0)) {
      let owed;
      try {
        owed = await require('../services/secure-appointment-plans')
          .findDirectRodentSetupObligationForCoverage(db, { customerId: customer.id, coverageServiceType });
      } catch (lookupErr) {
        // Ambiguity is a permanent 409, not a retry (codex #3591 r67 P1):
        // two owed series need the dialog to name one.
        if (lookupErr.switchConflict) {
          return res.status(409).json({ error: lookupErr.message, setupFeeRequired: true, ambiguousSetupSeries: lookupErr.ambiguousSetupSeries || null });
        }
        logger.warn(`[customers:annual-prepay] rodent setup obligation lookup failed for ${customer.id}: ${lookupErr.message}`);
        return res.status(503).json({ error: 'Could not confirm whether this series owes a bait-station setup — retry in a moment.' });
      }
      if (owed) {
        return res.status(409).json({
          error: `This customer's ${coverageServiceType} series owes a $${owed.amount.toFixed(2)} bait-station setup (non-member) — it must ride the prepay invoice as its own line.`,
          setupFeeRequired: true,
          setupFeeAmount: owed.amount,
          // null when no series exists yet — the dialog re-submits the
          // amount alone and the mint derives from the coverage family.
          scheduledServiceId: owed.anchorId ? String(owed.anchorId) : null,
        });
      }
    }

    const activeTerm = await db('annual_prepay_terms')
      .where({ customer_id: customer.id })
      .where(annualPrepayOverlapStatusClause())
      .orderBy('term_end', 'desc')
      .first();

    const termStartInput = parseDateOnlyInput(req.body?.termStart, 'termStart');
    if (termStartInput.error) return res.status(400).json({ error: termStartInput.error });
    const termStart = termStartInput.date || defaultAnnualPrepayTermStart(activeTerm);

    const termEndInput = parseDateOnlyInput(req.body?.termEnd, 'termEnd');
    if (termEndInput.error) return res.status(400).json({ error: termEndInput.error });
    const termEnd = termEndInput.date || addMonthsDateOnly(termStart, 12);
    if (!termEnd || termEnd <= termStart) {
      return res.status(400).json({ error: 'termEnd must be after termStart' });
    }

    const activeTermEnd = dateOnlyForApi(activeTerm?.term_end);
    if (activeTermEnd && termStart <= activeTermEnd && req.body?.allowOverlap !== true) {
      return res.status(409).json({
        error: `Customer already has an annual prepay term through ${activeTermEnd}. Use a start date after ${activeTermEnd}.`,
        activeTermId: activeTerm.id,
        activeTermEnd,
      });
    }

    // Optional first-visit intent — the date/time already promised to the
    // customer (e.g. booked on the phone). Anchors the generated coverage
    // series and gives visit 1 a real arrival window instead of the windowless
    // term_start-anchored default. Must land inside the coverage window.
    const AnnualPrepayTimes = require('../services/annual-prepay-renewals');
    const firstVisitDateInput = parseDateOnlyInput(req.body?.firstVisitDate, 'firstVisitDate');
    if (firstVisitDateInput.error) return res.status(400).json({ error: firstVisitDateInput.error });
    const firstVisitDate = firstVisitDateInput.date || null;
    if (firstVisitDate && (firstVisitDate < termStart || firstVisitDate > termEnd)) {
      return res.status(400).json({ error: `firstVisitDate must fall between ${termStart} and ${termEnd}` });
    }
    // A promised first visit anchors the whole series and is never moved
    // afterwards, so refuse one that leaves no room for the visits sold — the
    // tail would fall outside the term window and never be stamped prepaid.
    if (firstVisitDate) {
      const lastVisitDate = AnnualPrepayTimes._private.coverageScheduleDates(
        firstVisitDate, visitCount, coverageCadence, null,
      ).slice(-1)[0];
      if (lastVisitDate && lastVisitDate > termEnd) {
        return res.status(400).json({
          error: `A first visit on ${firstVisitDate} pushes visit ${visitCount} to ${lastVisitDate}, past the term end (${termEnd}). Pick an earlier first visit or extend the term.`,
        });
      }
    }
    const firstVisitWindowStartRaw = cleanOptionalText(req.body?.firstVisitWindowStart);
    const firstVisitWindowStart = firstVisitWindowStartRaw
      ? AnnualPrepayTimes.normalizeWindowStart(firstVisitWindowStartRaw)
      : null;
    if (firstVisitWindowStartRaw && !firstVisitWindowStart) {
      return res.status(400).json({ error: 'firstVisitWindowStart must be an on-the-hour 24-hour time like 08:00' });
    }
    if (firstVisitWindowStart && !firstVisitDate) {
      return res.status(400).json({ error: 'firstVisitWindowStart requires firstVisitDate' });
    }
    // window_end is duration-driven, so a start with no room for the visit
    // before midnight is refused rather than shortened.
    if (firstVisitWindowStart && !AnnualPrepayTimes._private.addMinutesHHMM(firstVisitWindowStart, 60)) {
      return res.status(400).json({ error: 'firstVisitWindowStart is too late in the day to fit a service visit' });
    }
    // ADVISORY overlap probe (owner ruling 2026-08-27 — schedule overlaps
    // never block a booking anywhere): a promised time that already collides
    // is still accepted; the warning rides the response in the SAME
    // `warnings[]` shape every other staff booking surface returns
    // (window-rules slotOverlapWarning — consumed by CreateAppointmentModal
    // and Customer 360), so the operator can eyeball the day while the
    // customer is on the phone. The seeder re-probes at payment time and
    // likewise keeps the window, filing a coverage exception. A probe
    // failure is ignored — it can only warn.
    let overlapWarning = null;
    if (firstVisitDate && firstVisitWindowStart) {
      try {
        const conflict = await AnnualPrepayTimes.findVisitWindowConflict(db, {
          scheduledDate: firstVisitDate,
          windowStart: firstVisitWindowStart,
          // A visit of this same coverage service already sitting at that hour is
          // the one coverage will adopt, not a clash. The customer's OTHER
          // services still count — they can't be performed simultaneously.
          adoptableFor: { customerId: customer.id, coverageServiceType },
        });
        if (conflict) {
          // Future tense on purpose: the promised visit is seeded when the
          // term ACTIVATES (payment / credit), not when this invoice is minted.
          overlapWarning = `Heads up: the promised ${firstVisitWindowStart} first visit on ${firstVisitDate} overlaps another appointment on the schedule. It will still be booked at that time when the invoice is paid — check the day's route.`;
        }
      } catch (probeErr) {
        logger.warn(`[annual-prepay] first-visit overlap probe failed (${probeErr.message}) — continuing without a warning`);
      }
    }

    const note = cleanOptionalText(req.body?.note);
    const dueDateInput = parseDateOnlyInput(req.body?.dueDate, 'dueDate');
    if (dueDateInput.error) return res.status(400).json({ error: dueDateInput.error });
    const dueDate = dueDateInput.date || etDateString();
    const perVisit = Math.round((amount / visitCount) * 100) / 100;
    const invoiceNotes = [
      `Annual prepaid ${coverageServiceType}.`,
      `Covers ${visitCount} service application${visitCount === 1 ? '' : 's'} from ${termStart} through ${termEnd}.`,
      `Payment of this invoice will automatically mark those scheduled visits prepaid.`,
      note,
    ].filter(Boolean).join('\n');

    // Charge-in-person (Tap to Pay) mints the invoice and creates the payment_pending
    // term up front, exactly like the send path but WITHOUT delivering a pay link —
    // the operator collects on the spot. The term reserves coverage + suppresses
    // billing immediately; the webhook flips it active on payment, and an aborted
    // charge is cleaned up by voiding the invoice (which cancels the term). Rejected
    // for payer-billed customers below (their invoices can't be tendered in person).
    const chargeInPerson = req.body?.chargeInPerson === true;
    // Open estimate-deposit balance (e.g. restored when a prior prepay invoice
    // was voided) can apply to this invoice — a paid deposit credits the
    // FIRST invoice and any remainder rolls to subsequent ones; this flow
    // previously skipped the ledger, so operators hand-netted the deposit
    // into the typed amount and the ledger credit stranded. STRICT double
    // opt-in (Codex round-2): the credit applies only when the caller sends
    // applyDepositCredit === true AND names the estimate whose ledger it saw
    // in the preview (depositCreditEstimateId) — an omitted field (stale
    // admin tab, old payload) means NO credit, so the server can never
    // subtract a credit the operator never saw. The operator enters the FULL
    // plan amount; create() appends the negative credit line (capped against
    // its own after-tax total, skipped for payer-billed invoices) and
    // consumption below must match the applied figure exactly or the whole
    // mint rolls back — same contract as the estimate-accept path.
    const applyDepositCredit = req.body?.applyDepositCredit === true;
    const requestedCreditEstimateId = cleanOptionalText(req.body?.depositCreditEstimateId) || null;
    const InvoiceService = require('../services/invoice');
    const AnnualPrepayRenewals = require('../services/annual-prepay-renewals');
    const { pendingDepositCredit, consumeDepositCredit } = require('../services/estimate-deposits');
    let invoice;
    let term = null;
    let appliedDepositCredit = 0;
    let depositCreditEstimateId = null;
    let settledByDepositCredit = false;
    const {
      allowOverlap,
      propertyId: requestedPropertyId,
      scheduledServiceId: requestedScheduledServiceId,
    } = readAnnualPrepayScopeRequest(req.body);
    await db.transaction(async (trx) => {
      await trx.raw(
        'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
        ['property-preferences', String(customer.id)],
      );
      await lockAndAssertNoAnnualPrepayOverlap(
        trx, customer.id, termStart, allowOverlap,
        'Customer already has an annual prepay term through',
      );
      const prepayScope = await require('../services/estimate-manual-acceptance').assertCustomer360NoConflictingPlanForPrepay(trx, {
        customerId: customer.id,
        coverageServiceType,
        propertyId: requestedPropertyId,
        scheduledServiceId: requestedScheduledServiceId,
        acquirePropertyLock: false,
      });
      // The credit consumes ONLY the estimate the operator was shown in the
      // preview banner (echoed back as depositCreditEstimateId) — never a
      // server-side pick, so an unrelated job's rolled-forward deposit can't
      // be silently redirected onto the prepay (Codex round-2). Validation
      // fails CLOSED (409, mint aborted): minting gross when the operator
      // expected net silently un-nets the invoice they approved. The ledger
      // read failing also aborts, like the accept path.
      let pendingCredit = null;
      if (applyDepositCredit) {
        const unavailable = (message) => {
          const err = new Error(message);
          err.depositCreditUnavailable = true;
          return err;
        };
        if (!requestedCreditEstimateId) {
          throw unavailable('applyDepositCredit requires depositCreditEstimateId (the estimate shown in the preview). Refresh and retry.');
        }
        const creditEstimate = await trx('estimates')
          .where({ id: requestedCreditEstimateId, customer_id: customer.id })
          .first('id');
        if (!creditEstimate) {
          throw unavailable('The deposit-credit estimate does not belong to this customer. Refresh and retry.');
        }
        const credit = await pendingDepositCredit(requestedCreditEstimateId, trx);
        if (!credit) {
          throw unavailable('The deposit credit is no longer available (consumed or refunded since the preview). Refresh and retry.');
        }
        // The live balance must match what the operator approved in the
        // preview TO THE CENT (Codex round-3): a partial refund/consume
        // between preview and submit can leave the balance positive but
        // different, which would silently mint a different net than the
        // modal showed. Echo the previewed cents and 409 on any drift.
        const previewCents = Math.round(Number(req.body?.depositCreditAmount) * 100);
        if (!Number.isFinite(previewCents) || previewCents <= 0) {
          throw unavailable('applyDepositCredit requires depositCreditAmount (the credit shown in the preview). Refresh and retry.');
        }
        if (Math.round(Number(credit.amount) * 100) !== previewCents) {
          throw unavailable(`The deposit credit changed since the preview (previewed $${(previewCents / 100).toFixed(2)}, now $${Number(credit.amount).toFixed(2)}). Refresh and retry.`);
        }
        pendingCredit = { ...credit, estimateId: requestedCreditEstimateId };
      }
      invoice = await InvoiceService.create({
        database: trx,
        customerId: customer.id,
        title: `${coverageServiceType} - Annual Prepay`,
        lineItems: [
          {
            description: `${coverageServiceType} - ${visitCount} prepaid application${visitCount === 1 ? '' : 's'}`,
            quantity: 1,
            unit_price: amount,
            category: 'Annual prepay',
          },
          ...(setupFeeAmount > 0 ? [{
            description: 'Bait Station Setup — one-time setup fee',
            quantity: 1,
            unit_price: setupFeeAmount,
            category: 'Setup fee',
          }] : []),
        ],
        notes: invoiceNotes,
        dueDate,
        ...(pendingCredit
          ? { depositCredit: { amount: pendingCredit.amount, estimateId: pendingCredit.estimateId } }
          : {}),
      });
      // Consume exactly what create() applied (it caps the request; payer-billed
      // invoices apply 0 and the ledger stays untouched). A mismatch means the
      // ledger moved under us — roll the whole mint back rather than leave a
      // credit line without dollar-for-dollar ledger backing.
      // Server-trusted setup: re-derived from the persisted anchor (must be
      // this customer's), ledgered against this prepay, and the series
      // parent's per-application claim retired — the same service step the
      // on-site switch and the secure-plan prepay run (codex #3591 r36 P1).
      if (!(setupFeeAmount > 0)) {
        // TOCTOU guard (codex #3591 r48 local P0): the zero/omitted-setup
        // derivation ran BEFORE this transaction — a refund restoring a
        // claim, or the account losing its waiving family, in the gap would
        // mint the prepaid year without the required setup. Re-derive under
        // the mint and abort on drift (409, like the positive path).
        const owedNow = await require('../services/secure-appointment-plans')
          .findDirectRodentSetupObligationForCoverage(trx, { customerId: customer.id, coverageServiceType });
        if (owedNow) {
          const driftErr = new Error(`This customer's ${coverageServiceType} series now owes a $${owedNow.amount.toFixed(2)} bait-station setup — refresh and retry so it rides the prepay invoice.`);
          driftErr.switchConflict = true;
          throw driftErr;
        }
      }
      if (setupFeeAmount > 0) {
        const plans = require('../services/secure-appointment-plans');
        if (setupScheduledServiceId) {
          await plans.retirePrepayOnBookSetupClaim(trx, {
            customerId: customer.id,
            scheduledServiceId: setupScheduledServiceId,
            invoiceId: invoice.id,
            amount: setupFeeAmount,
          });
        } else {
          // No root yet (new rodent prepay, codex #3591 r41 P1): derive from
          // the coverage family under this transaction; ledgered anchor-less.
          await plans.retireCoverageOnlySetupClaim(trx, {
            customerId: customer.id,
            coverageServiceType,
            invoiceId: invoice.id,
            amount: setupFeeAmount,
          });
        }
      }
      appliedDepositCredit = Number(invoice?.applied_deposit_credit) || 0;
      // The setup line's share of the GROSS year (invoice.total is already
      // net of the deposit credit create() applied — a net ratio undersizes
      // the share and, on a fully-settled invoice, folds the whole setup
      // into coverage; codex #3591 r29 P1). Tax-proportional.
      const grossInvoiceTotal = Number(invoice.total) + appliedDepositCredit;
      const setupShareOfTotal = setupFeeAmount > 0 && (amount + setupFeeAmount) > 0
        ? Math.round((grossInvoiceTotal * (setupFeeAmount / (amount + setupFeeAmount))) * 100) / 100
        : 0;
      // A requested credit that create() DECLINED to apply (customer flipped to
      // payer-billed between preview and submit — create() zeroes deposit
      // credit on payer invoices) must NOT mint the gross invoice the operator
      // never approved; 409 and abort instead of silently sending it (Codex
      // round-3). Rolls back inside the transaction like the reads above.
      if (pendingCredit && !(appliedDepositCredit > 0)) {
        const err = new Error('This customer is now billed to a third party, so the deposit credit could not be applied. Refresh and retry.');
        err.depositCreditUnavailable = true;
        throw err;
      }
      if (appliedDepositCredit > 0) {
        depositCreditEstimateId = pendingCredit.estimateId;
        const allocated = await consumeDepositCredit({
          estimateId: pendingCredit.estimateId,
          amount: appliedDepositCredit,
          invoiceId: invoice.id,
          trx,
        });
        if (Math.round(allocated * 100) !== Math.round(appliedDepositCredit * 100)) {
          throw new Error(`deposit allocation mismatch on annual prepay invoice (applied ${appliedDepositCredit}, allocated ${allocated})`);
        }
      }
      // Credit >= the after-tax total settles the invoice outright: create()
      // capped the credit to the total, so nothing is left for Stripe /
      // Tap-to-Pay to collect and no payment webhook will EVER fire — an
      // unpaid $0 invoice would strand the term in payment_pending while
      // blocking later prepay coverage (Codex P2). Flip it paid here (the
      // deposit dollars were already collected and recorded when the deposit
      // was paid) and run the payment sync after commit, mirroring the
      // dispatch prepaid-credit path.
      settledByDepositCredit = appliedDepositCredit > 0 && !(Number(invoice.total) > 0);
      if (settledByDepositCredit) {
        const [settled] = await trx('invoices')
          .where({ id: invoice.id })
          .update({
            // 'prepaid' + paid_at — NOT 'paid', NOT payment_recorded_at
            // (Codex round-2): paid_at is what activates the term
            // (invoiceTermStatus), while 'prepaid' with no payments row and
            // no payment_recorded_at is the one settled state
            // assertInvoiceVoidable + the void money-guard accept — so an
            // operator can still void this invoice, which restores the
            // deposit ledger (restoreDepositCreditForVoidedInvoice) and
            // cancels the term. 'paid'/payment_recorded_at would weld the
            // credit to a possibly-unwanted term with no in-app undo.
            status: 'prepaid',
            paid_at: trx.fn.now(),
            payment_method: 'deposit_credit',
            updated_at: trx.fn.now(),
          })
          .returning('*');
        if (settled) invoice = { ...invoice, ...settled };
      }

      // Payer-billed customers can't be charged in person: NET third-party invoices
      // accrue to a payer statement, and due-on-receipt Bill-To invoices carry a
      // payer_id (the terminal handoff rejects any payer_id — a tech must not collect
      // the AP's invoice from the service-recipient flow). Block on EITHER payer field
      // before committing; the operator sends the invoice instead (the term below
      // suppresses billing meanwhile). Re-read the persisted row because the payer
      // accrual/stamp is applied after the insert, so create()'s return may omit them.
      if (chargeInPerson) {
        const minted = await trx('invoices').where({ id: invoice.id }).first('payer_statement_id', 'payer_id');
        if (minted?.payer_statement_id || minted?.payer_id) {
          const err = new Error("Charge in person isn't available for payer-billed customers — send the invoice instead.");
          err.chargeInPersonPayerBlocked = true;
          throw err;
        }
      }

      // Create the payment_pending term up front for BOTH paths (charge-in-person
      // only differs by skipping delivery). The term reserves the coverage window
      // (the overlap lock above dedupes concurrent mints) and suppresses monthly
      // billing while unpaid; the webhook flips it active on payment, and an aborted
      // in-person charge is cleaned up by voiding the invoice (which cancels it).
      const termPrepayAmount = Math.round((Number(invoice.total) + appliedDepositCredit - setupShareOfTotal) * 100) / 100;
      // Annual rate review (GATE_RATE_REVIEW): a renewal of a term carrying a
      // noticed successor amount records exactly that amount ("notified
      // amount is the charged amount") unless the operator confirms a
      // different one (acknowledgeNoticedAmount). Compared with what this
      // term records — after tax, minus the setup — never the request.
      const noticedInTrx = await noticedRenewalAmountConflictFor(customer.id, termPrepayAmount, { coverageServiceType, termStart, visitCount, trx });
      if (noticedInTrx && req.body?.acknowledgeNoticedAmount !== true) throw noticedRenewalAmountError(noticedInTrx);
      if (noticedInTrx) {
        await require('../services/rate-review-apply').recordNoticedAmountOverride(trx, { customerId: customer.id, conflict: noticedInTrx, adminUserId: req.technicianId || null, adminName: req.technician?.name || null, source: 'customer360_annual_prepay_invoice', invoiceId: invoice.id });
      }
      term = await AnnualPrepayRenewals.createTermForAnnualPrepay({
        customerId: customer.id,
        prepayInvoiceId: invoice.id,
        planLabel,
        monthlyRate: Math.round((amount / 12) * 100) / 100,
        // Store what the customer actually pays for the YEAR (commercial
        // invoices add county tax via InvoiceService.create), not the pretax
        // request amount — applyPrepaidCoverageForTerm splits prepay_amount
        // across the covered visits, so a pretax value would leave the tax
        // portion uncredited and make the coverage ledger disagree with the
        // invoice/payment total. GROSS of any deposit credit, mirroring the
        // estimate-accept path: the deposit is prior payment toward the same
        // year, so the net invoice total alone would understate the plan by
        // the deposit.
        // Minus the setup line's share of the total (tax-proportional): the
        // one-time setup is not coverage and must not be split across visits.
        prepayAmount: termPrepayAmount,
        termStart,
        termEnd,
        coverageServiceType,
        coverageVisitCount: visitCount,
        coverageCadence,
        firstVisitDate,
        firstVisitWindowStart,
        propertyId: prepayScope?.targetPropertyId || requestedPropertyId || null,
        seriesRootId: prepayScope?.targetSeriesRootId || null,
        conn: trx,
      });
      if (!term) throw new Error('Annual prepay term could not be created');

      await trx('activity_log').insert({
        customer_id: customer.id,
        action: 'annual_prepay_invoice_created',
        description: `Annual prepay invoice ${invoice.invoice_number} created for ${coverageServiceType}: $${amount.toFixed(2)} covering ${visitCount} visit(s)`
          + (appliedDepositCredit > 0 ? ` ($${appliedDepositCredit.toFixed(2)} deposit credit applied)` : '')
          + (chargeInPerson ? ' (charge in person — term activates on payment)' : ''),
        metadata: JSON.stringify({
          invoice_id: invoice.id,
          invoice_number: invoice.invoice_number,
          annual_prepay_term_id: term?.id || null,
          applied_deposit_credit: appliedDepositCredit,
          deposit_credit_estimate_id: depositCreditEstimateId,
          charge_in_person: chargeInPerson,
          coverage_service_type: coverageServiceType,
          coverage_visit_count: visitCount,
          coverage_cadence: coverageCadence,
          per_visit_amount: perVisit,
          term_start: termStart,
          term_end: termEnd,
        }),
      }).catch((err) => logger.warn(`[customers:annual-prepay-invoice] activity_log insert failed: ${err.message}`));
    });

    // A credit-settled invoice has no webhook behind it — run the payment
    // sync directly so the term activates and coverage stamps. Best-effort:
    // the daily covered-term sweep is the recovery net (same contract as the
    // dispatch prepaid-credit path).
    if (settledByDepositCredit) {
      try {
        await AnnualPrepayRenewals.syncTermForInvoicePayment(invoice);
      } catch (err) {
        logger.warn(`[customers:annual-prepay-invoice] term sync after deposit-credit settle failed for ${invoice.id}: ${err.message}`);
      }
    }

    let delivery = null;
    // Nothing to collect on a credit-settled invoice — never send a pay link
    // for $0 due.
    if (!chargeInPerson && !settledByDepositCredit) {
      try {
        delivery = await InvoiceService.sendViaSMSAndEmail(invoice.id, { operatorInitiated: true, holdExempt: 'operator' });
      } catch (err) {
        delivery = { ok: false, error: err.message };
        logger.warn(`[customers:annual-prepay-invoice] send failed for ${invoice.id}: ${err.message}`);
      }
    }
    if (deliverySettledLiveCredit(delivery)) {
      // Codex round-8 audit P1 (#4131): the live send-time credit
      // application can settle the invoice even when the upfront
      // settledByDepositCredit check (computed before the send) said
      // otherwise — ok: true, but NOTHING was delivered. Reuse the same
      // flag so the response never manufactures a pay link for an
      // invoice that already has nothing due.
      settledByDepositCredit = true;
    }

    const payUrl = settledByDepositCredit ? null : (delivery?.payUrl || await shortenOrPassthrough(`${publicPortalUrl()}/pay/${invoice.token}`, {
      kind: 'invoice',
      entityType: 'invoices',
      entityId: invoice.id,
      customerId: customer.id,
      codePrefix: invoiceShortCodePrefix(invoice),
    }));

    await auditCustomerMutation(req, 'customer.annual_prepay.invoice_send', customer.id, {
      invoiceId: invoice.id,
      invoiceNumber: invoice.invoice_number,
      annualPrepayTermId: term?.id || null,
      chargeInPerson,
      appliedDepositCredit,
      depositCreditEstimateId,
      amount,
      serviceType: coverageServiceType,
      visitCount,
      coverageCadence,
      termStart,
      termEnd,
      deliveryOk: !!delivery?.ok,
    }, true);

    res.status(201).json({
      success: true,
      invoice: {
        ...invoice,
        payUrl,
      },
      appliedDepositCredit,
      settledByDepositCredit,
      annualPrepayTerm: term ? mapAnnualPrepayTerm(term) : null,
      delivery,
      ...(overlapWarning ? { warnings: [overlapWarning] } : {}),
    });
  } catch (err) {
    const conflict = annualPrepayConflictPayload(err);
    if (conflict) return res.status(409).json(conflict);
    if (err && err.noticedRenewalAmount) return res.status(409).json(err.noticedRenewalAmount);
    if (err && err.chargeInPersonPayerBlocked) return res.status(400).json({ error: err.message });
    if (err && err.depositCreditUnavailable) return res.status(409).json({ error: err.message });
    if (err && err.switchConflict) return res.status(409).json({ error: err.message });
    next(err);
  }
});

// POST /api/admin/customers/:id/annual-prepay - record a 12-month prepay that
// has already been collected, create the paid invoice, and activate/extend the
// annual prepay term used by renewal alerts and Customer 360.
router.post('/:id/annual-prepay', requireAdmin, async (req, res, next) => {
  try {
    const customer = await db('customers').where({ id: req.params.id }).whereNull('deleted_at').first();
    if (!customer) return res.status(404).json({ error: 'Customer not found' });

    const hasAnnualTerms = await db.schema.hasTable('annual_prepay_terms');
    if (!hasAnnualTerms) {
      return res.status(500).json({ error: 'Annual prepay terms table is not available' });
    }

    const parsedAmount = parseAnnualPrepayAmount(req.body?.amount);
    if (parsedAmount.error) return res.status(400).json({ error: parsedAmount.error });
    const amount = parsedAmount.amount;

    const parsedVisitCount = parseAnnualPrepayVisitCount(req.body?.visitCount ?? 4);
    if (parsedVisitCount.error) return res.status(400).json({ error: parsedVisitCount.error });
    const visitCount = parsedVisitCount.visitCount;

    const coverageCadence = cleanOptionalText(req.body?.coverageCadence || req.body?.cadence) || null;
    const coverageServiceType = cleanOptionalText(req.body?.serviceType) || 'Quarterly Pest Control';
    // Lawn rounds is the lawn plan's own calendar: refuse it for any other
    // service before anything is written (Codex #7008 r6).
    const lawnRoundsRefusal = require('../services/prepay-cadence').lawnRoundsCoverageError(coverageCadence, coverageServiceType);
    if (lawnRoundsRefusal) return res.status(400).json(lawnRoundsRefusal);
    const planLabel = cleanOptionalText(req.body?.planLabel) || `${coverageServiceType} Annual Prepay`;
    // Retired-for-sale plans prepay only for a customer already on that plan
    // (annualPrepayRetiredPlanLabels — the effective count/cadence included).
    {
      const notHeldRetired = await require('../services/service-library').retiredServicesNotHeldBy({
        customerId: req.params.id,
        serviceTypes: annualPrepayRetiredPlanLabels({ coverageServiceType, planLabel, coverageCadence, visitCount }),
      });
      if (notHeldRetired.length) {
        return res.status(409).json({
          error: `${notHeldRetired.map((r) => r.name).join(', ')} is retired for new sales and this customer is not on that plan.`,
          code: 'RETIRED_SERVICE_NOT_SELLABLE',
        });
      }
    }

    const method = cleanText(req.body?.method || 'card_present').toLowerCase();
    if (!ANNUAL_PREPAY_PAYMENT_METHODS.has(method)) {
      return res.status(400).json({
        error: `method must be one of: ${Array.from(ANNUAL_PREPAY_PAYMENT_METHODS).join(', ')}`,
      });
    }

    // The recorded-collected lane carries the SAME setup lifecycle as the
    // draft mint (codex #3591 r50 P1): a direct non-member rodent series'
    // prepaid term suppresses completion billing, so the $99 must ride this
    // paid invoice as its own line and be ledgered/retired — or it is
    // silently lost. Omission is not a waiver: derive, refuse 409 with the
    // figure + anchor, dialog re-submits.
    const collectedSetupRaw = req.body?.setupFeeAmount;
    const collectedSetupInput = collectedSetupRaw === undefined || collectedSetupRaw === null ? 0 : Number(collectedSetupRaw);
    if (!Number.isFinite(collectedSetupInput) || collectedSetupInput < 0
      || Math.abs(collectedSetupInput * 100 - Math.round(collectedSetupInput * 100)) > 1e-6) {
      return res.status(400).json({ error: 'setupFeeAmount must be a non-negative amount in whole cents' });
    }
    const collectedSetupFee = Math.round(collectedSetupInput * 100) / 100;
    const collectedSetupAnchor = cleanOptionalText(req.body?.scheduledServiceId) || null;
    if (!(collectedSetupFee > 0)) {
      let owed;
      try {
        owed = await require('../services/secure-appointment-plans')
          .findDirectRodentSetupObligationForCoverage(db, { customerId: customer.id, coverageServiceType });
      } catch (lookupErr) {
        if (lookupErr.switchConflict) {
          return res.status(409).json({ error: lookupErr.message, setupFeeRequired: true, ambiguousSetupSeries: lookupErr.ambiguousSetupSeries || null });
        }
        logger.warn(`[customers:annual-prepay] rodent setup obligation lookup failed for ${customer.id}: ${lookupErr.message}`);
        return res.status(503).json({ error: 'Could not confirm whether this series owes a bait-station setup — retry in a moment.' });
      }
      if (owed) {
        return res.status(409).json({
          error: `This customer's ${coverageServiceType} series owes a $${owed.amount.toFixed(2)} bait-station setup (non-member) — the collected total must include it as its own line.`,
          setupFeeRequired: true,
          setupFeeAmount: owed.amount,
          scheduledServiceId: owed.anchorId ? String(owed.anchorId) : null,
        });
      }
    }

    const activeTerm = await db('annual_prepay_terms')
      .where({ customer_id: customer.id })
      .where(annualPrepayOverlapStatusClause())
      .orderBy('term_end', 'desc')
      .first();

    const termStartInput = parseDateOnlyInput(req.body?.termStart, 'termStart');
    if (termStartInput.error) return res.status(400).json({ error: termStartInput.error });
    const termStart = termStartInput.date || defaultAnnualPrepayTermStart(activeTerm);

    const termEndInput = parseDateOnlyInput(req.body?.termEnd, 'termEnd');
    if (termEndInput.error) return res.status(400).json({ error: termEndInput.error });
    const termEnd = termEndInput.date || addMonthsDateOnly(termStart, 12);
    if (!termEnd || termEnd <= termStart) {
      return res.status(400).json({ error: 'termEnd must be after termStart' });
    }

    const activeTermEnd = dateOnlyForApi(activeTerm?.term_end);
    if (activeTermEnd && termStart <= activeTermEnd && req.body?.allowOverlap !== true) {
      return res.status(409).json({
        error: `Customer already has an active annual prepay term through ${activeTermEnd}. Use a start date after ${activeTermEnd}.`,
        activeTermId: activeTerm.id,
        activeTermEnd,
      });
    }

    const reference = cleanOptionalText(req.body?.reference);
    const note = cleanOptionalText(req.body?.note);

    // DELIBERATELY NO estimate provenance/claim here: closing an estimate is
    // an ACCEPTANCE, and acceptance belongs to the canonical converter
    // (conversion, deposits, group follow-ups, lead pipeline). The
    // estimate-derived prefill is suggestion-only; linking the term to its
    // estimate is a follow-up that extends the manual-acceptance mechanism
    // rather than growing a parallel accept path on this recording route.
    const recordedBy = req.technician?.name || req.technician?.email || req.technicianId || 'admin';
    const invoiceNotes = [
      'Created from Customer 360 annual prepay.',
      `Annual prepaid ${coverageServiceType}.`,
      `Covers ${visitCount} service application${visitCount === 1 ? '' : 's'} from ${termStart} through ${termEnd}.`,
      `Payment already collected via ${method.replace(/_/g, ' ')}.`,
      reference ? `Reference: ${reference}.` : null,
      note ? `Note: ${note}` : null,
    ].filter(Boolean).join('\n');

    const InvoiceService = require('../services/invoice');
    const ReceiptDeliveryQueue = require('../services/receipt-delivery-queue');
    const sendReceipt = require('../config/feature-gates').gates.recordedAnnualPrepayReceipt;
    let result;
    const {
      allowOverlap,
      propertyId: requestedPropertyId,
      scheduledServiceId: requestedScheduledServiceId,
    } = readAnnualPrepayScopeRequest(req.body);
    await db.transaction(async (trx) => {
      await trx.raw(
        'SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))',
        ['property-preferences', String(customer.id)],
      );
      await lockAndAssertNoAnnualPrepayOverlap(
        trx, customer.id, termStart, allowOverlap,
        'Customer already has an active annual prepay term through',
      );
      const prepayScope = await require('../services/estimate-manual-acceptance').assertCustomer360NoConflictingPlanForPrepay(trx, {
        customerId: customer.id,
        coverageServiceType,
        propertyId: requestedPropertyId,
        scheduledServiceId: requestedScheduledServiceId,
        acquirePropertyLock: false,
      });
      // Fee-free TOCTOU guard under the trx (same posture as the draft
      // mint, codex #3591 r48/r50): a claim restored or a waiving family
      // lost in the gap must abort, not mint coverage-only.
      if (!(collectedSetupFee > 0)) {
        const owedNow = await require('../services/secure-appointment-plans')
          .findDirectRodentSetupObligationForCoverage(trx, { customerId: customer.id, coverageServiceType });
        if (owedNow) {
          const driftErr = new Error(`This customer's ${coverageServiceType} series now owes a $${owedNow.amount.toFixed(2)} bait-station setup — refresh and retry so it rides the recorded prepay.`);
          driftErr.switchConflict = true;
          throw driftErr;
        }
      }
      // The entered amount is the COLLECTED TOTAL (codex #3591 r51 P1):
      // the setup rides INSIDE it as its own line, never on top — coverage
      // is the remainder.
      const collectedCoverage = collectedSetupFee > 0
        ? Math.round((amount - collectedSetupFee) * 100) / 100
        : amount;
      if (!(collectedCoverage > 0)) {
        const coverageErr = new Error(`The collected total ($${amount.toFixed(2)}) must exceed the $${collectedSetupFee.toFixed(2)} bait-station setup it includes.`);
        coverageErr.switchConflict = true;
        throw coverageErr;
      }
      const invoice = await InvoiceService.create({
        database: trx,
        customerId: customer.id,
        // Annual prepay is created and PAID in this same transaction (below), so
        // it must never accrue to a payer's open statement — accruing an
        // already-collected invoice would keep it in the statement total and
        // double-bill it at settlement.
        skipAccrual: true,
        title: `${coverageServiceType} - Annual Prepay`,
        lineItems: [{
          description: `${coverageServiceType} - ${visitCount} prepaid application${visitCount === 1 ? '' : 's'}`,
          quantity: 1,
          unit_price: collectedCoverage,
          category: 'Annual prepay',
        },
        ...(collectedSetupFee > 0 ? [{
          description: 'Bait Station Setup — one-time setup fee',
          quantity: 1,
          unit_price: collectedSetupFee,
          category: 'Setup fee',
        }] : [])],
        notes: invoiceNotes,
        dueDate: termStart,
      });

      const [updatedInvoice] = await trx('invoices')
        .where({ id: invoice.id })
        .update({
          status: 'paid',
          paid_at: trx.fn.now(),
          payment_method: method,
          payment_reference: reference,
          payment_recorded_by: recordedBy,
          payment_recorded_at: trx.fn.now(),
          updated_at: trx.fn.now(),
        })
        .returning('*');
      if (!updatedInvoice) throw new Error('Annual prepay invoice could not be marked paid');

      // Server-trusted setup on the recorded lane too (codex #3591 r50 P1):
      // re-derive from the anchor (or the coverage family when none exists
      // yet), ledger the claim against this paid prepay, retire any stamp.
      if (collectedSetupFee > 0) {
        const plans = require('../services/secure-appointment-plans');
        if (collectedSetupAnchor) {
          await plans.retirePrepayOnBookSetupClaim(trx, {
            customerId: customer.id,
            scheduledServiceId: collectedSetupAnchor,
            invoiceId: updatedInvoice.id,
            amount: collectedSetupFee,
          });
        } else {
          await plans.retireCoverageOnlySetupClaim(trx, {
            customerId: customer.id,
            coverageServiceType,
            invoiceId: updatedInvoice.id,
            amount: collectedSetupFee,
          });
        }
      }
      // The setup line's tax-proportional share of the PAID total never
      // enters the coverage basis the term slices across visits.
      const collectedSetupShare = collectedSetupFee > 0 && amount > 0
        ? Math.round((Number(updatedInvoice.total) * (collectedSetupFee / amount)) * 100) / 100
        : 0;
      const AnnualPrepayRenewals = require('../services/annual-prepay-renewals');
      const termPrepayAmount = Math.round((Number(updatedInvoice.total) - collectedSetupShare) * 100) / 100;
      // Annual rate review (GATE_RATE_REVIEW): a renewal of a term carrying a
      // noticed successor amount records exactly that amount ("notified
      // amount is the charged amount") unless the operator confirms a
      // different one (acknowledgeNoticedAmount). Compared with what this
      // term records — after tax, minus the setup — never the request.
      const noticedInTrx = await noticedRenewalAmountConflictFor(customer.id, termPrepayAmount, { coverageServiceType, termStart, visitCount, trx });
      if (noticedInTrx && req.body?.acknowledgeNoticedAmount !== true) throw noticedRenewalAmountError(noticedInTrx);
      if (noticedInTrx) {
        await require('../services/rate-review-apply').recordNoticedAmountOverride(trx, { customerId: customer.id, conflict: noticedInTrx, adminUserId: req.technicianId || null, adminName: req.technician?.name || null, source: 'customer360_annual_prepay', invoiceId: updatedInvoice.id });
      }
      const term = await AnnualPrepayRenewals.createTermForAnnualPrepay({
        customerId: customer.id,
        prepayInvoiceId: updatedInvoice.id,
        planLabel,
        monthlyRate: Number(customer.monthly_rate || 0) || Math.round((collectedCoverage / 12) * 100) / 100,
        // Match the recorded payment (inserted below as updatedInvoice.total) and
        // the coverage ledger: commercial invoices add county tax, so the pretax
        // request amount would under-credit the prepaid visits. Coverage
        // money only — the setup share is carved out.
        prepayAmount: termPrepayAmount,
        termStart,
        termEnd,
        coverageServiceType,
        coverageVisitCount: visitCount,
        coverageCadence,
        propertyId: prepayScope?.targetPropertyId || requestedPropertyId || null,
        seriesRootId: prepayScope?.targetSeriesRootId || null,
        conn: trx,
      });
      if (!term) throw new Error('Annual prepay term could not be activated');

      const [payment] = await trx('payments').insert({
        customer_id: customer.id,
        amount: Number(updatedInvoice.total),
        status: 'paid',
        description: `Invoice ${updatedInvoice.invoice_number} - annual prepay (${method.replace(/_/g, ' ')})`,
        payment_date: etDateString(),
        metadata: JSON.stringify({
          invoice_id: updatedInvoice.id,
          annual_prepay_term_id: term.id,
          source: 'customer360_annual_prepay',
          method,
          reference: reference || null,
          term_start: termStart,
          term_end: termEnd,
          coverage_service_type: coverageServiceType,
          coverage_visit_count: visitCount,
          coverage_cadence: coverageCadence,
        }),
      }).returning('*');

      await trx('activity_log').insert({
        customer_id: customer.id,
        action: 'annual_prepay_recorded',
        description: `Annual prepay recorded for ${coverageServiceType}: $${Number(updatedInvoice.total).toFixed(2)} covering ${visitCount} visit(s) via ${method.replace(/_/g, ' ')}`,
        metadata: JSON.stringify({
          invoice_id: updatedInvoice.id,
          invoice_number: updatedInvoice.invoice_number,
          annual_prepay_term_id: term.id,
          payment_id: payment?.id || null,
          coverage_service_type: coverageServiceType,
          coverage_visit_count: visitCount,
          coverage_cadence: coverageCadence,
          term_start: termStart,
          term_end: termEnd,
        }),
      }).catch((err) => logger.warn(`[customers:annual-prepay] activity_log insert failed: ${err.message}`));

      if (sendReceipt) {
        // Persist delivery with the payment so a restart cannot lose its receipt.
        await ReceiptDeliveryQueue.enqueueReceiptDelivery({
          invoiceId: updatedInvoice.id,
          source: 'customer360_annual_prepay',
          // Recording a past payment does not prove the customer acted now.
          customerInitiated: false,
          database: trx,
        });
      }
      result = { invoice: updatedInvoice, term, payment };
    });

    if (sendReceipt) ReceiptDeliveryQueue.scheduleReceiptDeliveryDrain({ delayMs: 3000, limit: 5 });

    // A cash/check annual prepay is the customer paying — same automatic-
    // clear contract as every other receipt path. The helper owns the rules
    // (reason gate, causality, locking); settlement moment is NOW (a human
    // is holding the money). Failure logs — the operator has the button.
    try {
      const { maybeResumeBillingPauseOnPayment } = require('../services/billing-pause');
      await maybeResumeBillingPauseOnPayment(customer.id, {
        paymentIntentId: null,
        source: 'customer360_annual_prepay',
        settledAt: new Date(),
      });
    } catch (pauseErr) {
      logger.warn(`[customers:annual-prepay] billing-pause auto-clear failed: ${pauseErr.message}`);
    }

    await auditCustomerMutation(req, 'customer.annual_prepay.record', customer.id, {
      invoiceId: result.invoice.id,
      invoiceNumber: result.invoice.invoice_number,
      annualPrepayTermId: result.term.id,
      amount: Number(result.invoice.total),
      baseAmount: amount,
      method,
      serviceType: coverageServiceType,
      visitCount,
      coverageCadence,
      termStart,
      termEnd,
    }, true);

    res.status(201).json({
      success: true,
      invoice: result.invoice,
      annualPrepayTerm: {
        id: result.term.id,
        customerId: result.term.customer_id,
        prepayInvoiceId: result.term.prepay_invoice_id,
        planLabel: result.term.plan_label,
        monthlyRate: result.term.monthly_rate != null ? Number(result.term.monthly_rate) : null,
        prepayAmount: result.term.prepay_amount != null ? Number(result.term.prepay_amount) : null,
        termStart: dateOnlyForApi(result.term.term_start),
        termEnd: dateOnlyForApi(result.term.term_end),
        status: result.term.status,
        coverageServiceType: result.term.coverage_service_type || null,
        coverageVisitCount: result.term.coverage_visit_count != null ? Number(result.term.coverage_visit_count) : null,
        coverageCadence: result.term.coverage_cadence || null,
      },
    });
  } catch (err) {
    const conflict = annualPrepayConflictPayload(err);
    if (conflict) return res.status(409).json(conflict);
    if (err && err.noticedRenewalAmount) return res.status(409).json(err.noticedRenewalAmount);
    next(err);
  }
});

// =========================================================================
// POST /api/admin/customers/:id/refund — Refund a Stripe payment
// =========================================================================
router.post('/:id/refund', requireAdmin, async (req, res, next) => {
  try {
    const { paymentId, amount, reason } = req.body;
    if (!paymentId) return res.status(400).json({ error: 'paymentId required' });

    const payment = await db('payments').where({ id: paymentId, customer_id: req.params.id }).first();
    if (!payment) return res.status(404).json({ error: 'Payment not found for this customer' });
    if (amount !== undefined && amount !== null && amount !== '') {
      const refundAmount = parseFloat(amount);
      if (!Number.isFinite(refundAmount) || refundAmount <= 0) {
        return res.status(400).json({ error: 'Refund amount must be greater than 0' });
      }
      if (refundAmount > parseFloat(payment.amount || 0)) {
        return res.status(400).json({ error: 'Refund amount cannot exceed payment amount' });
      }
    }

    await auditCustomerMutation(req, 'customer.payment.refund', req.params.id, {
      paymentId,
      amount: amount || null,
      reason: reason || 'requested_by_customer',
    }, true);
    const StripeService = require('../services/stripe');
    const result = await StripeService.refund(paymentId, { amount, reason: reason || 'requested_by_customer' });
    res.json(result);
  } catch (err) { next(err); }
});

// =========================================================================
// Cancel signup & refund deposit — deposit-stage offboarding orchestration.
// GET returns the confirm-modal preview (what will void/cancel/refund, or
// why the run is blocked); POST executes. The orchestrator re-runs the
// eligibility check itself, so a stale modal can't authorize a stale run.
// =========================================================================
router.get('/:id/cancel-signup', requireAdmin, async (req, res, next) => {
  try {
    const CustomerOffboarding = require('../services/customer-offboarding');
    res.json(await CustomerOffboarding.previewCancelSignup(req.params.id));
  } catch (err) { next(err); }
});

router.post('/:id/cancel-signup', requireAdmin, async (req, res, next) => {
  try {
    const CustomerOffboarding = require('../services/customer-offboarding');
    await auditCustomerMutation(req, 'customer.cancel_signup', req.params.id, {
      reason: cleanOptionalText(req.body?.reason) || 'requested_by_customer',
    }, true);
    const result = await CustomerOffboarding.cancelSignupAndRefundDeposit(req.params.id, {
      actorId: req.technicianId || null,
    });
    res.json({ success: true, ...result });
  } catch (err) {
    if (err.blockers) return res.status(409).json({ error: err.message, blockers: err.blockers });
    next(err);
  }
});

// ─── Cancel plan (cancel-flow C3) ────────────────────────────────────────────
// Admin-side cancellation on the SAME engine the customer portal uses
// (services/admin-cancellation.js). Preview = before/after facts, no writes;
// commit = service_requests row → processor → case → confirmations. Both
// 404 while GATE_CANCEL_FLOW_V2 is off. The Intelligence Bar `cancel_plan`
// tool drives the same service through its own confirm boundary.
function cancelPlanErrorResponse(res, err) {
  if (err && err.status && err.code) {
    return res.status(err.status).json({ error: err.message, code: err.code });
  }
  return null;
}

router.post('/:id/cancel-plan/preview', requireAdmin, async (req, res, next) => {
  try {
    const AdminCancellation = require('../services/admin-cancellation');
    // Body spreads FIRST — the path id is authoritative; a stray customerId
    // in a reused payload must never re-point the preview or the cancel.
    const preview = await AdminCancellation.previewCancelPlan({ ...(req.body || {}), customerId: req.params.id });
    res.json(preview);
  } catch (err) {
    if (cancelPlanErrorResponse(res, err)) return;
    next(err);
  }
});

router.post('/:id/cancel-plan', requireAdmin, async (req, res, next) => {
  try {
    const AdminCancellation = require('../services/admin-cancellation');
    const outcome = await AdminCancellation.commitCancelPlan({
      ...(req.body || {}),
      customerId: req.params.id,
      actor: { type: 'admin', userId: req.technicianId || null },
    });
    res.json({ success: true, ...outcome });
  } catch (err) {
    if (cancelPlanErrorResponse(res, err)) return;
    next(err);
  }
});

// GET /:id/credits — account credit balance + ledger history for Customer 360.
router.get('/:id/credits', requireAdmin, async (req, res, next) => {
  try {
    const customer = await db('customers').where({ id: req.params.id }).first('id');
    if (!customer) return res.status(404).json({ error: 'Customer not found' });
    const [balance, ledger] = await Promise.all([
      CustomerCredit.getBalance(req.params.id),
      CustomerCredit.getLedger(req.params.id, { limit: 100 }),
    ]);
    res.json({ balance: balance || 0, ledger });
  } catch (err) { next(err); }
});

// POST /:id/credits — issue or adjust account credit (Customer 360).
// Body: {
//   amount: number    — non-zero; negative deducts
//   kind:   string     — 'prepayment' | 'goodwill' | 'adjustment'
//   method?: string    — cash/check/zelle/venmo/paypal/other (prepayment only)
//   note?:  string
// }
//
// Revenue recognition (owner decision 2026-06-17): cash arrives as a
// `prepayment` — that books a paid `payments` row HERE, at receipt, so it
// counts as collected/taxable once. `goodwill`/`adjustment` are non-cash and
// book NO payments row (they must never inflate revenue/tax). Applying credit
// to an invoice later does NOT re-book revenue (see apply-credit). Referral /
// invoice-application ledger sources are system-driven and not settable here.
// Manual prepayment methods are off-gateway tenders only. `card` is
// deliberately excluded — a card prepayment must go through Stripe (which
// also applies the required card surcharge); booking it as a manual cash-
// style payments row here would grant spendable credit + paid revenue
// without actually collecting the card.
const CREDIT_PAYMENT_METHODS = ['cash', 'check', 'zelle', 'venmo', 'paypal', 'other'];

router.post('/:id/credits', requireAdmin, async (req, res, next) => {
  try {
    const { amount, kind = 'goodwill', method = 'other', note } = req.body || {};
    const delta = Number(amount);
    if (!Number.isFinite(delta) || delta === 0) {
      return res.status(400).json({ error: 'amount must be a non-zero number' });
    }
    if (!['prepayment', 'goodwill', 'adjustment'].includes(kind)) {
      return res.status(400).json({ error: "kind must be 'prepayment', 'goodwill', or 'adjustment'" });
    }
    // A prepayment is money received — it only makes sense as an addition.
    if (kind === 'prepayment' && delta < 0) {
      return res.status(400).json({ error: 'A prepayment must be a positive amount (money received)' });
    }
    if (kind === 'prepayment' && !CREDIT_PAYMENT_METHODS.includes(method)) {
      return res.status(400).json({ error: `method must be one of: ${CREDIT_PAYMENT_METHODS.join(', ')}` });
    }
    const createdBy = req.technician?.name || req.technician?.email || req.technicianId || 'admin';
    // Ledger provenance: adjustments are corrections; prepayment + goodwill
    // are both operator-issued credit ('manual').
    const ledgerSource = kind === 'adjustment' ? 'adjustment' : 'manual';
    const trimmedNote = note ? String(note).slice(0, 1000) : null;
    const ledgerNote = [kind, kind === 'prepayment' ? method : null, trimmedNote]
      .filter(Boolean).join(' · ').slice(0, 1000);

    let result;
    try {
      result = await db.transaction(async (trx) => {
        const movement = await CustomerCredit.postCreditMovement({
          customerId: req.params.id,
          delta,
          source: ledgerSource,
          note: ledgerNote || null,
          createdBy,
        }, trx);

        // Cash-backed prepayment → recognize the money at receipt. No
        // invoice link yet (the credit is held until applied). Matches the
        // off-gateway payments-ledger convention (null processor).
        if (kind === 'prepayment') {
          await trx('payments').insert({
            customer_id: req.params.id,
            amount: CustomerCredit.round2(delta),
            status: 'paid',
            description: `Account credit prepayment — ${method}`
              + (trimmedNote ? ` (${trimmedNote.slice(0, 120)})` : ''),
            payment_date: etDateString(),
            metadata: JSON.stringify({ source: 'account_credit_prepayment', method }),
          });
        }

        // Critical audit inside the same transaction as the money movement —
        // if it fails, the whole thing rolls back, so a retry can't duplicate
        // the credit/revenue (the operator never sees a committed-but-errored
        // state).
        await auditCustomerMutation(req, 'customer.credit.adjust', req.params.id, {
          amount: CustomerCredit.round2(delta),
          kind,
          method: kind === 'prepayment' ? method : null,
          balance_after: movement.balanceAfter,
          note: trimmedNote,
        }, true, trx);

        return movement;
      });
    } catch (err) {
      if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
      throw err;
    }

    // A cash-backed PREPAYMENT is real money received — same automatic-
    // clear contract. Adjustments/corrections (other kinds) move no cash
    // and must not clear anything.
    if (kind === 'prepayment') {
      try {
        const { maybeResumeBillingPauseOnPayment } = require('../services/billing-pause');
        await maybeResumeBillingPauseOnPayment(req.params.id, {
          paymentIntentId: null,
          source: 'account_credit_prepayment',
          settledAt: new Date(),
        });
      } catch (pauseErr) {
        logger.warn(`[admin-customers] billing-pause auto-clear failed: ${pauseErr.message}`);
      }
    }

    await db('activity_log').insert({
      customer_id: req.params.id,
      action: 'account_credit_adjusted',
      description: `Account credit ${delta >= 0 ? 'added' : 'deducted'} `
        + `$${Math.abs(CustomerCredit.round2(delta)).toFixed(2)} (${kind}`
        + `${kind === 'prepayment' ? ` · ${method}` : ''})`
        + ` — balance $${result.balanceAfter.toFixed(2)} · ${createdBy}`
        + (trimmedNote ? ` — ${trimmedNote.slice(0, 120)}` : ''),
    }).catch((e) => logger.warn(`[admin-customers] credit activity_log insert failed: ${e.message}`));

    res.json({ ok: true, balance: result.balanceAfter, entry: result.entry });
  } catch (err) { next(err); }
});

router._private = {
  SERVICE_CONTACT_SLOT_FIELDS,
  normalizeChangedServiceContacts,
  latestHealthValueRaw,
  customerHealthFilterSchema,
  applyCustomerListFilters,
  CUSTOMER_STAGES,
  SENSITIVE_CUSTOMER_FIELDS,
  annualPrepayTermSetupFeeFallback,
  SCHEDULED_HISTORY_LIMIT,
  customerScheduledHistoryQuery,
  customerScheduledHistory,
  techSafeListRow,
  techSafeListFilters,
  techSafeSort,
  techSafe360Payload,
  TECH_LIST_STRIPPED_FIELDS,
  TECH_360_STRIPPED_KEYS,
  TECH_360_STRIPPED_CUSTOMER_FIELDS,
  TECH_360_STRIPPED_PREFERENCE_FIELDS,
  adminMembershipDailyIdempotencyKey,
  adminMembershipStartIdempotencyKey,
  adminNotificationPrefsDbUpdates,
  addMonthsDateOnly,
  cadenceFromEstimateLine,
  compactServiceContactSlots,
  snapshotServiceContactPatch,
  applyLockedServiceContactCompaction,
  customerSearchTerms,
  defaultAnnualPrepayTermStart,
  hasMembership,
  indexServicesForSchedule,
  isSchedulableOneTimeEstimateLine,
  isValidStage,
  lockAndAssertNoAnnualPrepayOverlap,
  // The status set every annual-prepay overlap check shares — the termite
  // annual plan's installation re-anchor (termite-annual-activation.js)
  // checks a moved window against the same set.
  annualPrepayOverlapStatusClause,
  stageLifecycleStamps,
  mapCustomerListRow,
  servedLastContactDate,
  mapPipelineCustomer,
  membershipDetailsChanged,
  normalizeAdminAddressInput,
  parseAnnualPrepayAmount,
  parseAnnualPrepayVisitCount,
  annualPrepayRetiredPlanLabels,
  deliverySettledLiveCredit,
  scheduleLinesFromEstimate,
  serviceCatalogMatch,
  // Namespace constant for the per-customer annual-prepay term-creation
  // advisory lock (Codex GitHub r4 P1) — exported so a consumer needing to
  // serialize against it (recurring-series-topup's own try-lock in
  // admin-schedule.js) uses the SAME namespace value rather than a second
  // hardcoded 0x4150 that could silently drift from this one.
  ANNUAL_PREPAY_LOCK_NS,
};

router.ensureCustomerAccount = ensureCustomerAccount;
// Same handler as DELETE /:id — see archiveCustomerAsAdmin above.
router.archiveCustomerAsAdmin = archiveCustomerAsAdmin;
router.findAccountByContact = findAccountByContact;
// Canonical membership predicate — consumers (estimate edit-source) must
// classify sentinel tiers (One-Time/Commercial/...) the same way this file
// does rather than re-deriving from raw tier truthiness.
router.hasMembership = hasMembership;

module.exports = router;

// The Intelligence Bar's cards run the SAME handler as PUT /:id without an HTTP request (the admin-invoices.js adapter
// pattern): the handler gets the request fields it reads and a capture response, and the promise resolves the reply it
// would send, { status, json }. An error passed to next() rejects. verifyPlan(trx): re-checks the card inside the
// transaction over the locked customer row and throws preview_changed on any difference. `ib` holds the other
// internal-only request fields a card sets (never HTTP body fields).
function runCustomerUpdateFromBar({ customerId, body, verifyPlan, actor, ib = {} }) {
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(json) { resolve({ status: this.statusCode, json }); return this; },
    };
    const req = {
      params: { id: customerId },
      body,
      technicianId: actor?.technicianId || null,
      ip: null,
      get: () => null,
      ibVerifyPlan: typeof verifyPlan === 'function' ? verifyPlan : null,
      ...ib,
    };
    Promise.resolve(customerUpdateHandler(req, res, reject)).catch(reject);
  });
}

// set_customer_bill_to: only { payerId }, exactly what the customer page's Bill-To select sends. expectedPayerId: the
// Bill-To the card showed (null = the customer pays); the change refuses too if any invoice would move (the card
// promises none).
function setCustomerBillToFromBar({ customerId, payerId, expectedPayerId, verifyPlan, actor }) {
  return runCustomerUpdateFromBar({
    customerId,
    body: { payerId: payerId == null ? '' : String(payerId) },
    verifyPlan,
    actor,
    ib: { ibExpectedPayerId: expectedPayerId == null ? null : String(expectedPayerId), ibExpectNoMove: true },
  });
}
// set_customer_service_contact (IB gap #28): the three service-contact slots' name, phone and email, exactly what the
// customer page's contact editor sends (it posts every slot on every save), plus the relationship the card recorded
// for a slot (roles: role columns, e.g. { service_contact2_role: 'tenant' }), which the page's editor cannot set.
function setServiceContactsFromBar({ customerId, slots, roles, verifyPlan, actor }) {
  return runCustomerUpdateFromBar({ customerId, body: slots, verifyPlan, actor, ib: { ibServiceContactRoles: roles } });
}
module.exports.setCustomerBillToFromBar = setCustomerBillToFromBar;
module.exports.setServiceContactsFromBar = setServiceContactsFromBar;
module.exports.reminder24hField = reminder24hField;
module.exports.lineServiceCatalogMatch = lineServiceCatalogMatch;
