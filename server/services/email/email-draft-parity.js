'use strict';

/**
 * Unified Email Draft Parity Facts — brings unified Email reply drafts
 * (`GATE_EMAIL_UNIFIED_REPLY_CONTEXT=true`) to parity with SMS drafts:
 *   1. Applied-product LABEL FACTS (`sms-label-facts.js`) — verified rainfast &
 *      re-entry sentences frozen on the customer's own performed visit (copy verbatim),
 *      scoped against the dated email thread shown to the model.
 *   2. Booked/last-visit PREP GUIDE (`sms-staff-facts.loadPrepGuideFacts`) — active
 *      customer prep instructions screened through `company-facts-bank.checkFactText`,
 *      scoped to any service family named in the email and supporting the latest
 *      completed service day fallback when no upcoming booking exists.
 *   3. Read-only OPEN APPOINTMENT TIMES (`bookableOfferCustomer` + stored/staff-reviewed
 *      pin ONLY — zero paid geocoding — + `routes/booking._internals.availabilityForPin`,
 *      `paidLookups: false`, `verifiedOnly: true`), formatted with Waves' canonical
 *      2-hour arrival windows.
 *   4. Customer-Safe Local Knowledge (`customer-knowledge-bridge.js`, $0 embeddings).
 *
 * Always placed strictly in the USER-CHANNEL prompt alongside `assembled.factsBlock`
 * (never in `system`). Bounded by a tight 1,500ms budget and always fails soft to empty
 * so an outage never blocks or delays email drafting.
 */

const logger = require('../logger');
const { searchCustomerSafeKnowledge } = require('../customer-knowledge-bridge');
const { etDateString } = require('../../utils/datetime-et');
const { dateOnlyString, formatDateOnly } = require('../../utils/date-only');
const { arrivalWindowRange, formatSmsTimeRange } = require('../../utils/sms-time-format');
const { emailPlainText, stripQuotedAndSignature, ownReplySubject } = require('./email-strip');

const PARITY_TIMEOUT_MS = 1500;
const MAX_PREP_GUIDE_CHARS = 700;
const MAX_OPEN_SLOTS = 3;
const MAX_SLOTS_PER_DAY = 2;
const COMPLETED_SERVICE_HISTORY_LIMIT = 6;
const CLOSED_VISIT_STATUSES = ['cancelled', 'completed', 'skipped', 'no_show', 'rescheduled'];

const LABEL_INTENT_RE = /\b(?:rain|rainfast|wash(?:ed|ing)?\s+off|dry|drying|wet|pets?|dogs?|cats?|kids?|children|toddler|baby|go\s+out(?:side)?|re-?entry|safe\s+for|lawn|spray(?:ed)?|product|chemical|granules|applied|water(?:ing)?\s+after)\b/i;
const PREP_INTENT_RE = /\b(?:prep|prepar\w*|get\s+ready|before\s+(?:the\s+)?(?:visit|service|appointment|tech)|what\s+do\s+i\s+need\s+to\s+do|mow(?:ing)?|unlock|gate|put\s+(?:the\s+)?(?:pets?|dogs?)|instructions?\s+before)\b/i;
const SCHEDULE_INTENT_RE = /\b(?:reschedul\w*|schedul\w*|open\s+times?|availab\w*|next\s+(?:opening|available|slot)|move\s+(?:my|the|our)\s+(?:visit|appointment|service)|change\s+(?:my|the|our)\s+(?:day|time|date|appointment)|book\s+(?:a|an|my)|(?:when|what\s+(?:day|time)s?|how\s+soon)\s+(?:can|could|would|will|is|are)\s+(?:you|someone|somebody|a\s+tech\w*|they)\b|(?:come|get|send\s+(?:someone|somebody|a\s+tech\w*))\s+(?:back\s+)?out|(?:earlier|later|sooner|another|different|better)\s+(?:day|time|date|slot)|as\s+soon\s+as\s+possible|asap)\b/i;
const EXISTING_VISIT_RESCHEDULE_RE = /\b(?:reschedul\w*|move\s+(?:my|the|our)\s+(?:visit|appointment|service|tech)|change\s+(?:my|the|our)\s+(?:day|time|date|appointment|visit)|push\s+(?:my|the|our)\s+(?:visit|appointment)|bump\s+(?:my|the|our)\s+(?:visit|appointment)|different\s+(?:day|time)\s+for\s+(?:my|the|our)\s+(?:visit|appointment))\b/i;

