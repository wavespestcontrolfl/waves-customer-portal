'use strict';

/**
 * Unified Email Draft Parity Facts — brings unified Email reply drafts
 * (`GATE_EMAIL_UNIFIED_REPLY_CONTEXT=true`) to parity with SMS drafts:
 *   1. Applied-product LABEL FACTS (`sms-label-facts.js`) — verified rainfast &
 *      re-entry sentences frozen on the customer's own performed visit (copy verbatim).
 *   2. Booked/last-visit PREP GUIDE (`sms-staff-facts.loadPrepGuideFacts`) — active
 *      customer prep instructions screened through `company-facts-bank.checkFactText`,
 *      scoped to any service family named in the email.
 *   3. Read-only OPEN APPOINTMENT TIMES (`text-offer-times.resolveTextOfferPin` +
 *      `routes/booking._internals.availabilityForPin`, `paidLookups: false`,
 *      `verifiedOnly: true`), formatted with Waves' canonical 2-hour arrival windows.
 *   4. Customer-Safe Local Knowledge (`customer-knowledge-bridge.js`, $0 embeddings).
 *
 * Always placed strictly in the USER-CHANNEL prompt alongside `assembled.factsBlock`
 * (never in `system`). Bounded by a tight 1,500ms budget and always fails soft to empty
 * so an outage never blocks or delays email drafting.
 */

const logger = require('../logger');
const { searchCustomerSafeKnowledge } = require('../customer-knowledge-bridge');
const { etDateString } = require('../../utils/datetime-et');
const { arrivalWindowRange, formatSmsTimeRange } = require('../../utils/sms-time-format');

const PARITY_TIMEOUT_MS = 1500;
const MAX_PREP_GUIDE_CHARS = 700;
const MAX_OPEN_SLOTS = 3;
const MAX_SLOTS_PER_DAY = 2;
const CLOSED_VISIT_STATUSES = ['cancelled', 'completed', 'skipped', 'no_show', 'rescheduled'];

const LABEL_INTENT_RE = /\b(?:rain|rainfast|wash(?:ed|ing)?\s+off|dry|drying|wet|pets?|dogs?|cats?|kids?|children|toddler|baby|go\s+out(?:side)?|re-?entry|safe\s+for|lawn|spray(?:ed)?|product|chemical|granules|applied|water(?:ing)?\s+after)\b/i;
const PREP_INTENT_RE = /\b(?:prep|prepar\w*|get\s+ready|before\s+(?:the\s+)?(?:visit|service|appointment|tech)|what\s+do\s+i\s+need\s+to\s+do|mow(?:ing)?|unlock|gate|put\s+(?:the\s+)?(?:pets?|dogs?)|instructions?\s+before)\b/i;
const SCHEDULE_INTENT_RE = /\b(?:reschedul\w*|schedul\w*|open\s+times?|availab\w*|next\s+(?:opening|available|slot)|move\s+(?:my|the|our)\s+(?:visit|appointment|service)|change\s+(?:my|the|our)\s+(?:day|time|date|appointment)|book\s+(?:a|an|my)|when\s+can\s+(?:you|someone|a\s+tech)\s+come)\b/i;

// Non-funnel or specialty work that /book never self-schedules: withhold open times.
const NON_FUNNEL_SERVICE_RE = /\b(?:flea|bed\s*bugs?|heat\s+treatment|(?:cock)?roach(?:es)?|wdo|wood\s+destroying|termite\s+(?:treatment|bait|liquid|trench|drill|bond|warranty|renewal)|rodent\s+(?:trapping|exclusion|sanitation|bait)|dead\s+(?:rodent|animal)|fungicide|aeration|dethatch\w*|plugging|top\s*dress\w*|palm\s+injection|misting\s+system|event\s+spray|wildlife)\b/i;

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

function formatSlotDate(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''));
  if (!m) return String(dateStr || '');
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0));
  return d.toLocaleDateString('en-US', { weekday: 'long', month: 'short', day: 'numeric', timeZone: 'America/New_York' });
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

