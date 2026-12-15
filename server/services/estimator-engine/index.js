/**
 * Estimator Engine — orchestrator.
 *
 * Call transcript + SMS thread + profile + property data → composed estimate
 * intent → deterministic pricing → DRAFT estimate in one of three lanes
 * (green / yellow / red). Triggered from the call-recording processor on
 * quote-flavored calls behind GATE_ESTIMATOR_ENGINE (default OFF). The
 * engine posts exactly ONE admin notification per call — a draft-ready
 * notice, or the classic "quote promised — send it" fallback when it can't
 * draft — replacing (not duplicating) the generic quote-promised bells,
 * which are gated off while this engine is on.
 *
 * HARD RULES
 *   - The LLM composes intent only; the pricing engine owns every dollar.
 *   - Drafts only. Sending stays with the operator, always.
 *   - Fail-open: any engine failure degrades to the fallback notification —
 *     a processing error must never eat the quote promise.
 *
 * Kill switch: unset/false GATE_ESTIMATOR_ENGINE. Model override:
 * ESTIMATOR_ENGINE_MODEL (defaults to the DEEP tier).
 */

const db = require('../../models/db');
const logger = require('../logger');
const { deliveryClaimFresh } = require('../admin-estimate-persistence');
const contextBuilder = require('./context-builder');
const { buildCallContext, existingDraftForCall } = contextBuilder;
const { resolvePropertyFacts, normalizeParcelView, SQFT_SOURCES } = require('./source-arbitration');
const { hasWrongPremiseFlag } = require('../lookup-confidence');
const { resolveCallAgreedPrice, formatAgreedPriceLabel } = require('../../utils/call-agreed-price');
// Terminal, money-bearing estimate statuses + the row-scoped verdict
// reasons — ONE shared definition each (utils/estimate-claim-sql.js; see its
// doc for why an agreed-price cleanup must never stamp a terminal row,
// codex #4815 r2 P0, and why its call marker is row-scoped, r6 P0).
const {
  TERMINAL_ESTIMATE_STATUSES, isRowScopedDraftBlockReason, ROW_SCOPED_DRAFT_BLOCK_REASONS,
  // The multi-entry quarantine queue (codex #4815 r8 P1) and the assessment
  // exception's durable provenance (r8 P2) — one definition each.
  quarantineQueueEntries, QUARANTINE_QUEUE_APPEND_SQL, QUARANTINE_QUEUE_MAP_SQL, QUARANTINE_QUEUE_KEY,
  LEGACY_QUARANTINE_KEY, estimateEarnsAssessmentException, ASSESSMENT_EXCEPTION_ABSENT_SQL,
} = require('../../utils/estimate-claim-sql');

// A wrong-premise lookup poisons the RECORD leg too, not just the enriched
// payload buildEngineInput already rejects: an 'address' flag means the
// geocoder snapped to a DIFFERENT premise, so the county home/lot
// dimensions describe the SNAPPED parcel — arbitrated in as high-confidence
// 'county' facts they would size and green-lane a draft for the wrong
// house. Strip the parcel-scoped signals before arbitration; caller-stated
// extraction facts and the (address-matched) profile stay, and the draft
// falls to the fallback-source machinery that already routes to review.
// Deliberately NOT the broader global-flag check: an 'all' flag on an
// AI-backed record describes the RIGHT address — arbitration grades those
// dimensions low-confidence LOOKUP_ESTIMATE and routes to a reviewable
// draft, which stripping would needlessly turn red (the strict rule stays
// on the customer-facing path, which has no review lane). The snappedRecord
// check survives an enrichment failure (flags live on the enriched payload,
// the audit marker on the record itself).
// The unit-answer fence's QUIET block reasons (clarify write-back): the
// engine neither bells "an estimate already covers this" nor retries —
// pending = the reply's own re-run owns the replacement; retracted = the
// human retired the fence this run had adopted (pre-push codex P1, r8).
const UNIT_FENCE_QUIET_REASONS = ['unit_answer_pending', 'unit_answer_retracted'];

function parcelSignalsDescribeGatheredAddress({ enriched, propertyRecord }) {
  if (hasWrongPremiseFlag(enriched)) return false;
  if (propertyRecord?._addressAudit?.snappedRecord) return false;
  return true;
}
const { composeIntent } = require('./intent-composer');
const {
  LANES,
  buildEngineInput,
  deriveTotals,
  compsBand,
  calibrationWarnings,
  classifyLane,
  createDraftEstimate,
} = require('./draft-builder');
const { offerPlanWithOneTimeChoice, planCanShowOneTimeChoice, callerIsPlanMember } = require('./one-time-pest-both-options');
const { flagLookupPalmCountForReview } = require('./lookup-palm-review');


// Re-point (or clear) an existing draft's lead links when the call's CURRENT
// linkage differs from what the draft recorded (codex P1, PR #3304): an
// in-pipeline draft can persist against a stamp a later retry then cleared
// or repointed, and returning it unreconciled leaves estimate_data.lead_id
// and leads.estimate_id advancing the WRONG pipeline record. Acts only on
// DURABLE evidence: a repoint requires the current lead resolved via sid or
// the metadata stamp (the phone-touched arm is bounded to the call's
// processing window — any later edit makes the same lead read as mere
// history, which must clear nothing); an unlink must be POSITIVELY
// established (lookup succeeded, no stamp on the call, and the draft's lead
// does not carry this call's sid or is gone). All three writes are one
// transaction; the whole reconcile is non-blocking.
async function reconcileExistingDraftLinks(existing, context) {
  try {
    const draftData = (() => {
      try {
        const data = typeof existing.estimate_data === 'string'
          ? JSON.parse(existing.estimate_data) : (existing.estimate_data || {});
        return data && typeof data === 'object' ? data : {};
      } catch { return {}; }
    })();
    const draftLeadId = draftData.lead_id ? String(draftData.lead_id) : null;
    const currentLeadId = (context?.lead?.id && context?.leadIsForThisCall)
      ? String(context.lead.id) : null;
    const durableRepoint = !!currentLeadId && ['sid', 'stamp'].includes(context?.leadLinkage);
    let establishedAbsence = false;
    if (!currentLeadId && draftLeadId && !context?.leadLookupUnavailable) {
      const callStamp = (() => {
        try {
          const md = typeof context?.call?.metadata === 'string'
            ? JSON.parse(context.call.metadata) : (context?.call?.metadata || {});
          return md?.lead_id ? String(md.lead_id) : null;
        } catch { return null; }
      })();
      if (!callStamp) {
        const draftLead = await db('leads')
          .where({ id: draftLeadId })
          .whereNull('deleted_at')
          .first('twilio_call_sid');
        establishedAbsence = !draftLead
          || !(draftLead.twilio_call_sid && context?.call?.twilio_call_sid
            && draftLead.twilio_call_sid === context.call.twilio_call_sid);
      } else {
        // The call CARRIES a stamp, yet the loader (which follows stamps
        // before any fallback) produced no lead while the lookup itself
        // succeeded — the stamped target is soft-deleted or otherwise
        // unusable, i.e. the draft's recorded linkage no longer holds
        // (codex P1, PR #3304 r18: refusing here returned null and the
        // caller presented the former lead's draft as verified). The
        // in-transaction revalidation re-establishes this against live
        // state before anything changes.
        establishedAbsence = true;
      }
    }
    // Fast-path gate on the pre-transaction snapshot; the AUTHORITATIVE
    // comparison re-runs inside the transaction against the LOCKED row
    // (codex P1, PR #3304 r5): with two concurrent reconciles, the loser's
    // snapshot lead is stale, and cleaning up by it would unlink the
    // wrong lead — leaving two leads pointing at one estimate.
    const draftLinkageDurable = ['sid', 'stamp'].includes(draftData.lead_linkage);
    if ((durableRepoint || (establishedAbsence && draftLinkageDurable)) && draftLeadId !== currentLeadId) {
      let relinked = null;
      await db.transaction(async (trx) => {
        // RE-READ under the row lock and patch ONLY the linkage keys
        // (codex P0, PR #3304 r4): a pre-transaction snapshot write would
        // silently erase an admin's concurrent service/pricing edits.
        // Mutable estimator-engine DRAFTS only — a sent/accepted/
        // finalized estimate is a customer-facing record this reconcile
        // must never touch.
        const fresh = await trx('estimates')
          .where({ id: existing.id })
          .forUpdate()
          .first('id', 'status', 'archived_at', 'estimate_data');
        // Every STILL-SENDABLE or RESENDABLE status is in scope (codex
        // P0/P1, PR #3304 r13/r18): scheduled/send_failed can still
        // deliver, and sent/viewed rows support resend and keep live
        // public-token access — archiving blocks all of it. A MID-SEND
        // ('sending') row is marked+archived too (codex P0 r19) — its
        // status stays untouched so the in-flight send's own terminal
        // write can land, and sendEstimateNow's LOCKED pre-delivery
        // verdict check serializes against this transaction and aborts
        // when the marker committed first. Money-bearing terminals
        // (accepted/declined/expired) get a MARKER-ONLY invalidation
        // (codex P0 r26): status, archive state, and money fields are
        // preserved — conversion already happened and is the operator's
        // to unwind — but the marker still lands, because the permanent
        // public token would otherwise keep serving content composed for
        // the wrong lead forever (estimateLinkageInvalidated blocks every
        // public surface on it).
        if (!fresh) return;
        const freshStatus = String(fresh.status || '').toLowerCase();
        const midSend = freshStatus === 'sending';
        const terminalRow = ['accepted', 'declined', 'expired'].includes(freshStatus);
        if (!terminalRow && !['draft', 'scheduled', 'send_failed', 'sent', 'viewed', 'sending'].includes(freshStatus)) return;
        const freshData = (() => {
          try {
            const data = typeof fresh.estimate_data === 'string'
              ? JSON.parse(fresh.estimate_data) : (fresh.estimate_data || {});
            return data && typeof data === 'object' ? data : {};
          } catch { return null; }
        })();
        if (!freshData) return;
        // Already invalidated by a peer (codex P1, PR #3304 r17): a
        // reconciler whose snapshot predates the first commit must not
        // re-process — it would overwrite linkage_invalidated_from with
        // null and lose the audit provenance. The MARKER alone decides
        // (codex P1 r18): an OPERATOR-archived row has no marker, and
        // skipping it would leave it revivable via /unarchive with its
        // stale links intact — it still gets the full invalidation.
        if (freshData.estimatorEngine?.linkage_invalidated_at) return;
        // Everything below keys off the LOCKED row's linkage, never the
        // snapshot: a peer reconcile may have already moved it.
        const freshLeadId = freshData.lead_id ? String(freshData.lead_id) : null;
        if (freshLeadId === currentLeadId) return;
        const freshLinkageDurable = ['sid', 'stamp'].includes(freshData.lead_linkage);
        if (!(durableRepoint || (establishedAbsence && freshLinkageDurable))) return;
        // Re-validate the call's CURRENT linkage inside the transaction
        // (pre-push P1 r6): estimator runs are detached — an older run
        // can acquire this lock LAST and would otherwise undo a retry's
        // correct relink with its stale context; the absence path must
        // also hold for the FRESH lead, not the snapshot's. The call row
        // is the source of truth.
        // Lead lock FIRST, then the CALL row LOCKED for the rest of this
        // transaction (codex P1, PR #3304 GH r9): a plain SELECT let a
        // NEWER retry restore the linkage between this read and the
        // estimate write, so an older reconciler archived a now-valid
        // draft on its stale verdict — and the newer pass, having already
        // scanned, saw the marker and never rebuilt. Order stays
        // estimates → leads → call_log, matching accept/decline.
        if (freshLeadId) await trx('leads').where({ id: freshLeadId }).forUpdate().first('id');
        const callRow = context?.call?.id
          ? await trx('call_log').where({ id: context.call.id }).forUpdate()
            .first('twilio_call_sid', 'metadata')
          : null;
        if (!callRow) return;
        const liveStamp = (() => {
          try {
            const md = typeof callRow.metadata === 'string' ? JSON.parse(callRow.metadata) : (callRow.metadata || {});
            return md?.lead_id ? String(md.lead_id) : null;
          } catch { return null; }
        })();
        if (currentLeadId) {
          const stillLinked = liveStamp === currentLeadId
            || (context?.leadLinkage === 'sid' && !!callRow.twilio_call_sid
              && context?.lead?.twilio_call_sid === callRow.twilio_call_sid);
          if (!stillLinked) return;
        } else {
          if (liveStamp) {
            // An unlink with a LIVE stamp holds only when the stamped
            // target is gone (the decision-phase deleted-target case) —
            // an alive target means the linkage stands and nothing may
            // change (codex P1, PR #3304 r18).
            const stampTarget = await trx('leads')
              .where({ id: liveStamp })
              .whereNull('deleted_at')
              .first('id');
            if (stampTarget) return;
          }
          if (freshLeadId) {
            const freshLead = await trx('leads').where({ id: freshLeadId }).whereNull('deleted_at').first('twilio_call_sid');
            const sidLinked = !!(freshLead?.twilio_call_sid && callRow.twilio_call_sid
              && freshLead.twilio_call_sid === callRow.twilio_call_sid);
            if (sidLinked) return;
          }
        }
        // A FRESH delivery claim means sendEstimateNow read its final
        // verdict under this same row lock and is mid-provider-handoff
        // (codex P0, PR #3304 r20/r22): a marker committed now would land
        // AFTER that verdict while the delivery still runs. The
        // invalidation is DUE (every decision check above passed), so it
        // must not be lost either — record a durable PENDING marker
        // (estimate_data only; status/archive untouched, the send owns
        // the row) that the send's claim release consumes into the full
        // invalidation. The caller still gets the fail-closed 'error'
        // outcome, and sendEstimateNow treats a pending marker as
        // invalidated, so the row can never be resent in the interim.
        if (deliveryClaimFresh(freshData.estimatorEngine)) {
          if (!freshData.estimatorEngine?.invalidation_pending_at) {
            freshData.estimatorEngine = {
              ...(freshData.estimatorEngine && typeof freshData.estimatorEngine === 'object' ? freshData.estimatorEngine : {}),
              invalidation_pending_at: new Date().toISOString(),
              invalidation_pending_from: freshLeadId || null,
              invalidation_pending_to: currentLeadId || null,
            };
            await trx('estimates').where({ id: existing.id })
              .update({ estimate_data: JSON.stringify(freshData), updated_at: new Date() });
          }
          relinked = { deferred: true, from: freshLeadId || 'none', to: currentLeadId || 'none' };
          return;
        }
        // NO durable linkage change ever reuses the draft (codex P0, PR
        // #3304 r8/r10): its composed content — recipient, address,
        // engine inputs, totals — was built from the FORMER lead, and
        // whether the linkage moved (repoint) or dissolved (established
        // unlink), reusing it risks a wrong-customer proposal and PII
        // disclosure. Both paths INVALIDATE: old lead unlinked, linkage
        // keys removed, durable marker set, and the row ARCHIVED
        // atomically — it drops out of admin's sendable surface, and
        // every duplicate guard already excludes archived rows, so the
        // stale draft cannot block its own rebuild
        // (existingDraftForCall excludes marked drafts and the engine
        // rebuilds from the corrected context).
        delete freshData.lead_id;
        delete freshData.lead_linkage;
        freshData.estimatorEngine = {
          ...(freshData.estimatorEngine && typeof freshData.estimatorEngine === 'object' ? freshData.estimatorEngine : {}),
          linkage_invalidated_at: new Date().toISOString(),
          linkage_invalidated_from: freshLeadId || null,
          linkage_invalidated_to: currentLeadId || null,
        };
        await trx('estimates').where({ id: existing.id })
          .update({
            estimate_data: JSON.stringify(freshData),
            // Scheduling is CANCELED atomically (codex P0, PR #3304 r14):
            // a 'scheduled' or 'send_failed' row returns to an inert
            // draft with no due time, so the cron can never claim the
            // invalidated content even through a guard gap. A mid-send
            // row keeps its status — the send flow owns it (P0 r19). A
            // TERMINAL row keeps status, archive state, and money fields
            // — the marker alone kills its public token (P0 r26).
            ...(terminalRow ? {} : { archived_at: new Date() }),
            ...(midSend || terminalRow ? {} : { status: 'draft', scheduled_at: null }),
            updated_at: new Date(),
          });
        if (freshLeadId) {
          // Only if the OLD lead still points at this draft — a lead
          // relinked elsewhere is not ours to touch.
          await trx('leads').where({ id: freshLeadId, estimate_id: existing.id })
            .update({ estimate_id: null });
        }
        relinked = { from: freshLeadId || 'none', to: currentLeadId || 'none', invalidated: true };
      });
      if (relinked?.deferred) {
        logger.info(`[estimator-engine] invalidation of draft ${existing.id} DEFERRED behind a live delivery claim (${relinked.from} → ${relinked.to}) — pending marker recorded`);
        return 'error';
      }
      if (relinked) {
        logger.info(`[estimator-engine] ${relinked.invalidated ? 'invalidated' : 'unlinked'} existing draft ${existing.id} after call linkage change (${relinked.from} → ${relinked.to})`);
        return relinked.invalidated ? 'invalidated' : 'unlinked';
      }
    }
    return null;
  } catch (relinkErr) {
    // Distinct failure outcome (codex P1, PR #3304 r11): a DB error here
    // can hide a durable repoint, and the caller must not surface the
    // draft as reusable on it.
    logger.warn(`[estimator-engine] existing-draft relink failed: ${relinkErr.message}`);
    return 'error';
  }
}

function estimatorEngineEnabled() {
  const flag = process.env.GATE_ESTIMATOR_ENGINE;
  return flag === '1' || flag === 'true' || flag === 'on';
}

// Headline amount for the draft bell. One-time work (fire ant treatment, a
// single ant job) prices entirely into oneTime with monthly=0, so keying the
// title off monthly alone rendered real $242–$301 jobs as "$0/mo" in the
// review queue — the title is the triage signal, and a $0 draft reads as
// nothing to send. Recurring still leads with /mo; a genuinely unpriced draft
// says so instead of quoting zero.
function draftAmountLabel({ monthly, oneTime }) {
  const mo = Number(monthly) || 0;
  const once = Number(oneTime) || 0;
  if (mo) return `$${mo}/mo`;
  if (once) return `$${once} one-time`;
  return 'amount TBD';
}

// A unit the customer supplied AFTER the call (clarify write-back): the
// re-run composes the address WITH it, since the original extraction and
// the lead line may still describe the whole building. A line already
// carrying the SAME dwelling unit (any spelling, either position — the
// write-back formats it as its own comma segment, "street, Apt 204,
// city") is left alone; a DIFFERENT dwelling unit is the stale or
// misheard one the customer's answer corrects, so it is replaced — never
// kept beside the answer. A STRUCTURAL component ("Bldg 9", "Floor 2") is
// a resolved building, not the apartment: it is preserved and the
// dwelling unit is added beside it (pre-push codex P1 on #3804).
function withUnitOverride(line, context) {
  const unit = String(context?.unitLineOverride || '').trim();
  if (!unit || !line) return line;
  const {
    splitStreetLineUnitParts, unitLineValueKey, splitUnitFirstLine, dwellingUnitOnLine, structuralUnitPart,
  } = require('../../utils/address-normalizer');
  const rebuiltUnit = (existingUnit) => [structuralUnitPart(existingUnit), unit].filter(Boolean).join(' ');
  // The supported UNIT-FIRST form ("Apt 204, 123 Main St, …"): the splitter
  // would read the leading unit as the street and the override would be
  // doubled in front of it (codex r3 P2 on #3796). Same-unit = untouched;
  // a different one is replaced in place, the form kept.
  const unitFirst = splitUnitFirstLine(String(line));
  if (unitFirst) {
    const dwelling = dwellingUnitOnLine(String(line));
    if (dwelling && unitLineValueKey(dwelling) === unitLineValueKey(unit)) return line;
    return `${rebuiltUnit(unitFirst.unit)}, ${unitFirst.rest}`;
  }
  const parsed = splitStreetLineUnitParts(String(line));
  if (parsed.unit) {
    const dwelling = dwellingUnitOnLine(String(line));
    if (dwelling && unitLineValueKey(dwelling) === unitLineValueKey(unit)) return line;
    return [`${parsed.street} ${rebuiltUnit(parsed.unit)}`, parsed.tail].filter(Boolean).join(', ');
  }
  const parts = String(line).split(',');
  parts[0] = `${parts[0].trim()} ${unit}`;
  return parts.map((p, i) => (i === 0 ? p : ` ${p.trim()}`)).join(',');
}

function addressFromContext(context) {
  return withUnitOverride(addressFromContextBase(context), context);
}

// The street this run HEARD, for the unit-adoption compare: the extracted
// street as spoken (before addressFromContextBase's locality borrow — a
// street-only extraction can be lent an unrelated lead's city/ZIP, which
// would read as another building and skip the stamped unit; codex r9 P1
// on #3804), else the composed line, whose lead/customer sources carry
// their own locality.
function ownStreetForUnitAdoption(context) {
  const sa = context?.extraction?.property?.service_address;
  if (sa?.street_line_1) {
    // The extraction's OWN city/ZIP ride along (codex r14 P1 on #3804):
    // sameStreetAddress treats a missing locality as a match, so a bare
    // street would let a reprocess that heard the same numbered street in
    // ANOTHER city adopt the old fence and draft the old building. Only
    // BORROWED locality is excluded; a genuinely street-only extraction
    // still compares on the street alone.
    const zip = sa.postal_code ? String(sa.postal_code).trim() : '';
    return [String(sa.street_line_1).trim(), sa.city ? String(sa.city).trim() : null, zip ? `FL ${zip}` : null]
      .filter(Boolean).join(', ');
  }
  return String(addressFromContextBase(context) || '').trim();
}