// Non-funnel or specialty work that /book never self-schedules: withhold open times.
const NON_FUNNEL_SERVICE_RE = /\b(?:fleas?|bed\s*bugs?|heat\s+treatment|(?:cock)?roach(?:es)?|wdo|wood\s+destroying|termite\s+(?:treatment|bait|liquid|trench|drill|bond|warranty|renewal)|rodent\s+(?:trapping|exclusion|sanitation|bait)|dead\s+(?:rodent|animal)|fungicide|aeration|dethatch\w*|plugging|top\s*dress\w*|palm\s+injection|misting\s+system|event\s+spray|fogging|wildlife)\b/i;

const EXPLICIT_FUNNEL_PATTERNS = [
  { key: 'pest_control', re: /\b(?:general\s+pest|(?<!\blawn\s)(?<!\brodent\s)pest\s+(?:control|service|treatment|visit|appointment)|perimeter\s+(?:pest|spray|treatment)|bug\s+spray)\b/i },
  { key: 'lawn_care', re: /\b(?:lawn\s+(?:care|service|treatment|visit|program|plan|fertiliz\w*)|turf\s+(?:care|service|treatment)|fertiliz\w*\s+(?:service|visit|appointment)|weed\s+(?:control|treatment))\b/i },
  { key: 'mosquito', re: /\bmosquito(?:e?s)?\s+(?:control|spray|service|treatment|visit|appointment)\b/i },
  { key: 'tree_shrub', re: /\btrees?\s*(?:&|and)\s*shrubs?\b/i },
  { key: 'termite', re: /\btermite\s+inspection\b/i },
  { key: 'rodent', re: /\b(?:rodent\s+(?:control|inspection|service|visit|appointment)|rodent\s+pest\s+control)\b/i },
  { key: 'bora_care', re: /\bbora[-\s]?care\b/i },
];

function withBudget(promise, ms, fallback) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) { settled = true; resolve(fallback); }
    }, ms);
    if (timer.unref) timer.unref();
    Promise.resolve(promise)
      .then((val) => { if (!settled) { settled = true; clearTimeout(timer); resolve(val); } })
      .catch(() => { if (!settled) { settled = true; clearTimeout(timer); resolve(fallback); } });
  });
}

function extractCurrentInboundText(email, threadMessages = []) {
  const priorSubjects = (Array.isArray(threadMessages) ? threadMessages : [])
    .filter((m) => m && !m.currentInbound && m.subject)
    .map((m) => m.subject);
  const subjectText = ownReplySubject(String(email?.subject || ''), priorSubjects);
  const plain = emailPlainText(email);
  const bodyText = stripQuotedAndSignature(plain || String(email?.snippet || ''));
  return [subjectText, bodyText].filter(Boolean).join('\n').slice(0, 1200).trim();
}

function buildLabelThreadContext(email, inboundText, threadMessages = []) {
  const prior = (Array.isArray(threadMessages) ? threadMessages : [])
    .filter((m) => m && !m.currentInbound)
    .sort((a, b) => new Date(b.at || 0) - new Date(a.at || 0));
  const msgText = (m) => [m.subject, m.text].filter(Boolean).join('\n').trim();
  const priorInbound = prior.filter((m) => m.direction !== 'outbound' && msgText(m));
  const inboundTexts = [inboundText, ...priorInbound.map(msgText)];
  const inboundDates = [email?.received_at || null, ...priorInbound.map((m) => m.at || null)];
  const renderedTexts = prior
    .map((m) => ({ text: msgText(m), date: m.at || null }))
    .filter((m) => m.text);
  return { inboundTexts, inboundDates, renderedTexts };
}

function formatSlotDate(dateStr) {
  return formatDateOnly(dateStr, {
    weekday: 'long',
    month: 'short',
    day: 'numeric',
    year: undefined,
    fallback: String(dateStr || ''),
  });
}