async function resolveOpenTimesServiceKey(customerId, inboundText, dbConn) {
  if (NON_FUNNEL_SERVICE_RE.test(inboundText)) return '';
  const explicit = EXPLICIT_FUNNEL_PATTERNS.filter(({ re }) => re.test(inboundText)).map(({ key }) => key);
  if (explicit.length > 1) return '';
  if (explicit.length === 1) return explicit[0];
  if (!dbConn || !customerId) return '';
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

async function loadLabelFactsBlock(customerId, inboundText, dbConn) {
  if (!customerId || !LABEL_INTENT_RE.test(inboundText)) return '';
  try {
    const labelFactsMod = require('../sms-label-facts');
    const rawFacts = await labelFactsMod.readLastVisitLabelFacts({
      customerId,
      conn: dbConn,
      inbound: inboundText,
    });
    const scopedFacts = labelFactsMod.labelFactsForInbound
      ? labelFactsMod.labelFactsForInbound(rawFacts, inboundText)
      : rawFacts;
    if (!scopedFacts) return '';
    return String(labelFactsMod.renderLabelFactsSection(scopedFacts) || '').trim();
  } catch (err) {
    logger.warn(`[email-draft-parity] label facts skipped: ${err.code || err.name || 'error'}`);
    return '';
  }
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
    const { loadPrepGuideFacts } = require('../sms-staff-facts');
    const guide = await loadPrepGuideFacts(customerId, null, { db: dbConn, family });
    if (!guide || !Array.isArray(guide.sections) || !guide.sections.length) return '';
    const lines = [`PREP GUIDE (${guide.label || guide.key} — customer-safe published instructions for this booked visit):`];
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
  } catch (err) {
    logger.warn(`[email-draft-parity] prep guide skipped: ${err.code || err.name || 'error'}`);
    return '';
  }
}

async function loadOpenTimesBlock(customer, inboundText, dbConn) {
  if (!customer?.id || !SCHEDULE_INTENT_RE.test(inboundText)) return '';
  try {
    const { isEnabled } = require('../../config/feature-gates');
    if (!isEnabled('selfBooking')) return '';
    const serviceKey = await resolveOpenTimesServiceKey(customer.id, inboundText, dbConn);
    if (!serviceKey) return '';
    const { resolveTextOfferPin } = require('../scheduling/text-offer-times');
    const pin = await resolveTextOfferPin({ customerId: customer.id });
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
      'OPEN APPOINTMENT TIMES (read-only live availability — nothing is booked or held; offer 2-3 of these exact 2-hour arrival windows if the customer asked to book or reschedule; never invent times):',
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
async function loadEmailDraftParity({ email, customer, db: dbOverride } = {}) {
  const empty = { block: '', labelFactsSection: '' };
  if (!email || !customer?.id) return empty;
  const inboundText = `${String(email.subject || '')}\n${String(email.body_text || email.snippet || '')}`.slice(0, 1200).trim();
  if (!inboundText) return empty;
  const dbConn = dbOverride === undefined ? require('../../models/db') : dbOverride;
  const locationHint = [customer.city, customer.county, customer.zip].filter(Boolean).join(' ');

  const work = (async () => {
    const [labelFactsSection, prepGuideBlock, openTimesBlock, knowledge] = await Promise.all([
      loadLabelFactsBlock(customer.id, inboundText, dbConn),
      loadPrepGuideBlock(customer.id, inboundText, dbConn),
      loadOpenTimesBlock(customer, inboundText, dbConn),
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
    };
  })();

  return withBudget(work, PARITY_TIMEOUT_MS, empty);
}

module.exports = {
  loadEmailDraftParity,
  resolveOpenTimesServiceKey,
  formatAvailableArrivalWindows,
  LABEL_INTENT_RE,
  PREP_INTENT_RE,
  SCHEDULE_INTENT_RE,
};