function addressFromContextBase(context) {
  // The item-bound building of a clarify re-run outranks EVERY other
  // source — the extraction (a reprocess may name another building) and,
  // for a fallback context with no extraction at all, the lead/customer
  // lines (which could describe another property entirely; pre-push codex
  // P1 on the unit write-back).
  const ov = context.serviceAddressOverride;
  if (ov?.street_line_1) {
    let city = ov.city || null;
    let zip = ov.postal_code || null;
    if (!city && !zip) {
      // A street-only building (unit_ask_building carries what the caller
      // said) borrows locality ONLY from a record naming the SAME street —
      // the extraction, this call's lead, the trusted profile — never from
      // one that may describe another property; with no such record the
      // street stands alone rather than a "…, FL" that geocodes nowhere
      // (pre-push codex P1 on #3804, r9).
      const { splitUnitFirstLine } = require('../../utils/address-normalizer');
      const sa = context.extraction?.property?.service_address;
      const trusted = (!context.customerPhoneAmbiguous && context.customer) || null;
      const same = [
        sa?.street_line_1 ? { street: sa.street_line_1, city: sa.city, zip: sa.postal_code } : null,
        context.leadIsForThisCall && context.lead?.address ? { street: context.lead.address, city: context.lead.city, zip: context.lead.zip } : null,
        trusted?.address_line1 ? { street: trusted.address_line1, city: trusted.city, zip: trusted.zip } : null,
      ].find((c) => c && (c.city || c.zip) && sameStreetAddress(splitUnitFirstLine(c.street)?.rest || c.street, ov.street_line_1));
      if (same) { city = same.city || null; zip = same.zip || null; }
    }
    return [ov.street_line_1, city, [city || zip ? 'FL' : null, zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
  }
  const sa = context.extraction?.property?.service_address;
  if (sa?.street_line_1) {
    // Street-only extractions (city/ZIP nullable in the schema) borrow
    // locality — a bare street would geocode ambiguously. But when the
    // extraction supplies its OWN city (possibly a different property than
    // the profile), never graft another record's ZIP onto it — a mixed
    // "Sarasota, FL 34209" locates the wrong parcel. Borrow order: THIS
    // call's lead first (a second-property quote carries its locality on the
    // current lead, not the home on file), then the trusted profile.
    const trusted = (!context.customerPhoneAmbiguous && context.customer) || null;
    if (sa.city || sa.postal_code) {
      return [sa.street_line_1, sa.city, [sa.state || 'FL', sa.postal_code].filter(Boolean).join(' ')]
        .filter(Boolean).join(', ');
    }
    const currentLead = context.leadIsForThisCall ? context.lead : null;
    // City and ZIP must come from the SAME record — borrowing a city from
    // one source and a ZIP from another can compose a locality that exists
    // nowhere ("other property's city, this property's ZIP") and geocode the
    // wrong parcel. Take the first source that has any locality and use only
    // its fields.
    const locality = [currentLead, trusted, context.lead]
      .find((src) => src && (src.city || src.zip)) || null;
    const city = locality?.city || null;
    const zip = locality?.zip || null;
    const stateZip = [city || zip ? 'FL' : null, zip].filter(Boolean).join(' ');
    return [sa.street_line_1, city, stateZip].filter(Boolean).join(', ');
  }
  const leadAddress = context.lead?.address
    ? [context.lead.address, context.lead.city, context.lead.zip].filter(Boolean).join(', ')
    : null;
  // An AMBIGUOUS shared-phone match must not supply the service address —
  // pricing rows[0]'s saved home when the call itself established no address
  // drafts the wrong property. No address → red lane, correctly.
  const customerAddress = (context.customer?.address_line1 && !context.customerPhoneAmbiguous)
    ? [context.customer.address_line1, context.customer.city, [context.customer.state, context.customer.zip].filter(Boolean).join(' ')]
      .filter(Boolean).join(', ')
    : null;
  // THIS call's lead (sid-matched / touched by this call's processing)
  // outranks the saved profile — an existing customer asking about a second
  // or rental property has that address on the current lead, not the home
  // on file. Only STALE phone-history leads yield to the profile.
  if (context.leadIsForThisCall && leadAddress) return leadAddress;
  if (context.isExistingCustomer) return customerAddress || leadAddress;
  return leadAddress || customerAddress;
}

function commercialHint(context) {
  const propType = String(context.extraction?.property?.property_type || '').toLowerCase();
  return propType === 'commercial' || context.lead?.is_commercial === true;
}

// Phone-aware DBPR classification for a suite a LISTING sized (PR 5b). Only
// a license result changes anything, and only the classification fields: the
// listing's value, source, url and evidence are kept. Fail-open.
async function classifyListingSuiteByLicense(suiteSize, { addressLine, phone, commercialRiskType, commercialSubtype }) {
  try {
    const { resolveCommercialSuiteSize } = require('../commercial-suite-size');
    const { suiteAddressParts } = require('../commercial-suite-size/address-parts');
    const license = await resolveCommercialSuiteSize({
      address: suiteAddressParts(addressLine), phone, businessNameHint: null, commercialRiskType, commercialSubtype,
    }, { skipWebSearch: true, skipListing: true });
    if (license && license.source === SQFT_SOURCES.LICENSE_SEATS) {
      return {
        ...suiteSize,
        licenseBacked: true,
        businessType: 'restaurant_food',
        businessName: license.businessName || suiteSize.businessName || null,
        ...(license.seats != null ? { seats: license.seats } : {}),
        // The license record that justified the classification rides with the result.
        evidence: [...(suiteSize.evidence || []), ...(license.evidence || [])],
      };
    }
  } catch (err) {
    logger.warn(`[estimator-engine] listing suite license classification failed: ${err.message}`);
  }
  return suiteSize;
}

const { sameStreetAddress, addressAddsLocality, addressCompletesGatheredStreet } = require('./address-compare');
const { applyBusinessCommercialVerdict, stampBusinessScope, withoutBusinessListing } = require('./business-scope-engine');

// Property lookup + (when the county roll is unassessed) the
// subdivision-median dig. Both fail-open.
async function gatherPropertySignals(context, { refreshLookup = false, persistLookup = true } = {}) {
  const address = addressFromContext(context);
  let propertyRecord = null;
  let enriched = null;
  let lookupCache = null;
  if (address) {
    try {
      const { performPropertyLookup } = require('../../routes/property-lookup-v2');
      // Scope decision: lookup-callers.js (estimator_engine opts in: the
      // lookup sizes a commercial suite itself and the pipeline adopts that
      // result below instead of resolving the same suite a second time).
      const { lookupOptionsFor } = require('../property-lookup/lookup-callers');
      const lookup = await performPropertyLookup(address, lookupOptionsFor('estimator_engine', {
        ...(refreshLookup ? { refresh: true } : {}),
        // dryRun replays are documented read-only — no cache rows behind.
        ...(persistLookup ? {} : { persist: false }),
      }));
      propertyRecord = lookup?.propertyRecord || null;
      // The normalized profile carries the pricing feature modifiers the raw
      // record doesn't (pool/cage, shrub density, landscape complexity,
      // water adjacency) — dropping it priced known features as absent.
      // Minus the Places listing (never stored; business-scope-engine.js).
      enriched = withoutBusinessListing(lookup?.enriched || null);
      lookupCache = lookup?.meta?.cache || null;
    } catch (err) {
      logger.warn(`[estimator-engine] property lookup failed (continuing without): ${err.message}`);
    }
  }

  const parcelView = normalizeParcelView(propertyRecord);

  let subdivisionMedian = null;
  if (parcelView?.unassessedVacant && parcelView.subdivision && parcelView.county) {
    // The lookup's fresh path already queried the plat median and stamped
    // it on the record (property-lookup-v2: _subdivisionMedian, exposed as
    // enriched.subdivisionMedian) — reuse it rather than hitting the county
    // layer a second time. The direct dig remains only for rows the lookup
    // served without a stamp (cached before the stamp existed).
    // The profile is the ONLY reader of the lookup's raw _subdivisionMedian
    // stamp: enriched.subdivisionMedian is null for a unit-inside-a-building
    // lookup, a thin sample, an unconfirmed address, or a parcel that stopped
    // reading as unassessed, and every one of those gates must hold here
    // too — so the engine never touches the raw stamp itself. No profile →
    // the pre-existing direct dig. Same sample floor the profile applies
    // (subdivisionMedianEstimate) and source arbitration checks again.
    const { lookupSubdivisionMedianLivingSqft, SUBDIVISION_MEDIAN_MIN_SAMPLES } = require('../property-lookup/county-parcel-gis');
    const stamped = enriched ? enriched.subdivisionMedian : undefined;
    if (Number(stamped?.medianSqft) > 0 && Number(stamped?.sampleCount) >= SUBDIVISION_MEDIAN_MIN_SAMPLES) {
      // Normalized to the arbitration contract ({ medianSqft, sampleCount })
      // so the profile's and the helper's extra fields never diverge here.
      subdivisionMedian = { medianSqft: Math.round(Number(stamped.medianSqft)), sampleCount: Math.round(Number(stamped.sampleCount)) };
    } else if (stamped === null) {
      // An explicit null means a stamp exists and the profile WITHHELD it
      // (unit lookup, unconfirmed address, thin sample): a direct dig here
      // would price on exactly what it refused.
      subdivisionMedian = null;
    } else if (lookupCache === 'miss' || lookupCache === 'refresh') {
      // undefined after a FRESH lookup: the route just attempted the query
      // (outage, kill switch, or budget) — repeating it here would only add
      // the same timeout and provider load (Codex r5 P2). Leave it.
      subdivisionMedian = null;
    } else {
      // undefined on a cache hit (a row written before the stamp existed) or
      // with no profile at all — nothing was judged, so the pre-existing
      // direct dig stands.
      try {
        subdivisionMedian = await lookupSubdivisionMedianLivingSqft({
          county: parcelView.county,
          subdivision: parcelView.subdivision,
          // Same lot-series banding the fresh lookup applies, so the draft
          // doesn't price differently on a legacy cache hit (Codex r1 P2 #4639).
          lotSqft: parcelView.lotSqft || null,
        });
      } catch (err) {
        logger.warn(`[estimator-engine] subdivision median failed (continuing without): ${err.message}`);
      }
    }
  }

  // The lookup's permit-plan facts (R2-B), object state only: the profile
  // already withheld (null) or never had (undefined) the rest, and the
  // engine never reads the raw record stamp — same rule as the median.
  const permitFacts = enriched?.permitBuildingFacts && typeof enriched.permitBuildingFacts === 'object'
    && Number(enriched.permitBuildingFacts.conditionedSqft) > 0
    ? { conditionedSqft: Math.round(Number(enriched.permitBuildingFacts.conditionedSqft)), permitNo: enriched.permitBuildingFacts.permitNo || null }
    : null;

  return { address, propertyRecord, enriched, parcelView, subdivisionMedian, permitFacts };
}

// One-bell + durability: for PROMISED quotes the processor's generic
// synchronous bell is the durable guarantee (this engine runs as a floating
// promise — a restart mid-draft must not lose the owed-quote task). The
// engine therefore UPGRADES that existing bell in place (title/body/link)
// instead of adding a second one; when no bell exists (request-only calls,
// or the generic path failed) it inserts fresh. Re-runs dedupe on the
function buildNotifyActivityMeta(activityOnly) {
  return activityOnly ? { feed: 'activity', quiet: true } : {};
}

function buildNotifyCallMeta(callSid, context, activityOnly, threadKey) {
  if (activityOnly || (threadKey && !callSid)) return {};
  return require('../alert-call-button').callButtonField({
    callSid,
    leadId: context?.lead?.id,
    customerId: context?.customerPhoneAmbiguous ? null : context?.customer?.id,
  });
}

function buildNotifyUpgradePatch({ title, body, link, existingMeta, metadata, activityOnly }) {
  const { feed: _oldFeed, quiet: _oldQuiet, buttons: _oldButtons, ...baseMeta } = existingMeta;
  const nextMeta = activityOnly
    ? { ...baseMeta, ...metadata, feed: 'activity', quiet: true }
    : { ...baseMeta, ...metadata };
  return {
    title,
    // body + detail together: "Show full text" must never keep the
    // story this rewrite replaces (admin body guard).
    ...require('../notification-service').adminBodyColumns('lead', body),
    link,
    metadata: JSON.stringify(nextMeta),
    // The content changed materially — an already-read bell must
    // come back unread unless this upgrade explicitly moves the row to Activity.
    ...(activityOnly ? {} : { read_at: null, done_at: null, done_by: null, resolution: null }),
  };
}

// estimator_engine marker.
async function notify({ call, context, title, body, lane, estimateId = null, quotePromised = true, threadKey = null, link = null, forceUpdate = false, updateOnly = false, retiredByReason = null, activityOnly }) {
  const callSid = call?.twilio_call_sid ? String(call.twilio_call_sid) : null;
  // Callers may pass a specific link (the proposal builder deep-link);
  // otherwise derive the historical default from what the bell references.
  link = link
    || (estimateId
      ? `/admin/estimates?estimateId=${estimateId}`
      : (context?.lead?.id ? `/admin/leads?lead=${context.lead.id}` : '/admin/communications'));
  const metadata = {
    callSid,
    ...(threadKey ? { smsThreadKey: threadKey } : {}),
    estimator_engine: true,
    // Only a real agent commitment counts as an owed quote — a mere pricing
    // question must not create a false "send it" task.
    quote_promised: quotePromised === true,
    lane: lane || null,
    estimateId,
    // A quote we promised is a promise we owe the customer; a quote the customer asked
    // for is the customer reaching us. Either one rings once the gate is on (muted by the bell policy before).
    ...(quotePromised === true ? { promise: true } : { contact: true }),
    ...buildNotifyCallMeta(callSid, context, activityOnly, threadKey),
    ...buildNotifyActivityMeta(activityOnly),
  };
  // SMS-origin bells dedupe on the phone-scoped thread key the way call
  // bells dedupe on callSid — repeated quote-flavored texts upgrade ONE
  // bell instead of ringing per message. Unlike a callSid, the thread key
  // is permanent for the phone, so its dedupe is TIME-BOUNDED to the open
  // life of an estimate: an independent quote request months later must
  // mint a fresh bell, not vanish behind a long-read one.
  const SMS_BELL_DEDUPE_MS = 7 * 86400000;
  const dedupe = callSid
    ? { clause: "metadata->>'callSid' = ?", value: callSid, since: null }
    : (threadKey
      ? { clause: "metadata->>'smsThreadKey' = ?", value: threadKey, since: new Date(Date.now() - SMS_BELL_DEDUPE_MS) }
      : null);
  // Returns true only when a bell durably exists for this event (fresh
  // insert, in-place upgrade, or a standing prior bell) — callers that
  // treat the bell as their restart-loss artifact must know it landed.
  try {
    // Retirement targets the bell(s) that ADVERTISE the retired draft
    // (codex #4815 r9 P2), not merely the newest bell for the call: when
    // the quote-promised signal flips between passes, the processor mints
    // a newer generic promised-quote bell before the invalidation runs, and
    // the newest-row update below would rewrite THAT bell while the
    // original "draft ready" bell kept its obsolete estimate link forever.
    // Every engine bell for this call still pointing at a draft this
    // verdict retired is rewritten in place (estimateId cleared, so a
    // replay is idempotent). None found falls through to the historical
    // newest-bell behavior.
    if (updateOnly && retiredByReason && callSid) {
      const stale = await retiredDraftBellsForCall(callSid, { reason: retiredByReason });
      if (stale.length) {
        for (const bell of stale) {
          await db('notifications')
            .where({ id: bell.id })
            .whereRaw("metadata->>'estimateId' = ?", [bell.estimateId])
            .update({
              title,
              // body + detail together: "Show full text" must never keep the
              // story this rewrite replaces (admin body guard).
              ...require('../notification-service').adminBodyColumns('lead', body),
              link,
              metadata: JSON.stringify({ ...bell.meta, ...metadata }),
              read_at: null, done_at: null, done_by: null, resolution: null,
            });
        }
        return true;
      }
    }
    if (dedupe) {
      // Any prior bell for this call counts: the generic promised bell OR a
      // prior estimator bell (request-only bells carry quote_promised=false
      // but still have the estimator_engine marker — matching only promised
      // bells would duplicate on every reprocess).
      let existingQuery = db('notifications')
        .whereRaw(dedupe.clause, [dedupe.value])
        .whereRaw("(metadata->>'quote_promised' = 'true' OR metadata->>'estimator_engine' = 'true')")
        .orderBy('created_at', 'desc');
      if (dedupe.since) existingQuery = existingQuery.where('created_at', '>=', dedupe.since);
      const existing = await existingQuery.first();
      if (existing) {
        let existingMeta = {};
        try {
          existingMeta = typeof existing.metadata === 'string' ? JSON.parse(existing.metadata) : (existing.metadata || {});
        } catch { existingMeta = {}; }
        let insertFresh = false;
        if (existingMeta.estimator_engine === true) {
          if (forceUpdate) {
            // The fail-closed reconciliation alerts REPLACE whatever the
            // bell said (codex P1, PR #3304 r18): the prior ready-to-send
            // title/link can point at a wrong-lead draft, and the dedupe's
            // stand rules would keep it there.
          } else if (callSid) {
            // Same callSid = same request. A prior estimator bell stands
            // UNLESS this run now has a draft the old bell doesn't know
            // about (transient red → later success), OR the bell tells a
            // DIFFERENT draft's story — after an invalidation+rebuild the
            // old link points at the archived stale draft and must
            // upgrade to the replacement (codex P1, PR #3304 r13).
            if (!estimateId) return true;
            if (existingMeta.estimateId === estimateId) return true;
          } else {
            // A thread key spans REQUESTS on one phone. Only a true retry
            // stands (same draft again, or both sides still-open
            // owed-quotes). An open placeholder upgrades to its outcome —
            // but a bell that already tells a COMPLETED draft's story is
            // history: a new request or a different draft gets a FRESH
            // bell instead of overwriting it.
            const sameDraft = !!estimateId && existingMeta.estimateId === estimateId;
            const bothOpen = !existing.done_at && !estimateId && !existingMeta.estimateId;
            if (sameDraft || bothOpen) return true;
            if ((existingMeta.estimateId && existingMeta.estimateId !== estimateId)
              || (existing.done_at && !existingMeta.estimateId)) insertFresh = true;
          }
        }
        if (!insertFresh) {
          await db('notifications')
            .where({ id: existing.id })
            .update(buildNotifyUpgradePatch({ title, body, link, existingMeta, metadata, activityOnly }));
          return true;
        }
      }
    }
    // updateOnly (codex #4815 r2 P2): retiring a stale bell in place must
    // never manufacture a FRESH one where none existed to update — every
    // path above that would otherwise fall through to a new insert (no
    // dedupe match, or a dedupe match that decided to insertFresh) is
    // refused here instead. false, not the durable-bell truthy sentinel:
    // nothing to retire is not the same as a failed retirement.
    if (updateOnly) return false;
    // notifyAdmin catches insert failures and returns null — that is NOT a
    // durable bell, and callers gating detached work on durability (the SMS
    // handoff) must hear about it. Intentional suppression returns a truthy
    // sentinel and correctly counts as handled.
    const created = await require('../notification-service').notifyAdmin('lead', title, body, { link, metadata });
    return !!created;
  } catch (err) {
    logger.warn(`[estimator-engine] admin notify failed: ${err.message}`);
    return false;
  }
}

// The call's live engine bell, when it still advertises a draft that a
// verdict (`reason`) ALREADY retired (codex #4815 r8 P2). Bell retirement
// used to fire only when THIS invocation newly invalidated a draft — so a
// retirement whose notification update failed transiently was never retried:
// every later reprocess saw the draft already stamped (invalidated:false)
// and left the stale "draft ready" bell, amount and link standing forever.
// This reads the bell's OWN state instead: any engine bell for the call
// (not only the newest — codex #4815 r9 P2), the same set
// notify({ retiredByReason }) rewrites, referencing an estimate whose own
// stamps say this verdict retired it. A bell already retired (estimateId
// cleared) or pointing at a live draft returns null, so the retirement is
// idempotent and never tells staff a live draft was retired. Never throws.
async function staleDraftBellForCall(callSid, { reason }) {
  if (!callSid || !reason) return null;
  try {
    const stale = await retiredDraftBellsForCall(callSid, { reason });
    return stale.length ? stale[0].estimateId : null;
  } catch (err) {
    logger.warn(`[estimator-engine] stale-bell lookup failed for ${callSid}: ${err.message}`);
    return null;
  }
}

// Every engine bell for the call (newest first) whose estimateId names a
// draft `reason` retired — by that estimate's OWN stamps (landed or
// pending). Not just the newest bell (codex #4815 r9 P2): a newer generic
// promised-quote bell can sit in front of the stale engine bell. Throws on
// a query failure; callers own the fail-safe.
async function retiredDraftBellsForCall(callSid, { reason }) {
  if (!callSid || !reason) return [];
  const bells = await db('notifications')
    .whereRaw("metadata->>'callSid' = ?", [String(callSid)])
    .whereRaw("metadata->>'estimator_engine' = 'true'")
    .whereRaw("coalesce(metadata->>'estimateId', '') <> ''")
    .orderBy('created_at', 'desc')
    .select('id', 'metadata');
  const parsed = (bells || []).map((bell) => {
    let meta = {};
    try { meta = typeof bell.metadata === 'string' ? JSON.parse(bell.metadata) : (bell.metadata || {}); } catch { meta = {}; }
    return { id: bell.id, meta, estimateId: meta?.estimateId ? String(meta.estimateId) : null };
  }).filter((bell) => bell.meta?.estimator_engine === true && bell.estimateId);
  if (!parsed.length) return [];
  const rows = await db('estimates')
    .whereIn('id', [...new Set(parsed.map((bell) => bell.estimateId))])
    .select('id', 'estimate_data');
  const retired = new Set();
  for (const row of rows || []) {
    let data = row.estimate_data;
    if (typeof data === 'string') { try { data = JSON.parse(data); } catch { data = null; } }
    const eng = data?.estimatorEngine || {};
    if ((!!eng.linkage_invalidated_at && eng.invalidation_reason === reason)
      || (!!eng.invalidation_pending_at && eng.invalidation_pending_reason === reason)) {
      retired.add(String(row.id));
    }
  }
  return parsed.filter((bell) => retired.has(bell.estimateId));
}

function callerLabel(intent, context) {
  return intent?.customer_name
    || [context?.lead?.first_name, context?.lead?.last_name].filter(Boolean).join(' ')
    || [context?.customer?.first_name, context?.customer?.last_name].filter(Boolean).join(' ')
    || 'Unknown caller';
}

// Origin descriptor for the call channel. The strings are byte-identical to
// the pre-refactor call-only pipeline — the refactor into runDraftPipeline
// must not change one character of the live call bells.
const CALL_ORIGIN = {
  channel: 'call',
  noun: 'call',
  threadKey: null,
  strings: {
    redTitle: 'Quote promised on call — send it',
    redBody: (label, reasons) => `${label}: quote promised, no auto-draft (${reasons}). Send it manually before end of day.`,
    // Composer read the call as NOT a quote request although the extractor
    // set quote_promised: ask the office to check the call instead of
    // demanding a send. The promise metadata is untouched (see redBellCopy).
    redCheckTitle: (label) => `Quote promised? Check the call — ${label}`,
    redCheckBody: (label, skipReason) => `${label}: the call notes say a quote was promised, but the estimator read this call as no quote request (${skipReason}). Check the call. Send a quote only if one was promised; if not, mark this done.`,
    composerFailBody: (label) => `${label}: a quote was promised but the estimator engine could not compose a draft. Send it manually before end of day.`,
    errorBody: 'A quote was promised on a call but the estimator engine hit an error. Send the estimate manually before end of day.',
    blockedTitle: 'Quote promised on call — estimate already open',
    blockedBody: (label) => `${label}: quote promised on a new call, but an automated estimate is already open for this phone number. Review and send the existing one.`,
    proposalTitle: 'Commercial prospect on call — proposal scaffold ready',
    proposalBody: (label) => `${label}: commercial relationship quote — prospect research and an unpriced proposal scaffold are drafted. Price it in the proposal builder.`,
  },
};

// Red-lane bell copy. A composer skip with skip_category not_a_quote
// (GATE_ESTIMATOR_SCOPE_GUARDS prompt addendum; absent with the gate off,
// which keeps the old copy) on an origin that defines the check copy (calls
// only) turns the "send it" demand into a "check the call" prompt; every
// other red reason, skip category (or a missing one) and origin keeps the historical copy byte-for-byte. Only the
// words change: the caller still passes quotePromised to notify(), so the
// quote_promised / promise metadata the dedupe, watchdogs and closers read
// is exactly as before and the promise is never dropped.
function redBellCopy(S, intent, label, reasons) {
  if (intent?.decision === 'skip'
    && intent.skip_category === 'not_a_quote'
    && typeof S.redCheckTitle === 'function'
    && typeof S.redCheckBody === 'function') {
    const skipReason = String(intent.skip_reason || '').trim() || 'no reason given';
    return { title: S.redCheckTitle(label), body: S.redCheckBody(label, skipReason) };
  }
  return { title: S.redTitle, body: S.redBody(label, reasons.join('; ')) };
}

/**
 * Main entry. Non-throwing by contract: every path resolves to a result
 * object; failures degrade to the red-lane fallback notification.
 *
 * @param {object} args
 *   callLogId     — call_log.id (uuid)
 *   dryRun        — replay/test mode: full pipeline, NO draft row, NO
 *                   notification, returns complete diagnostics.
 *   refreshLookup — force a live property lookup past the cache (replay use).
 *   quotePromised — the agent COMMITTED to send a quote (vs a mere pricing
 *                   question). Red-lane fallbacks only notify when true — a
 *                   request-only call that can't draft must not mint a false
 *                   owed-quote task.
 */
// FORCED invalidation of a call's existing draft, independent of any
// linkage comparison. Two callers (codex P0 r19; generalized GH r8):
//   - an identity conflict, where the draft may target the conflicting
//     identity and leaving it sendable with a live public token is the
//     exposure; and
//   - a TERMINAL rejection (a forced retry reclassifying the call as spam
//     or a non-workable voicemail), where the draft was composed from a
//     call the pipeline now rejects — and clearing the metadata stamp does
//     NOT help, because a sid-linked lead still resolves for send/accept.
// Same marked-archive as a linkage invalidation, so every guard (unarchive
// 409, send claims, duplicate exclusion) applies; the audit reason and the
// lead unlink ride along. Money-bearing terminals get the marker only.
// Never throws — the caller's review bell is the durable signal.
//
// scope: 'nonterminal_drafts' (codex #4815 r2 P0) — a THIRD caller class,
// distinct from the two above: an agreed-price cleanup is not a verdict on
// the call's identity or workability, so it must never touch a row the
// customer (or the office, on their behalf) already accepted, declined, or
// let expire — estimateOffCustomerSurface reads linkage_invalidated_at
// before the accepted/declined early-allow, so stamping ANY terminal row
// would revoke a customer's permanent access to an estimate they already
// acted on. Terminal rows are excluded from the scan itself, and re-checked
// under the per-row lock in case a status changed between the two (a
// concurrent accept). Omitted (default), every row is in scope — the
// identity-conflict and spam/voicemail callers are unaffected. The CALL
// marker this scope writes is row-scoped to match (codex #4815 r6 P0): its
// reason is in ROW_SCOPED_DRAFT_BLOCK_REASONS, so every reader
// (callDraftVerdict) applies it only to the rows this pass stamped, never
// to the terminal or booking-linked rows it deliberately skipped.
//
// The same scope also excludes a row already linked to a live booking via
// estimate_data.scheduled_service_id (codex #4815 r5 P2) — the exact stamp
// linkEstimateToBooking writes for the assessment pre-draft exception. A
// force-reprocess otherwise archived a PRIOR pass's valid, owner-approved
// assessment draft on every replay, because this scope only ever filtered
// on estimate STATUS, never on whether the row is the booking's own quote.
// Re-checked under the per-row lock for the same reason the terminal check
// is: the exception's own linkage write can land between the scan and the
// lock.
async function invalidateDraftForCall(callLogId, { reason, identityConflict = false, ownershipFence = null, scope = null }) {
  // EXPLICIT result, never a swallowed failure (codex P0, PR #3304 GH
  // r8c): callers finalized spam/voicemail processing — or reported an
  // identity-conflict draft as invalidated — while no marker or archive
  // had been persisted, leaving the old bearer token and a sendable
  // wrong-identity draft live indefinitely. Returns
  // { ok, invalidated, error }; the caller decides whether to retry.
  try {
    // DURABLE VERDICT FIRST, scan second (codex P0, PR #3304 GH r8g):
    // stamping the call before enumerating drafts is what closes the
    // late-composer window — a detached composer that locks the call
    // between the scan and a later stamp would otherwise insert an
    // unmarked wrong-identity (or rejected-call) draft that stays
    // sendable. The creators' in-lock fence and the send/accept/decline
    // revalidation both read this marker.
    await markDraftBlockOnCall(callLogId, reason, {
      procToken: ownershipFence?.procToken || null,
      procGeneration: ownershipFence?.procGeneration ?? null,
    });
    // STRICT lookup: existingDraftForCall converts DB errors to null,
    // which would read here as "no draft to invalidate". EVERY
    // uninvalidated row for this call is quarantined, not just the newest
    // (codex P0, PR #3304 GH r8d): concurrent composers and historical
    // duplicates both exist, and leaving an older row unmarked keeps a
    // PERMANENT public token sendable.
    const conflictedRows = await strictExistingDraftForCall(callLogId, {
      excludeTerminal: scope === 'nonterminal_drafts',
      excludeBookingLinked: scope === 'nonterminal_drafts',
    });
    let invalidatedAny = false;
    for (const conflicted of conflictedRows) {
      // Set INSIDE the transaction, only once real work happens (codex
      // #4815 r2 P0 test fallout — a latent bug this scope option exposed):
      // every early `return` below (row gone, already invalidated, wrong
      // status, or scope-excluded terminal) left this row completely
      // untouched, but the code after `await db.transaction(...)` used to
      // log "invalidated" and set the aggregate flag unconditionally
      // regardless of which branch the callback took. Nothing currently
      // reads `.invalidated` outside tests, so this was silent, but the
      // scope's own contract ("an accepted row is left COMPLETELY
      // untouched") needs the return value to be honest.
      let touchedThisRow = false;
      await db.transaction(async (trx) => {
        const fresh = await trx('estimates')
          .where({ id: conflicted.id })
          .forUpdate()
          .first('id', 'status', 'archived_at', 'estimate_data');
        if (!fresh) return;
        const data = (() => {
          try {
            const d = typeof fresh.estimate_data === 'string'
              ? JSON.parse(fresh.estimate_data) : (fresh.estimate_data || {});
            return d && typeof d === 'object' ? d : {};
          } catch { return null; }
        })();
        if (!data || data.estimatorEngine?.linkage_invalidated_at) return;
        // Same scope rule as the linkage reconcile (codex P0, PR
        // #3304 r20/r26): a money-bearing terminal
        // (accepted/declined/expired) keeps status, archive state,
        // and money fields, but still receives the MARKER-ONLY
        // quarantine below — the permanent public token must die on
        // an identity conflict too.
        const freshQStatus = String(fresh.status || '').toLowerCase();
        const terminalQRow = TERMINAL_ESTIMATE_STATUSES.includes(freshQStatus);
        // scope re-check under the lock (codex #4815 r2 P0): the initial
        // scan already excluded terminal rows for this scope, but a
        // concurrent accept/decline between that scan and this lock must
        // not be raced past — bail out with NOTHING touched, same as a row
        // the scan never returned.
        if (scope === 'nonterminal_drafts' && terminalQRow) return;
        // Same re-check for the booking-linked exclusion (codex #4815 r5
        // P2): a booking-predraft linkage write can land between the scan
        // and this lock (the assessment composer runs concurrently with
        // this same-call invalidation) — bail out untouched rather than
        // archive the exception the moment it lands.
        // Either exception stamp counts (codex #4815 r8 P2): the durable
        // assessment_exception provenance survives a visit that went
        // terminal before the linkage could land.
        if (scope === 'nonterminal_drafts' && estimateEarnsAssessmentException(data)) return;
        if (!terminalQRow && !['draft', 'scheduled', 'send_failed', 'sent', 'viewed', 'sending'].includes(freshQStatus)) return;
        // And the same delivery-claim fence (codex P0 r22): never
        // commit an archive inside a live send's verdict-to-handoff
        // window — record a durable PENDING marker the send's claim
        // release consumes instead, so the quarantine is never lost.
        // The quarantined lead is unlinked exactly like an ordinary
        // invalidation (codex P1 r5 GH): leaving lead_id and
        // leads.estimate_id pointing at the archived draft made the
        // operator's replacement-link action bounce off the
        // "already linked" pipeline guard, and agent context kept
        // treating the wrong-identity draft as current.
        const quarantinedLeadId = data.lead_id ? String(data.lead_id) : null;
        if (deliveryClaimFresh(data.estimatorEngine)) {
          const eng = data.estimatorEngine && typeof data.estimatorEngine === 'object'
            ? data.estimatorEngine : {};
          const forcedKey = identityConflict ? 'invalidation_pending_conflict' : 'invalidation_pending_reason';
          // MERGE the forced verdict into an existing marker (codex P0, PR
          // #3304 GH r8c): a pending LINKAGE marker already present carried
          // neither reason nor conflict, so the finalizer read this
          // quarantine as an ordinary repoint — and discarded it as
          // obsolete whenever the linkage was unchanged (the sid-linked
          // case), leaving the rejected or wrong-identity draft live.
          if (!eng.invalidation_pending_at || eng[forcedKey] !== reason) {
            // The generation this forced verdict rides on (codex P1,
            // local audit on 3092fbbb8): the finalizer compares it to the
            // call's live generation to detect a verdict superseded by a
            // newer pass's re-qualification. The fence's generation IS
            // the verdict pass's own (the fence check below rolls the
            // marker back if the row has moved past it); without a fence,
            // the live row observed inside this txn is the verdict's
            // generation. A newer forced verdict overwrites an older
            // marker's generation — supersession is judged against the
            // LATEST verdict.
            const verdictGeneration = ownershipFence?.procGeneration
              ?? (await trx('call_log').where({ id: callLogId })
                .first('processing_generation')
                .then((r) => (r?.processing_generation != null ? Number(r.processing_generation) : null))
                .catch(() => null));
            data.estimatorEngine = {
              ...eng,
              invalidation_pending_at: eng.invalidation_pending_at || new Date().toISOString(),
              // The claim release performs the unlink for a deferred
              // quarantine too — it needs the source lead.
              invalidation_pending_from: eng.invalidation_pending_from || quarantinedLeadId,
              ...(verdictGeneration != null ? { invalidation_pending_generation: verdictGeneration } : {}),
              [forcedKey]: reason,
            };
            await trx('estimates').where({ id: conflicted.id })
              .update({ estimate_data: JSON.stringify(data), updated_at: new Date() });
          }
          // The SAME ownership fence the full path applies (codex P0, PR
          // #3304 GH r8d): this branch returned early, so a stale worker
          // that lost its processing_token could queue a forced
          // quarantine whose claim-release later archived the REPLACEMENT
          // worker's valid draft. Throwing rolls the marker back.
          if (ownershipFence?.procToken || ownershipFence?.procGeneration != null) {
            const stillOwned = await trx('call_log')
              .where({ id: ownershipFence.callLogId || callLogId })
              // Generation arm (PR #3304): "same generation" means no newer
              // pass has claimed the call since ours — true across our own
              // finalization, false forever after a reclaim, even once the
              // reclaiming pass finalizes and clears its token. The bare
              // token-NULL arm remains only for legacy fences without a
              // generation (a pass claimed before the column deployed).
              // A GENERATION-ONLY fence (no token) is the settled-replay
              // shape — the quarantine sweep and the reconcile-only
              // identity branch observed a settled call at generation N
              // and must not replay their verdict after a reclaim bumps it.
              .where(function ownedOrCurrentGeneration() {
                if (!ownershipFence.procToken) {
                  this.where('processing_generation', ownershipFence.procGeneration);
                  return;
                }
                this.where('processing_token', ownershipFence.procToken);
                if (ownershipFence.procGeneration != null) {
                  this.orWhere('processing_generation', ownershipFence.procGeneration);
                } else {
                  this.orWhereNull('processing_token');
                }
              })
              .forUpdate()
              .first('id');
            if (!stillOwned) {
              const lost = new Error('processing claim lost before deferred quarantine');
              lost.ownershipLost = true;
              throw lost;
            }
          }
          logger.info(`[estimator-engine] invalidation of draft ${conflicted.id} DEFERRED behind a live delivery claim (${reason}) — pending marker recorded`);
          touchedThisRow = true;
          return;
        }
        delete data.lead_id;
        delete data.lead_linkage;
        data.estimatorEngine = {
          ...(data.estimatorEngine && typeof data.estimatorEngine === 'object' ? data.estimatorEngine : {}),
          linkage_invalidated_at: new Date().toISOString(),
          ...(identityConflict ? { identity_conflict: reason } : { invalidation_reason: reason }),
        };
        const midSend = freshQStatus === 'sending';
        await trx('estimates').where({ id: conflicted.id }).update({
          estimate_data: JSON.stringify(data),
          ...(terminalQRow ? {} : { archived_at: fresh.archived_at || new Date() }),
          ...(midSend || terminalQRow ? {} : { status: 'draft', scheduled_at: null }),
          updated_at: new Date(),
        });
        touchedThisRow = true;
        if (quarantinedLeadId) {
          // Only if the lead still points at this draft — a lead
          // relinked elsewhere is not ours to touch.
          await trx('leads').where({ id: quarantinedLeadId, estimate_id: conflicted.id })
            .update({ estimate_id: null });
        }
        // OWNERSHIP FENCE, last so the lock order stays estimates → leads
        // → call_log (codex P0, PR #3304 GH r8c): the terminal caller can
        // lose its processing_token before its own fenced write, and a
        // stale worker must not invalidate a draft the REPLACEMENT worker
        // legitimately owns — that would delete a valid public draft with
        // no rebuild. Throwing rolls the whole invalidation back.
        if (ownershipFence?.procToken || ownershipFence?.procGeneration != null) {
          const owned = await trx('call_log')
            .where({ id: ownershipFence.callLogId || callLogId })
            // Owned-or-CURRENT-GENERATION, matching markDraftBlockOnCall
            // (codex P0, PR #3304 GH r10b; generation arm replaces the
            // token-NULL arm): the estimator runs DETACHED while normal
            // processing clears the token, so an identity conflict
            // detected after finalization is not an ownership loss — but
            // the bare token-NULL arm ALSO admitted a stale worker after
            // a RECLAIMING pass finalized, letting it invalidate the
            // replacement's valid draft. The generation distinguishes the
            // two: our own finalization leaves it unchanged; any reclaim
            // bumps it, and it never comes back down. A GENERATION-ONLY
            // fence (settled replay — no claim token exists) tests the
            // observed generation alone.
            .where(function ownedOrCurrentGeneration() {
              if (!ownershipFence.procToken) {
                this.where('processing_generation', ownershipFence.procGeneration);
                return;
              }
              this.where('processing_token', ownershipFence.procToken);
              if (ownershipFence.procGeneration != null) {
                this.orWhere('processing_generation', ownershipFence.procGeneration);
              } else {
                this.orWhereNull('processing_token');
              }
            })
            .forUpdate()
            .first('id');
          if (!owned) {
            const lost = new Error('processing claim lost before draft invalidation');
            lost.ownershipLost = true;
            throw lost;
          }
        }
      });
      if (touchedThisRow) {
        logger.info(`[estimator-engine] invalidated draft ${conflicted.id} (${reason})`);
        invalidatedAny = true;
      }
    }
    return { ok: true, invalidated: invalidatedAny };
  } catch (qErr) {
    if (qErr.ownershipLost) {
      // NOT a failure: a peer owns this call now and will re-decide.
      logger.info(`[estimator-engine] draft invalidation for call ${callLogId} skipped — processing claim lost to a peer`);
      return { ok: true, invalidated: false, ownershipLost: true };
    }
    logger.error(`[estimator-engine] forced draft invalidation FAILED for call ${callLogId} (${reason}): ${qErr.message}`);
    return { ok: false, invalidated: false, error: qErr.message };
  }
}

// ONE call-side verdict marker for every forced invalidation — identity
// conflict OR pipeline rejection. Written BEFORE the draft scan so no
// composer can slip a draft in behind it; read by the creators' in-lock
// fence (callRejectedForDrafting) and by send/accept/decline
// revalidation (staleCallLinkageReason).
async function markDraftBlockOnCall(callLogId, reason, { procToken = null, procGeneration = null } = {}) {
  // THROWS on failure (codex P0, PR #3304 GH r8h): this marker is the only
  // thing standing between a detached composer and an unmarked
  // wrong-identity or rejected-call draft with a permanent public token.
  // Swallowing the error let the scan succeed — or find nothing — and
  // report ok with no durable block in place. Retried, then propagated.
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      // The WRITE itself carries the ownership predicate (codex P1, PR
      // #3304 GH r9): a separate pre-check let a stale worker commit an
      // unconditional block after a replacement reclaimed the call — and
      // because that block is NEWER than the replacement pass's
      // generation fence, the valid pass could never clear it and its own
      // draft stayed blocked indefinitely.
      const q = db('call_log').where({ id: callLogId });
      // Ownership is lost only when a PEER holds the call — a token
      // CLEARED by this pass's own normal finalization is not a reclaim
      // (codex P1, PR #3304 GH r10). The estimator is launched
      // un-awaited, so its context builder routinely reports a conflict
      // after finalization; treating that as ownershipLost reported
      // success while nothing was invalidated. The generation arm closes
      // the other direction: after a RECLAIMING pass finalizes (token
      // null again), a stale worker's late block no longer lands — the
      // bumped generation fails both arms.
      if (procToken) {
        q.where(function ownedOrCurrentGeneration() {
          this.where('processing_token', procToken);
          if (procGeneration != null) this.orWhere('processing_generation', procGeneration);
          else this.orWhereNull('processing_token');
        });
      } else if (procGeneration != null) {
        // GENERATION-ONLY fence (settled replay — the quarantine sweep and
        // the reconcile-only identity branch hold no claim token): the
        // marker lands only while the call is still on the observed
        // generation; a reclaim bumps it and this write goes 0-row, which
        // the caller reads as ownership lost and defers.
        q.where('processing_generation', procGeneration);
      }
      const stamp = "jsonb_set(COALESCE(metadata, '{}'::jsonb), '{estimator_draft_block}', ?::jsonb, true)";
      const markerJson = JSON.stringify({ reason, at: new Date().toISOString(), ...(procGeneration != null ? { generation: procGeneration } : {}) });
      // A same-reason re-stamp by a pass NO NEWER than the one that
      // SUPERSEDED the standing row-scoped marker keeps that supersession
      // (codex #4815 r7, the drainer-replay residual): the generation that
      // re-qualified past the agreed price (the Waves Assessment exception)
      // already decided new drafts may land, and a replay of its OWN — or an
      // older — verdict (the quarantine drainer's settled replay, a
      // same-pass sweep racing the exception's composer) must not silently
      // revoke that. The replay's scan still marks every stale row. A NEWER
      // generation's verdict is a fresh decision and rewrites the marker,
      // dropping superseded_at with it. Generation-less writers cannot prove
      // they are no newer, so they keep the plain rewrite.
      // The writer's reason and generation are read back out of the BOUND
      // marker JSON (never interpolated into the SQL text), so the marker
      // stays the first binding and every value stays parameterized.
      const keepSupersession = isRowScopedDraftBlockReason(reason)
        && procGeneration != null && Number.isSafeInteger(Number(procGeneration));
      const wrote = await q.update({
        metadata: db.raw(
          // A ROW-SCOPED verdict never DOWNGRADES a standing call-wide one
          // (codex #4815 r6 P0): an agreed-price marker only blocks the rows
          // it marked, so overwriting a live identity-conflict or rejection
          // marker with it would silently re-open every other draft of the
          // call. The call-wide verdict stays; the scoped scan still runs.
          isRowScopedDraftBlockReason(reason)
            ? `CASE WHEN COALESCE(metadata->'estimator_draft_block'->>'reason', '') NOT IN ('', ${SCOPED_REASON_SQL_LIST})
                    THEN COALESCE(metadata, '{}'::jsonb)
                    ${keepSupersession ? `WHEN COALESCE(metadata->'estimator_draft_block'->>'reason', '') = (?::jsonb->>'reason')
                     AND COALESCE(metadata->'estimator_draft_block'->>'superseded_at', '') <> ''
                     AND (CASE WHEN (metadata->'estimator_draft_block'->>'superseded_by_generation') ~ '^[0-9]+$'
                               THEN (metadata->'estimator_draft_block'->>'superseded_by_generation')::bigint
                               ELSE -1 END) >= (?::jsonb->>'generation')::bigint
                    THEN COALESCE(metadata, '{}'::jsonb)` : ''}
                    ELSE ${stamp} END`
            : stamp,
          // The marker records its writer's generation so a later pass's
          // clear can distinguish "older verdict, mine to retire" from "a
          // concurrent NEWER verdict I must not delete" without trusting
          // wall clocks (PR #3304 — same doctrine as leads.lead_stamp_seq).
          keepSupersession ? [markerJson, markerJson, markerJson] : [markerJson],
        ),
        updated_at: new Date(),
      });
      // 0 rows with a fence (token OR observed generation) means the claim
      // moved on — the reclaiming pass owns the verdict; without any fence
      // it means the call is gone, so there is nothing to draft against
      // and nothing to block.
      if (!wrote && (procToken || procGeneration != null)) {
        const lost = new Error('processing claim lost before the draft-block stamp');
        lost.ownershipLost = true;
        throw lost;
      }
      return;
    } catch (err) {
      // An ownership loss is a VERDICT, not a transient failure (codex P1,
      // PR #3304 GH r10): flattening it into a generic error made the
      // caller report a quarantine failure and queue an unconditional
      // retry marker — which the replacement pass would then have to
      // fight. Propagate it unchanged, immediately.
      if (err.ownershipLost) throw err;
      lastErr = err;
    }
  }
  throw new Error(`draft-block marker write failed for call ${callLogId}: ${lastErr?.message || 'unknown'}`);
}