function pickArrivalWindowsForDay(slots, limit) {
  const ordered = (Array.isArray(slots) ? slots : [])
    .map((s) => String(s?.startTime24 || s?.start_time || '').slice(0, 5))
    .filter((t) => /^\d{2}:\d{2}$/.test(t))
    .sort();
  const windows = [];
  let nextFree = -1;
  for (const start of ordered) {
    const minutes = Number(start.slice(0, 2)) * 60 + Number(start.slice(3, 5));
    if (minutes < nextFree) continue;
    const range = arrivalWindowRange(start);
    const windowText = range ? formatSmsTimeRange(range) : null;
    if (!windowText) continue;
    windows.push(windowText);
    nextFree = minutes + 120;
    if (windows.length >= limit) break;
  }
  return windows;
}

function formatAvailableArrivalWindows(availability) {
  const days = Array.isArray(availability?.days) ? availability.days : [];
  const lines = [];
  for (const day of days) {
    if (!day?.date || !Array.isArray(day.slots) || !day.slots.length) continue;
    const remaining = MAX_OPEN_SLOTS - lines.length;
    if (remaining <= 0) break;
    const windows = pickArrivalWindowsForDay(day.slots, Math.min(MAX_SLOTS_PER_DAY, remaining));
    const dayLabel = formatSlotDate(day.date);
    for (const w of windows) lines.push(`${dayLabel} (${w} arrival window)`);
  }
  return lines;
}

/**
 * Resolve a booking pin strictly from stored or staff-reviewed DB records ($0 API spend).
 * Never calls paid Google Geocoding; withholds open times on a cache miss or review hold.
 */
async function resolveCachedCustomerPin(customerId, dbConn) {
  const booking = require('../../routes/booking')._internals;
  const eligible = await booking.bookableOfferCustomer(customerId);
  if (!eligible) return null;
  const stored = booking.storedBookingPin(eligible);
  if (stored) return stored;
  const { reviewedServiceLocation } = require('../customer-geocode-review');
  const review = await reviewedServiceLocation({
    customer_id: eligible.id,
    service_address_line1: eligible.address_line1 || null,
    service_address_line2: eligible.address_line2 || null,
    service_address_city: eligible.city || null,
    service_address_state: eligible.state || null,
    service_address_zip: eligible.zip || null,
  }, dbConn);
  if (!review || !review.location) return null;
  return booking.storedBookingPin({ latitude: review.location.lat, longitude: review.location.lng });
}

async function resolveOpenTimesServiceKey(customerId, inboundText, dbConn, missedVisitType) {
  if (NON_FUNNEL_SERVICE_RE.test(inboundText)) return '';
  const explicit = EXPLICIT_FUNNEL_PATTERNS.filter(({ re }) => re.test(inboundText)).map(({ key }) => key);
  if (explicit.length > 1) return '';
  if (explicit.length === 1) return explicit[0];
  // An email that names no service, from someone whose visit we missed, is offered times for that visit's own service.
  if (missedVisitType) return require('../sms-book-funnel-map').funnelKeyForServiceName(missedVisitType) || '';
  // Only fall back to the customer's existing upcoming appointment when the
  // email clearly refers to moving/rescheduling an existing visit.
  if (!EXISTING_VISIT_RESCHEDULE_RE.test(inboundText) || !dbConn || !customerId) return '';
  const { DISPATCH_OWNED_PENDING_SOURCE_ACTIONS } = require('../call-booking-source-actions');
  const upcoming = await dbConn('scheduled_services')
    .where({ customer_id: customerId })
    .whereNotIn('status', CLOSED_VISIT_STATUSES)
    .where((qb) => qb
      .whereNull('source_action')
      .orWhereNotIn('source_action', DISPATCH_OWNED_PENDING_SOURCE_ACTIONS)
      .orWhereNot('status', 'pending')
      .orWhere('customer_confirmed', true))
    .where('scheduled_date', '>=', etDateString())
    .select('service_type');
  if (!Array.isArray(upcoming) || !upcoming.length) return '';
  const { funnelKeyForServiceName } = require('../sms-book-funnel-map');
  const keys = new Set(upcoming.map((row) => funnelKeyForServiceName(row?.service_type)));
  const [onlyKey] = keys;
  return keys.size === 1 && onlyKey ? onlyKey : '';
}

