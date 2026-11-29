/**
 * Agent Estimate evidence pack for a selected lead.
 *
 * The pack is intentionally source-rich and price-free: quote-form fields,
 * transcripts, SMS, profile facts, and prior estimates. Claude receives it
 * as current-page data; deterministic pricing still happens only through the
 * pricing tool. Shared phone lines fail closed so one person's history never
 * appears on another person's estimate session.
 */

const db = require('../models/db');
const logger = require('./logger');
const {
  loadCustomerByPhone,
  loadPriorEstimates,
  loadSmsThread,
  _private: { extractionFromCall, firstExternalPhone, last10 },
} = require('./estimator-engine/context-builder');
const { loadCurrentServiceSpendContext } = require('./estimate-membership-context');
const { DEFAULT_LABOR_RATE, resolveConfiguredLaborRate } = require('./labor-rate');

const MAX_EXTRACTED_CHARS = 12000;
const MAX_TRANSCRIPT_CHARS = 24000;

function parseJson(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function clampText(value, max = 2000) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text ? text.slice(0, max) : null;
}

function compactJson(value, maxChars = MAX_EXTRACTED_CHARS) {
  try {
    const text = JSON.stringify(value || {});
    if (text.length <= maxChars) return value || {};
    return { truncated: true, raw_excerpt: text.slice(0, maxChars) };
  } catch {
    return {};
  }
}

function collectSubmissionText(value, path = [], out = []) {
  if (out.length >= 8 || value == null) return out;
  if (Array.isArray(value)) {
    value.slice(0, 12).forEach((item, index) => collectSubmissionText(item, [...path, String(index)], out));
    return out;
  }
  if (typeof value !== 'object') return out;
  for (const [key, child] of Object.entries(value)) {
    if (out.length >= 8) break;
    const nextPath = [...path, key];
    if (typeof child === 'string'
      && /(message|comment|note|description|details|request|concern|problem)/i.test(key)) {
      const text = clampText(child, 1600);
      if (text) out.push({ field: nextPath.join('.'), text });
    } else if (child && typeof child === 'object') {
      collectSubmissionText(child, nextPath, out);
    }
  }
  return out;
}