// The row-scoped reasons as a SQL literal list — constants of [a-z_] only,
// so inlining them is safe (and keeps the marker JSON the first binding).
const SCOPED_REASON_SQL_LIST = ROW_SCOPED_DRAFT_BLOCK_REASONS.map((r) => `'${r.replace(/[^a-z_]/g, '')}'`).join(', ');

// Which markers a pass may RETIRE (clear or supersede): a marker that
// recorded its writer's generation only by a pass of the same or a later
// generation — monotonic, wall-clock-free; a generation-less marker (pre-
// column, or generation-less maintenance) only when it was stamped no later
// than the instant this pass started. A pass with no generation can never
// retire a generation-stamped marker (fail closed).
function markerRetirableExprSql(expr, generation) {
  return `(
    CASE WHEN (${expr}->>'generation') ~ '^[0-9]+$'
         THEN ${generation != null ? `(${expr}->>'generation')::int <= ?` : 'FALSE'}
         ELSE COALESCE(${expr}->>'at', '') <= ?
    END
  )`;
}

function markerRetirableSql(key, generation) {
  return markerRetirableExprSql(`metadata->'${key}'`, generation);
}

// The multi-entry queue's retirement predicates (codex #4815 r8 P1): EVERY
// entry must be retirable by this pass, and — for a call-wide-only clear —
// none may be row-scoped. The same all-or-nothing contract the single-key
// marker had: a clear that cannot retire everything retires nothing.
const QUEUE_ALL_RETIRABLE_SQL = (generation) => `NOT EXISTS (
  SELECT 1 FROM jsonb_each(${QUARANTINE_QUEUE_MAP_SQL}) AS qe
  WHERE NOT ${markerRetirableExprSql('qe.value', generation)})`;
const QUEUE_NO_SCOPED_ENTRY_SQL = () => `NOT EXISTS (
  SELECT 1 FROM jsonb_each(${QUARANTINE_QUEUE_MAP_SQL}) AS qe
  WHERE COALESCE(qe.value->>'reason', '') IN (${SCOPED_REASON_SQL_LIST}))`;
// Removes ONE reason's queue entry (dropping the map once it is empty).
// Bindings: [reason, reason, reason].
const QUEUE_ENTRY_REMOVED_SQL = `(COALESCE(metadata, '{}'::jsonb) #- ARRAY['${QUARANTINE_QUEUE_KEY}', ?::text])`;
const QUARANTINE_QUEUE_REMOVE_SQL = `(CASE WHEN ${QUEUE_ENTRY_REMOVED_SQL}->'${QUARANTINE_QUEUE_KEY}' = '{}'::jsonb
  THEN ${QUEUE_ENTRY_REMOVED_SQL} - '${QUARANTINE_QUEUE_KEY}'
  ELSE ${QUEUE_ENTRY_REMOVED_SQL} END)`;

function markerRetirableBindings(generation, fenceAt) {
  return generation != null ? [generation, fenceAt] : [fenceAt];
}