async function loadLatestCompletedRecords(customerId, dbConn) {
  if (!customerId || !dbConn) return [];
  const { NON_PERFORMED_VISIT_OUTCOMES } = require('../visit-history/performed-visits');
  const rows = await dbConn('service_records')
    .where({ customer_id: customerId, status: 'completed' })
    .whereRaw(
      `COALESCE(structured_notes->>'visitOutcome', '') NOT IN (${NON_PERFORMED_VISIT_OUTCOMES.map(() => '?').join(', ')})`,
      NON_PERFORMED_VISIT_OUTCOMES,
    )
    .orderBy('service_date', 'desc')
    .limit(COMPLETED_SERVICE_HISTORY_LIMIT)
    .select('id', 'scheduled_service_id', 'service_type', 'service_date');
  if (!Array.isArray(rows) || !rows.length) return [];
  const latestDay = dateOnlyString(rows[0].service_date);
  if (!latestDay) return [];
  // Mirror context-aggregator.js: if the entire page falls on the latest day,
  // more records from that day may exist past the cap -> return null to withhold.
  if (rows.length >= COMPLETED_SERVICE_HISTORY_LIMIT && rows.every((r) => dateOnlyString(r.service_date) === latestDay)) {
    return null;
  }
  return rows.filter((r) => dateOnlyString(r.service_date) === latestDay);
}

function emailReceivedDateET(email) {
  if (!email?.received_at) return null;
  const d = email.received_at instanceof Date ? email.received_at : new Date(email.received_at);
  return Number.isNaN(d.getTime()) ? null : etDateString(d);
}

async function loadLabelFactsBlock(customerId, email, inboundText, threadMessages, dbConn) {
  if (!customerId || !LABEL_INTENT_RE.test(inboundText)) return '';
  try {
    const labelFactsMod = require('../sms-label-facts');
    const { inboundTexts, inboundDates, renderedTexts } = buildLabelThreadContext(email, inboundText, threadMessages);
    // Keep current-date freshness check in readLastVisitLabelFacts, while anchoring
    // relative words ("today", "yesterday") in labelFactsForInbound to received_at in ET.
    const rawFacts = await labelFactsMod.readLastVisitLabelFacts({
      customerId,
      conn: dbConn,
      inbound: inboundTexts,
    });
    const emailDateET = emailReceivedDateET(email);
    const scopedFacts = labelFactsMod.labelFactsForInbound
      ? labelFactsMod.labelFactsForInbound(rawFacts, inboundTexts, emailDateET, renderedTexts, inboundDates)
      : rawFacts;
    if (!scopedFacts) return '';
    return String(labelFactsMod.renderLabelFactsSection(scopedFacts) || '').trim();
  } catch (err) {
    logger.warn(`[email-draft-parity] label facts skipped: ${err.code || err.name || 'error'}`);
    return '';
  }
}

function formatPrepGuideBlock(guide) {
  if (!guide || !Array.isArray(guide.sections) || !guide.sections.length) return '';
  const sourceNote = guide.source === 'last'
    ? 'customer-safe published instructions for this service; based on their last completed visit, NOT a confirmed upcoming booking'
    : 'customer-safe published instructions for this booked visit';
  const lines = [`PREP GUIDE (${guide.label || guide.key} — ${sourceNote}):`];
  let chars = lines[0].length;
  for (const section of guide.sections) {
    if (section.heading) {
      const hLine = `  ${section.heading}:`;
      if (chars + hLine.length > MAX_PREP_GUIDE_CHARS) break;
      lines.push(hLine);
      chars += hLine.length + 1;
    }
    for (const sentence of section.sentences || []) {
      const line = `  - ${sentence}`;
      if (chars + line.length > MAX_PREP_GUIDE_CHARS) break;
      lines.push(line);
      chars += line.length + 1;
    }
  }
  return lines.length > 1 ? lines.join('\n') : '';
}

