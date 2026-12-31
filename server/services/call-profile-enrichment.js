/**
 * Profile-enrichment writer — owner directive (2026-07-10): every legitimate
 * call must WRITE what it captured. The 1,000-call audit found extraction
 * 1.4.0 already captures gate codes / access notes / pets / preferences on
 * ~50 calls and NOTHING persisted them — property_preferences sat unwired.
 *
 * Rules (always on; switches retired):
 *  - property_preferences upsert is admin-edit-preserving: only NULL/empty
 *    columns are filled; free-text columns APPEND with a dated provenance tag
 *    rather than overwrite. An admin's manual value always survives.
 *  - Household safety facts the caller stated (children or elderly at the home, areas not to
 *    spray, a chemical sensitivity) append to special_instructions and the chemical-sensitivity
 *    columns, which the technician's visit brief shows; staff text is never overwritten.
 *  - Internal color (DIY history, competitor context, health/safety context,
 *    referral source) APPENDS to customers.internal_notes with provenance.
 *  - Every write is best-effort: an enrichment failure never fails the call.
 */

const db = require('../models/db');
const logger = require('./logger');
const { etDateString } = require('../utils/datetime-et');
const { hasSeveralHomes } = require('./call-notes-by-house');

// Pull a gate/lockbox/garage code out of free-form access notes when the model
// heard one ("yard gate code is 4545", "lockbox 6214"). Conservative: 3-8
// digit codes with an explicit keyword only.
// A "gate" with no other word is the neighborhood's gate, as it is for texts and emails
// (access-code-capture.js PROPERTY_GATE; owner 2026-12-31: a caller's "gate code" was filed
// as his yard's). Only a gate named as the home's own is the property's.
const OWN_GATE_WORDS = '(?:front|main|side|back|backyard|rear|driveway|yard|fence|pool|private|own|property|house|home)';
const GATE_CODE = 'gate(?: code)?(?: is|:)? #?(\\d{3,8})\\b';
const OWN_GATE = new RegExp(`\\b${OWN_GATE_WORDS} ${GATE_CODE}`, 'i');
const PLAIN_GATE = new RegExp(`(?<!\\b(?:${OWN_GATE_WORDS}|neighborhood|community|entrance) )\\b${GATE_CODE}`, 'i');
function extractCodes(accessNotes) {
  const text = String(accessNotes || '');
  const grab = (re) => (text.match(re) || [])[1] || null;
  const community = grab(/(?:neighborhood|community|entrance) (?:gate )?code(?: is|:)? #?(\d{3,8})\b/i);
  const plain = grab(PLAIN_GATE);
  return {
    // Beside a different community code, a plain "gate" is the home's own.
    property_gate_code: grab(OWN_GATE) || (community && plain !== community ? plain : null) || null,
    neighborhood_gate_code: community || plain,
    garage_code: grab(/garage(?: code)?(?: is|:)? #?(\d{3,8})\b/i),
    lockbox_code: grab(/lock ?box(?: code)?(?: is|:)? #?(\d{3,8})\b/i),
  };
}


// Schema 1.4.0+ shapes pets as { present, species_notes }; older/looser
// payloads used details/description. Read all, schema field first.
function petDetailsFrom(pets) {
  if (!pets) return null;
  const raw = pets.species_notes || pets.details || pets.description
    || (Array.isArray(pets) ? pets.join('; ') : null);
  return raw ? String(raw).slice(0, 1000) : null;
}

// The dated tag on a note line: the call's EASTERN calendar day, YYYY-MM-DD.
// A day already in that form is kept; anything else (the pipeline passes the
// call's created_at as a Date) is read as an instant. The old form sliced
// String(date), which for a Date printed "[call Thu Oct 08]".
function callDayTag(callDate) {
  if (typeof callDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(callDate)) return `[call ${callDate}]`;
  const instant = new Date(callDate);
  return Number.isNaN(instant.getTime()) ? legacyCallDayTag(callDate) : `[call ${etDateString(instant)}]`;
}
// The tag notes carried before callDayTag: lines already written keep it.
const legacyCallDayTag = (callDate) => `[call ${String(callDate).slice(0, 10)}]`;

function appendWithProvenance(existing, addition, callDate, separator = '\n') {
  const tag = callDayTag(callDate);
  const line = `${tag} ${addition}`.trim();
  if (!existing || !String(existing).trim()) return line;
  if (String(existing).includes(addition)) return existing; // idempotent reprocess
  return `${existing}${separator}${line}`;
}

// The provider bit stays append-only, like every other line here. A reprocess
// under a changed label ("Switching from" → "Other provider named") must not
// add a second, contradicting statement, so a provider this day's line already
// names is not named again. The date tag is not unique to one call, so nothing
// already written is rewritten or removed: the earlier line stands.
const PROVIDER_NOTE_LABELS = ['Switching from', 'Other provider named'];
function providerAlreadyNoted(existing, callDate, name) {
  if (!existing || !name) return false;
  // This day's line under the tag written now, or under the old tag a line
  // written before the tag fix still carries.
  const tags = [...new Set([callDayTag(callDate), legacyCallDayTag(callDate)])].map((tag) => `${tag} `);
  const bits = PROVIDER_NOTE_LABELS.map((label) => `${label}: ${name}`);
  return String(existing).split('\n').some((line) => {
    const tag = tags.find((t) => line.startsWith(t));
    return !!tag && line.slice(tag.length).split(' | ').some((part) => bits.includes(part));
  });
}

// Household safety facts the CALLER stated (extraction schema 1.30.0, prompt v34): children or
// elderly people at the home, areas not to spray, a chemical sensitivity. They reach the visit
// brief through fields it already shows: special_instructions (children/elderly and no-spray
// areas, each under a fixed label) and chemical_sensitivities + chemical_sensitivity_details.
// Same write rules as pets: append with provenance, never overwrite or remove staff text, and
// a repeat of a line already on file adds nothing. The model's note is capped and flattened to
// one line here; a non-string or empty value is no fact.
const SAFETY_NOTE_MAX = 200;
const HOUSEHOLD_LABEL = 'Kids/elderly at home: ';
const NO_SPRAY_LABEL = 'Do not spray: ';
const SENSITIVITY_LABEL = 'Caller reports: ';
function shortNote(value) {
  if (typeof value !== 'string') return null;
  return value.replace(/\s+/g, ' ').trim().slice(0, SAFETY_NOTE_MAX).trim() || null;
}
function safetyFactsFrom(prop) {
  const facts = {
    household: shortNote(prop.household_children_or_elderly),
    noSpray: shortNote(prop.no_spray_areas),
    sensitivity: shortNote(prop.chemical_sensitivity_note),
  };
  return Object.values(facts).some(Boolean) ? facts : null;
}
// The property_preferences columns to write for these facts, given the row now on file ({} for a
// new row); no facts, no columns. The sensitivity flag is raised only when this call adds a new line, so a flag staff
// cleared is not raised again by a reprocess of the same call.
function safetyUpdates(existing, facts, callDate) {
  const updates = {};
  if (!facts) return updates;
  let instructions = existing.special_instructions;
  if (facts.household) instructions = appendWithProvenance(instructions, `${HOUSEHOLD_LABEL}${facts.household}`, callDate);
  if (facts.noSpray) instructions = appendWithProvenance(instructions, `${NO_SPRAY_LABEL}${facts.noSpray}`, callDate);
  if (instructions !== existing.special_instructions) updates.special_instructions = instructions;
  if (facts.sensitivity) {
    const details = appendWithProvenance(existing.chemical_sensitivity_details, `${SENSITIVITY_LABEL}${facts.sensitivity}`, callDate);
    if (details !== existing.chemical_sensitivity_details) {
      updates.chemical_sensitivity_details = details;
      updates.chemical_sensitivities = true;
    }
  }
  return updates;
}

// Caller-ID verification: the call's far-end number (caller ID on an
// inbound call) must be the customer's PRIMARY phone before the call may write
// gate / garage / lockbox codes or access notes. The customer id can come from a
// callback number the caller SPOKE, and a spoken number proves nothing about who
// is on the line. Service-contact slot phones do not count: the same call can
// file the caller as a new service contact (persistCallSecondaryContact) before
// this runs, which would let the caller vouch for themselves. This matches the
// SMS path, which auto-applies only for the account's sole primary phone.
const last10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);
async function callerPhoneOnFile(customerId, callerPhone) {
  const key = last10(callerPhone);
  if (key.length !== 10) return false;
  const cust = await db('customers').where({ id: customerId }).first('phone');
  return !!cust && last10(cust.phone) === key;
}

// Codes, access notes and the household safety facts (kids/elderly, do-not-
// spray areas, chemical sensitivity) reach the technician's job card with no
// office accept, so they are kept only when the caller's own number is on the
// account: a caller who only SPOKE a customer's number must not file a false
// "do not spray" or sensitivity note on that account (Codex security #7529).
// Otherwise they come back null (pets and internal color are unchanged); the
// office still hears the call.
const COMMUNITY_LABEL = 'Community/HOA: ';
const LOT_SIZE_LABEL = 'Lot size: ';
const LIVING_SQFT_LABEL = 'Home size: ';
const WAVES_OR_COMPARISON_QUOTE_RE = /\b(?:your\s+(?:quote|price|rate|estimate|cost)|you\s+(?:quoted|charge|said)|waves['’]?s?\s+(?:quote|price|rate)|more\s+than|less\s+than|higher\s+than|lower\s+than|cheaper\s+than|compared\s+to)\b/i;
const CALLER_BUDGET_RE = /\b(?:i\s+(?:can|could|would|might|am\s+willing\s+to|want\s+to|hoping\s+to|looking\s+to)\s+(?:pay|spend|afford|do)|my\s+budget|budget\s+is|willing\s+to\s+(?:pay|spend))\b/i;
const DIRECT_COMPETITOR_PAY_RE = /\b(?:pay(?:ing|s)?\s+(?:them|him|her|\w+)|charg(?:e|es|ing|ed)|bill(?:s|ed|ing)?|quoted\s+me|paid\s+(?:them|\w+))\b/i;

// Lasting non-destructive property facts sourced strictly from persisted V2
// extraction schema fields (subdivision_or_community, approximate_lot_size_acres,
// approximate_living_sqft). Appended to property_preferences.special_instructions
// with provenance, verified by callerVerifiedFacts.
// Stays strictly inside property_preferences (never touches staff-only home notes).
function extractLastingPropertyNotes(prop) {
  if (!prop || typeof prop !== 'object') return null;
  const community = shortNote(prop.service_address?.subdivision_or_community);
  const acres = typeof prop.approximate_lot_size_acres === 'number' && Number.isFinite(prop.approximate_lot_size_acres) && prop.approximate_lot_size_acres > 0
    ? `${prop.approximate_lot_size_acres} acres` : null;
  const sqft = Number.isInteger(prop.approximate_living_sqft) && prop.approximate_living_sqft > 0
    ? `${prop.approximate_living_sqft} sqft` : null;
  const notes = { community, acres, sqft };
  return Object.values(notes).some(Boolean) ? notes : null;
}

function lastingPropertyUpdates(existing, lastingNotes, callDate) {
  if (!lastingNotes) return {};
  let instructions = existing.special_instructions;
  if (lastingNotes.community) instructions = appendWithProvenance(instructions, `${COMMUNITY_LABEL}${lastingNotes.community}`, callDate);
  if (lastingNotes.acres) instructions = appendWithProvenance(instructions, `${LOT_SIZE_LABEL}${lastingNotes.acres}`, callDate);
  if (lastingNotes.sqft) instructions = appendWithProvenance(instructions, `${LIVING_SQFT_LABEL}${lastingNotes.sqft}`, callDate);
  return instructions !== existing.special_instructions ? { special_instructions: instructions } : {};
}

function clauseBindsCompetitorAmount(clause, compLower, amount) {
  const lower = clause.toLowerCase();
  if (!lower.includes(compLower)) return false;
  if (!DIRECT_COMPETITOR_PAY_RE.test(clause)) return false;
  if (WAVES_OR_COMPARISON_QUOTE_RE.test(clause) || CALLER_BUDGET_RE.test(clause)) return false;
  const amountTokens = Number.isInteger(amount)
    ? [String(amount), amount.toFixed(2), amount.toLocaleString('en-US')]
    : [String(amount), amount.toFixed(2)];
  return amountTokens.some((tok) => new RegExp(`(?<!\\d)\\$?${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\d)`).test(clause));
}

// Strict competitor-price attribution: requires an explicitly named competitor
// in customer_history AND a caller-stated, non-accepted price entry whose
// evidence quote binds the named competitor, payment/charge verb, and extracted
// dollar amount within the same sentence/clause (preserving decimal amounts like
// $149.99 and never treating Waves quotes, personal budgets, or other companies
// as the named competitor's price).
function extractAttributedCompetitorPrice(extraction) {
  const { customer_history: history = null, service_request: sr = {} } = extraction || {};
  const compName = shortNote(history?.competitor_name);
  if (!compName) return null;
  const compLower = compName.toLowerCase();
  const entries = [sr.price, ...(Array.isArray(sr.prices) ? sr.prices : [])].filter(Boolean);
  for (const p of entries) {
    const amount = Number(p.amount_usd);
    const quote = String(p.evidence_quote || '').trim();
    if (p.stated_by !== 'caller' || p.accepted === true || !(amount > 0) || !quote) continue;
    // Split sentence boundaries without breaking decimal currency figures like $149.99.
    const clauses = quote.split(/(?<!\d)\.(?!\d)|[!?;]+/).filter(Boolean);
    if (clauses.some((clause) => clauseBindsCompetitorAmount(clause, compLower, amount))) {
      return { amount_usd: amount, unit: p.unit || null };
    }
  }
  return null;
}

// Lost-deal & competitor pricing flywheel: captures explicitly attributed
// competitor pricing and objections for customers.internal_notes (append-only).
function extractLostDealFlywheelBit(extraction) {
  if (!extraction || typeof extraction !== 'object') return null;
  const bits = [];
  const compPrice = extractAttributedCompetitorPrice(extraction);
  if (compPrice) {
    const unit = compPrice.unit ? `/${String(compPrice.unit).replace(/^per_/, '')}` : '';
    bits.push(`Competitor price stated: $${compPrice.amount_usd}${unit}`);
  }
  const sentiment = extraction.sentiment_and_lead || {};
  const objections = Array.isArray(sentiment.objections_raised)
    ? sentiment.objections_raised.map(shortNote).filter(Boolean).slice(0, 3)
    : [];
  if (objections.length) bits.push(`Objections: ${objections.join('; ')}`);
  return bits.length ? bits.join(' | ').slice(0, 240) : null;
}

function buildInternalNoteSignals(extraction, legacy) {
  const colorBits = [];
  if (legacy?.referred_by) colorBits.push(`Referred by: ${legacy.referred_by}`);
  if (Array.isArray(legacy?.pain_points) && legacy.pain_points.length) colorBits.push(`Context: ${legacy.pain_points.slice(0, 3).join('; ')}`);
  const lostDealBit = extractLostDealFlywheelBit(extraction, legacy);
  if (lostDealBit) colorBits.push(lostDealBit);
  const history = extraction.customer_history && typeof extraction.customer_history === 'object'
    ? extraction.customer_history : null;
  const compName = history ? history.competitor_name : legacy?.competitor_name;
  const providerBit = compName
    ? `${history?.status === 'switching_from_competitor' ? 'Switching from' : 'Other provider named'}: ${compName}`
    : null;
  return { colorBits, compName, providerBit };
}

async function callerVerifiedFacts(customerId, callerPhone, { accessNotes, safety, lastingNotes = null }) {
  if (!(accessNotes || safety || lastingNotes)) {
    return { accessNotes, safety, lastingNotes };
  }
  if (await callerPhoneOnFile(customerId, callerPhone)) {
    return { accessNotes, safety, lastingNotes };
  }
  logger.warn(`[profile-enrichment] customer ${customerId}: caller ID is not the primary phone — access codes, access notes, lasting notes and safety facts not written`);
  return { accessNotes: null, safety: null, lastingNotes: null };
}

/**
 * Enrich a customer's profile from a processed call's extraction.
 * `callerPhone` is the call's caller ID (ANI); access codes, access notes,
 * lasting notes, and household safety facts require a match with the
 * customer's primary phone.
 * @returns {{ applied: string[] }} which fields were written (for the audit log)
 */
async function enrichFromCall({ customerId, extraction, legacy = null, callCreatedAt = new Date(), callerPhone = null }) {
  if (!customerId || !extraction) return { applied: [] };
  const applied = [];
  const prop = extraction.property || {};
  const pets = prop.pets_on_property || null;

  try {
    const { accessNotes, safety, lastingNotes } = await callerVerifiedFacts(customerId, callerPhone, {
      accessNotes: prop.access_notes || null,
      safety: safetyFactsFrom(prop),
      lastingNotes: extractLastingPropertyNotes(prop),
    });
    if (accessNotes || pets || safety || lastingNotes) {
      // Same customer preference lock every preference writer holds (portal
      // saves, merges, SMS capture): the row read below is then current, not
      // a snapshot a concurrent writer can invalidate before this update.
      await db.transaction(async (trx) => {
        await trx.raw('SELECT pg_advisory_xact_lock(hashtext(?), hashtext(?::text))', ['property-preferences', String(customerId)]);
        const existing = await trx('property_preferences').where({ customer_id: customerId }).forUpdate().first();
        const codes = extractCodes(accessNotes);
        // Two or more homes: this field cannot say which one, so the note is not filed here. The visit reads it from the call, by house.
        const fileNote = accessNotes && !(await hasSeveralHomes(trx, customerId));
        if (!existing) {
          const initialSafety = safetyUpdates({}, safety, callCreatedAt);
          const initialLasting = lastingPropertyUpdates(initialSafety, lastingNotes, callCreatedAt);
          await trx('property_preferences').insert({
            customer_id: customerId,
            ...Object.fromEntries(Object.entries(codes).filter(([, v]) => v)),
            ...(petDetailsFrom(pets) ? { pet_details: petDetailsFrom(pets) } : {}),
            ...(fileNote ? { access_notes: appendWithProvenance(null, String(accessNotes).slice(0, 800), callCreatedAt) } : {}),
            ...initialSafety,
            ...initialLasting,
          });
          applied.push('property_preferences_created');
          return;
        }
        const updates = {};
        // Fill-only-when-empty for structured fields — admin edits win forever.
        for (const [col, val] of Object.entries(codes)) {
          if (val && !existing[col]) updates[col] = val;
        }
        if (pets) {
          // Append (with provenance) rather than fill-only-empty: new pets and
          // safety context from later calls must persist; admin text survives
          // because appendWithProvenance never overwrites and dedupes repeats.
          const details = petDetailsFrom(pets);
          if (details) {
            const appended = appendWithProvenance(existing.pet_details, details, callCreatedAt);
            if (appended !== existing.pet_details) updates.pet_details = appended;
          }
        }
        if (fileNote) {
          const appended = appendWithProvenance(existing.access_notes, String(accessNotes).slice(0, 800), callCreatedAt);
          if (appended !== existing.access_notes) updates.access_notes = appended;
        }
        Object.assign(updates, safetyUpdates(existing, safety, callCreatedAt));
        const afterSafety = { ...existing, ...updates };
        Object.assign(updates, lastingPropertyUpdates(afterSafety, lastingNotes, callCreatedAt));
        if (Object.keys(updates).length) {
          await trx('property_preferences').where({ customer_id: customerId }).update({ ...updates, updated_at: new Date() });
          applied.push(...Object.keys(updates));
        }
      });
    }

    // Internal color → customers.internal_notes (append-only, provenance-tagged).
    const { colorBits, compName, providerBit } = buildInternalNoteSignals(extraction, legacy);
    if (colorBits.length || providerBit) {
      const cust = await db('customers').where({ id: customerId }).first('internal_notes');
      if (cust) {
        if (providerBit && !providerAlreadyNoted(cust.internal_notes, callCreatedAt, compName)) colorBits.push(providerBit);
        const appended = colorBits.length
          ? appendWithProvenance(cust.internal_notes, colorBits.join(' | ').slice(0, 500), callCreatedAt)
          : cust.internal_notes;
        if (appended !== cust.internal_notes) {
          await db('customers').where({ id: customerId }).update({ internal_notes: appended, updated_at: new Date() });
          applied.push('internal_notes');
        }
      }
    }
  } catch (err) {
    logger.warn(`[profile-enrichment] failed for customer ${customerId}: ${err.message}`);
  }
  return { applied };
}

module.exports = {
  enrichFromCall,
  appendWithProvenance,
  extractAttributedCompetitorPrice,
  extractLostDealFlywheelBit,
  extractLastingPropertyNotes,
  _test: {
    extractCodes, safetyFactsFrom, safetyUpdates, appendWithProvenance, providerAlreadyNoted, callDayTag,
    extractAttributedCompetitorPrice, extractLostDealFlywheelBit, extractLastingPropertyNotes, lastingPropertyUpdates,
  },
};