// RE-QUALIFICATION supersedes a row-scoped (agreed-price) block BEFORE the
// creators' in-lock guard (codex #4815 r6 P1). The block used to be
// retired only AFTER pipelineResult.created — but the creator's own
// callRejectedForDrafting refused every insert while it stood, so created
// could never become true: a call whose agreed price was later corrected
// away (or that earned the Waves Assessment exception) could never draft
// again. Superseding is a durable stamp on the marker, not a delete:
//   - creators read a superseded row-scoped block as "no longer refusing
//     new drafts" (callDraftVerdict forNewDraft);
//   - the stale drafts the verdict ALREADY marked stay dead through their
//     own per-row stamps (linkage_invalidated_at / invalidation_pending_*),
//     which every read path checks — so they are never reused;
//   - the queued estimator_quarantine_pending entry is NOT superseded: its
//     invalidation never landed, so the stale rows are not yet marked and
//     a fresh draft must wait for the drainer to land or retire it.
// Generation-fenced exactly like the post-create clear: only a marker this
// pass may retire, never a NEWER pass's verdict. A NEW agreed-price verdict
// rewrites the whole marker, which drops superseded_at with it. Callers run
// this only after the existing-draft branch, so a reusable draft is always
// returned as-is rather than superseded past. THROWS on a failed write: the
// caller fails the run rather than compose a draft its own guard refuses.
async function supersedeRowScopedDraftBlock(callLogId, { notNewerThan, generation = null }) {
  const fenceAt = notNewerThan || new Date().toISOString();
  return db('call_log').where({ id: callLogId })
    .whereRaw(`COALESCE(metadata->'estimator_draft_block'->>'reason', '') IN (${SCOPED_REASON_SQL_LIST})`)
    .whereRaw("COALESCE(metadata->'estimator_draft_block'->>'superseded_at', '') = ''")
    .whereRaw(markerRetirableSql('estimator_draft_block', generation), markerRetirableBindings(generation, fenceAt))
    .update({
      metadata: db.raw(
        "jsonb_set(metadata, '{estimator_draft_block}', (metadata->'estimator_draft_block') || ?::jsonb, true)",
        [JSON.stringify({
          superseded_at: new Date().toISOString(),
          ...(generation != null ? { superseded_by_generation: Number(generation) } : {}),
        })],
      ),
      updated_at: new Date(),
    });
}

// Cleared the moment a pass reads a CONCLUSIVELY clean context — the
// verdict is gone and drafting must resume. Both call-side keys go
// together (codex P1, PR #3304 GH r8g): a leftover quarantine-queue entry
// blocks the valid replacement draft just as hard as the verdict itself.
// A clear that will not land THROWS: the pass fails and retries, which
// defers the draft rather than losing it to a permanent block.
async function clearDraftBlockOnCall(callLogId, { notNewerThan, generation = null, callWideOnly = false } = {}) {
  // GENERATION FENCE (codex P0, PR #3304 GH r8h; hardened with the real
  // processing_generation, PR #3304): only markers this pass may retire
  // are cleared. A concurrent pass can write a NEWER conflict or
  // rejection between our unlocked read and this update, and a blind
  // clear would delete the only durable guard for it. A marker that
  // recorded its writer's generation is cleared only by a pass of the
  // same or later generation — monotonic, wall-clock-free. Markers
  // without one (written pre-column, or by generation-less maintenance)
  // keep the original timestamp fence: `notNewerThan` is the ISO instant
  // this pass started, and a marker stamped after it survives untouched.
  const fenceAt = notNewerThan || new Date().toISOString();
  const markerClearable = (key) => markerRetirableSql(key, generation);
  const markerBindings = markerRetirableBindings(generation, fenceAt);
  // callWideOnly (codex #4815 r6 P1): the EAGER clear on a conclusively
  // clean context retires CALL-WIDE verdicts only (identity conflict,
  // spam / voicemail / no-attribution) — a clean context disproves those.
  // It never retires a ROW-SCOPED (agreed-price) marker: a clean context
  // says nothing about a price agreed on the call, and erasing a queued
  // price_agreed_on_call retry that way was the r5 regression; that marker
  // is superseded by an explicit re-qualification instead.
  const scopedAbsent = (key) => `COALESCE(metadata->'${key}'->>'reason', '') NOT IN (${SCOPED_REASON_SQL_LIST})`;
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const q = db('call_log').where({ id: callLogId });
      if (callWideOnly) {
        q.whereRaw(scopedAbsent('estimator_draft_block')).whereRaw(scopedAbsent('estimator_quarantine_pending'))
          .whereRaw(QUEUE_NO_SCOPED_ENTRY_SQL());
      }
      await q
        .where(function anyMarker() {
          this.whereRaw("COALESCE(metadata->'estimator_draft_block'->>'reason', '') <> ''")
            .orWhereRaw("COALESCE(metadata->'estimator_quarantine_pending'->>'reason', '') <> ''")
            .orWhereRaw(`${QUARANTINE_QUEUE_MAP_SQL} <> '{}'::jsonb`);
        })
        .whereRaw(markerClearable('estimator_draft_block'), markerBindings)
        .whereRaw(markerClearable('estimator_quarantine_pending'), markerBindings)
        // EVERY queued verdict (codex #4815 r8 P1) — same fence, per entry.
        .whereRaw(QUEUE_ALL_RETIRABLE_SQL(generation), markerBindings)
        .update({
          metadata: db.raw(`((COALESCE(metadata, '{}'::jsonb) - 'estimator_draft_block') - 'estimator_quarantine_pending') - '${QUARANTINE_QUEUE_KEY}'`),
          updated_at: new Date(),
        });
      return;
    } catch (err) { lastErr = err; }
  }
  const blocked = new Error(`draft-block marker clear failed for call ${callLogId}: ${lastErr?.message || 'unknown'}`);
  blocked.draftBlockClearFailed = true;
  throw blocked;
}

// DURABLE retry queue for a quarantine that could not persist (codex P0,
// PR #3304 GH r8d). The estimator runs fire-and-forget, so a transient DB
// outage during an identity conflict or a rejected-call verdict would
// otherwise leave the unmarked draft public and sendable with nothing
// scheduled to try again. The failure is stamped on the CALL row and the
// scheduler sweep below retries it until it lands.
// `procGeneration` stamps the QUEUED marker with the generation whose
// verdict it carries (codex P1, GH round on fe55a83df). Without it the
// queue entry looked generation-less, and a generation-less marker is
// deliberately honored as un-provably-stale — so a queue written by
// generation N kept a later supersession check from firing, and the stale
// N quarantine archived a draft N+1 had already re-qualified. (The wedged
// -invalidation sweep runs BEFORE the quarantine sweep, so the queue is
// not cleared first.) Only genuinely legacy markers should need that
// fail-closed fallback.
// `trx` (codex #4815 r5 P1): when the caller hands in the SAME transaction
// that is about to commit the call's terminal finalization status, this
// write rides inside it — atomic with that status, not a separate
// best-effort attempt beside it. A failure THEN throws instead of being
// swallowed to `false`: the caller's transaction must roll back rather than
// finalize with an unwritten marker, so "invalidation failed AND the queue
// write failed but the call finalized anyway" cannot happen — the rollback
// leaves the row's claim stale for the normal reclaim to pick up, and the
// pass falls through to the ordinary extraction_failed retry accounting
// instead of a parallel one. Every other caller (no `trx`) keeps the
// original best-effort, log-and-return-false contract.
//
// OWNERSHIP (codex #4815 r7 P1): the write carries the SAME live-generation
// predicate the invalidation's ownership fence uses. A generation-N pass
// whose detached invalidation failed can reach this write AFTER generation
// N+1 claimed and re-qualified the call; an unconditional write planted N's
// stale price_agreed_on_call entry under N+1, whose creators' in-lock guard
// then refused N+1's valid draft (and a later clear never restarted that
// composer). A generation mismatch is an OWNERSHIP LOSS, not a failure:
// nothing is written, the peer owns the verdict, and the call returns
// 'ownership_lost' — truthy, so no caller escalates it into the retry-lane
// fallback a genuinely failed write needs. A generation-less caller (legacy)
// keeps the unconditional write.
async function markQuarantinePending(callLogId, reason, { procGeneration = null, trx = null } = {}) {
  try {
    const q = (trx || db)('call_log').where({ id: callLogId });
    if (procGeneration != null) q.where('processing_generation', Number(procGeneration));
    // ONE reason's entry in the multi-entry queue (codex #4815 r8 P1): a
    // later verdict adds its own entry beside an earlier one instead of
    // overwriting it, so an agreed-price retry can never erase a queued
    // identity-conflict (or rejection) verdict that was never disproved.
    const wrote = await q.update({
      metadata: db.raw(
        QUARANTINE_QUEUE_APPEND_SQL,
        [String(reason), JSON.stringify({
          reason,
          at: new Date().toISOString(),
          ...(procGeneration != null ? { generation: Number(procGeneration) } : {}),
        })],
      ),
      updated_at: new Date(),
    });
    if (procGeneration != null && !Number(wrote)) {
      logger.info(`[estimator-engine] quarantine retry for call ${callLogId} (${reason}) NOT queued — generation ${procGeneration} no longer owns the call (a newer pass re-decides)`);
      return 'ownership_lost';
    }
    logger.warn(`[estimator-engine] queued a DURABLE quarantine retry for call ${callLogId} (${reason})`);
    return true;
  } catch (markErr) {
    logger.error(`[estimator-engine] could not queue the quarantine retry for call ${callLogId}: ${markErr.message}`);
    if (trx) throw markErr;
    return false;
  }
}

// A LANDED invalidation retires its OWN queued retry (codex #4815 r7 P0):
// when the pre-finalization pass could not invalidate, finalization queued
// estimator_quarantine_pending for generation N; if N's detached fallback
// sweep then lands the very invalidation that entry exists to replay, the
// entry has nothing left to do — but left in place it kept every creator
// refusing new drafts (and, before callDraftVerdict scoped it, every
// accepted or booking-linked estimate 404ing) until the scheduler drained
// it, indefinitely if that job was down. GENERATION-MATCHED: only the entry
// generation N itself wrote, with the same reason, is removed — a newer
// pass's entry (generation N+1) or a different verdict's (identity
// conflict) never is. A generation-less entry cannot be proven N's and is
// left to the drainer. Returns the rows cleared; never throws (the drainer
// is still the backstop).
async function clearOwnQuarantinePending(callLogId, { reason, generation }) {
  if (generation == null) return 0;
  try {
    // Multi-entry queue (codex #4815 r8 P1): ONLY this reason's entry, and
    // only while it is still this generation's — every other reason's entry
    // (an identity conflict queued beside it) is left exactly as it was.
    const fromQueue = await db('call_log').where({ id: callLogId })
      .whereRaw(`COALESCE(${QUARANTINE_QUEUE_MAP_SQL}->(?::text)->>'generation', '') = ?`, [String(reason), String(Number(generation))])
      .update({
        metadata: db.raw(QUARANTINE_QUEUE_REMOVE_SQL, [String(reason), String(reason), String(reason)]),
        updated_at: new Date(),
      });
    // A legacy single-entry row, same reason + generation match.
    const fromLegacy = await db('call_log').where({ id: callLogId })
      .whereRaw("COALESCE(metadata->'estimator_quarantine_pending'->>'reason', '') = ?", [String(reason)])
      .whereRaw("COALESCE(metadata->'estimator_quarantine_pending'->>'generation', '') = ?", [String(Number(generation))])
      .update({
        metadata: db.raw("COALESCE(metadata, '{}'::jsonb) - 'estimator_quarantine_pending'"),
        updated_at: new Date(),
      });
    return (Number(fromQueue) || 0) + (Number(fromLegacy) || 0);
  } catch (err) {
    logger.warn(`[estimator-engine] could not retire the landed quarantine retry for call ${callLogId}: ${err.message} — the drainer retires it`);
    return 0;
  }
}

// DURABLE retry queue for a reconcile-only pass that failed (local audit
// P0, PR #3304): reconcileDraftLinksForCall runs post-finalization and
// non-blocking, so a transient failure left stale draft links — possibly
// pointing at the WRONG lead after a repoint — with nothing scheduled to
// try again; the call is 'processed' and never re-enters the pipeline on
// its own. The scheduler sweep below re-runs the reconcile until it lands.
async function markReconcilePending(callLogId) {
  try {
    await db('call_log').where({ id: callLogId }).update({
      metadata: db.raw(
        "jsonb_set(COALESCE(metadata, '{}'::jsonb), '{estimator_reconcile_pending}', ?::jsonb, true)",
        [JSON.stringify({ at: new Date().toISOString() })],
      ),
      updated_at: new Date(),
    });
    logger.warn(`[estimator-engine] queued a DURABLE reconcile retry for call ${callLogId}`);
    return true;
  } catch (markErr) {
    logger.error(`[estimator-engine] could not queue the reconcile retry for call ${callLogId}: ${markErr.message}`);
    return false;
  }
}

// Drains the reconcile-retry queue. Each row re-runs the SAME reconcile
// the failed pass attempted — reconcileDraftLinksForCall re-derives the
// verdict from live state, so a marker replayed after the call was
// legitimately re-qualified simply reconciles to the current truth. An
// in-flight pass defers (its own finalization reconciles); only a
// non-'error' outcome clears the marker (CAS on the stamped instant).
async function sweepPendingReconciles({ limit = 50 } = {}) {
  let rows = [];
  try {
    rows = await db('call_log')
      .whereRaw("COALESCE(metadata->'estimator_reconcile_pending'->>'at', '') <> ''")
      .orderBy('updated_at', 'asc')
      .limit(limit)
      .select('id', 'metadata');
  } catch (err) {
    logger.warn(`[estimator-engine] pending-reconcile scan failed: ${err.message}`);
    return 0;
  }
  let cleared = 0;
  for (const row of rows) {
    const pending = (() => {
      try {
        const md = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata || {});
        return md?.estimator_reconcile_pending || null;
      } catch { return null; }
    })();
    if (!pending?.at) continue;
    try {
      const live = await db('call_log').where({ id: row.id })
        .first('processing_token', 'processing_status', 'extraction_attempts', 'created_at');
      if (!live) continue;
      {
        const { callReprocessInFlight } = require('../admin-estimate-persistence');
        if (callReprocessInFlight(live)) continue;
      }
      const outcome = await reconcileDraftLinksForCall(row.id);
      if (outcome === 'error') continue; // keep the marker — retried next sweep
      await db('call_log').where({ id: row.id })
        .whereRaw("metadata->'estimator_reconcile_pending'->>'at' = ?", [String(pending.at)])
        .update({
          metadata: db.raw("COALESCE(metadata, '{}'::jsonb) - 'estimator_reconcile_pending'"),
          updated_at: new Date(),
        });
      cleared += 1;
      logger.info(`[estimator-engine] drained a queued reconcile retry for call ${row.id} (${outcome || 'no_draft'})`);
    } catch (sweepErr) {
      logger.warn(`[estimator-engine] reconcile retry failed for call ${row.id}: ${sweepErr.message}`);
    }
  }
  return cleared;
}

// CAS clear of the EXACT marker processed (codex P0, PR #3304 GH r8e): a
// peer can replace it between the scan and the clear, and dropping the
// NEWER request would lose the only durable backstop for a concurrently
// created wrong-identity or rejected-call draft.
// Per ENTRY (codex #4815 r8 P1): a queue-map entry is removed alone, by its
// own reason key, CAS'd on its own stamped instant; a legacy single-key
// entry keeps the original whole-key CAS.
async function clearQuarantineMarker(callLogId, pending) {
  if (pending?.slot && pending.slot !== 'legacy') {
    const slot = String(pending.slot);
    return db('call_log').where({ id: callLogId })
      .whereRaw(`${QUARANTINE_QUEUE_MAP_SQL}->(?::text)->>'at' = ?`, [slot, String(pending?.at || '')])
      .update({
        metadata: db.raw(QUARANTINE_QUEUE_REMOVE_SQL, [slot, slot, slot]),
        updated_at: new Date(),
      });
  }
  return db('call_log').where({ id: callLogId })
    .whereRaw("metadata->'estimator_quarantine_pending'->>'at' = ?", [String(pending?.at || '')])
    .update({
      metadata: db.raw("COALESCE(metadata, '{}'::jsonb) - 'estimator_quarantine_pending'"),
      updated_at: new Date(),
    });
}

// Drains the queue above; runs from the scheduler's recovery pass. Each
// success clears its marker, so the sweep is idempotent and self-limiting.
// Table-driven verdict revalidation (codex #4815 r5 P2 — repo rule 20:
// remove decisions, don't relocate them into one-use helpers). Every queued
// reason resolves to exactly ONE of three verdicts, decided by exactly ONE
// type-specific check:
//   - 'stands'       — the original verdict still holds; fall through and
//                       replay the forced invalidation.
//   - 'requalified'  — the call no longer carries that verdict; drop both
//                       call-side markers (estimator_draft_block AND the
//                       queue entry) — a lone queue-clear would leave the
//                       now-valid estimate blocked forever.
//   - 'defer'        — inconclusive (a transient read failure, or an
//                       unresolved transcript): proves nothing either way,
//                       so every marker is left untouched for the next
//                       sweep rather than risk archiving a valid
//                       replacement or exposing a genuinely-still-blocked
//                       draft.
// This replaces three near-identical if/else-if/else revalidation blocks —
// one per reason family — with one shared dispatch. Order matters: the
// rejection entry matches everything, so it must stay last.
const QUARANTINE_REVALIDATORS = [
  {
    type: 'price_agreed',
    matches: (reason) => reason === 'price_agreed_on_call',
    // SQL twin of `matches`, over a reason column expression (codex #4815
    // r8 P1): a re-qualified entry retires a LANDED draft block only when
    // that block belongs to the SAME verdict family its revalidation just
    // disproved.
    reasonSql: (col) => [`${col} = ?`, ['price_agreed_on_call']],
    // codex #4815 r2 P1 / r3 P1: a queued price_agreed_on_call marker has
    // NO vocabulary in callRejectedForDrafting (it only understands
    // spam/voicemail/no_attribution/identity-conflict verdicts) — falling
    // into the rejection check read every such marker as "re-qualified" on
    // the very next sweep and dropped the block WITHOUT re-invalidating,
    // leaving the stale draft sendable again. Revalidate with the SAME
    // signal the engine entry itself checks (resolveAgreedPriceForCall)
    // instead. Its tri-state return also tells a READ ERROR apart from a
    // genuine "no agreed price" (codex #4815 r3 P1) — a bare null used to
    // mean both, and a transient DB blip would have deleted the durable
    // block AND the retry marker on nothing more than that blip.
    revalidate: async (row) => {
      const stillAgreedPrice = await resolveAgreedPriceForCall(row.id);
      if (stillAgreedPrice.status === 'error') return { verdict: 'defer' };
      if (stillAgreedPrice.status === 'none') {
        return { verdict: 'requalified', note: 'no agreed price on the current extraction' };
      }
      return { verdict: 'stands' };
    },
  },
  {
    type: 'identity_conflict',
    matches: (reason) => String(reason).startsWith('email_'),
    reasonSql: (col) => [`${col} LIKE ?`, ['email\\_%']],
    // CONCLUSIVE clean only (codex P0, PR #3304 GH r8f): buildCallContext
    // RETURNS error objects for lookup failures rather than throwing, so a
    // transient one (customer_lookup_unavailable, no_usable_transcript)
    // must not read as "conflict cleared" — that would discard the only
    // durable retry for a conflict never disproved. Only an explicitly
    // RE-OBSERVED conflict (codex P1, generation-rework GH round) may
    // replay the forced invalidation; every other unresolved failure
    // defers — the queue entry keeps every creator and public guard
    // failing closed until a sweep can actually re-verify.
    revalidate: async (row) => {
      const freshContext = await buildCallContext(row.id).catch(() => null);
      if (freshContext && !freshContext.error) {
        return { verdict: 'requalified', note: 'the identity conflict cleared' };
      }
      const reObserved = ['email_matches_existing_customer', 'email_identity_conflict']
        .includes(freshContext?.error);
      return reObserved ? { verdict: 'stands' } : { verdict: 'defer' };
    },
  },
  {
    type: 'rejection',
    matches: () => true, // every remaining reason: spam/voicemail/no_attribution
    reasonSql: (col) => [`(${col} <> ? AND ${col} NOT LIKE ?)`, ['price_agreed_on_call', 'email\\_%']],
    // The LIVE pipeline verdict only (codex P1, PR #3304 GH r9): the queued
    // markers are this sweep's own artifacts, so counting them as proof
    // made the re-qualification cleanup unreachable — the sweep would
    // replay an obsolete rejection forever and keep drafting and delivery
    // blocked.
    revalidate: async (row, pending) => {
      const { callRejectedForDrafting } = require('../admin-estimate-persistence');
      const stillRejected = await callRejectedForDrafting(db, row.id, { ignoreQueuedMarkers: true });
      return stillRejected
        ? { verdict: 'stands' }
        : { verdict: 'requalified', note: `the call was re-qualified (${pending.reason})` };
    },
  },
];

function quarantineRevalidatorFor(reason) {
  return QUARANTINE_REVALIDATORS.find((entry) => entry.matches(reason));
}

// A RE-QUALIFIED queue entry retires the landed estimator_draft_block only
// when that block belongs to the SAME verdict family (codex #4815 r8 P1):
// the entry's revalidation disproved its own family (a clean context
// disproves an identity conflict; a live non-rejection disproves
// spam / voicemail / no-attribution; no agreed price on the current
// extraction disproves the agreed price) — never another family's block
// that nothing re-checked. Generation-fenced to the call's LIVE generation
// exactly like the whole-marker clear (marker generations never exceed it;
// the timestamp still fences a generation-less legacy block). Retried,
// then THROWS like clearDraftBlockOnCall.
async function retireRequalifiedDraftBlock(callLogId, revalidator, { notNewerThan, generation = null }) {
  const fenceAt = notNewerThan || new Date().toISOString();
  const [familySql, familyBindings] = revalidator.reasonSql("COALESCE(metadata->'estimator_draft_block'->>'reason', '')");
  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await db('call_log').where({ id: callLogId })
        .whereRaw("COALESCE(metadata->'estimator_draft_block'->>'reason', '') <> ''")
        .whereRaw(familySql, familyBindings)
        .whereRaw(markerRetirableSql('estimator_draft_block', generation), markerRetirableBindings(generation, fenceAt))
        .update({
          metadata: db.raw("COALESCE(metadata, '{}'::jsonb) - 'estimator_draft_block'"),
          updated_at: new Date(),
        });
    } catch (err) { lastErr = err; }
  }
  const blocked = new Error(`draft-block retire failed for call ${callLogId}: ${lastErr?.message || 'unknown'}`);
  blocked.draftBlockClearFailed = true;
  throw blocked;
}

async function sweepPendingQuarantines({ limit = 50 } = {}) {
  let rows = [];
  try {
    rows = await db('call_log')
      .where(function anyQueuedVerdict() {
        this.whereRaw("COALESCE(metadata->'estimator_quarantine_pending'->>'reason', '') <> ''")
          .orWhereRaw(`${QUARANTINE_QUEUE_MAP_SQL} <> '{}'::jsonb`);
      })
      .orderBy('updated_at', 'asc')
      .limit(limit)
      .select('id', 'metadata');
  } catch (err) {
    logger.warn(`[estimator-engine] pending-quarantine scan failed: ${err.message}`);
    return 0;
  }
  let cleared = 0;
  for (const row of rows) {
    // EVERY queued verdict on the call (codex #4815 r8 P1), call-wide
    // entries first — each is revalidated, replayed, or retired on its OWN
    // evidence; one entry's re-qualification never drops another's.
    const entries = (() => {
      try {
        const md = typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata || {});
        return quarantineQueueEntries(md);
      } catch { return []; }
    })();
    if (!entries.length) continue;
    // A queued retry is only valid while its VERDICT still stands (codex
    // P0, PR #3304 GH r8e): a later reprocessing pass can legitimately
    // re-qualify the call, and replaying the stale reason would archive
    // every current draft — including the valid replacement — and then
    // clear the queue.
    const live = await db('call_log').where({ id: row.id })
      .first('processing_token', 'processing_status', 'metadata', 'extraction_attempts', 'created_at', 'processing_generation');
    if (!live) continue;
    // EVERY unsettled status defers, not just a live token or literal
    // 'processing' (codex P1, PR #3304 GH r10): the failed spam/voicemail
    // path deliberately queues the quarantine and THEN enters
    // extraction_failed, so a narrow check let this sweep immediately
    // decide the call was no longer rejected and drop its own queue entry.
    // An EXHAUSTED (or aged-out) retry lane is settled, so its queued
    // verdict is revalidated here (codex #4815 r8 P1 — the entry, not the
    // retry lane, is what keeps the call's estimates fail-closed).
    {
      const { callReprocessInFlight } = require('../admin-estimate-persistence');
      if (callReprocessInFlight(live)) continue;
    }
    for (const pending of entries) {
      try {
        const outcome = await drainQueuedVerdict(row, live, pending);
        if (outcome === 'drained') cleared += 1;
        // A reclaim since observation: the next sweep re-verifies every
        // remaining entry against the new generation.
        if (outcome === 'ownership_lost') break;
      } catch (entryErr) {
        logger.warn(`[estimator-engine] queued quarantine (${pending.reason}) failed for call ${row.id}: ${entryErr.message}`);
      }
    }
  }
  return cleared;
}

