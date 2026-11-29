'use strict';

/**
 * Unified Email Draft Parity Facts — brings unified Email reply drafts
 * (`GATE_EMAIL_UNIFIED_REPLY_CONTEXT=true`) to parity with SMS drafts:
 *   1. Applied-product LABEL FACTS (`sms-label-facts.js`) — verified rainfast &
 *      re-entry sentences frozen on the customer's own performed visit (copy verbatim).
 *   2. Booked/last-visit PREP GUIDE (`sms-staff-facts.loadPrepGuideFacts`) — active
 *      customer prep instructions screened through `company-facts-bank.checkFactText`.
 *   3. Read-only OPEN APPOINTMENT TIMES (`routes/booking._internals.buildBookingAvailability`,
 *      `paidLookups: false`, `mintSignedOffers: false`, `verifiedOnly: true`).
 *   4. Customer-Safe Local Knowledge (`customer-knowledge-bridge.js`, $0 embeddings).
 *
 * Always placed strictly in the USER-CHANNEL prompt alongside `assembled.factsBlock`
 * (never in `system`). Bounded by a tight 1,500ms budget and always fails soft to empty
 * so an outage never blocks or delays email drafting.
 */

const logger = require('../logger');
const { searchCustomerSafeKnowledge } = require('../customer-knowledge-bridge');
const { etDateString, addETDays } = require('../../utils/datetime-et');

const PARITY_TIMEOUT_MS = 1500;
const MAX_PREP_GUIDE_CHARS = 700;
const MAX_OPEN_SLOTS = 3;

const LABEL_INTENT_RE = /\b(?:rain|rainfast|wash(?:ed|ing)?\s+off|dry|drying|wet|pets?|dogs?|cats?|kids?|children|toddler|baby|go\s+out(?:side)?|re-?entry|safe\s+for|lawn|spray(?:ed)?|product|chemical|granules|applied|water(?:ing)?\s+after)\b/i;
const PREP_INTENT_RE = /\b(?:prep|prepar\w*|get\s+ready|before\s+(?:the\s+)?(?:visit|service|appointment|tech)|what\s+do\s+i\s+need\s+to\s+do|mow(?:ing)?|unlock|gate|put\s+(?:the\s+)?(?:pets?|dogs?)|instructions?\s+before)\b/i;
const SCHEDULE_INTENT_RE = /\b(?:reschedul\w*|schedul\w*|open\s+times?|availab\w*|next\s+(?:opening|available|slot)|move\s+(?:my|the|our)\s+(?:visit|appointment|service)|change\s+(?:my|the|our)\s+(?:day|time|date|appointment)|book\s+(?:a|an|my)|when\s+can\s+(?:you|someone|a\s+tech)\s+come)\b/i;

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

async function loadLabelFactsBlock(customerId, inboundText, dbConn) {
  if (!customerId || !LABEL_INTENT_RE.test(inboundText)) return '';
  try {
    const labelFactsMod = require('../sms-label-facts');
    const facts = await labelFactsMod.readLastVisitLabelFacts(customerId, { db: dbConn, text: inboundText });
    if (!facts) return '';
    return String(labelFactsMod.renderLabelFactsSection(facts) || '').trim();
  } catch (err) {
    logger.warn(`[email-draft-parity] label facts skipped: ${err.code || err.name || 'error'}`);
    return '';
  }
}

async function loadPrepGuideBlock(customerId, inboundText, dbConn) {
  if (!customerId || !PREP_INTENT_RE.test(inboundText)) return '';
  try {
    const { loadPrepGuideFacts } = require('../sms-staff-facts');
    const guide = await loadPrepGuideFacts(customerId, null, { db: dbConn });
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

async function resolveCustomerCoords(customer, dbConn) {
  if (customer && Number.isFinite(Number(customer.latitude)) && Number.isFinite(Number(customer.longitude))) {
    return { lat: Number(customer.latitude), lng: Number(customer.longitude) };
  }
  if (!dbConn || !customer?.id) return null;
  try {
    const row = await dbConn('customers').where({ id: customer.id }).whereNull('deleted_at').first('latitude', 'longitude', 'city');
    if (row && Number.isFinite(Number(row.latitude)) && Number.isFinite(Number(row.longitude))) {
      return { lat: Number(row.latitude), lng: Number(row.longitude) };
    }
    if (row && row.city) {
      const booking = require('../../routes/booking')._internals;
      const coords = await booking.resolveBookingCoords({ city: row.city });
      if (coords && Number.isFinite(Number(coords.lat)) && Number.isFinite(Number(coords.lng))) {
        return { lat: Number(coords.lat), lng: Number(coords.lng) };
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function loadOpenTimesBlock(customer, inboundText, dbConn) {
  if (!customer?.id || !SCHEDULE_INTENT_RE.test(inboundText)) return '';
  try {
    const { isEnabled } = require('../../config/feature-gates');
    if (!isEnabled('selfBooking')) return '';
    const coords = await resolveCustomerCoords(customer, dbConn);
    if (!coords) return '';
    const booking = require('../../routes/booking')._internals;
    const config = await booking.loadBookingConfig();
    const today = new Date();
    const rangeFrom = etDateString(addETDays(today, config.advance_days_min ?? 1));
    const rangeTo = etDateString(addETDays(today, Math.min(config.advance_days_max ?? 14, 14)));
    const availability = await booking.buildBookingAvailability({
      lat: coords.lat,
      lng: coords.lng,
      duration: config.slot_duration_minutes || 60,
      rangeFrom,
      rangeTo,
      config,
      today,
      paidLookups: false,
      verifiedOnly: true,
      mintSignedOffers: false,
    });
    const slots = (availability && Array.isArray(availability.slots) ? availability.slots : []).slice(0, MAX_OPEN_SLOTS);
    if (!slots.length) return '';
    const formatted = slots.map((s) => {
      const day = formatSlotDate(s.date);
      const start = s.start_label || s.start || s.start_time || '';
      const end = s.end_label || s.end || s.end_time || '';
      return end ? `${day} (${start} - ${end})` : `${day} at ${start}`;
    });
    return [
      'OPEN APPOINTMENT TIMES (read-only live availability — nothing is booked or held; offer 2-3 of these exact times if the customer asked to book or reschedule; never invent times):',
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
  LABEL_INTENT_RE,
  PREP_INTENT_RE,
  SCHEDULE_INTENT_RE,
};