async function loadPrepGuideBlock(customerId, inboundText, dbConn) {
  if (!customerId || !PREP_INTENT_RE.test(inboundText)) return '';
  try {
    const labelFactsMod = require('../sms-label-facts');
    const families = labelFactsMod.namedServiceFamilies
      ? [...labelFactsMod.namedServiceFamilies(inboundText)]
      : [];
    if (families.length > 1) return '';
    const family = families.length === 1 ? families[0] : null;
    const lastRecords = await loadLatestCompletedRecords(customerId, dbConn).catch(() => null);
    const { loadPrepGuideFacts } = require('../sms-staff-facts');
    const guide = await loadPrepGuideFacts(customerId, lastRecords, { db: dbConn, family });
    return formatPrepGuideBlock(guide);
  } catch (err) {
    logger.warn(`[email-draft-parity] prep guide skipped: ${err.code || err.name || 'error'}`);
    return '';
  }
}

// Route times are worked out from the account's one map pin, so an account with several homes gets none.
async function loadOpenTimesBlock(customer, inboundText, dbConn, missedVisitType, severalHomes) {
  if (severalHomes || !customer?.id || !(missedVisitType || SCHEDULE_INTENT_RE.test(inboundText))) return '';
  try {
    const { isEnabled } = require('../../config/feature-gates');
    if (!isEnabled('selfBooking')) return '';
    const serviceKey = await resolveOpenTimesServiceKey(customer.id, inboundText, dbConn, missedVisitType);
    if (!serviceKey) return '';
    const pin = await resolveCachedCustomerPin(customer.id, dbConn);
    if (!pin) return '';
    const booking = require('../../routes/booking')._internals;
    const availability = await booking.availabilityForPin({
      lat: pin.lat,
      lng: pin.lng,
      serviceKey,
      paidLookups: false,
      verifiedOnly: true,
    });
    const formatted = formatAvailableArrivalWindows(availability);
    if (!formatted.length) return '';
    return [
      `OPEN APPOINTMENT TIMES for ${serviceKey.replaceAll('_', ' ')} only (read-only live availability — nothing is booked or held; offer 2-3 of these exact 2-hour arrival windows if the customer asked to book or reschedule, or to rebook a MISSED VISIT; never invent times):`,
      ...formatted.map((line) => `- ${line}`),
    ].join('\n');
  } catch (err) {
    logger.warn(`[email-draft-parity] open times skipped: ${err.code || err.name || 'error'}`);
    return '';
  }
}

/**
 * Load all SMS-parity & local knowledge blocks for an authenticated matched email draft.
 * @returns {Promise<{ block: string, labelFactsSection: string }>}
 */
async function loadEmailDraftParity({ email, customer, threadMessages = [], visitLoops, severalHomes, db: dbOverride } = {}) {
  const empty = { block: '', labelFactsSection: '', inboundText: '' };
  if (!email || !customer?.id) return empty;
  const inboundText = extractCurrentInboundText(email, threadMessages);
  if (!inboundText) return empty;
  const dbConn = dbOverride === undefined ? require('../../models/db') : dbOverride;
  const locationHint = [customer.city, customer.county, customer.zip].filter(Boolean).join(' ');

  const work = (async () => {
    const [labelFactsSection, prepGuideBlock, openTimesBlock, knowledge] = await Promise.all([
      loadLabelFactsBlock(customer.id, email, inboundText, threadMessages, dbConn),
      loadPrepGuideBlock(customer.id, inboundText, dbConn),
      loadOpenTimesBlock(customer, inboundText, dbConn, visitLoops?.missedVisit?.type, severalHomes),
      searchCustomerSafeKnowledge({ query: inboundText, locationHint, db: dbConn }).catch(() => ({ items: [], block: '' })),
    ]);
    const sections = [
      labelFactsSection,
      prepGuideBlock,
      openTimesBlock,
      knowledge && knowledge.block ? knowledge.block : '',
    ].filter(Boolean);
    return {
      block: sections.join('\n\n'),
      labelFactsSection: labelFactsSection || '',
      inboundText,
    };
  })();

  return withBudget(work, PARITY_TIMEOUT_MS, empty);
}

module.exports = {
  loadEmailDraftParity,
  extractCurrentInboundText,
  resolveOpenTimesServiceKey,
  resolveCachedCustomerPin,
  formatAvailableArrivalWindows,
  LABEL_INTENT_RE,
  PREP_INTENT_RE,
  SCHEDULE_INTENT_RE,
};