// One queued verdict: revalidate, then replay (stands) or retire
// (re-qualified). Returns 'drained' | 'requalified' | 'deferred' |
// 'failed' | 'ownership_lost'.
async function drainQueuedVerdict(row, live, pending) {
  const revalidator = quarantineRevalidatorFor(pending.reason);
  const identityConflict = revalidator.type === 'identity_conflict';
  const isAgreedPrice = revalidator.type === 'price_agreed';
  const { verdict, note } = await revalidator.revalidate(row, pending);
  if (verdict === 'defer') return 'deferred';
  if (verdict === 'requalified') {
    // The re-qualified verdict must lose BOTH its markers (pre-push P1, PR
    // #3304): the verdict's invalidateDraftForCall also stamped
    // estimator_draft_block, which every draft creator and public-estimate
    // guard honors — clearing only the queue left a now-valid estimate
    // suppressed forever. Scoped to THIS verdict's family (codex #4815 r8
    // P1) and to this one queue entry: a different verdict queued beside it
    // was not re-checked and stays.
    await retireRequalifiedDraftBlock(row.id, revalidator, {
      notNewerThan: String(pending.at || new Date().toISOString()),
      generation: live.processing_generation != null ? Number(live.processing_generation) : null,
    });
    await clearQuarantineMarker(row.id, pending);
    logger.info(`[estimator-engine] dropped a stale queued quarantine for call ${row.id} — ${note}`);
    return 'requalified';
  }
  // verdict === 'stands': the original verdict still holds — replay it.
  const outcome = await invalidateDraftForCall(row.id, {
    reason: pending.reason,
    identityConflict,
    // Never touch an accepted/declined/expired row for this reason
    // (codex #4815 r2 P0) — see invalidateDraftForCall's own scope doc.
    scope: isAgreedPrice ? 'nonterminal_drafts' : null,
    // Fence the REPLAY to the generation this sweep OBSERVED settled
    // (codex P1, GH round on a6c3a5c5c): between the settled read /
    // re-observation above and this write, a force-reprocess can claim
    // generation N+1 and re-qualify the call — an unfenced replay would
    // stamp the obsolete verdict and archive the newer pass's
    // replacement drafts. A fence miss reports ownershipLost and the
    // queue entry is KEPT: the next sweep re-verifies against the new
    // generation (and its in-flight check defers while N+1 runs).
    ownershipFence: live.processing_generation != null
      ? { callLogId: row.id, procGeneration: Number(live.processing_generation) }
      : null,
  });
  if (!outcome.ok) return 'failed';
  if (outcome.ownershipLost) return 'ownership_lost';
  try {
    const clearedRows = await clearQuarantineMarker(row.id, pending);
    if (!clearedRows) return 'failed';
    logger.info(`[estimator-engine] drained a queued quarantine for call ${row.id} (${pending.reason})`);
    return 'drained';
  } catch (clearErr) {
    logger.warn(`[estimator-engine] quarantine marker clear failed for call ${row.id}: ${clearErr.message}`);
    return 'failed';
  }
}

// Bounded retry around the forced invalidation (codex P0, PR #3304 GH
// r8c): the estimator runs detached, so a transient DB failure would
// otherwise leave the wrong-identity or rejected draft live with no
// scheduled retry. Three attempts; the operation is idempotent (it skips
// an already-marked row), and the caller still fails closed if all miss.
async function invalidateDraftForCallWithRetry(callLogId, options, attempts = 3) {
  let last = { ok: false, invalidated: false, error: 'not_attempted' };
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
     
    last = await invalidateDraftForCall(callLogId, options);
    if (last.ok) return last;
  }
  return last;
}

// existingDraftForCall's error-tolerant sibling for the paths where a
// lookup failure must NOT read as "no draft" (codex P0, PR #3304 GH r8c).
// Same predicate: this call's draft, not archived, not already invalidated.
// excludeTerminal (codex #4815 r2 P0): scopes the SCAN itself to
// non-terminal rows for callers that must never touch an accepted/declined/
// expired draft — see invalidateDraftForCall's `scope` option below. The
// identity-conflict and spam/voicemail callers pass nothing and keep
// touching every row, unchanged.
// excludeBookingLinked (codex #4815 r5 P2): scopes the SCAN to rows with no
// estimate_data.scheduled_service_id — the exact stamp linkEstimateToBooking
// writes for the assessment-booking exception. Same rationale as
// excludeTerminal: this is the price-agreed cleanup's own scope, and a row
// already earning a live booking's exception is not a stale draft to
// archive. Identity-conflict and spam/voicemail callers pass nothing and
// keep touching every row, unchanged.
async function strictExistingDraftForCall(callLogId, { excludeTerminal = false, excludeBookingLinked = false } = {}) {
  let q = db('estimates')
    .whereRaw("estimate_data #>> '{estimatorEngine,callLogId}' = ?", [String(callLogId)])
    // ARCHIVED rows included (codex P0, PR #3304 GH r8c): an
    // operator-archived draft keeps a PERMANENT public token, and
    // /unarchive rejects only MARKED rows — so an unmarked wrong-identity
    // or rejected-call draft could be revived and served again. The
    // invalidation preserves whatever archive state it finds
    // (`fresh.archived_at || new Date()`), so marking one is safe.
    .whereRaw("COALESCE(estimate_data->'estimatorEngine'->>'linkage_invalidated_at', '') = ''");
  if (excludeTerminal) q = q.whereNotIn('status', TERMINAL_ESTIMATE_STATUSES);
  if (excludeBookingLinked) q = q.whereRaw(ASSESSMENT_EXCEPTION_ABSENT_SQL);
  // EVERY row, oldest first — a deterministic order for the per-row
  // locks taken below.
  return q.orderBy('created_at', 'asc').select('id', 'status', 'estimate_data');
}

// The call-recording-processor's own agreed-price rule (owner ruling
// 2026-09-24 — a price already accepted on the call must never be re-priced
// by the estimator engine), re-derived here from the call row directly so
// the refusal below holds at THIS entry point for every caller, not only
// the one call site that already checks first. Both gates read the ONE
// shared resolver (utils/call-agreed-price.js, codex #4815 r6 P2 — the two
// mirrored copies both dropped the billing unit), fed the SAME V2-only
// extraction: a V1-only call (extractionFromCall source !== 'enriched')
// never gates the engine (codex #4815 r1 P1).
//
// TRI-STATE return (codex #4815 r3 P1): { status: 'agreed', ...terms } |
// { status: 'none' } | { status: 'error' }. A bare null used to mean BOTH
// "genuinely no agreed price" and "the read itself failed" —
// sweepPendingQuarantines's drainer read a transient DB error the exact
// same way as a later pass's genuine correction and deleted the durable
// block + retry marker on nothing more than a blip. Only 'none' (a
// SUCCESSFUL read proving no agreed price) may clear anything.
function verbalPriceNoticeForContext(context) {
  const call = context?.call;
  if (!call || call.v2_extraction_status !== 'valid') return null;
  let v2 = call.ai_extraction_enriched;
  if (typeof v2 === 'string') {
    try { v2 = JSON.parse(v2); } catch { v2 = null; }
  }
  const verbalAgreed = resolveCallAgreedPrice(v2);
  if (!verbalAgreed) return null;
  return `verbal price discussed on call (${formatAgreedPriceLabel(verbalAgreed)}) — verify written quote matches`;
}

function applyVerbalPriceReviewNotice(classification, context) {
  if (!classification || classification.lane === LANES.RED) return classification;
  const notice = verbalPriceNoticeForContext(context);
  if (!notice) return classification;
  const nextReasons = Array.isArray(classification.reasons) ? [...classification.reasons] : [];
  if (!nextReasons.includes(notice)) nextReasons.push(notice);
  return {
    ...classification,
    lane: LANES.YELLOW,
    reasons: nextReasons,
  };
}

function mergeVerbalPriceReviewIntoEstimateData(rawEstimateData, fallbackLane, context) {
  let parsed = rawEstimateData;
  if (typeof parsed === 'string') {
    try { parsed = JSON.parse(parsed); } catch { parsed = {}; }
  }
  const cloned = parsed && typeof parsed === 'object' ? { ...parsed } : {};
  const engine = cloned.estimatorEngine && typeof cloned.estimatorEngine === 'object'
    ? { ...cloned.estimatorEngine } : {};
  const baseLane = engine.lane || fallbackLane || LANES.YELLOW;
  const reviewed = applyVerbalPriceReviewNotice({ lane: baseLane, reasons: engine.reasons }, context);
  const changed = engine.lane !== reviewed.lane || (engine.reasons || []).length !== reviewed.reasons.length;
  return {
    baseLane,
    lane: reviewed.lane,
    changed,
    nextData: { ...cloned, estimatorEngine: { ...engine, lane: reviewed.lane, reasons: reviewed.reasons } },
  };
}

// Re-processing an unbooked quote-promised call that now carries an agreed
// verbal price must also elevate an existing editable green draft to yellow
// with the verbal-price notice, rather than returning the stale green draft
// with a "ready" bell (Codex #8819 P2). Locks and re-reads the live row inside
// a transaction so concurrent staff pricing edits or delivery claims are never
// overwritten, and only reports elevation when the write actually landed.
async function applyVerbalPriceReviewToReusedDraft(existing, existingMeta, context, conn = db) {
  const notice = verbalPriceNoticeForContext(context);
  let lane = existingMeta.lane;
  let elevated = false;
  let effectiveNotice = null;
  if (notice && existing?.status === 'draft') {
    const runLocked = async (trx) => {
      const live = await trx('estimates').where({ id: existing.id }).forUpdate().first('id', 'status', 'estimate_data');
      if (!live || live.status !== 'draft') return { ok: false, lane: existingMeta.lane };
      const merged = mergeVerbalPriceReviewIntoEstimateData(live.estimate_data, existingMeta.lane, context);
      if (!merged.changed) return { ok: true, lane: merged.lane, elevated: false };
      const affected = await trx('estimates')
        .where({ id: existing.id, status: 'draft' })
        .update({ estimate_data: JSON.stringify(merged.nextData), updated_at: new Date() });
      return affected > 0 ? { ok: true, lane: merged.lane, elevated: true } : { ok: false, lane: merged.baseLane };
    };
    try {
      const outcome = typeof conn.transaction === 'function'
        ? await conn.transaction(runLocked)
        : await runLocked(conn);
      lane = outcome.lane;
      if (outcome.ok) {
        elevated = outcome.elevated;
        effectiveNotice = notice;
      }
    } catch (err) {
      logger.warn(`[estimator-engine] reused-draft verbal-price update failed for ${existing.id}: ${err.message}`);
    }
  }
  const suffix = effectiveNotice ? ` — ${effectiveNotice}` : '';
  return {
    lane,
    elevated,
    notice: effectiveNotice,
    title: `AI estimate draft ${lane === 'green' ? 'ready' : 'needs review'} — ${draftAmountLabel({ monthly: existing?.monthly_total, oneTime: existing?.onetime_total })}`,
    body: `${callerLabel(null, context)}: an estimate draft from this call is waiting (${String(lane).toUpperCase()}${suffix}). Review in admin/estimates and send.`,
  };
}

async function resolveAgreedPriceForCall(callLogId) {
  if (!callLogId) return { status: 'none' };
  // A test double for context-builder (jest.mock) commonly stubs only the
  // public buildCallContext/existingDraftForCall pair, with no _private —
  // this is a testing artifact, never a real production state (the real
  // module always has it), so it resolves the same as "no signal
  // available" rather than as a read failure.
  const extractionFromCall = contextBuilder._private && contextBuilder._private.extractionFromCall;
  if (typeof extractionFromCall !== 'function') return { status: 'none' };
  try {
    const call = await db('call_log').where({ id: callLogId })
      .first('ai_extraction', 'ai_extraction_enriched', 'v2_extraction_status');
    if (!call) return { status: 'none' };
    const { extraction, source } = extractionFromCall(call);
    if (source !== 'enriched') return { status: 'none' };
    const agreed = resolveCallAgreedPrice(extraction);
    return agreed ? { status: 'agreed', ...agreed } : { status: 'none' };
  } catch (err) {
    // A READ FAILURE — distinct from a successful read that finds no
    // agreed price (codex #4815 r3 P1). Callers must never treat this as
    // proof the call no longer carries an agreed price.
    logger.warn(`[estimator-engine] agreed-price pre-check failed for call ${callLogId}: ${err.message}`);
    return { status: 'error' };
  }
}

async function maybeDraftEstimateForCall({
  callLogId, dryRun = false, refreshLookup = false, quotePromised: quotePromisedArg, ownerProcToken = null, ownerProcGeneration = null,
  // Clarify-reply re-draft for a VOICE-origin draft: re-run from the
  // original call context (enriched extraction + transcript — the quote
  // evidence lives there, not in the SMS thread) with the customer's
  // answer applied; the stale draft is retired atomically on insert.
  supersedeEstimateId = null, supersedeReason = null, supersedeAttempt = null, bedroomCountOverride = null,
  deferredStreetClarifyPhone = null,
}) {
  const result = { callLogId, dryRun, lane: null, created: false };
  // Downstream notify/draft branches keep the historical default (true)…
  const quotePromised = quotePromisedArg ?? true;
  // Owner ruling 2026-09-24 (the $300 flea call — a price agreed live on
  // the call still spawned a $387 estimator draft two minutes later): a
  // call that already carries an agreed price refuses to draft here UNLESS
  // the caller asserts quotePromised — an assessment/booking delegation or
  // a clarify re-price both mean a written quote is still genuinely owed
  // even though a verbal price was also agreed, and that path is kept.
  // This mirrors (and backstops) the check the call-recording-processor
  // already makes before invoking this function at all, so every OTHER
  // caller — booking-predraft, admin re-draft, the replay CLI — gets the
  // same refusal without having to duplicate the check itself.
  // …but the written-quote exception below needs an EXPLICIT assertion
  // (codex #4815 r4 P2): the replay CLI omits the flag, and inheriting the
  // default let a dry-run compose a price the live processor never would.
  // Whether THIS pass has positively re-qualified the call past an earlier
  // agreed-price verdict (codex #4815 r6 P1): an explicit written-quote
  // assertion (the assessment exception), a clarify re-price, or a
  // SUCCESSFUL read proving no agreed price. A read ERROR fails open below
  // but proves nothing, so it never supersedes the durable block.
  let requalifiedPastAgreedPrice = quotePromisedArg === true || !!supersedeEstimateId;
  if (quotePromisedArg !== true && !supersedeEstimateId) {
    const agreedPrice = await resolveAgreedPriceForCall(callLogId);
    requalifiedPastAgreedPrice = agreedPrice.status === 'none';
    // Fail OPEN on a READ ERROR here (codex #4815 r3 P1, made explicit):
    // this check is a BACKSTOP behind the call-recording-processor's own
    // PRIMARY check — the processor gate is authoritative and already
    // refused to invoke this function at all for a plain agreed-price call.
    // A transient read failure at this second layer must not silently eat
    // a genuine quote-promised draft the processor already correctly
    // allowed through; it only loses this one defensive layer for this one
    // call. This is deliberately DIFFERENT from sweepPendingQuarantines's
    // own use of the same resolver, where an error must NOT be read as
    // "no agreed price" — there the durable block already stands and the
    // sweep is choosing whether to clear it, so an error there defers
    // (leaves it intact) rather than fails open.
    if (agreedPrice.status === 'agreed') {
      logger.info(`[estimator-engine] skipped call ${callLogId} — price agreed on call (${formatAgreedPriceLabel(agreedPrice)}), skipped:'price_agreed_on_call'`);
      return { ...result, skipped: 'price_agreed_on_call', reasons: ['price_agreed_on_call'] };
    }
  }
  let context = null;
  // Clarify write-back, read from the call row's unit-answer fence below
  // (never a caller argument — one owned path, so the adoption identity
  // stamp can never be bypassed; codex r13 P2 on #3804): the apartment/unit
  // the customer texted after the call ("Apt 204"), composed into the
  // service address and stamped on the extraction's street_line_2 so the
  // unit-scope model sees the subpremise…
  let unitLineOverride = null;
  // …and the BUILDING the ask was about ({ street_line_1, city,
  // postal_code }): a reprocessed call's rolling extraction may name a
  // different building than the surviving card, so the item-bound building
  // wins over the call row's latest extraction.
  let serviceAddressOverride = null;
  // This pass's ordering stamp: markers written after it began belong to
  // a newer verdict and are never cleared by it. The wall-clock instant
  // fences generation-less legacy markers; ownerProcGeneration (the claim
  // that launched this composer) fences generation-stamped ones.
  const passStartedAt = new Date().toISOString();
  try {
    context = await buildCallContext(callLogId);
    // The caller's own processing claim rides the context so the creators'
    // in-lock fences can tell it apart from a competing reprocess — the
    // generation is the arm that stays valid after that claim finalizes.
    if (context && ownerProcToken) context.ownerProcToken = ownerProcToken;
    if (context && ownerProcGeneration != null) context.ownerProcGeneration = ownerProcGeneration;
    if (context && !context.error && supersedeEstimateId) {
      context.supersedeEstimateId = String(supersedeEstimateId);
      context.supersedeReason = supersedeReason || null;
      context.supersedeAttempt = supersedeAttempt || null;
    }
    if (context && !context.error && bedroomCountOverride != null) context.bedroomCountOverride = bedroomCountOverride;
    // A unit answer already stamped on the call (the clarify write-back's
    // fence) is ADOPTED by any later composer that was not handed one — a
    // force-reprocess weeks after the reply must draft the unit, not the
    // building, and must not be blocked by the fence it never saw. Only
    // when this run's own address is the asked building (or it has none):
    // a reprocess that heard a different property keeps its own address.
    // Dry runs (estimator-replay) adopt it too — the read has no side
    // effects, and a replay that priced the whole building while the live
    // path drafts the apartment would misreport production (codex r2 P2).
    if (context && !context.error) {
      try {
        const { callUnitAnswer } = require('../../utils/estimate-claim-sql');
        const fence = await callUnitAnswer(db, callLogId);
        if (fence?.unit) {
          const own = ownStreetForUnitAdoption(context);
          const b = fence.building;
          const buildingLine = b?.street_line_1
            ? [b.street_line_1, b.city, b.postal_code ? `FL ${b.postal_code}` : null].filter(Boolean).join(', ')
            : null;
          const { splitUnitFirstLine } = require('../../utils/address-normalizer');
          // Compared on the STREET — a structural unit-first line ("Bldg 9,
          // 123 Main St") is at the building (codex r1 P2 on #3804).
          if (!own || !buildingLine || sameStreetAddress(splitUnitFirstLine(own)?.rest || own, buildingLine)) {
            unitLineOverride = fence.unit;
            if (b?.street_line_1) serviceAddressOverride = b;
            result.unitAnswerAdopted = true;
            // The identity the creators' LOCKED fence read must still find
            // on the call row — a Dismiss/Deny that cleared it (or a newer
            // reply that replaced it) while this run composed aborts the
            // insert instead of persisting the rejected unit (pre-push
            // codex P1 on #3804, r8).
            context.adoptedUnitAnswer = { unit: String(fence.unit), at: fence.at || null };
          }
        }
      } catch (fenceErr) {
        // FAIL the run (the outer catch reports it and the pipeline's
        // retry/reconcile sees a failure) rather than compose without the
        // unit: the creator's in-lock fence read could then succeed, return
        // unit_answer_pending, and the pass would exit quietly with no
        // replacement draft and nobody told (pre-push codex P1 on #3804).
        fenceErr.message = `unit-answer fence read failed: ${fenceErr.message}`;
        throw fenceErr;
      }
    }
    if (context && !context.error && (unitLineOverride || serviceAddressOverride?.street_line_1)) {
      if (unitLineOverride) context.unitLineOverride = String(unitLineOverride);
      // Honored by addressFromContext directly (extraction or not); ALSO
      // stamped into the extraction below so the unit-scope model sees the
      // subpremise on street_line_2.
      if (serviceAddressOverride?.street_line_1) context.serviceAddressOverride = serviceAddressOverride;
      if (context.extraction && typeof context.extraction === 'object') {
        context.extraction.property = context.extraction.property && typeof context.extraction.property === 'object'
          ? context.extraction.property : {};
        const prop = context.extraction.property;
        prop.service_address = prop.service_address && typeof prop.service_address === 'object' ? prop.service_address : {};
        const sa = prop.service_address;
        if (serviceAddressOverride?.street_line_1) {
          sa.street_line_1 = String(serviceAddressOverride.street_line_1);
          sa.city = serviceAddressOverride.city || null;
          sa.postal_code = serviceAddressOverride.postal_code || null;
          sa.state = 'FL';
        }
        // The customer's texted unit REPLACES whatever the rolling extraction
        // holds on line 2 — after a reprocess that may be another property's
        // unit (codex r3 P1 on #3785).
        if (unitLineOverride) sa.street_line_2 = String(unitLineOverride);
      }
    }
    // A CONCLUSIVELY clean context retires a CALL-WIDE conflict verdict
    // (codex #4815 r6 P1 — restores main's eager clear, which r5 removed for
    // every reason): the creators' in-lock guard refuses every insert while
    // a call-wide marker stands, so waiting for pipelineResult.created left
    // a call whose identity conflict cleared unable to ever draft again.
    // Row-scoped (agreed-price) markers are excluded — see callWideOnly.
    if (!dryRun && context && !context.error) {
      await clearDraftBlockOnCall(callLogId, { notNewerThan: passStartedAt, generation: ownerProcGeneration, callWideOnly: true });
    }
    if (context.error) {
      result.lane = LANES.RED;
      result.reasons = [context.error];
      let quarantineOutcome = null;
      // A POSITIVE identity conflict QUARANTINES the same-call draft
      // (codex P0, PR #3304 r19): the prior draft may target the
      // conflicting identity, and returning with only a review bell left
      // it sendable with a live public token. Same marked-archive as the
      // linkage invalidation, so every guard (unarchive 409, send claims,
      // duplicate exclusion) applies; the audit reason rides along.
      if (!dryRun && ['email_matches_existing_customer', 'email_identity_conflict'].includes(context.error)) {
        quarantineOutcome = await invalidateDraftForCallWithRetry(callLogId, {
          reason: context.error,
          identityConflict: true,
          // A stale run must not stamp a block or archive the drafts of
          // the pass that RECLAIMED this call (codex P0, PR #3304 GH r8h);
          // the generation arm keeps this fence valid after our own pass
          // finalizes (the composer runs detached). A generation WITHOUT a
          // token (booking pre-draft adopting a settled call's generation)
          // fences the same way (codex P1, GH round on a6c3a5c5c).
          ownershipFence: (ownerProcToken || ownerProcGeneration != null)
            ? { callLogId, procToken: ownerProcToken || null, procGeneration: ownerProcGeneration ?? null }
            : null,
        });
      }
      // A context failure means NO reconciliation ran for whatever draft
      // this call already has (pre-push P0, PR #3304): on a quote-flavored
      // retry, returning RED here left the FORMER lead's draft and its
      // public token live indefinitely — the processor's fallback pass only
      // fires on the non-drafting branch. Queue the durable reconcile
      // retry: the sweep's reconcileDraftLinksForCall degrades to the
      // linkage-only fallback context when the full context still fails,
      // so the stale draft is corrected even if this error never clears.
      // Identity conflicts are excluded — their quarantine above IS the
      // (stronger) reconciliation.
      if (!dryRun && !['email_matches_existing_customer', 'email_identity_conflict'].includes(context.error)) {
        await markReconcilePending(callLogId);
      }
      if (!dryRun && context.call && quotePromised) {
        await notify({
          call: context.call,
          context,
          lane: LANES.RED,
          quotePromised,
          title: 'Quote promised on call — send it',
          body: 'A quote was promised on a call the estimator engine could not read '
            + `(${context.error}). Review the call and send the estimate manually.`,
          // An identity conflict must REPLACE a prior ready-to-send
          // notification for the same call (codex P1, PR #3304 r21):
          // without forceUpdate the dedupe keeps the old title + stale
          // draft link and the operator never sees the conflict.
          forceUpdate: ['email_matches_existing_customer', 'email_identity_conflict'].includes(context.error),
        });
      }
      // FAIL CLOSED on a quarantine that did not persist (codex P0, PR
      // #3304 GH r8c): continuing would report the pass as handled while
      // the conflicting draft and its bearer token stay live, with no
      // later reconcile scheduled. The RED review bell above has already
      // fired, so the operator still sees the call; the throw is what
      // makes the failure visible and retryable.
      if (quarantineOutcome && !quarantineOutcome.ok) {
        const qFail = new Error(`identity-conflict quarantine failed for call ${callLogId}: ${quarantineOutcome.error || 'unknown'}`);
        qFail.quarantineFailed = true;
        throw qFail;
      }
      return result;
    }

    if (!dryRun) {
      const existing = await existingDraftForCall(callLogId);
      // An adopted unit answer whose existing draft is the HELD whole-building
      // row (the clarify hold: reprice marker + an address the fence
      // rejects) makes that row this run's supersede target — otherwise a
      // force-reprocess would return it as `existing` and never compose the
      // unit (codex r1 P2 on #3804). Same attempt token, so the creator's
      // lock takes it and archives it after the replacement insert.
      if (result.unitAnswerAdopted && existing && !supersedeEstimateId) {
        try {
          const exData = typeof existing.estimate_data === 'string' ? JSON.parse(existing.estimate_data) : (existing.estimate_data || {});
          const exEngine = exData?.estimatorEngine || {};
          const { unitAnswerFenceReason } = require('../../utils/estimate-claim-sql');
          if (exEngine.reprice_pending_at && unitAnswerFenceReason({ unit: unitLineOverride, building: serviceAddressOverride || null }, { address: existing.address })) {
            supersedeEstimateId = String(existing.id);
            context.supersedeEstimateId = supersedeEstimateId;
            context.supersedeReason = 'unit_answer_adopted';
            context.supersedeAttempt = exEngine.reprice_attempt || null;
          }
        } catch (exErr) {
          logger.warn(`[estimator-engine] held-draft read failed (composing without a supersede target): ${exErr.message}`);
        }
      }
      // The draft a re-run supersedes IS the existing draft for this call —
      // it is replaced inside the dedupe transaction, not returned as-is.
      const supersedesExisting = existing && supersedeEstimateId
        && String(existing.id) === String(supersedeEstimateId);
      if (existing && !supersedesExisting) {
        // Stale-linkage reconciliation (codex P1, PR #3304) — shared with
        // the duplicate-guard exit below, where a corrected retry that
        // lost the insert race to a stale detached run lands instead. An
        // INVALIDATED draft (durable repoint — its content was composed
        // from the old lead) does NOT short-circuit: existingDraftForCall
        // excludes it from now on, and this run rebuilds from the
        // corrected context (codex P0 r8).
        const reconcileOutcome = await reconcileExistingDraftLinks(existing, context);
        if (reconcileOutcome === 'error') {
          // Fail CLOSED (codex P1, PR #3304 r11): the failed reconcile
          // may have hidden a durable repoint, and surfacing this draft
          // risks the exact wrong-recipient exposure the reconcile
          // protects against. Manual review instead.
          result.lane = LANES.RED;
          result.reasons = ['existing-draft reconciliation unavailable'];
          if (quotePromised) {
            await notify({
              call: context.call,
              context,
              lane: LANES.RED,
              quotePromised,
              title: 'Quote promised on call — review the existing draft',
              body: 'A draft exists for this call but its lead linkage could not be verified '
                + '(reconciliation unavailable). Review the call and the draft in admin/estimates before sending.',
              forceUpdate: true,
            });
          }
          return result;
        }
        if (reconcileOutcome !== 'invalidated') {

        result.lane = 'existing';
        result.reasons = ['draft already exists for this call'];
        result.estimateId = existing.id;
        // A prior run can have created the draft but failed to notify — with
        // the generic quote-promised bells suppressed behind the gate, that
        // would leave a silent draft forever. notify() dedupes internally,
        // so this is a no-op when the bell already rang.
        const existingMeta = (() => {
          try {
            const data = typeof existing.estimate_data === 'string'
              ? JSON.parse(existing.estimate_data) : existing.estimate_data;
            return {
              lane: data?.estimatorEngine?.lane || 'yellow',
              commercialProposal: data?.estimatorEngine?.commercialProposal === true,
            };
          } catch { return { lane: 'yellow', commercialProposal: false }; }
        })();
        if (existingMeta.commercialProposal) {
          // A proposal scaffold recovered on re-entry must keep its proposal
          // semantics: the generic draft bell would read "$0/mo" (the row is
          // deliberately unpriced) and link the estimates list instead of
          // the proposal builder.
          await notify({
            call: context.call,
            context,
            lane: existingMeta.lane,
            quotePromised,
            estimateId: existing.id,
            link: `/admin/estimates/${existing.id}/proposal`,
            title: CALL_ORIGIN.strings.proposalTitle,
            body: CALL_ORIGIN.strings.proposalBody(callerLabel(null, context)),
          });
          return result;
        }
        const reusedReview = await applyVerbalPriceReviewToReusedDraft(existing, existingMeta, context);
        await notify({
          call: context.call,
          context,
          lane: reusedReview.lane,
          quotePromised,
          estimateId: existing.id,
          forceUpdate: reusedReview.elevated,
          title: reusedReview.title,
          body: reusedReview.body,
        });
        return result;
        }
      }
    }
    // Supersede a row-scoped (agreed-price) block this pass re-qualified
    // past — HERE, after the existing-draft branch above returned any
    // reusable draft and BEFORE the creators' in-lock guard reads the
    // marker (codex #4815 r6 P1; see supersedeRowScopedDraftBlock). A
    // failed write throws into the catch below: the run degrades to the
    // RED fallback rather than compose a draft its own guard refuses.
    if (!dryRun && requalifiedPastAgreedPrice) {
      await supersedeRowScopedDraftBlock(callLogId, { notNewerThan: passStartedAt, generation: ownerProcGeneration });
    }
  } catch (err) {
    logger.error(`[estimator-engine] unexpected failure: ${err.message}`);
    // A failed identity QUARANTINE is not an ordinary engine error (codex
    // P0, PR #3304 GH r8c): degrading it to a RED result would report the
    // pass as handled while the wrong-identity draft and its bearer link
    // stay public and sendable. Its own RED bell already fired inside the
    // branch, so rethrow — the caller's failure path is the durable
    // signal, and the next call pass re-quarantines through the
    // reconcile-only entry (which now also runs on terminal verdicts).
    if (err.quarantineFailed) throw err;
    result.lane = LANES.RED;
    result.reasons = [`engine error: ${err.message}`];
    if (!dryRun && context?.call && quotePromised) {
      await notify({
        call: context.call,
        context,
        lane: LANES.RED,
        quotePromised,
        title: CALL_ORIGIN.strings.redTitle,
        body: CALL_ORIGIN.strings.errorBody,
      });
      await parkStreetClarifyFallbackOnEstimatorFailure({ dryRun, quotePromised, origin: CALL_ORIGIN, context, deferredStreetClarifyPhone });
    }
    return result;
  }
  const pipelineResult = await runDraftPipeline({
    context, origin: CALL_ORIGIN, result, dryRun, refreshLookup, quotePromised, deferredStreetClarifyPhone,
  });
  // codex #4815 r5 P1 (scoped r6): a ROW-SCOPED (agreed-price) verdict —
  // estimator_draft_block and a queued estimator_quarantine_pending alike —
  // is retired ONLY once a NEW draft actually replaces whatever it was
  // blocking, never merely because this pass observed a clean context (a
  // clean context says nothing about a price agreed on the call; the eager
  // clear above skips these). A pass that reuses an existing draft (the
  // several `return result` above) never reaches here and never clears; a
  // pipeline that lands RED with nothing drafted leaves the verdict for
  // another pass. The supersede above is what lets a re-qualified pass's
  // insert through the creators' guard at all (codex #4815 r6 P1); this
  // clear then retires the superseded marker.
  if (!dryRun && pipelineResult.created === true) {
    await clearDraftBlockOnCall(callLogId, { notNewerThan: passStartedAt, generation: ownerProcGeneration })
      .catch((clearErr) => {
        logger.warn(`[estimator-engine] draft-block clear skipped after a fresh draft for call ${callLogId}: ${clearErr.message}`);
      });
  }
  return pipelineResult;
}