async function phoneIsShared(lead) {
  const digits = last10(lead?.phone);
  if (!digits) return false;
  try {
    const rows = await db('leads')
      .whereNull('deleted_at')
      .whereNot('id', lead.id)
      .whereRaw("RIGHT(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits])
      .select('first_name', 'last_name');
    if (!rows.length) return false;
    // A REPEAT lead for the same person is not a shared line — suppressing
    // it would price a returning customer as a new account and hide their
    // own SMS/estimate history. Fail closed: only a FULL name match (both
    // last names AND both first names present and equal) reads as the same
    // person — a missing first name on a family line could be a different
    // household member, so it stays shared.
    const norm = (value) => String(value || '').trim().toLowerCase();
    const leadFirst = norm(lead.first_name);
    const leadLast = norm(lead.last_name);
    return rows.some((row) => {
      const first = norm(row.first_name);
      const last = norm(row.last_name);
      const samePerson = !!(leadLast && last && last === leadLast
        && leadFirst && first && first === leadFirst);
      return !samePerson;
    });
  } catch (err) {
    logger.warn(`[agent-estimate] shared-phone check failed: ${err.message}`);
    return true;
  }
}

async function loadCalls(lead, phoneKey) {
  try {
    const digits = last10(phoneKey);
    // No early return on missing sid/digits: a sid-less lead (web form) can
    // still own metadata-STAMPED calls — the stamp fetch below must run.
    const CALL_COLS = ['id', 'twilio_call_sid', 'direction', 'duration_seconds', 'transcription',
      'transcription_status', 'recording_url', 'ai_extraction', 'ai_extraction_enriched',
      'v2_extraction_status', 'created_at'];
    // The lead's OWN calls (sid- or stamp-linked, marked __forThisLead) are
    // the anchor evidence — fetch them first so three newer phone-matched
    // calls can never crowd their transcript/extraction out of the pack;
    // the remaining slots fill with recent phone history.
    const rows = [];
    if (lead.twilio_call_sid) {
      const sidRow = await db('call_log')
        .where('twilio_call_sid', lead.twilio_call_sid)
        .orderBy('created_at', 'desc')
        .first(...CALL_COLS);
      if (sidRow) rows.push(Object.assign(sidRow, { __forThisLead: true }));
    }
    // Phone-less reuse linkage: a later call that reused this lead carries a
    // DIFFERENT sid and no matchable phone — the processor stamps
    // call_log.metadata.lead_id instead of restamping the lead's sid (codex
    // P1, PR #3275). Without this fetch the assistant would read the
    // ORIGINAL call's raw transcript while transcript_summary reflects the
    // newer call. Stamped rows rank after the anchor, before phone history.
    if (rows.length < 3) {
      const stampedRows = await db('call_log')
        .modify((q) => require('./voice-agent/relay-protocol').whereNotSandboxCall(q))
        .whereRaw("metadata->>'lead_id' = ?", [String(lead.id)])
        // SETTLED stamps only — same rule as every stamp consumer (#3303),
        // and the FULL settled test, not just a cleared token (codex P1,
        // PR #3304 GH r9): the failure path clears processing_token while
        // leaving the call in the retryable extraction_failed lane, and
        // 'pending' / 'no_transcription' rows are queued with no token
        // either. Those retries can still clear or repoint the stamp, so
        // treating them as final could attach ANOTHER caller's transcript
        // and identity to this lead. Settled = token NULL and a durable
        // successful pass ('processed', or legacy NULL).
        .whereNull('processing_token')
        .where(function settledPass() {
          this.whereNull('processing_status').orWhere('processing_status', 'processed');
        })
        .modify((q) => {
          if (lead.twilio_call_sid) {
            q.where(function notAnchor() {
              this.whereNull('twilio_call_sid').orWhereNot('twilio_call_sid', lead.twilio_call_sid);
            });
          }
        })
        .orderBy('created_at', 'desc')
        .limit(3 - rows.length)
        .select(...CALL_COLS);
      rows.push(...stampedRows.map((r) => Object.assign(r, { __forThisLead: true })));
    }
    if (digits && rows.length < 3) {
      const phoneRows = await db('call_log')
        .where(function phoneMatch() {
          this.whereRaw("RIGHT(regexp_replace(COALESCE(from_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits])
            .orWhereRaw("RIGHT(regexp_replace(COALESCE(to_phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits]);
        })
        // NULL-safe exclusion of the already-fetched anchor row — a bare
        // whereNot would also drop rows whose sid is NULL. Applied only
        // when the lead HAS a sid: with a NULL lead sid the <> arm never
        // matches under SQL NULL semantics and every normal phone-history
        // row was dropped whenever stamped rows made rows nonempty (codex
        // P1 r13). Already-fetched rows are excluded BY ID too (codex P2,
        // PR #3304 r3): a stamped call that also matches by phone would
        // otherwise re-consume limit slots before the id-dedup, shrinking
        // the pack below three even when more history exists.
        .modify((q) => require('./voice-agent/relay-protocol').whereNotSandboxCall(q)) // a bake-off call is not phone history
        .modify((q) => {
          if (lead.twilio_call_sid && rows.length) {
            q.where(function notAnchor() {
              this.whereNull('twilio_call_sid').orWhereNot('twilio_call_sid', lead.twilio_call_sid);
            });
          }
          if (rows.length) q.whereNotIn('id', rows.map((r) => r.id));
        })
        .orderBy('created_at', 'desc')
        .limit(3 - rows.length)
        .select(...CALL_COLS);
      rows.push(...phoneRows);
    }
    // The three fetches (sid anchor / metadata stamp / phone history) are
    // disjoint by construction, but dedup by id anyway — one call appearing
    // twice would double its transcript in the pack.
    const seenCallIds = new Set();
    const uniqueRows = rows.filter((r) => {
      const key = String(r.id);
      if (seenCallIds.has(key)) return false;
      seenCallIds.add(key);
      return true;
    });
    uniqueRows.sort((a, b) => new Date(b.created_at) - new Date(a.created_at));
    const calls = uniqueRows.map((call) => {
      const { extraction, source } = extractionFromCall(call);
      return {
        id: call.id,
        call_sid: call.twilio_call_sid || null,
        // Sid- or stamp-linked: this call is the LEAD'S OWN evidence, not
        // phone-matched history — summary attach, shared-number filtering,
        // and cap protection all key on it.
        for_this_lead: !!call.__forThisLead,
        direction: call.direction || null,
        duration_seconds: call.duration_seconds || null,
        created_at: call.created_at,
        transcript: call.transcription
          ? String(call.transcription).slice(0, MAX_TRANSCRIPT_CHARS)
          : null,
        has_recording: !!call.recording_url,
        transcription_status: call.transcription_status || null,
        // ENRICHED (V2, status 'valid') extraction only (codex P1, PR
        // #3304 GH r8, AGENTS.md L357-362): extractionFromCall falls back
        // to the legacy ai_extraction blob, and feeding that to the Agent
        // Estimate composer lets a stale or never-validated V1 service,
        // identity, or property value steer a NEW estimate. Without V2 the
        // raw transcript above is the evidence — the same rule the
        // identity probe below already applies.
        extraction: source === 'enriched' ? compactJson(extraction) : null,
        extraction_source: source === 'enriched' ? source : 'transcript_only',
        // ENRICHED only, here too (codex P1, PR #3304 GH r8b + AGENTS.md
        // L357-362: downstream composers read enriched/v2 + raw
        // transcript, NEVER v1). Customer selection is downstream — a
        // stale or hallucinated V1 name on a stamped or shared-phone call
        // would inject the wrong customer's profile, services, tier, and
        // spend into the session. The uncompacted enriched object is kept
        // so identity matching sees full names even when the pack copy is
        // truncated; sanitizePackCall strips it from the payload.
        __rawExtraction: source === 'enriched' ? extraction : null,
      };
    });
    const leadSummary = clampText(lead.transcript_summary, 4000);
    if (leadSummary) {
      // transcript_summary is a ROLLING snapshot of the lead's LATEST
      // summary-producing call — attach it to the owned call whose
      // extraction actually SUPPLIED it (provenance match), not blindly to
      // the newest owned row: a later stamped call that produced no
      // call_summary leaves the lead's summary describing an OLDER call,
      // and pinning it to the newest transcript would misrepresent what it
      // summarizes (codex P2 r14). No provenance match → the summary rides
      // the synthetic summary-only row below instead of claiming a
      // transcript.
      // The ENRICHED (V2) payload keeps its summary at meta.call_summary;
      // only the V1 shape has it top-level. Reading the V1 paths alone made
      // provenance fail for every valid V2 call, so the synthetic row below
      // was always inserted — and being unshifted, it ate one of the three
      // pack slots and could evict the real transcript carrying the identity
      // or service evidence (codex P2 r18).
      const suppliedSummary = (call) => {
        const ex = call.extraction || {};
        const s = String(ex.meta?.call_summary || ex.call_summary || ex.call_metadata?.call_summary || '').trim();
        return s && clampText(s, 4000) === leadSummary;
      };
      const matchingCall = calls.find((call) => call.for_this_lead && suppliedSummary(call));
      if (matchingCall) {
        matchingCall.transcript_summary = leadSummary;
      } else {
        calls.unshift({
          id: `lead-summary:${lead.id}`,
          call_sid: lead.twilio_call_sid || null,
          for_this_lead: true,
          direction: null,
          duration_seconds: lead.call_duration_seconds || null,
          created_at: lead.first_contact_at || lead.created_at || null,
          transcript: null,
          transcript_summary: leadSummary,
          has_recording: !!lead.call_recording_url,
          transcription_status: 'summary_only',
          extraction: {},
          extraction_source: 'none',
        });
      }
    }
    // The cap must never evict the lead's own calls — an owned row can be
    // the OLDEST (the quote call that created the lead, with newer unrelated
    // calls on the same number since), and it is the whole point of the
    // pack. Owned = sid- or stamp-linked (for_this_lead).
    // Cap by PRIORITY CLASS, preserving presentation order (pre-push P1 r1
    // + codex P2, PR #3304). Slot priority: REAL owned transcripts (sid- or
    // stamp-linked — never more than three exist by construction, so the
    // sid anchor is always kept and neither a stamped row nor the synthetic
    // summary can substitute for it), then the synthetic summary row, then
    // phone history. A naive slice let the synthetic row — unshifted to the
    // front — evict the OLDEST real owned transcript whenever three owned
    // rows loaded and the rolling summary provenance-matched none of them,
    // silently dropping the lead's own service/identity evidence. Selection
    // is by priority; ORDER stays exactly as assembled (summary row first,
    // then newest-first), so the pack reads the same.
    const isSyntheticRow = (call) => String(call.id).startsWith('lead-summary:');
    const keep = new Set();
    for (const call of calls) {
      if (keep.size >= 3) break;
      if (call.for_this_lead && !isSyntheticRow(call)) keep.add(call);
    }
    for (const call of calls) {
      if (keep.size >= 3) break;
      if (isSyntheticRow(call)) keep.add(call);
    }
    for (const call of calls) {
      if (keep.size >= 3) break;
      keep.add(call);
    }
    return calls.filter((call) => keep.has(call));
  } catch (err) {
    logger.warn(`[agent-estimate] call load failed: ${err.message}`);
    return [];
  }
}

// Strip the internal extraction carrier before the pack leaves this module:
// it exists only so identity matching can read the UNCOMPACTED enriched
// object (the pack copy may be truncated), and is never part of the payload.
function sanitizePackCall(call) {
  if (!call || typeof call !== 'object') return call;
  const { __rawExtraction, ...rest } = call;
  return rest;
}

// How far back the identity probe looks. Bounded so a lead with a long call
// history can't turn customer disambiguation into an unbounded scan; well
// past the three-call evidence cap it exists to see around.
const IDENTITY_PROBE_LIMIT = 10;

// Customer disambiguation must not be bounded by the three-call EVIDENCE cap
// (codex P2, PR #3275): when the newest owned rows carry no enriched caller
// block, an OLDER stamp- or sid-linked call can still hold the name that
// resolves a shared-phone customer — and loadCalls would never have loaded
// it, so `ownedCalls.find(carriesCallerIdentity)` had nothing to select.
// Identity-only by construction: the returned extraction never enters the
// evidence pack, so the pack's cap and shared-number suppression are
// unchanged. Best-effort — a failed probe just leaves disambiguation where
// it was.
async function loadIdentityCandidate(lead) {
  try {
    const rows = await db('call_log')
      .modify((q) => require('./voice-agent/relay-protocol').whereNotSandboxCall(q))
      .where(function ownedByLead() {
        // The stamp arm requires a SETTLED call — token NULL AND a
        // durable successful pass (codex P1, PR #3304 GH r9: a cleared
        // token alone still admits the retryable extraction_failed lane
        // and queued pending / no_transcription rows, whose stamp a retry
        // can still clear or repoint). The sid arm is stable linkage and
        // carries no such condition.
        this.where(function settledStampArm() {
          this.whereRaw("metadata->>'lead_id' = ?", [String(lead.id)])
            .whereNull('processing_token')
            .where(function settledPass() {
              this.whereNull('processing_status').orWhere('processing_status', 'processed');
            });
        });
        if (lead.twilio_call_sid) this.orWhere('twilio_call_sid', lead.twilio_call_sid);
      })
      .orderBy('created_at', 'desc')
      .limit(IDENTITY_PROBE_LIMIT)
      .select('id', 'twilio_call_sid', 'ai_extraction', 'ai_extraction_enriched',
        'v2_extraction_status', 'created_at');
    for (const row of rows) {
      const { extraction, source } = extractionFromCall(row);
      if (source !== 'enriched') continue;
      const who = extraction?.caller || {};
      // A nonblank LAST name is the matcher's contract (pre-push P1 r2):
      // pickCustomerMatch's multi-row arm requires callerLast — a
      // first-name-only extraction can never disambiguate, and returning
      // it here would stop the scan before an older full-name call.
      if (String(who.last_name || '').trim()) return extraction;
    }
  } catch (err) {
    logger.warn(`[agent-estimate] identity probe failed: ${err.message}`);
  }
  return null;
}

async function resolveCustomer(lead, extraction, phoneKey) {
  if (lead.customer_id) {
    try {
      const linked = await db('customers')
        .where({ id: lead.customer_id })
        .whereNull('deleted_at')
        .first('id', 'first_name', 'last_name', 'phone', 'email', 'address_line1', 'city',
          'state', 'zip', 'pipeline_stage', 'waveguard_tier', 'lawn_type', 'property_sqft',
          'lot_sqft', 'property_type', 'company_name');
      // A confident linked identity does NOT make the phone exclusive: the
      // phone-scoped history loads (SMS thread, prior estimates, phone-matched
      // calls) are keyed on phoneKey, so if ANOTHER customer row owns the same
      // number (household member, property-manager account) that customer's
      // communications would enter this lead's evidence pack — and the
      // external model context. Identity stays recognized; only phone-scoped
      // history gets suppressed by the caller.
      let phoneSharedWithOtherCustomer = false;
      if (linked && phoneKey) {
        const digits = last10(phoneKey);
        if (digits) {
          try {
            const other = await db('customers')
              .whereNot('id', linked.id)
              .whereNull('deleted_at')
              .whereRaw("RIGHT(regexp_replace(COALESCE(phone, ''), '[^0-9]', '', 'g'), 10) = ?", [digits])
              .first('id');
            phoneSharedWithOtherCustomer = !!other;
          } catch (err) {
            // Fail closed: unknown shared-line status suppresses phone
            // history rather than risking another customer's comms leaking.
            logger.warn(`[agent-estimate] shared-phone customer check failed: ${err.message}`);
            phoneSharedWithOtherCustomer = true;
          }
        }
      }
      return {
        customer: linked || null,
        ambiguous: false,
        unavailable: !linked,
        phoneSharedWithOtherCustomer,
      };
    } catch (err) {
      logger.warn(`[agent-estimate] linked customer load failed: ${err.message}`);
      // Exclusivity can't be established either — suppress phone history.
      return { customer: null, ambiguous: false, unavailable: true, phoneSharedWithOtherCustomer: true };
    }
  }
  if (!phoneKey) return { customer: null, ambiguous: false, unavailable: false };
  // A phone matching multiple customer rows is ambiguous even when no other
  // LEAD shares the number (phoneIsShared checks leads only) — the caller
  // must treat this exactly like a shared line and suppress phone-scoped
  // history, or one customer's SMS/estimates leak into another lead's session.
  const match = await loadCustomerByPhone(phoneKey, extraction);
  return {
    customer: match.ambiguous ? null : match.customer,
    ambiguous: match.ambiguous === true,
    unavailable: match.unavailable === true,
  };
}

function formatLaborRateLabel(rate) {
  const n = Number(rate);
  if (!Number.isFinite(n) || n <= 0) return `$${DEFAULT_LABOR_RATE}`;
  return Number.isInteger(n) ? `$${n}` : `$${n.toFixed(2)}`;
}

function suggestedPrompt(lead, currentEstimate, customerAccount = null, loadedLaborRate = DEFAULT_LABOR_RATE) {
  const name = [lead.first_name, lead.last_name].filter(Boolean).join(' ') || 'this lead';
  const action = currentEstimate?.status === 'draft' && currentEstimate?.source === 'estimator_engine'
    ? 'Review and revise the existing Agent Estimate draft'
    : 'Build a new Agent Estimate draft';
  const accountInstruction = customerAccount?.recognized
    ? ' This is a recognized customer expansion: preserve every active current service and its existing paid price, use the current service keys only to establish the starting membership tier, and quote only services the customer wants to add. Pass this selected lead ID to compute_estimate so the engine applies the combined tier only to those additions. Select the customer presentation from the newly quoted service mix.'
    : '';
  return `${action} for ${name}. Read every supplied quote-form field, call transcript, and SMS before selecting services.${accountInstruction} Verify the home/building sqft and lot sqft; for commercial properties verify the treated unit/building sqft, and for lawn verify treatable turf rather than assuming the whole lot. Check the selected service protocols, product availability (say untracked when no count exists), and collected margin using the ${formatLaborRateLabel(loadedLaborRate)} loaded labor rate. Use only compute_estimate for dollars. Show assumptions and conflicting facts, then propose create_agent_estimate_draft for my confirmation. Never send automatically.`;
}

async function buildAgentEstimateContext(leadId) {
  const lead = await db('leads')
    .leftJoin('lead_sources', 'leads.lead_source_id', 'lead_sources.id')
    .select('leads.*', 'lead_sources.name as source_name', 'lead_sources.channel as source_channel')
    .where('leads.id', leadId)
    .whereNull('leads.deleted_at')
    .first();
  if (!lead) return { error: 'lead_not_found' };

  const extractedData = parseJson(lead.extracted_data);
  // Twilio substitutes digit sentinels for suppressed caller IDs (ANONYMOUS/
  // RESTRICTED) and forwarded calls can store an internal tracking line —
  // keying phone-scoped history on either merges unrelated blocked callers
  // into this lead's evidence. Only a verified external number is usable.
  const externalPhone = firstExternalPhone(lead.phone);
  const sharedPhone = externalPhone ? await phoneIsShared(lead) : false;
  const phoneKey = externalPhone && !sharedPhone ? externalPhone : null;
  const rawCalls = await loadCalls(lead, phoneKey);
  // Disambiguate the customer match ONLY with the extraction from THIS
  // lead's OWN call — the newest phone-matched call can belong to a
  // different person on a shared/family line, and its caller name would
  // confidently select the wrong customer profile. Own = the SID-matched
  // call, or (for a SID-less lead reused by an anonymous call) the newest
  // metadata-STAMPED call — both carry for_this_lead, and a stamped call is
  // exactly as much this lead's evidence as a SID one (codex P1 r14: with
  // null here, a multi-customer phone stayed ambiguous and tier/dup-service
  // context was skipped even though the stamped extraction could resolve
  // it). Phone-matched rows never carry the marker, so a shared-line call
  // still cannot steer the match. Among owned calls (newest first), prefer
  // one whose extraction actually CARRIES caller identity — the newest
  // owned call can be identity-less (V2 caller block omitted the name /
  // V1 fallback shape) while an older owned call still holds the
  // corroborating name; passing the empty one made loadCustomerByPhone
  // ambiguous and suppressed tier/current-service context despite usable
  // owned evidence (codex P2 r13).
  const ownedCalls = rawCalls.filter((call) => call.for_this_lead && !String(call.id).startsWith('lead-summary:'));
  // Only an ENRICHED (V2) caller block counts as usable identity here:
  // pickCustomerMatch disambiguates exclusively through `extraction.caller`,
  // so preferring a newer V1 call for its top-level names selected a row the
  // matcher then ignores — leaving a shared-phone customer ambiguous while
  // an older enriched call could have resolved it (codex P2 r18).
  const carriesCallerIdentity = (call) => {
    if (call.extraction_source !== 'enriched') return false;
    const who = call.extraction?.caller || {};
    // A nonblank LAST name, specifically — pickCustomerMatch's multi-row
    // arm requires callerLast, so a first-name-only extraction cannot
    // disambiguate and preferring a newer first-only stamped call over an
    // older full-name call turned a resolvable shared-phone customer into
    // an ambiguous prospect (pre-push P1 r2).
    return !!String(who.last_name || '').trim();
  };
  const identityCall = ownedCalls.find(carriesCallerIdentity) || null;
  const leadCall = identityCall || ownedCalls[0] || null;
  // Nothing in the capped pack carries enriched identity — look past the cap
  // before settling for an identity-less row (codex P2 r19).
  // Enriched extraction ONLY (AGENTS.md L357-362) — an identity-less pack
  // resolves the customer by phone alone rather than by a V1 name.
  const rawOf = (call) => (call?.__rawExtraction || null);
  const identityExtraction = identityCall
    ? rawOf(identityCall)
    : ((await loadIdentityCandidate(lead)) || rawOf(leadCall) || null);
  const {
    customer,
    ambiguous: customerAmbiguous,
    unavailable: customerLookupUnavailable,
    phoneSharedWithOtherCustomer = false,
  } = await resolveCustomer(lead, identityExtraction, phoneKey);
  // Phone-scoped history fails closed on EVERY suppression signal: another
  // lead on the number (sharedPhone), multiple customer rows on the number
  // (customerAmbiguous), or a linked customer whose number another customer
  // row also owns (phoneSharedWithOtherCustomer). Either way the
  // thread/estimates may belong to a different person and must not enter
  // this lead's evidence pack.
  const phoneHistorySuppressed = sharedPhone || customerAmbiguous || phoneSharedWithOtherCustomer;
  // Phone-matched call rows are equally cross-contaminated on an ambiguous
  // or other-customer-shared number; keep only calls tied to THIS lead —
  // sid- or metadata-stamp-linked (for_this_lead) or its own transcript
  // summary. Stamped calls are the lead's own evidence and must survive
  // this suppression (codex P1 r12).
  const calls = ((customerAmbiguous || phoneSharedWithOtherCustomer)
    ? rawCalls.filter((call) => (
      call.for_this_lead || String(call.id).startsWith('lead-summary:')
    ))
    : rawCalls).map(sanitizePackCall);
  const [smsThread, priorEstimates, activities, currentEstimate, memories, loadedLaborRate] = await Promise.all([
    (phoneHistorySuppressed || !phoneKey) ? Promise.resolve([]) : loadSmsThread(phoneKey, { limit: 60 }),
    (phoneHistorySuppressed || !phoneKey) ? Promise.resolve([]) : loadPriorEstimates(phoneKey, { limit: 8 }),
    // shared_phone_note carries ANOTHER prospect's name/estimate state — the
    // same cross-person material the shared-phone suppressions above keep
    // out of the evidence pack, so it must not enter via local activities
    // (estimate-tools accepts activity descriptions as quote evidence).
    db('lead_activities').where({ lead_id: lead.id })
      // IS DISTINCT FROM, not <>: activity_type is nullable and NULL-typed
      // legacy rows must stay in the evidence pack.
      .whereRaw("activity_type IS DISTINCT FROM 'shared_phone_note'")
      .orderBy('created_at', 'desc').limit(30)
      .select('activity_type', 'description', 'metadata', 'created_at').catch(() => []),
    lead.estimate_id
      ? db('estimates').where({ id: lead.estimate_id }).first('id', 'token', 'status', 'source',
        'monthly_total', 'annual_total', 'onetime_total', 'service_interest', 'estimate_data',
        'customer_phone', 'customer_email', 'address', 'archived_at', 'updated_at').catch(() => null)
      : Promise.resolve(null),
    db('agent_estimate_memory').where({ status: 'approved' }).orderBy('reviewed_at', 'desc')
      .limit(20).select('id', 'rule_text', 'rationale', 'version', 'reviewed_at').catch(() => []),
    resolveConfiguredLaborRate(db, { preferPricingConfig: true }),
  ]);

  const profileIsExisting = !!lead.customer_id || !!customer;
  let customerSpend = {
    existingServiceKeys: [], currentServices: [], currentSpendPerVisitTotal: 0,
    currentTier: null, currentTierLabel: null, currentDiscountPct: 0,
  };
  // A recognized customer whose service lookup FAILED must not silently price
  // as if they had no services — that would drop the membership tier and let
  // an active service be quoted again. The flag makes the pricing paths
  // refuse instead of guessing.
  let serviceContextUnavailable = false;
  if (customer?.id) {
    try {
      customerSpend = await loadCurrentServiceSpendContext(db, customer.id);
    } catch (err) {
      serviceContextUnavailable = true;
      logger.warn(`[agent-estimate] current-service spend load failed: ${err.message}`);
    }
  }
  const customerAccount = customer ? {
    recognized: true,
    customer_id: customer.id,
    match_method: lead.customer_id ? 'linked_customer_id' : 'unambiguous_phone',
    active_plan: customerSpend.existingServiceKeys.length > 0,
    current_tier: customerSpend.currentTierLabel || customer.waveguard_tier || null,
    current_discount_pct: customerSpend.currentDiscountPct,
    existing_service_keys: customerSpend.existingServiceKeys,
    current_services: customerSpend.currentServices,
    current_spend_per_visit_total: customerSpend.currentSpendPerVisitTotal,
    service_context_unavailable: serviceContextUnavailable,
  } : customerLookupUnavailable ? {
    // A lookup FAILURE (missing linked row or an errored phone query) is not
    // a no-match — an existing member could be hiding behind it. recognized
    // + service_context_unavailable makes the pricing paths refuse instead
    // of quoting a possible member as a new prospect.
    recognized: true,
    customer_id: lead.customer_id || null,
    match_method: lead.customer_id
      ? 'linked_customer_id_unavailable'
      : 'phone_lookup_unavailable',
    active_plan: false,
    current_tier: null,
    current_discount_pct: 0,
    existing_service_keys: [],
    current_services: [],
    current_spend_per_visit_total: 0,
    service_context_unavailable: true,
  } : {
    recognized: false,
    customer_id: null,
    match_method: sharedPhone
      ? 'shared_phone_suppressed'
      : (customerAmbiguous ? 'ambiguous_customer_suppressed' : null),
    active_plan: false,
    current_tier: null,
    current_discount_pct: 0,
    existing_service_keys: [],
    current_services: [],
    current_spend_per_visit_total: 0,
  };
  const currentEstimateData = parseJson(currentEstimate?.estimate_data);
  const currentEngine = currentEstimateData.estimatorEngine || {};
  const contact = {
    name: [lead.first_name, lead.last_name].filter(Boolean).join(' ') || null,
    phone: lead.phone || null,
    email: lead.email || null,
    address: [lead.address, lead.city, lead.zip].filter(Boolean).join(', ') || null,
  };

  return {
    lead: {
      id: lead.id,
      customer_id: lead.customer_id || null,
      ...contact,
      service_interest: lead.service_interest || null,
      lead_type: lead.lead_type || null,
      status: lead.status || null,
      urgency: lead.urgency || null,
      is_commercial: lead.is_commercial === true,
      source_name: lead.source_name || null,
      source_channel: lead.source_channel || null,
      first_contact_at: lead.first_contact_at || lead.created_at,
    },
    quote_form: {
      message_fields: collectSubmissionText(extractedData),
      extracted_data: compactJson(extractedData),
    },
    calls,
    sms_thread: smsThread,
    activities: (activities || []).map((activity) => ({
      type: activity.activity_type,
      description: clampText(activity.description, 1200),
      metadata: compactJson(parseJson(activity.metadata), 3000),
      created_at: activity.created_at,
    })),
    customer_profile: customer ? {
      id: customer.id,
      name: [customer.first_name, customer.last_name].filter(Boolean).join(' ') || null,
      phone: customer.phone || null,
      email: customer.email || null,
      address: [customer.address_line1, customer.city, customer.state, customer.zip].filter(Boolean).join(', ') || null,
      pipeline_stage: customer.pipeline_stage || null,
      waveguard_tier: customer.waveguard_tier || null,
      lawn_type: customer.lawn_type || null,
      treatable_lawn_sqft: customer.property_sqft || null,
      lot_sqft: customer.lot_sqft || null,
      property_type: customer.property_type || null,
      company_name: customer.company_name || null,
    } : null,
    customer_account: customerAccount,
    is_existing_customer: profileIsExisting,
    shared_phone_history_suppressed: sharedPhone,
    ambiguous_customer_history_suppressed: customerAmbiguous,
    // Linked identity is confident, but another customer row owns the same
    // number — phone-scoped history is suppressed above so the other
    // account's comms stay out of this lead's evidence pack.
    customer_phone_shared_with_other_customer: phoneSharedWithOtherCustomer,
    prior_estimates: priorEstimates,
    current_estimate: currentEstimate ? {
      id: currentEstimate.id,
      token: currentEstimate.token,
      status: currentEstimate.status,
      source: currentEstimate.source,
      monthly_total: Number(currentEstimate.monthly_total || 0),
      annual_total: Number(currentEstimate.annual_total || 0),
      onetime_total: Number(currentEstimate.onetime_total || 0),
      service_interest: currentEstimate.service_interest || null,
      // The send endpoint delivers to the contact snapshot stored ON the
      // estimate, not the lead's current contact — the UI must display and
      // gate on these values so a post-draft lead correction can't silently
      // send the link to a stale phone/email.
      customer_phone: currentEstimate.customer_phone || null,
      customer_email: currentEstimate.customer_email || null,
      // The priced service address snapshot — a post-draft lead-address
      // correction must gate delivery exactly like a phone/email change
      // (the estimate's pricing and property evidence describe THIS parcel).
      address: currentEstimate.address || null,
      // An archived linked estimate is replaceable, not blocking — the
      // confirmed write path already permits a replacement draft, so the
      // workspace must not treat the archived row as a live block.
      archived: !!currentEstimate.archived_at,
      agent_origin: currentEngine.origin || null,
      lane: currentEngine.lane || null,
      lane_reasons: currentEngine.laneReasons || [],
      editable_here: currentEstimate.status === 'draft'
        && !currentEstimate.archived_at
        && currentEstimate.source === 'estimator_engine'
        && currentEngine.origin === 'manual_agent',
      presentation_template: currentEngine.presentationTemplate || null,
      service_template_keys: currentEngine.serviceTemplateKeys || [],
      failed_delivery_channels: Array.isArray(currentEstimateData.deliveryState?.failedChannels)
        ? currentEstimateData.deliveryState.failedChannels.filter((channel) => ['sms', 'email'].includes(channel))
        : [],
      updated_at: currentEstimate.updated_at,
    } : null,
    approved_learning: memories,
    pricing_policy: {
      pricing_authority: 'generateEstimate',
      loaded_labor_rate_per_hour: loadedLaborRate,
      target_collected_margin: 0.35,
      protocols_and_inventory_may_change_scope_or_review_status_but_never_price: true,
      inventory_null_means: 'untracked, not in stock',
      send_policy: 'operator_only',
    },
    suggested_prompt: suggestedPrompt(lead, currentEstimate, customerAccount, loadedLaborRate),
  };
}

module.exports = {
  buildAgentEstimateContext,
  _private: { clampText, collectSubmissionText, compactJson, parseJson, suggestedPrompt },
};