/**
 * Channel-agnostic draft pipeline: property signals → composed intent →
 * deterministic pricing → lane classification → draft + one bell. `origin`
 * carries the channel's dedupe key and notification strings — the call
 * origin's strings are byte-identical to the pre-refactor call pipeline.
 * Non-throwing: same red-lane degradation contract as the entries above it.
 */
function clarifyPartyIds(context) {
  const lead = context.lead || {};
  const customer = context.customer || {};
  return {
    firstName: lead.first_name || customer.first_name || null,
    customerId: context.customerPhoneAmbiguous ? null : (customer.id || null),
    leadId: context.leadIsForThisCall ? (lead.id || null) : null,
    callLogId: (context.call && context.call.id) || null,
  };
}

async function retirePendingStreetClarifyAfterDraft({ dryRun, context, addressRegathered, intentAddress }) {
  // Retire a pending street_address clarify draft (and close its bell) once a
  // real house-number address from this conversation produced a draft estimate.
  // Skip when merely inheriting an existing customer's saved address_line1 so
  // a second-property ask is never retired prematurely.
  if (dryRun || !context || !context.phone) return;
  const savedStreet = context.customer ? context.customer.address_line1 : null;
  if (savedStreet && !addressRegathered && sameStreetAddress(intentAddress, savedStreet)) return;
  try {
    const { hasStreetHouseNumber, recordClarifyAnswer } = require('../estimate-clarify-asks');
    if (!hasStreetHouseNumber(intentAddress)) return;
    const { leadId, callLogId } = clarifyPartyIds(context);
    await recordClarifyAnswer({ phone: context.phone, items: ['street_address'], leadId, callLogId, requireLinkageMatch: true });
  } catch (retireErr) {
    logger.warn(`[estimator-engine] clarify street retire failed (non-blocking): ${retireErr.message}`);
  }
}

async function parkStreetClarifyFallbackOnEstimatorFailure({ dryRun, quotePromised, origin, context, gatheredAddress, deferredStreetClarifyPhone }) {
  // Preserve street_address clarify ONLY when call-recording-processor already
  // verified completed-call SMS consent/DNC/direction and deferred the ask.
  if (dryRun || !quotePromised || !deferredStreetClarifyPhone || origin?.channel !== 'call') return;
  try {
    const { hasStreetHouseNumber, parkClarifyAsk } = require('../estimate-clarify-asks');
    if (hasStreetHouseNumber(gatheredAddress)) return;
    await parkClarifyAsk({
      missing: ['street_address'],
      phone: deferredStreetClarifyPhone,
      ...clarifyPartyIds(context || {}),
      source: 'call_estimator_fallback',
      channelProvenance: 'voice',
    });
  } catch (fallbackErr) {
    logger.warn(`[estimator-engine] clarify fallback failed (non-blocking): ${fallbackErr.message}`);
  }
}

async function runDraftPipeline({ context, origin, result, dryRun = false, refreshLookup = false, quotePromised = true, deferredStreetClarifyPhone = null }) {
  const S = origin.strings;
  const threadKey = origin.threadKey || null;
  try {
    const { address, propertyRecord, enriched, parcelView, subdivisionMedian, permitFacts } = await gatherPropertySignals(context, { refreshLookup, persistLookup: !dryRun });
    result.addressUsed = address;

    // An ambiguous shared-phone profile must not size the draft either —
    // its saved sqft/lot describe SOMEBODY's home on this number, not
    // verifiably the caller's.
    const trustedCustomer = context.customerPhoneAmbiguous ? null : context.customer;

    const initialParcelOk = parcelSignalsDescribeGatheredAddress({ enriched, propertyRecord });
    let propertyFacts = resolvePropertyFacts({
      extraction: context.extraction,
      propertyRecord: initialParcelOk ? propertyRecord : null,
      parcelView: initialParcelOk ? parcelView : null,
      customer: trustedCustomer,
      isCommercial: commercialHint(context),
      subdivisionMedian,
      permitFacts,
    });

    const composed = await composeIntent(context, propertyFacts);
    if (!composed.intent) {
      result.lane = LANES.RED;
      result.reasons = [`composer failed schema validation: ${(composed.errors || []).join('; ')}`];
      if (!dryRun && quotePromised) {
        await notify({
          call: context.call,
          context,
          lane: LANES.RED,
          quotePromised,
          threadKey,
          title: S.redTitle,
          body: S.composerFailBody(callerLabel(null, context)),
        });
        await parkStreetClarifyFallbackOnEstimatorFailure({ dryRun, quotePromised, origin, context, gatheredAddress: address, deferredStreetClarifyPhone });
      }
      return result;
    }
    const { intent, model } = composed;
    result.intent = intent;
    // Clarify write-back: the customer's texted unit is applied to the
    // composer's FINAL address deterministically — a model that returns
    // the whole building, or repeats the call's stale unit, must not
    // persist that on the draft (codex r1 P1 on #3796). Only at the asked
    // building; a composer that quoted another property keeps it.
    if (context.unitLineOverride && intent.address) {
      const ov = context.serviceAddressOverride;
      const buildingLine = ov?.street_line_1
        ? [ov.street_line_1, ov.city, ov.postal_code ? `FL ${ov.postal_code}` : null].filter(Boolean).join(', ')
        : null;
      const { splitUnitFirstLine } = require('../../utils/address-normalizer');
      if (!buildingLine || sameStreetAddress(splitUnitFirstLine(intent.address)?.rest || intent.address, buildingLine)) {
        intent.address = withUnitOverride(intent.address, context);
      }
    }

    // The composer establishes the FINAL service address (spelled-out
    // corrections, quote-for-a-different-property, transcript-only addresses
    // the extraction missed). When it differs from — or fills in — the
    // address the property signals were gathered for, re-gather; otherwise
    // the draft is priced off the wrong (or no) parcel.
    let effectiveSignals = { propertyRecord, enriched, parcelView, subdivisionMedian, permitFacts };
    let addressRegathered = false;
    if (intent.address
      && (!address || !sameStreetAddress(intent.address, address) || addressAddsLocality(intent.address, address))) {
      logger.info('[estimator-engine] composer-final address differs from gathered address — re-gathering property signals');
      const regathered = await gatherPropertySignals(
        { ...context, extraction: null, lead: { address: intent.address }, customer: null },
        { refreshLookup, persistLookup: !dryRun },
      );
      effectiveSignals = regathered;
      addressRegathered = true;
      result.addressUsed = regathered.address;
    }

    // The composer may also reclassify commercial vs the pre-intent hint —
    // the tenant/building arbitration rules depend on it. Re-run (pure) off
    // the effective signals either way to keep one code path.
    // The matched profile's saved measurements (lot_sqft; property_sqft is
    // turf) may ONLY backfill when the profile's saved address street-matches
    // the property actually being quoted — an extraction/lead-supplied
    // different address never re-gathers, so absence-of-regather is not
    // proof; second-property quotes must not inherit the home on file.
    const quotedAddress = intent.address || result.addressUsed || address;
    const customerSavedAddress = trustedCustomer?.address_line1
      ? [trustedCustomer.address_line1, trustedCustomer.city, trustedCustomer.zip].filter(Boolean).join(', ')
      : null;
    const profileDescribesQuotedProperty = !addressRegathered
      && !!(customerSavedAddress && quotedAddress && sameStreetAddress(customerSavedAddress, quotedAddress));

    // A saved MEASUREMENT is a unit-scoped credential, and the match above
    // cannot authenticate one: it compares address_line1 only (customers
    // store the unit in address_line2 as often as in line1) and its default
    // mode treats a known-vs-unknown unit as equal ON PURPOSE, so duplicate
    // detection stays conservative. Apt A's saved turf would therefore look
    // like Apt B's measurement and suppress the unit-scope no-lot review
    // (codex pre-push r19 P1). Computed separately — unit-aware and exact —
    // and consumed ONLY where a measurement can SUPPRESS review;
    // profileDescribesQuotedProperty keeps its existing tolerant semantics
    // for everything else, so no pricing input changes here.
    // requireNamedUnit, not merely requireExactUnit: this flag has to
    // AUTHENTICATE the priced unit, and two addresses that both lack a unit
    // ID authenticate nothing — a building-level saved property_sqft would
    // pass an exact-match test against an apartment quote whose unit was
    // never stated, and the scope can still be a unit by extraction or
    // property type (codex pre-push r20 P1). No unit on both sides ⇒ false
    // ⇒ the draft parks, which is the correct answer for an unauthenticated
    // measurement.
    const customerSavedUnitAddress = trustedCustomer?.address_line1
      ? [
        [trustedCustomer.address_line1, trustedCustomer.address_line2].filter(Boolean).join(' '),
        trustedCustomer.city,
        trustedCustomer.zip,
      ].filter(Boolean).join(', ')
      : null;
    const profileMeasurementUnitExact = profileDescribesQuotedProperty
      && !!(customerSavedUnitAddress && quotedAddress
        && sameStreetAddress(customerSavedUnitAddress, quotedAddress, { requireNamedUnit: true }));

    // Did the composer switch to a DIFFERENT property (not merely refine
    // the same street with locality)? Computed here because BOTH the V2
    // shadow pass and the unit-scope model must fence the primary
    // property's extraction on a true switch (codex r18 P1: the V2 pass
    // ran before this flag existed, so an owner-unit's stated area could
    // become suite evidence for a whole commercial building).
    // A final address that merely SUPPLIES the missing house number for a
    // numberless gathered street is a correction of the same property, not
    // a switch — fencing it discarded the call's tenancy/type/stated
    // measurements and killed otherwise valid drafts (codex r56 P1).
    const crossPropertyRegather = addressRegathered
      && !!address && !sameStreetAddress(intent.address, address)
      && !addressCompletesGatheredStreet(intent.address, address);

    // Wrong-premise parcel signals (global flag / snapped record) are
    // stripped here exactly as in the pre-compose arbitration — the
    // re-gathered signals carry their OWN audit, so a corrected address is
    // judged on its own lookup, not the original one's.
    const effectiveParcelOk = parcelSignalsDescribeGatheredAddress(effectiveSignals);
    // GATE_LOOKUP_BUSINESS_IDENTITY: a business listed at the address with the
    // scope still open is only ever a "staff must confirm" (red lane, or a
    // review flag for a caller who lives there). Places never changes the
    // intent or any size here. null (and no effect anywhere below) without it.
    const businessVerdict = applyBusinessCommercialVerdict({
      intent,
      enriched: effectiveSignals.enriched,
      parcelOk: effectiveParcelOk,
      extraction: context.extraction,
      crossProperty: crossPropertyRegather,
    });
    propertyFacts = resolvePropertyFacts({
      // Caller-stated facts (extraction) describe the property discussed on
      // THIS call — they stay.
      extraction: context.extraction,
      propertyRecord: effectiveParcelOk ? effectiveSignals.propertyRecord : null,
      parcelView: effectiveParcelOk ? effectiveSignals.parcelView : null,
      customer: profileDescribesQuotedProperty ? trustedCustomer : null,
      isCommercial: intent.is_commercial,
      // Deliberately NOT stripped: the subdivision median is
      // neighborhood-level (a snap lands on the same street), and facts
      // sized from it carry a fallback source that already routes the
      // draft to review.
      subdivisionMedian: effectiveSignals.subdivisionMedian,
      // Same reasoning: the permit plan is the lookup's own address and a
      // fallback source that already routes the draft to review.
      permitFacts: effectiveSignals.permitFacts || null,
    });
    result.propertyFacts = stampBusinessScope(propertyFacts, businessVerdict);

    // Facts view for the SCOPE classifiers on a true property switch: the
    // arbitration deliberately keeps the call's caller-stated facts (they
    // describe the property discussed on the call), but a classifier must
    // not read the ORIGINAL property's tenancy or type when the composer
    // quoted a different address — with no record on the re-gathered
    // lookup, that stale type could label the new address a unit and clear
    // its lot (codex r22 P1). Non-destructive: the priced propertyFacts
    // are untouched.
    // Only the ORIGINAL extraction/profile fallback is fenced — the
    // RE-GATHERED record's own type describes the quoted property, so a
    // reliably identified condo/townhome keeps its pricing adjustment
    // instead of being nulled to 'unknown' and parked (codex r32 P1).
    // resolvePropertyFacts derives propertyType from the RECORD first and
    // the extraction only as a fallback, so a record that carries a type is
    // what produced propertyFacts.propertyType (already pricing-safe) — no
    // re-normalization, and no extra import to break suites that mock the
    // arbitration module.
    const regatheredPropertyType = (crossPropertyRegather && effectiveParcelOk
      && effectiveSignals.propertyRecord?.propertyType)
      ? (propertyFacts.propertyType || null)
      : null;
    // CALLER-STATED / profile measurements describe the property discussed
    // on the call, not a different quoted address: leaving them let a
    // switched-to commercial building price off the original unit's stated
    // area and duck the 10,000-sqft relationship threshold (codex r46 P1).
    // County/lookup values come from the RE-GATHERED record and stay.
    const EXTRACTION_SOURCED_FACTS = new Set(['caller_stated', 'customer_profile']);
    const fenceExtractionFact = (fact, label) => {
      const source = String(fact?.source || '');
      if (!EXTRACTION_SOURCED_FACTS.has(source) || !Number(fact?.value)) return fact;
      return {
        value: null,
        source: 'unresolved',
        confidence: 'none',
        rejected: [
          ...(fact.rejected || []),
          {
            value: Number(fact.value),
            source,
            reason: `describes the originally discussed property, not the quoted ${label}`,
          },
        ],
      };
    };
    const fenceCrossPropertyFacts = (facts) => ({
      ...facts,
      tenant: false,
      propertyType: regatheredPropertyType || null,
      home: fenceExtractionFact(facts.home, 'address'),
      lot: fenceExtractionFact(facts.lot, 'address'),
    });
    const scopeFacts = crossPropertyRegather
      ? fenceCrossPropertyFacts(propertyFacts)
      : propertyFacts;

    // Property Facts V2 — scoped measurement selection. Shadow by default:
    // computed and stored on the draft for evaluation, never priced from
    // until GATE_PROPERTY_FACTS_V2 flips. Fail-open (returns null on error).
    // Gate ON: applyV2ToPropertyFacts follows the V2 selection — including
    // CLEARING the V1 area when V2 deliberately left an ambiguous scope
    // unresolved (an arbitrary building must not auto-price).
    const { computePropertyFactsV2Shadow, propertyFactsV2Enabled, applyV2ToPropertyFacts } = require('./property-facts-shadow');
    const propertyFactsV2 = computePropertyFactsV2Shadow({
      // Same wrong-premise strip as V1 arbitration — with the V2 gate ON,
      // applyV2ToPropertyFacts would otherwise re-adopt the snapped parcel.
      propertyRecord: effectiveParcelOk ? effectiveSignals.propertyRecord : null,
      // Cross-property fence (codex r18 P1): the primary property's unit
      // signal and stated area must not describe a different quoted
      // property — with both gates on, that stated area could replace the
      // new building's county measurement as "suite evidence".
      extraction: crossPropertyRegather ? null : context.extraction,
      intent,
      // Tenancy/type are inherited too: resolvePropertyFacts copied the
      // PRIMARY extraction's tenant flag and type onto propertyFacts, and
      // V2 reads them directly — nulling only `extraction` still
      // classified a newly gathered whole building as a suite and rejected
      // its county area as wrong-scope (codex r21/r22 P1s).
      propertyFacts: scopeFacts,
      address: intent.address || result.addressUsed || address,
    });
    result.propertyFactsV2 = propertyFactsV2;
    if (propertyFactsV2 && propertyFactsV2Enabled()) {
      applyV2ToPropertyFacts(propertyFacts, propertyFactsV2);
    }

    // Unit-scope model (GATE_UNIT_SCOPE_GUARDRAILS): first-class
    // propertyUse × serviceScope × customerRelationship × sizeBasis so a
    // unit tenant, an association, and a whole-property owner stop sharing
    // one overloaded propertyType (owner ruling 2026-08-11). Always
    // computed and stored (audit); gate ON additionally marks a unit's
    // absent lot NOT APPLICABLE so classifyLane stops flagging a lot the
    // property doesn't have. Fail-open: a model failure never sinks a draft.
    try {
      const {
        unitScopeGuardrailsEnabled, resolveUnitScopeModel, applyUnitScopeToPropertyFacts,
        commercialCategoryConflict, lookupCategoryConflict,
      } = require('./unit-scope-model');
      // crossPropertyRegather (computed above, shared with the V2 pass)
      // fences the primary property's extraction only on a genuine street
      // change: addressRegathered also fires on same-property refinements
      // — no prior gathered address, or the same street gaining city/ZIP —
      // where the extraction still describes the quoted property and
      // discarding its signals would bypass the category guard (codex r6
      // P1). A true switch must not let a primary-address tenant
      // extraction classify another property or clear its lot (codex r4 P1).
      const unitScope = resolveUnitScopeModel({
        propertyRecord: effectiveParcelOk ? effectiveSignals.propertyRecord : null,
        extraction: crossPropertyRegather ? null : context.extraction,
        intent,
        propertyFacts: scopeFacts,
        address: intent.address || result.addressUsed || address,
      });
      if (crossPropertyRegather) unitScope.crossPropertyExtraction = true;
      propertyFacts.unitScope = unitScope;
      result.unitScope = unitScope;
      // Category-conflict signal, resolved HERE where the re-gather is
      // known (codex r3 P1): when the composer quoted a DIFFERENT
      // property, the primary extraction must neither red-lane the quoted
      // one (commercial primary, residential secondary) nor is it evidence
      // about it; the re-gathered lookup's own signals carry the quoted
      // property's category. classifyLane consumes the stamp.
      // On a cross-property re-gather the primary extraction is not
      // evidence — but the re-gathered lookup's OWN classification is: a
      // residential intent quoting a property the lookup typed COMMERCIAL
      // must still conflict (codex r8 P1: the unconditional null let a
      // residential intent survive for a secondary office/warehouse).
      // detectCategory types apartment/multifamily records COMMERCIAL
      // (it answers the whole-property question; county-attested ≤4-unit
      // parcels are the ruling's exception), so a residential-unit
      // scope must be exempt or a valid second-property apartment quote
      // would always red-lane (codex r13 P2) — the exact conflation this
      // lane exists to end: a unit tenant is a residential customer.
      // The LOOKUP's own verdict on the quoted property, applied on BOTH
      // paths (codex r14 P1: the primary path checked only the extraction,
      // so a county-typed office/warehouse with a residential-or-unknown
      // extraction slipped through). The residential-unit exemption is
      // decided by the VERDICT's own subtype/source, not the scope label
      // alone — see lookupCategoryConflict (codex r15/r16 P1s).
      const lookupConflict = effectiveParcelOk
        ? lookupCategoryConflict({
          isCommercialIntent: intent.is_commercial,
          enrichedCategory: effectiveSignals.enriched?.category,
          commercialSubtype: effectiveSignals.enriched?.commercialSubtype,
          commercialDetectionSource: effectiveSignals.enriched?.commercialDetectionSource,
          serviceScope: unitScope.serviceScope,
          // Positive unit-OCCUPANCY evidence (not merely a condo/apartment
          // property type): tenancy, or a Unit/Apt subpremise on the
          // service address.
          unitOccupantEvidence: unitScope.subpremiseSignal === true
            || unitScope.customerRelationship === 'tenant',
        })
        : null;
      propertyFacts.categoryConflict = crossPropertyRegather
        ? lookupConflict
        : (commercialCategoryConflict({ extraction: context.extraction, intent })
          || lookupConflict);
      // The lot-clearing mutation runs on BOTH paths: the cross-property
      // fence already lives at the model's INPUT (extraction nulled,
      // tenancy suppressed above), so any unit scope the model still
      // infers comes from the QUOTED property's own evidence — its
      // re-gathered record and composed address. Skipping the apply there
      // let a second-property Unit/Suite quote keep the master-parcel lot
      // (codex r10 P1, refining the r4 fence).
      if (!unitScopeGuardrailsEnabled()
        && require('../../config/feature-gates').commercialSuiteSizingLive()
        && unitScope.serviceScope === 'commercial_suite') {
        logger.warn('[estimator-engine] GATE_COMMERCIAL_SUITE_SIZING is on but GATE_UNIT_SCOPE_GUARDRAILS is off — commercial suite sizing is skipped in the engine (it depends on unit-scope guardrails)');
      }
      if (unitScopeGuardrailsEnabled()) {
        applyUnitScopeToPropertyFacts(propertyFacts, unitScope);
        // Commercial suite sizing (owner ruling 2026-09-25,
        // server/services/commercial-suite-size/): a commercial tenant in a
        // multi-tenant building must auto-price off the SUITE's own square
        // footage, never the whole building and never a $0 manual quote —
        // the same expectation residential auto-drafting already meets.
        // Runs only when the apply above left home genuinely unresolved: a
        // caller-stated size, or a non-aggregated condo's own per-unit
        // folio, both survive the apply and always outrank this.
        // DECLARED DEPENDENCY: suite sizing in the engine requires
        // GATE_UNIT_SCOPE_GUARDRAILS (on in prod) — the apply above is what
        // clears the whole-building size for a part-building suite, and
        // this block sizes only what that left unresolved. With guardrails
        // off the engine keeps its prior behavior and logs a warning (above)
        // instead of sizing a suite it never scoped.
        if (intent.is_commercial === true
          && require('../../config/feature-gates').commercialSuiteSizingLive()
          && unitScope.serviceScope === 'commercial_suite'
          // A cross-property draft prices from the fenced facts, where a
          // size the caller stated about the ORIGINAL property is dropped —
          // decide on that same view, or the stale fact would skip sizing
          // and the quoted suite would price off nothing.
          && (crossPropertyRegather ? fenceExtractionFact(propertyFacts.home, 'address') : propertyFacts.home)?.source
            === SQFT_SOURCES.NONE) {
          try {
            // The lookup already sized this suite (gatherPropertySignals asks
            // it to): adopt a license-seat or tech-verified size as-is, but
            // only when the lookup describes the gathered address — a
            // wrong-premise lookup's suite belongs to another parcel. A
            // lookup type default was chosen without the call's phone (a
            // license tie-breaker) or composed risk type, so it is
            // re-resolved with those (no second web search).
            const lookupSuiteSize = effectiveParcelOk ? (effectiveSignals.enriched?.suiteSize || null) : null;
            let suiteSize = (lookupSuiteSize && Number(lookupSuiteSize.value) > 0
              && (lookupSuiteSize.source === SQFT_SOURCES.LICENSE_SEATS || lookupSuiteSize.source === SQFT_SOURCES.LISTING_VERIFIED_TEXT
                || lookupSuiteSize.source === 'verified'))
              ? lookupSuiteSize
              : null;
            if (!suiteSize) {
              const { resolveCommercialSuiteSize } = require('../commercial-suite-size');
              const { suiteAddressParts } = require('../commercial-suite-size/address-parts');
              const quotedAddressLine = intent.address || result.addressUsed || address;
              suiteSize = await resolveCommercialSuiteSize({
                address: suiteAddressParts(quotedAddressLine),
                phone: context?.phone || null,
                // intent.customer_name is the CALLER, not the business; there
                // is no business-name intent field, so the license / web leg
                // names the business from the address.
                businessNameHint: null,
                commercialRiskType: intent.commercial_risk_type || null,
                // Intent wins when present; else the lookup's county-derived
                // subtype, so a medical suite keeps its default — but only
                // when the lookup describes the gathered address (a wrong-
                // premise lookup's subtype belongs to another parcel).
                commercialSubtype: intent.commercial_subtype
                  || (effectiveParcelOk ? effectiveSignals.enriched?.commercialSubtype : null)
                  || null,
              }, { skipWebSearch: Boolean(lookupSuiteSize) });
              // The re-resolve skips the web leg, so keep what the lookup's
              // found: the business name and, independently, its type.
              if (suiteSize) {
                for (const field of ['businessName', 'businessType']) {
                  if (!suiteSize[field] && lookupSuiteSize?.[field]) suiteSize = { ...suiteSize, [field]: lookupSuiteSize[field] };
                }
              }
            }
            // A listing size the lookup found was resolved WITHOUT the call's
            // phone, which is what picks one license when several share the
            // suite: run the license check once more with it (no listing
            // search, no web search) for the CLASSIFICATION only. The
            // listing's size and link stand.
            if (suiteSize && suiteSize.source === SQFT_SOURCES.LISTING_VERIFIED_TEXT && suiteSize.licenseBacked !== true
              && (context?.phone || suiteSize.licenseChecked === false)) {
              suiteSize = await classifyListingSuiteByLicense(suiteSize, {
                addressLine: intent.address || result.addressUsed || address,
                phone: context?.phone || null,
                commercialRiskType: intent.commercial_risk_type || null,
                commercialSubtype: intent.commercial_subtype || null,
              });
            }
            if (suiteSize && Number(suiteSize.value) > 0) {
              propertyFacts.home = {
                value: suiteSize.value,
                source: suiteSize.source,
                confidence: suiteSize.confidence,
                rejected: propertyFacts.home?.rejected || [],
              };
              unitScope.sizeBasis = suiteSize.source;
              propertyFacts.commercialSuiteSize = suiteSize;
              // An active state food-service license at this suite sets the
              // commercial cadence when the composer left it null — a
              // restaurant needs the 12-visit program, not the pricer's
              // generic default. ONLY the license (a public record) may do
              // this: a web-search businessType is model output, and model
              // output must not pick the pricing program (AGENTS.md).
              if (!intent.commercial_risk_type
                && (suiteSize.source === SQFT_SOURCES.LICENSE_SEATS || suiteSize.licenseBacked === true)) {
                intent.commercial_risk_type = 'restaurant_food';
              }
            }
          } catch (err) {
            logger.warn(`[estimator-engine] commercial suite size resolve failed: ${err.message}`);
          }
        }
      }
    } catch (err) {
      logger.warn(`[estimator-engine] unit-scope model failed: ${err.message}`);
    }

    // Existing-customer pricing context: qualifying services for the combined
    // WaveGuard tier (the snapshot itself is computed AFTER pricing — it
    // derives the NEW services from the priced line items). Fail-open.
    let priorQualifyingServices = [];
    if (context.isExistingCustomer && context.customer?.id) {
      try {
        const { loadExistingQualifyingServiceKeys } = require('../waveguard-existing-services');
        priorQualifyingServices = await loadExistingQualifyingServiceKeys(db, context.customer.id) || [];
      } catch (err) {
        logger.warn(`[estimator-engine] prior qualifying services load failed: ${err.message}`);
      }
    }

    // Residential-unit bedroom band (GATE_UNIT_BAND_PRICING, default OFF):
    // resolve the DB rate rows HERE (the pricing engine is synchronous)
    // and hand them to the engine inside its input. Gate off → null →
    // engine input byte-identical to today's. Fail-open: a resolver error
    // never sinks a draft, it just prices on the standard ladder (yellow).
    let unitBandPricing = null;
    try {
      const { unitBandPricingEnabled, resolveUnitBandPricing } = require('../pricing-engine/unit-band-pricing');
      if (unitBandPricingEnabled() && intent.decision === 'draft') {
        unitBandPricing = await resolveUnitBandPricing(db, {
          intent,
          unitScope: propertyFacts.unitScope,
          // The SAME facts object the engine input reads below (post V2 +
          // unit-scope applies): a cleared whole-building area must read
          // as unresolved here too, or the band never applies.
          propertyFacts: (require('./unit-scope-model').unitScopeGuardrailsEnabled() && crossPropertyRegather)
            ? fenceCrossPropertyFacts(propertyFacts)
            : propertyFacts,
          // Cross-property fence, same as the unit-scope model input: the
          // primary extraction's bedroom count describes the ORIGINAL unit.
          extraction: crossPropertyRegather ? null : context.extraction,
          // A clarify reply's bedroom answer (voice re-run or SMS re-draft).
          bedroomCountOverride: context.bedroomCountOverride ?? null,
        });
        if (unitBandPricing && propertyFacts.unitScope) {
          const priced = unitBandPricing.pest || unitBandPricing.oneTimePest;
          // Audit stamps (ruling #1): the band is a pricing basis, never a
          // synthesized sqft — propertyFacts.home stays as arbitrated.
          Object.assign(propertyFacts.unitScope, {
            bedroomCount: unitBandPricing.bedroomCount,
            bedroomSource: unitBandPricing.bedroomSource,
            ...(priced ? {
              sizeBasis: unitBandPricing.sizeBasis,
              pricingBasis: unitBandPricing.pricingBasis,
              pricingBand: unitBandPricing.pricingBand,
              scopeExclusions: priced.scopeExclusions || [],
            } : {}),
          });
        }
      }
    } catch (err) {
      logger.warn(`[estimator-engine] unit band pricing resolve failed: ${err.message}`);
      unitBandPricing = null;
    }
    result.unitBandPricing = unitBandPricing;
    // One place for the engine input of this draft: the pricing below and
    // the both-options trial read the same arguments.
    const engineInputArgs = () => ({
      intent,
      // A home pest program starts at quarterly visits on this draft
      // (owner 2026-11-17); classifyLane names the count that was discussed.
      quarterlyPestStart: true,
      // Gate ON: a true property switch must not PRICE the quoted
      // property with the original property's type either — scopeFacts
      // fences it, so an unresolved type reaches the pricer as 'unknown'
      // (neutral default) and the stamp below parks the draft instead of
      // green-laning on a type that describes another address (codex r26
      // P1). Same object as propertyFacts on every other path.
      // Built HERE, not from the pre-mutation scopeFacts clone: the V2 and
      // unit-scope applies REPLACE home/lot on propertyFacts (clearing a
      // master-parcel lot, for one), and pricing from a stale clone would
      // charge for a lot the lane review shows as cleared (codex r27 P1).
      propertyFacts: (require('./unit-scope-model').unitScopeGuardrailsEnabled()
        && crossPropertyRegather)
        ? fenceCrossPropertyFacts(propertyFacts)
        : propertyFacts,
      context,
      priorQualifyingServices,
      profileDescribesQuotedProperty,
      profileMeasurementUnitExact,
      // Feature modifiers resolved by the lookup of the QUOTED address
      // (effectiveSignals tracks the re-gather) — pool/cage, landscaping,
      // water adjacency feed real pricing adjustments.
      // GATE_CAGE_START_MEDIUM: the office cage start for THIS draft only
      // (a county cage of 601-2,000 sq ft starts at Medium; a cage with no
      // decided pool is dropped, as the estimate tool does). Gate off =
      // the same object.
      lookupEnriched: require('../property-lookup/office-cage-start').agentDraftCageProfile(effectiveSignals.enriched),
      unitBandPricing,
    });
    // Owner ruling 2026-11-23: a one-time pest ask on a call shows both
    // options (the rule and its limits: one-time-pest-both-options.js). The
    // swap stays only when the plan it prices can show the one-time choice
    // on the estimate page; otherwise the caller's one-time ask is priced.
    // A plan member keeps the plain one-time draft (the page's choice does not
    // carry the member one-time perk). Membership is read from the plan record
    // itself, not only the pipeline stage; an unreadable record counts as a member.
    // Only the trusted customer is read: an ambiguous shared phone links nobody.
    const callerIsMember = origin?.channel === 'call' && intent.services?.oneTimePest
      ? await callerIsPlanMember({
        isExistingCustomer: context.isExistingCustomer,
        priorQualifyingServices,
        trustedCustomerId: trustedCustomer?.id,
        readActivePlan: (id) => require('../waveguard-existing-services').isActivePlanCustomer(db, id, { strict: true }),
        onReadError: (err) => logger.warn(`[estimator-engine] both-options member check failed: ${err.message}`),
      })
      : context.isExistingCustomer === true || priorQualifyingServices.length > 0;
    context.oneTimeAskBothOptions = offerPlanWithOneTimeChoice(intent, {
      channel: origin?.channel,
      unitBandPricing,
      currentCustomer: callerIsMember,
      planShowsOneTimeChoice: () => {
        const trialInput = buildEngineInput(engineInputArgs());
        const trialResult = generateEstimateSafely(trialInput);
        return planCanShowOneTimeChoice({ engineInputs: trialInput, engineResult: trialResult, totals: deriveTotals(trialResult) });
      },
    });

    let engineResult = null;
    let engineInput = null;
    let totals = { monthly: 0, annual: 0, oneTime: 0 };
    if (intent.decision === 'draft' && Object.keys(intent.services || {}).length) {
      engineInput = buildEngineInput(engineInputArgs());
      // Stamp what ACTUALLY fed pricing (gate ON only — the kill switch
      // must restore the previous lane behavior exactly, codex r1 P2): a
      // residential draft parks for review when the type that reached the
      // pest pricer is 'unknown' OR outside the pricer's own alias
      // vocabulary (it silently defaults those to single_family — checked
      // via its normalizer, never a literal-string list, codex r1 P1), OR
      // the raw extraction/lookup type is a multifamily/apartment family
      // that pricingSafePropertyType's substring match collapsed into
      // 'single_family' (the '…family…' regex swallows 'multi_family' —
      // the exact silent default the motivating apartment draft hit).
      try {
        const { unitScopeGuardrailsEnabled } = require('./unit-scope-model');
        if (unitScopeGuardrailsEnabled() && !intent.is_commercial) {
          const { normalizePestPropertyType } = require('../pricing-engine/service-pricing');
          // The raw source that actually SUPPLIED engineInput.propertyType,
          // in the exact precedence the pricing chain uses: the lookup
          // record first (resolvePropertyFacts prefers it over the
          // extraction — codex r4 P1: extraction-first here let a
          // multifamily lookup priced single-family stay green), then the
          // extraction, then the matched profile (buildEngineInput's
          // fallback — codex r3 P1: customers.property_type='multifamily'
          // collapses through pricingSafePropertyType's /family/ branch
          // exactly like the others).
          // On a cross-property switch only the RE-GATHERED record
          // describes the quoted property — the extraction and profile
          // describe the original one, so they must not make the type look
          // resolved (codex r26 P1).
          const rawType = String(
            (effectiveParcelOk ? effectiveSignals.propertyRecord?.propertyType : '')
            || (crossPropertyRegather ? '' : (context.extraction?.property?.property_type
              || (profileDescribesQuotedProperty ? trustedCustomer?.property_type : '')))
            || '',
          ).toLowerCase();
          const meta = normalizePestPropertyType(engineInput.propertyType);
          const multiCollapsed = /multi.?family|apartment/.test(rawType)
            && meta.propertyType === 'single_family';
          if (engineInput.propertyType === 'unknown'
            || meta.propertyTypeWasDefaulted
            || multiCollapsed) {
            propertyFacts.propertyTypeUnresolved = true;
          }
        }
      } catch (err) {
        logger.warn(`[estimator-engine] property-type stamp failed: ${err.message}`);
      }
      try {
        engineResult = flagLookupPalmCountForReview(engineInput, generateEstimateSafely(engineInput));
        totals = deriveTotals(engineResult);
      } catch (err) {
        logger.error(`[estimator-engine] pricing engine failed: ${err.message}`);
        engineResult = null;
      }
    }
    result.engineInput = engineInput;
    result.totals = totals;

    // Membership snapshot AFTER pricing: computeMembershipContext derives the
    // NEW qualifying services from the priced line items — computed before
    // pricing it saw newKeys=[] and understated the combined tier.
    let membershipSnapshot = null;
    if (context.isExistingCustomer && context.customer?.id && engineResult) {
      try {
        const { computeMembershipContext } = require('../estimate-membership-context');
        membershipSnapshot = await computeMembershipContext(db, {
          customerId: context.customer.id,
          estData: { lineItems: engineResult.lineItems || [] },
        });
      } catch (err) {
        logger.warn(`[estimator-engine] membership context load failed: ${err.message}`);
      }
    }

    const comps = engineResult
      ? await compsBand({
        serviceInterestLabel: intent.service_interest_label,
        category: intent.category,
        monthlyTotal: totals.monthly,
        serviceKeys: Object.keys(intent.services || {}),
      })
      : null;
    const calibration = engineResult ? await calibrationWarnings(engineResult) : [];
    result.comps = comps;
    result.calibration = calibration;

    // classifyLane owns skip / no-services / no-address messaging; the bare
    // engine-failure fallback applies ONLY when a draftable intent existed
    // and generateEstimate itself threw — otherwise a composer skip would be
    // misreported as a fake engine failure.
    const draftable = intent.decision === 'draft'
      && Object.keys(intent.services || {}).length > 0
      && !!intent.address;
    const baseClassification = (engineResult || !draftable)
      ? classifyLane({ intent, propertyFacts, engineResult, engineInput, totals, comps, calibration, context })
      : { lane: LANES.RED, reasons: ['pricing engine failed for the selected services'] };
    const { lane, reasons, causes = [] } = applyVerbalPriceReviewNotice(baseClassification, context);
    result.lane = lane;
    result.reasons = reasons;

    // Returning-customer setup fee rule (owner 2026-11-24 and 2026-11-25, GATE_RETURNING_SETUP_FEE_GAP). A lane
    // that drafts decides as a staff save does: on the plan the engine priced, from the visits of the customer
    // the draft links (trustedCustomer: an ambiguous phone match links nobody). A waiver marks the engine result
    // the draft stores (mapWithReturningWaiver) and rides the draft as the operator waiver, so the page, the
    // accept and a later staff save read one answer.
    //  - Decided once, here, before the dry-run return: a replay prices what the live draft stores, and a
    //    second pass over a marked result would find no fee to waive.
    //  - Decided on a copy, which replaces the priced result only when the decision finished: a result is never
    //    left marked with no waiver to explain it.
    //  - Gate off, no linked customer or an active member = no history, no copy, no change. A failed read or
    //    map keeps the result as priced, fee included: this step never costs a draft.
    let returningSetupFeeWaiver = null;
    if (lane !== LANES.RED) {
      try {
        const Returning = require('../returning-setup-fee-waiver');
        const history = await Returning.loadReturningVisitHistory(db, { customerId: trustedCustomer?.id, address: quotedAddress });
        if (history) {
          const decided = structuredClone(engineResult);
          ({ waiver: returningSetupFeeWaiver } = Returning.mapWithReturningWaiver(
            decided, require('../pricing-engine/v1-legacy-mapper').mapV1ToLegacyShape, { history },
          ));
          engineResult = decided;
        }
      } catch (err) {
        logger.warn(`[estimator-engine] returning setup fee rule skipped: ${err.message}`);
      }
    }
    result.engineResult = dryRun ? engineResult : undefined;

    if (dryRun) return result;

    if (lane === LANES.RED) {
      // Commercial/HOA proposal lane (GATE_ESTIMATOR_COMMERCIAL_PROPOSALS,
      // default OFF): the relationship-quote red produces a prospect
      // research brief + unpriced proposal scaffold instead of a bell-only
      // dead end. Routed on classifyLane's machine-readable CAUSE, not the
      // raw commercial predicate — a commercial property that redded for an
      // unrelated reason (no line items, pricing failure) must keep the
      // standard red + clarify path. Strictly fail-soft — any miss (gate
      // off, no address, duplicate block, insert failure) falls through to
      // the standard red path below, so the owed-quote bell can never be
      // lost to this lane.
      try {
        const { commercialProposalsEnabled, maybeBuildCommercialProposalDraft } = require('./commercial-proposal');
        if (commercialProposalsEnabled() && causes.includes('commercial_relationship_quote')) {
          const proposalOutcome = await maybeBuildCommercialProposalDraft({
            intent,
            propertyFacts,
            // Same wrong-premise strip as the arbitration passes above — the
            // proposal brief and building-count scaffold must not be
            // composed from a snapped neighboring parcel either.
            parcelView: effectiveParcelOk ? effectiveSignals.parcelView : null,
            propertyRecord: effectiveParcelOk ? effectiveSignals.propertyRecord : null,
            context,
            origin,
            model,
            reasons,
          });
          if (proposalOutcome?.created) {
            result.created = true;
            result.estimateId = proposalOutcome.estimateId;
            result.commercialProposal = true;
            // Unconditional like the created-draft bell below — an artifact
            // now exists either way; the scaffold deep-links the builder.
            await notify({
              call: context.call,
              context,
              lane,
              quotePromised,
              threadKey,
              estimateId: proposalOutcome.estimateId,
              link: `/admin/estimates/${proposalOutcome.estimateId}/proposal`,
              title: S.proposalTitle,
              body: S.proposalBody(callerLabel(intent, context)),
            });
            return result;
          }
          let commercialOutcome = proposalOutcome;
          if (commercialOutcome?.blocked && UNIT_FENCE_QUIET_REASONS.includes(commercialOutcome.reason)) {
            // Same quiet exit as the residential creator: the unit re-run
            // owns the replacement and its bell (codex r1 P2 on #3796); a
            // retracted adoption composes again on the next reprocess.
            result.blocked = true;
            result.reasons = [commercialOutcome.reason];
            logger.info('[estimator-engine] commercial scaffold blocked — the caller answered the unit after this run composed; the unit re-draft replaces it', { callLogId: context?.call?.id || null });
            return result;
          }
          if (commercialOutcome?.blocked && !dryRun && context?.call?.id) {
            // Same late-race handling as the residential path (codex P1,
            // PR #3304 r10): a stale composer committing after the
            // corrected retry's initial check blocks it here — reconcile
            // the same-call blocker and retry ONCE when invalidated.
            const lateExisting = await existingDraftForCall(context.call.id);
            const lateOutcome = lateExisting ? await reconcileExistingDraftLinks(lateExisting, context) : null;
            if (lateOutcome === 'error') {
              // Fail CLOSED (codex P1, PR #3304 r12) — same rule as the
              // residential branch.
              result.lane = LANES.RED;
              result.reasons = ['existing-draft reconciliation unavailable'];
              if (quotePromised) {
                await notify({
                  call: context.call,
                  context,
                  lane: LANES.RED,
                  quotePromised,
                  threadKey,
                  title: 'Quote promised — review the existing draft',
                  body: 'A draft blocks this proposal but its lead linkage could not be verified '
                    + '(reconciliation unavailable). Review the call and the draft in admin/estimates before sending.',
                  forceUpdate: true,
                });
              }
              return result;
            }
            if (lateOutcome === 'invalidated') {
              commercialOutcome = await maybeBuildCommercialProposalDraft({
                intent,
                propertyFacts,
                parcelView: effectiveSignals.parcelView,
                propertyRecord: effectiveSignals.propertyRecord,
                context,
                origin,
                model,
                reasons,
              });
              if (commercialOutcome?.created) {
                result.created = true;
                result.estimateId = commercialOutcome.estimateId;
                result.commercialProposal = true;
                await notify({
                  call: context.call,
                  context,
                  lane,
                  quotePromised,
                  threadKey,
                  estimateId: commercialOutcome.estimateId,
                  link: `/admin/estimates/${commercialOutcome.estimateId}/proposal`,
                  title: S.proposalTitle,
                  body: S.proposalBody(callerLabel(intent, context)),
                });
                return result;
              }
            }
          }
          if (commercialOutcome?.blocked) {
            // Mirror the created-draft blocked path below: an open estimate
            // already covers this prospect, and the generic red "send it
            // manually" bell would prompt the operator to build a duplicate.
            result.blocked = true;
            if (quotePromised) {
              await notify({
                call: context.call,
                context,
                lane,
                quotePromised,
                threadKey,
                estimateId: commercialOutcome.existingEstimateId || null,
                title: S.blockedTitle,
                body: S.blockedBody(callerLabel(intent, context)),
                // Owner 2026-12-03 ("cut both"): caller already has an open quote; log call duplicate to Activity.
                activityOnly: origin.channel === 'call',
              });
            }
            return result;
          }
        }
      } catch (proposalErr) {
        logger.warn(`[estimator-engine] commercial proposal lane failed (red bell takes over): ${proposalErr.message}`);
      }
      if (quotePromised) {
        const redCopy = redBellCopy(S, intent, callerLabel(intent, context), reasons);
        await notify({
          call: context.call,
          context,
          lane,
          quotePromised,
          threadKey,
          title: redCopy.title,
          body: redCopy.body,
        });
        // Ask-the-customer loop (GATE_ESTIMATE_CLARIFY_ASKS): the two
        // machine-readable red causes are askable — park an approval-gated
        // clarifying SMS ALONGSIDE the operator bell, never instead of it.
        // Fail-soft: a clarify hiccup must not change the red-lane result.
        if (!dryRun) {
          try {
            const missing = [];
            // A NONEMPTY but numberless address (incomplete_address red)
            // needs the same ask as a missing one — without this the
            // machine-readable cause stalled with only an operator bell
            // (codex r8 P1).
            if (!intent.address || causes.includes('incomplete_address')) missing.push('street_address');
            if (!Object.keys(intent.services || {}).length) missing.push('specific_service');
            // Scope guards: a skip with nothing to clarify must not text
            // the customer a which-service question — out-of-scope work
            // (power washing), non-quotes, and existing-job coordination
            // are indistinguishable from "ambiguous" by the empty services
            // object alone; skip_category is the composer's disambiguator.
            const { scopeGuardsEnabled } = require('./scope-guards');
            // A gated skip with NO category counts as unclarifiable too:
            // the composer retries once to obtain one, so a still-missing
            // category means the model isn't honoring the contract — and
            // the conservative failure mode is "don't text the customer",
            // never "ask a which-service question that may be nonsense".
            const unclarifiableSkip = scopeGuardsEnabled()
              && intent.decision === 'skip'
              && (['out_of_scope', 'not_a_quote', 'existing_job'].includes(intent.skip_category)
                || !intent.skip_category);
            if (missing.length && context.phone && !unclarifiableSkip) {
              const { parkClarifyAsk } = require('../estimate-clarify-asks');
              await parkClarifyAsk({
                missing,
                phone: context.phone,
                firstName: context.lead?.first_name || context.customer?.first_name || null,
                customerId: (!context.customerPhoneAmbiguous && context.customer?.id) || null,
                leadId: (context.leadIsForThisCall && context.lead?.id) || null,
                source: origin.channel === 'sms_thread' ? 'estimator_engine_sms_red' : 'estimator_engine_red',
                // They texted or called Waves from this number themselves.
                channelProvenance: origin.channel === 'sms_thread' ? 'sms' : 'voice',
              });
            }
          } catch (askErr) {
            logger.warn(`[estimator-engine] clarify ask failed: ${askErr.message}`);
          }
        }
      }
      return result;
    }

    let draft = await createDraftEstimate({
      intent, engineInput, engineResult, totals, lane, laneReasons: reasons,
      propertyFacts, propertyFactsV2, comps, calibration, model, call: context.call, context,
      membershipSnapshot, priorQualifyingServices, origin, returningSetupFeeWaiver,
    });

    if (draft.blocked && UNIT_FENCE_QUIET_REASONS.includes(draft.duplicateBlock?.reason)) {
      // The caller texted their unit while this whole-building draft was
      // composing (clarify write-back fence): the unit re-run owns the
      // replacement and its own bell — no "an estimate already covers this
      // prospect" bell, no reconcile retry (it would be fenced again). A
      // RETRACTED adoption (the human retired the fence mid-run) exits the
      // same way; the next reprocess composes without the unit.
      result.blocked = true;
      result.reasons = [draft.duplicateBlock.reason];
      logger.info('[estimator-engine] draft blocked — the caller answered the unit after this run composed; the unit re-draft replaces it', { callLogId: context?.call?.id || null });
      return result;
    }

    if (draft.blocked && !dryRun && context?.call?.id) {
      // The corrected retry can LOSE the insert race to a stale detached
      // composer (codex P1, PR #3304 r3): it passed existingDraftForCall
      // before the old run committed and lands here via the duplicate
      // guard. Reconcile now that the race is settled — and when the
      // stale draft was INVALIDATED (archived), the blocker is gone:
      // retry the creation ONCE so the corrected content actually lands
      // this run instead of waiting for an external retry (codex P1 r9).
      const lateExisting = await existingDraftForCall(context.call.id);
      if (lateExisting) {
        const lateOutcome = await reconcileExistingDraftLinks(lateExisting, context);
        if (lateOutcome === 'error') {
          // Fail CLOSED, same as the early existing-draft handling
          // (codex P1, PR #3304 r12): telling the operator the blocker
          // validly covers the prospect could stand a wrong-lead draft.
          result.lane = LANES.RED;
          result.reasons = ['existing-draft reconciliation unavailable'];
          if (quotePromised) {
            await notify({
              call: context.call,
              context,
              lane: LANES.RED,
              quotePromised,
              threadKey,
              title: 'Quote promised — review the existing draft',
              body: 'A draft blocks this quote but its lead linkage could not be verified '
                + '(reconciliation unavailable). Review the call and the draft in admin/estimates before sending.',
              forceUpdate: true,
            });
          }
          return result;
        }
        if (lateOutcome === 'invalidated') {
          draft = await createDraftEstimate({
            intent, engineInput, engineResult, totals, lane, laneReasons: reasons,
            propertyFacts, propertyFactsV2, comps, calibration, model, call: context.call, context,
            membershipSnapshot, priorQualifyingServices, origin, returningSetupFeeWaiver,
          });
        }
      }
    }

    if (draft.blocked) {
      result.blocked = true;
      // Which call verdict refused the insert, when one did (codex #4815 r9
      // P2) — see draft-builder's call_rejected block.
      result.blockedBy = draft.duplicateBlock?.rejectedBy || null;
      // Request-only + already-open estimate = nothing is owed and nothing
      // new exists — a "quote promised" bell here would mint a false task.
      if (quotePromised) {
        await notify({
          call: context.call,
          context,
          lane,
          quotePromised,
          threadKey,
          title: S.blockedTitle,
          body: S.blockedBody(callerLabel(intent, context)),
          // Owner 2026-12-03 ("cut both"): caller already has an open quote; log call duplicate to Activity.
          activityOnly: origin.channel === 'call',
        });
      }
      return result;
    }

    result.created = true;
    result.estimateId = draft.estimate.id;
    await retirePendingStreetClarifyAfterDraft({ dryRun, context, addressRegathered, intentAddress: intent.address });
    // One-question bedroom ask (ruling: the clarify mechanic asks for the
    // unit size the call didn't state). The draft already landed yellow
    // with the gap named; the clarify service parks the SMS for owner
    // approval and never sends. Same phone/linkage rules as the red-path
    // ask; dedupe is the clarify service's own.
    if (!dryRun && unitBandPricing?.missing?.includes('bedroom_count') && context.phone) {
      try {
        // The reply re-prices through the path that can re-draft THIS
        // draft: a voice-origin draft re-runs its call (this engine — on,
        // or we would not be here); an SMS-origin draft re-drafts from the
        // thread, which needs GATE_ESTIMATOR_SMS_DRAFTS. With that gate off
        // an SMS-origin ask would be consumed with nothing able to act on
        // it — so it is not parked; the yellow reason still names the gap.
        const { smsThreadDraftsEnabled } = require('./sms-thread');
        if (origin.channel === 'sms_thread' && !smsThreadDraftsEnabled()) {
          throw Object.assign(new Error('sms-thread drafts gated off — bedroom ask not parked'), { expected: true });
        }
        const { parkClarifyAsk } = require('../estimate-clarify-asks');
        await parkClarifyAsk({
          missing: ['bedroom_count'],
          phone: context.phone,
          firstName: context.lead?.first_name || context.customer?.first_name || null,
          customerId: (!context.customerPhoneAmbiguous && context.customer?.id) || null,
          leadId: (context.leadIsForThisCall && context.lead?.id) || null,
          estimateId: draft.estimate.id,
          source: origin.channel === 'sms_thread' ? 'estimator_engine_sms_unit_band' : 'estimator_engine_unit_band',
          channelProvenance: origin.channel === 'sms_thread' ? 'sms' : 'voice',
          contextSummary: 'Residential-unit quote drafted without a stated bedroom count — the unit band cannot price until the customer says how many bedrooms. Clarifying question drafted; review and approve to send.',
        });
      } catch (askErr) {
        if (askErr.expected) logger.info(`[estimator-engine] ${askErr.message}`);
        else logger.warn(`[estimator-engine] bedroom clarify ask failed: ${askErr.message}`);
      }
    }
    const laneWord = lane === LANES.GREEN ? 'ready to send' : 'needs a look before send';
    await notify({
      call: context.call,
      context,
      lane,
      quotePromised,
      threadKey,
      estimateId: draft.estimate.id,
      title: `AI estimate draft ${lane === LANES.GREEN ? 'ready' : 'needs review'} — ${draftAmountLabel(totals)}`,
      body: `${callerLabel(intent, context)}: ${intent.service_interest_label || 'estimate'} drafted from the ${origin.noun} (${lane.toUpperCase()} — ${laneWord}). `
        + `$${totals.monthly}/mo · $${totals.annual}/yr${totals.oneTime ? ` · $${totals.oneTime} one-time` : ''}. `
        + `${lane === LANES.YELLOW ? `Flags: ${reasons.slice(0, 3).join('; ')}. ` : ''}Review in admin/estimates and send.`,
    });
    logger.info('[estimator-engine] draft created', {
      estimateId: draft.estimate.id, lane, monthly: totals.monthly, origin: origin.channel,
    });
    return result;
  } catch (err) {
    logger.error(`[estimator-engine] unexpected failure: ${err.message}`);
    result.lane = LANES.RED;
    result.reasons = [`engine error: ${err.message}`];
    if (!dryRun && (context?.call || threadKey) && quotePromised) {
      await notify({
        call: context?.call || null,
        context,
        lane: LANES.RED,
        quotePromised,
        threadKey,
        title: S.redTitle,
        body: S.errorBody,
      });
      await parkStreetClarifyFallbackOnEstimatorFailure({ dryRun, quotePromised, origin, context, gatheredAddress: result.addressUsed, deferredStreetClarifyPhone });
    }
    return result;
  }
}

// Isolated so tests can stub the pricing engine without loading DB config.
function generateEstimateSafely(engineInput) {
  const { generateEstimate } = require('../pricing-engine');
  return generateEstimate(engineInput);
}

// Reconcile-only entry (codex P1, PR #3304 GH r6): a linkage correction
// must invalidate a stale draft even when the current pass is NOT an
// eligible drafting run — the gate is off, the retry no longer reads as
// quote-flavored, or the call is spam-classified. Without this, the
// eligible-run reconcile was the only production call site, and a stale
// draft kept its old lead links and a live public token indefinitely.
// Deliberately runs regardless of GATE_ESTIMATOR_ENGINE: it corrects
// drafts that already exist, it never creates one.
//
// A FAILED context is not a reason to leave a stale draft standing (codex
// P1, PR #3304 GH r7): a positive identity conflict routes to the shared
// quarantine, and any other context error (no_usable_transcript,
// customer_lookup_unavailable, …) falls back to the CALL'S OWN durable
// linkage — sid-owned lead first, then the settled stamp — which is all
// the reconcile needs to decide. The composer-race half of this is closed
// inside the creator's serialized insert (draft-builder re-checks the live
// linkage under the same lock), so a run that started before a correction
// cannot land a stale draft after this pass.
async function reconcileDraftLinksForCall(callLogId) {
  if (!callLogId) return null;
  try {
    // EVERY live same-call row (codex P1, PR #3304 — generation-rework GH
    // round): historical races — duplicates that predate the serialized
    // creator — can leave several uninvalidated estimates carrying this
    // callLogId, and the singular lookup reconciled one arbitrary row
    // while the rest kept permanent public tokens and stale lead links.
    // Same strict enumeration the forced-quarantine path uses; a lookup
    // failure throws to the outer catch, whose 'error' keeps the durable
    // retry marker.
    const existingRows = await strictExistingDraftForCall(callLogId);
    if (!existingRows.length) return null;
    // The generation this reconcile OBSERVES before deciding (codex P1, GH
    // round on a6c3a5c5c — same replay gap as the quarantine sweep): the
    // identity quarantine below must be fenced to it, or a stale
    // reconcile-only pass whose call was since reclaimed and re-qualified
    // would archive the newer pass's valid replacement drafts.
    // NO catch here (codex P1, GH round on 796026122): swallowing a
    // transient SELECT failure into `null` dropped the fence entirely, and
    // an UNFENCED replay is exactly the race this lookup exists to close —
    // a force-reprocess could claim and re-qualify the call after the
    // stale context was read, and this pass would stamp the obsolete
    // conflict over the newer pass's valid drafts. The failure reaches the
    // outer catch instead, whose 'error' keeps the durable reconcile
    // marker for a properly fenced retry. A MISSING row still yields null
    // (the legacy, generation-less shape), which is absence, not failure.
    const observedRow = await db('call_log').where({ id: callLogId }).first('processing_generation');
    const observedGeneration = observedRow?.processing_generation != null
      ? Number(observedRow.processing_generation) : null;
    const context = await buildCallContext(callLogId);
    if (context?.error) {
      if (['email_matches_existing_customer', 'email_identity_conflict'].includes(context.error)) {
        const quarantine = await invalidateDraftForCallWithRetry(callLogId, {
          reason: context.error,
          identityConflict: true,
          ownershipFence: observedGeneration != null
            ? { callLogId, procGeneration: observedGeneration }
            : null,
        });
        // A fence miss is a VERDICT, not success: a newer pass claimed the
        // call after our observation — its own finalization reconciles.
        // 'error' keeps the caller's durable retry marker, so the sweep
        // re-verifies once the newer pass settles.
        if (quarantine.ownershipLost) return 'error';
        // REPLACE the stale bell (codex P1, PR #3304 GH r8): the operator
        // is otherwise left with the prior ready-to-send notification and
        // a link to the draft this pass just archived, with no visible
        // sign of the conflict. Same forceUpdate replacement the full
        // drafting path performs; a notify failure must not undo the
        // quarantine, so it is best-effort.
        try {
          if (context.call) {
            await notify({
              call: context.call,
              context,
              lane: LANES.RED,
              quotePromised: true,
              title: 'Identity conflict on this call — review before sending',
              body: `A caller-identity conflict (${context.error}) invalidated the AI draft for this call. `
                + 'Confirm who the caller is, then quote them manually.',
              forceUpdate: true,
            });
          }
        } catch (bellErr) {
          logger.warn(`[estimator-engine] reconcile-only quarantine bell failed: ${bellErr.message}`);
        }
        // Never REPORT an invalidation that did not persist (codex P0, PR
        // #3304 GH r8c) — 'error' is the caller's fail-closed outcome.
        return quarantine.ok ? 'invalidated' : 'error';
      }
      const fallback = await callLinkageContext(callLogId);
      if (!fallback) return null;
      return await reconcileAllDraftLinks(existingRows, fallback);
    }
    return await reconcileAllDraftLinks(existingRows, context);
  } catch (err) {
    logger.warn(`[estimator-engine] reconcile-only pass failed for call ${callLogId}: ${err.message}`);
    return 'error';
  }
}

// Reconcile every enumerated same-call row; ANY row's 'error' makes the
// whole pass 'error' so the caller's durable retry marker survives and the
// full set is retried (the per-row reconcile is idempotent — a row already
// marked by a peer returns early on its marker).
async function reconcileAllDraftLinks(rows, context) {
  let outcome = null;
  for (const row of rows) {
    const rowOutcome = await reconcileExistingDraftLinks(row, context);
    if (rowOutcome === 'error') outcome = 'error';
    else if (outcome !== 'error' && rowOutcome) outcome = rowOutcome;
  }
  return outcome;
}

// Minimal reconcile context built from the CALL ROW alone — the durable
// linkage the pipeline itself writes, with no transcript, property, or
// customer lookups to fail. Mirrors context-builder's precedence (sid-owned
// lead ordered created_at DESC, then the settled stamp) so a fallback
// reconcile can never disagree with the canonical loader.
async function callLinkageContext(callLogId) {
  const call = await db('call_log').where({ id: callLogId })
    .first('id', 'twilio_call_sid', 'metadata', 'processing_token', 'processing_status');
  if (!call) return null;
  // An in-flight pass owns the linkage — its own finalization reconciles.
  const status = call.processing_status == null ? null : String(call.processing_status).toLowerCase();
  if (call.processing_token != null || status === 'processing') return null;
  const stamped = (() => {
    try {
      const md = typeof call.metadata === 'string' ? JSON.parse(call.metadata) : (call.metadata || {});
      return md?.lead_id ? String(md.lead_id) : null;
    } catch { return null; }
  })();
  let lead = null;
  let linkage = null;
  if (call.twilio_call_sid) {
    lead = await db('leads').where({ twilio_call_sid: call.twilio_call_sid })
      .whereNull('deleted_at').orderBy('created_at', 'desc').first('id', 'twilio_call_sid');
    if (lead) linkage = 'sid';
  }
  if (!lead && stamped) {
    lead = await db('leads').where({ id: stamped }).whereNull('deleted_at').first('id', 'twilio_call_sid');
    if (lead) linkage = 'stamp';
  }
  return {
    call: { id: call.id, twilio_call_sid: call.twilio_call_sid, metadata: call.metadata },
    lead: lead || null,
    leadIsForThisCall: !!lead,
    leadLinkage: linkage,
  };
}

module.exports = {
  _reconcileExistingDraftLinks: reconcileExistingDraftLinks,
  estimatorEngineEnabled,
  maybeDraftEstimateForCall,
  reconcileDraftLinksForCall,
  invalidateDraftForCall: invalidateDraftForCallWithRetry,
  markQuarantinePending,
  clearOwnQuarantinePending,
  staleDraftBellForCall,
  sweepPendingQuarantines,
  markReconcilePending,
  sweepPendingReconciles,
  // Origin-specific entries (sms-thread.js) reuse the shared pipeline and
  // bell plumbing instead of re-implementing the lane/notify contract.
  runDraftPipeline,
  notify,
  _private: {
    classifyListingSuiteByLicense,
    addressFromContext, ownStreetForUnitAdoption, commercialHint, gatherPropertySignals, sameStreetAddress, addressAddsLocality,
    parcelSignalsDescribeGatheredAddress, resolveAgreedPriceForCall, applyVerbalPriceReviewNotice, applyVerbalPriceReviewToReusedDraft, supersedeRowScopedDraftBlock,
    clearDraftBlockOnCall, redBellCopy, CALL_ORIGIN,
  },
};
