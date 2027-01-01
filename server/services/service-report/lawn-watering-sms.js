/**
 * Lawn watering text (GATE_LAWN_WATERING_SMS, owner 2026-09-30).
 *
 * A lawn visit that froze a watering instruction (hold / water in / hold then
 * water in) sends the customer ONE separate text carrying that instruction,
 * right after the completion text. It is its own message, never a line inside
 * the completion template (that 2026-08-01 ruling is reversed for this case
 * only; see service-report/delivery.js).
 *
 * The send shares the completion text's ELIGIBILITY (auto-send delivery, not a
 * backfill, not internal-only, a phone on file) but does NOT depend on the
 * completion text going out: a withheld, failed or already-handled completion
 * text still gets its watering text, because the instruction is time-sensitive
 * and stands on its own.
 *
 * Dedupe is at-most-once per visit via structured_notes keys written with
 * mergeRecordNotesKeys (lawnWateringSmsStatus / lawnWateringSmsAt, plus an
 * uncertainty fence written BEFORE the provider call, the same shape as the
 * completion text's completionSmsDeliveryUnverifiedAt). Anything that may have
 * been delivered blocks a resend. One try, then stop: a send known NOT
 * delivered is final as well (owner 2026-10-01).
 *
 * Best-effort end to end: nothing here throws, blocks or fails completion.
 */

const logger = require('../logger');
const {
  lawnWateringSmsLive, lawnWateringRuleLive, lawnWateringForecastLive, lawnWateringTextForecastLive, lawnWateringEveryVisitLive, lawnWateringTextHoursLive, lawnWateringTextVoiceLive, lawnWateringNoPhotosLive, lawnWeedOnlyTextLive,
} = require('../../config/feature-gates');
const { etDateString } = require('../../utils/datetime-et');
const { textForecastLine } = require('./lawn-watering-forecast');
const { MORNING_BEST, shortWateringText, shortForecastSentence, morningWindowPhrase, humanWateringText, weedOnlyText } = require('./lawn-watering-short-text');
const { frozenReentryForRecord } = require('./lawn-report-facts');
const { loadHomePetProfile } = require('../pet-keep-off');
const { countSegments } = require('../messaging/segment-counter');
const { PURPOSE_POLICY } = require('../messaging/policy');
const { sendWateringTechNote, techNoteMessage, TECH_NOTE_REASONS } = require('./lawn-watering-tech-note');

const TEMPLATE_KEY = 'lawn_watering_instruction';
// Owner 2026-10-23: the short steps go out under their own template
// ("Lawn watering: {watering_lines}"). A shape the short writer does not know,
// or a missing short row, sends the full lines.
const SHORT_TEMPLATE_KEY = 'lawn_watering_instruction_short';
const VOICE_TEMPLATE_KEY = 'lawn_watering_instruction_voice';
const PURPOSE = 'lawn_watering_instruction';
const SENDABLE_STATES = Object.freeze(['hold', 'water_in', 'hold_then_water_in']);
// GATE_LAWN_WATERING_EVERY_VISIT (owner 2026-10-22, "for all combinations, a
// text goes out"): a visit whose products need no watering change gets its
// text too ("No watering change from today's treatment.").
const EVERY_VISIT_STATES = Object.freeze([...SENDABLE_STATES, 'none']);
// Why a visit has no instruction, for the office alert. A visit that logged no
// product, or has no completion time, is not a watering question. Nor is a
// late close (owner 2026-10-27): it gets the marker below and no alert.
const ALERT_REASONS = Object.freeze(['unruled_product', 'water_in_conflict', 'same_day_too_late', 'unchecked_rules', 'inputs_unreadable', 'no_lawn_read', 'report_not_built']);
const LATE_CLOSE = 'late_close';

// Statuses that end the obligation for this visit. One try, then stop (owner
// 2026-10-01): a send known NOT delivered ('failed') is final too, never
// retried or requeued; the report banner still carries the instruction. 'sending' is covered by the uncertainty
// fence below, which is written in the same claim.
const STALE_CODE = 'LAWN_WATERING_STALE';
const TERMINAL_STATUSES = Object.freeze(['sent', 'failed', 'skipped_blocked', 'skipped_quiet_hours']);

function parseNotes(value) {
  if (!value) return {};
  if (typeof value === 'object') return Array.isArray(value) ? {} : value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

// Same sentences as the report, with the typographic apostrophe the report
// uses (U+2019) and the inch fractions (½ ¼ ¾) swapped for ASCII: one such
// character forces the whole text into UCS-2 and roughly doubles its segments.
const smsSafe = (line) => line.replace(/\u2019/g, "'").replace(/½/g, '1/2').replace(/¼/g, '1/4').replace(/¾/g, '3/4');

function wateringLinesOf(instruction) {
  if (!instruction || !Array.isArray(instruction.lines)) return [];
  return instruction.lines
    .filter((line) => typeof line === 'string' && line.trim() !== '')
    .map(smsSafe);
}

// Has this visit's watering text already been handled (sent, queued, blocked,
// or possibly delivered)? Reads only the structured_notes markers.
function lawnWateringSmsAlreadyHandled(notes) {
  const n = notes || {};
  return TERMINAL_STATUSES.includes(n.lawnWateringSmsStatus)
    || String(n.lawnWateringSmsStatus || '').startsWith('skipped_')
    || !!n.lawnWateringSmsDeliveryUnverifiedAt;
}

// Pure send decision. Returns { send: false, reason } or
// { send: true, vars: { watering_lines } }.
// Fresh only: the lines say "today" / "tonight" and name clock times on the
// visit's own day, so a completion resumed on a later ET day, or after the
// instruction's deadline, never sends them. Judged against the completion
// instant the lines were built from (never the freeze time, which a later
// resume can mint); an instruction without it fails closed. Checked at plan
// time and again at the provider handoff.
function wateringInstructionFresh(instruction, completedAt, nowMs) {
  const completedMs = completedAt ? Date.parse(completedAt) : NaN;
  if (!Number.isFinite(completedMs)) return false;
  if (etDateString(new Date(nowMs)) !== etDateString(new Date(completedMs))) return false;
  const expiresMs = instruction?.expiresAt ? Date.parse(instruction.expiresAt) : NaN;
  if (Number.isFinite(expiresMs) && nowMs >= expiresMs) return false;
  // A drying hold leaves expiresAt null while the text still names a water-in
  // deadline ("by 4 PM"): never send it at or after that deadline either.
  const waterInMs = instruction?.waterInBy ? Date.parse(instruction.waterInBy) : NaN;
  if (Number.isFinite(waterInMs) && nowMs >= waterInMs) return false;
  return true;
}

// The short steps from the same frozen fields, and the short rain sentence
// when the full one is due. Null = full lines. `morningWindow` (GATE_LAWN_WATERING_TEXT_HOURS)
// names the morning window in the steps; a text with a rain sentence never uses it
// (the rain checkpoint sits inside the water-in window). A plan that names it
// carries `morningWindow`, so the send can measure the RENDERED body against
// the purpose's segment target (renderWithinSegmentTarget).
function shortPlan(instruction, forecastLine, morningWindow = null) {
  const windowPhrase = forecastLine ? null : morningWindow;
  const short = shortWateringText(instruction, { morningWindow: windowPhrase });
  if (!short) return null;
  const rain = forecastLine && (shortForecastSentence(instruction, forecastLine) || forecastLine);
  const plan = { send: true, templateKey: SHORT_TEMPLATE_KEY, vars: { watering_lines: [short, rain].filter(Boolean).map(smsSafe).join(' ') } };
  return windowPhrase ? { ...plan, morningWindow: windowPhrase } : plan;
}

// The morning, starting at 4 AM, the text may name (GATE_LAWN_WATERING_TEXT_HOURS, owner 2026-12-30),
// or null for deadline wording. Independent of county drought rules.
function morningWindowFor(instruction, nowMs, { minStartMs = null } = {}) {
  return morningWindowPhrase(instruction, { nowMs, minStartMs });
}

const nonEmptyStr = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

async function resolveCompletingTechName(completingTechnicianId, svc, deps) {
  if (!completingTechnicianId || !svc?.technician_id || String(completingTechnicianId) !== String(svc.technician_id)) {
    return null;
  }
  if (typeof deps?.db !== 'function') return null;
  try {
    const row = await deps.db('technicians').where({ id: completingTechnicianId }).first('name');
    return nonEmptyStr(row?.name);
  } catch (err) {
    logger.warn(`[lawn-watering-sms] tech name lookup failed for scheduled_service ${svc?.id}: ${err.message}`);
    return null;
  }
}

function resolveMorningWindowForPlan(planInput, planned, voiceOn) {
  const { instruction } = planInput;
  const plainRun = ['water_in', 'hold_then_water_in'].includes(instruction?.state) && instruction.longWindow !== true;
  if (!lawnWateringTextHoursLive() || !plainRun) return null;
  if (!planInput.forecastLine && planned.templateKey === SHORT_TEMPLATE_KEY) {
    return morningWindowFor(instruction, planInput.nowMs);
  }
  if (voiceOn && planInput.forecastLine) {
    const checkpointMs = Date.parse(instruction?.forecast?.checkpointAt);
    if (Number.isFinite(checkpointMs)) {
      return morningWindowFor(instruction, planInput.nowMs, { minStartMs: checkpointMs });
    }
  }
  return null;
}

function verifiedFrozenReentryRule(notes) {
  const frozenReentry = frozenReentryForRecord({ structured_notes: notes });
  if (!frozenReentry || frozenReentry.source !== 'facts') return null;
  if (!Array.isArray(frozenReentry.products) || frozenReentry.products.length === 0) return null;
  return frozenReentry.rule || null;
}

// GATE_LAWN_WEED_ONLY_TEXT (owner 2026-12-26): the plan for a visit that used only Celsius, SedgeHammer or Blindside, or
// null. `keepBody`: it is sent as written, because the wording it would fall back to can lack the people-and-pets line.
async function weedOnlyPlan(planInput, svc, deps, { notes, techFirstName }) {
  if (!lawnWeedOnlyTextLive() || !weedOnlyText(planInput.instruction)) return null;
  const petProfile = await loadHomePetProfile(deps?.db, { customerId: svc?.customer_id, scheduledServiceId: svc?.id, visit: svc });
  const { body, steps } = weedOnlyText(planInput.instruction, {
    techFirstName,
    reentryRule: verifiedFrozenReentryRule(notes),
    reentryAdjusted: parseNotes(notes).reentryAdjusted === true,
    petProfile,
  });
  return { send: true, keepBody: true, templateKey: VOICE_TEMPLATE_KEY, vars: { watering_lines: body }, steps };
}

// The plan, with the 4 AM morning wording when GATE_LAWN_WATERING_TEXT_HOURS is on,
// and natural tech-voice + personalized keep-off body when GATE_LAWN_WATERING_TEXT_VOICE is on.
async function planWithMorningWindow(planInput, svc, deps, extra = {}) {
  const planned = lawnWateringSmsPlan(planInput);
  if (!planned.send) return planned;
  const voiceOn = lawnWateringTextVoiceLive();
  const morningWindow = resolveMorningWindowForPlan(planInput, planned, voiceOn);
  if (voiceOn) {
    const techFirstName = await resolveCompletingTechName(extra.completingTechnicianId || null, svc, deps);
    const weedOnly = await weedOnlyPlan(planInput, svc, deps, { notes: extra.notes || null, techFirstName });
    if (weedOnly) return weedOnly;
    const reentryRule = verifiedFrozenReentryRule(extra.notes || null);
    const petProfile = reentryRule
      ? await loadHomePetProfile(deps?.db, { customerId: svc?.customer_id, scheduledServiceId: svc?.id, visit: svc })
      : null;
    const voiceBody = humanWateringText(planInput.instruction, {
      morningWindow,
      techFirstName,
      reentryRule,
      petProfile,
      forecastLine: planInput.forecastLine,
      maxSegments: PURPOSE_POLICY[PURPOSE].maxSegments,
    });
    if (voiceBody) {
      return {
        send: true,
        templateKey: VOICE_TEMPLATE_KEY,
        vars: { watering_lines: voiceBody },
        morningWindow,
      };
    }
  }
  return morningWindow ? lawnWateringSmsPlan({ ...planInput, morningWindow }) : planned;
}

// The text body for a plan. A missing or inactive voice row falls back to the
// short row, and a missing or inactive short row falls back to the full row.
async function renderWateringBody(plan, planInput, record, deps) {
  const render = (p) => deps.getTemplate(
    p.templateKey || TEMPLATE_KEY,
    p.vars,
    { service_record_id: record.id, entry_point: 'lawn_watering_sms' },
    { requiredVars: ['watering_lines'] },
  );
  const body = await render(plan);
  if (body) return { plan, body };
  if (plan.keepBody) {
    // Same sentences under the next template, which brings its own lead.
    const next = { [VOICE_TEMPLATE_KEY]: SHORT_TEMPLATE_KEY, [SHORT_TEMPLATE_KEY]: TEMPLATE_KEY }[plan.templateKey];
    if (!next) return { plan, body };
    logger.warn(`[lawn-watering-sms] template ${plan.templateKey} missing or inactive; trying ${next} for service_record ${record.id}`);
    return renderWateringBody({ ...plan, templateKey: next, vars: { watering_lines: plan.steps } }, planInput, record, deps);
  }
  if (plan.templateKey === VOICE_TEMPLATE_KEY) {
    logger.warn(`[lawn-watering-sms] template ${VOICE_TEMPLATE_KEY} missing or inactive; falling back to short text for service_record ${record.id}`);
    const fallbackShort = lawnWateringSmsPlan({ ...planInput, morningWindow: plan.morningWindow || null });
    return renderWateringBody(fallbackShort, planInput, record, deps);
  }
  if (plan.templateKey !== SHORT_TEMPLATE_KEY) return { plan, body };
  logger.warn(`[lawn-watering-sms] template ${SHORT_TEMPLATE_KEY} missing or inactive; sending the full text for service_record ${record.id}`);
  const full = lawnWateringSmsPlan({ ...planInput, shortText: false });
  return { plan: full, body: full.send ? await render(full) : null };
}

// The morning or voice wording must keep the purpose's segment target on the body as RENDERED (the selected template
// or variant, as staff may have edited it; GH Codex #7889 r1). A body past it renders the deadline wording instead.
async function renderWithinSegmentTarget(planned, planInput, record, deps) {
  const rendered = await renderWateringBody(planned, planInput, record, deps);
  if (!rendered.body || rendered.plan.keepBody) return rendered;
  const needsSegmentGuard = Boolean(rendered.plan.morningWindow || rendered.plan.templateKey === VOICE_TEMPLATE_KEY);
  if (!needsSegmentGuard) return rendered;
  const { segmentCount } = countSegments(rendered.body);
  // Words staff added to the template must not make the early-morning sentence cost a second segment.
  const lines = rendered.plan.vars.watering_lines;
  if (segmentCount > 1 && lines.includes(MORNING_BEST)) {
    const vars = { ...rendered.plan.vars, watering_lines: lines.replace(MORNING_BEST, '').trim() };
    return renderWithinSegmentTarget({ ...rendered.plan, vars }, planInput, record, deps);
  }
  if (segmentCount <= PURPOSE_POLICY[PURPOSE].maxSegments) return rendered;
  return renderWateringBody(lawnWateringSmsPlan(planInput), planInput, record, deps);
}

function lawnWateringSmsPlan({
  instruction,
  isBackfill,
  deliveryMode,
  phone,
  internalOnly,
  alreadySent,
  gateOn,
  ruleGateOn,
  completedAt,
  completionTextRequested = true,
  everyVisit,
  forecastLine,
  morningWindow,
  shortText,
  nowMs = Date.now(),
} = {}) {
  if (!gateOn) return { send: false, reason: 'gate_off' };
  if (!ruleGateOn) return { send: false, reason: 'rule_gate_off' };
  if (isBackfill) return { send: false, reason: 'backfill' };
  if (internalOnly) return { send: false, reason: 'internal_only' };
  if (deliveryMode !== 'auto_send') return { send: false, reason: 'not_auto_send' };
  if (!phone) return { send: false, reason: 'no_phone' };
  // A flow that deliberately sends no completion text (operator toggle,
  // Fast Complete, a grouped stop whose combined summary owns the customer
  // message) gets no watering text either. Only an attempted completion text
  // that failed or was withheld still gets it (owner 2026-09-30).
  if (!completionTextRequested) return { send: false, reason: 'completion_text_not_requested' };
  if (alreadySent) return { send: false, reason: 'already_sent' };
  if (!instruction || !(everyVisit ? EVERY_VISIT_STATES : SENDABLE_STATES).includes(instruction.state)) {
    return { send: false, reason: 'no_instruction' };
  }
  const lines = wateringLinesOf(instruction);
  if (!lines.length) return { send: false, reason: 'no_lines' };
  if (!wateringInstructionFresh(instruction, completedAt, nowMs)) return { send: false, reason: 'stale' };
  // shortText: false is the fallback for a missing or inactive short template row.
  const short = shortText === false ? null : shortPlan(instruction, forecastLine, morningWindow);
  if (short) return short;
  // GATE_LAWN_WATERING_TEXT_FORECAST: the rain sentence frozen with the
  // instruction (both sources agreed; textForecastLine) closes the text.
  return { send: true, vars: { watering_lines: [...lines, forecastLine].filter(Boolean).map(smsSafe).join(' ') } };
}

// The steps frozen at completion: the lawn report's, or for a visit with no confirmed photo read the ones made from its
// products alone (report-relevance-context.js; the web report shows the same steps). Owner 2026-12-24: every lawn visit,
// one-time or recurring, gets its watering text (GATE_LAWN_WATERING_NO_PHOTOS; off = the lawn report's steps only).
function frozenVisitInstruction(notes) {
  const reported = notes?.lawnWateringFreeze?.wateringInstruction || null;
  if (reported || !lawnWateringNoPhotosLive()) return reported;
  return notes?.reportRelevance?.wateringInstruction || null;
}

/**
 * Send the watering text for one completed visit, at most once.
 *
 * @param {object} args
 * @param {object} args.record        service_records row (id, structured_notes)
 * @param {object} args.svc           scheduled_services row (id, customer_id, cust_phone)
 * @param {object} args.notes         the completion's parsed recordStructuredNotes; MUTATED in place with the markers written
 * @param {boolean} args.isBackfill
 * @param {string} args.deliveryMode  typedDeliveryMode
 * @param {boolean} args.internalOnly
 * @param {object} args.noClaim      write-gate wateringNoClaim (GATE_LAWN_WATERING_EVERY_VISIT): why the visit froze no instruction
 *                                   ({ reason, products, waterInProducts?, holdProducts? })
 * @param {object} deps               { db, sendCustomerMessage, getTemplate, mergeNotes, throwIfDeliveryUnverified, raiseAdminAlert?, sendTechNotification? }
 * @returns {Promise<{ status: string }>} never throws
 */
async function sendLawnWateringSms(args, deps) {
  try {
    // Gate first and cheap: gate off = no reads, no writes, no throw path.
    const gateOn = lawnWateringSmsLive();
    const ruleGateOn = lawnWateringRuleLive();
    if (!gateOn || !ruleGateOn) return { status: 'gate_off' };

    const { record, svc, notes } = args;
    const instruction = frozenVisitInstruction(notes);
    const completedAt = instruction?.completedAt || null;
    const everyVisit = lawnWateringEveryVisitLive();
    const planInput = {
      instruction,
      isBackfill: args.isBackfill === true,
      deliveryMode: args.deliveryMode,
      phone: svc?.cust_phone,
      internalOnly: args.internalOnly === true,
      alreadySent: lawnWateringSmsAlreadyHandled(notes),
      gateOn,
      ruleGateOn,
      completedAt,
      completionTextRequested: args.completionTextRequested === true,
      everyVisit,
      forecastLine: lawnWateringTextForecastLive() && lawnWateringForecastLive() ? textForecastLine(instruction) : null,
      nowMs: Date.now(),
    };
    const planned = await planWithMorningWindow(planInput, svc, deps, {
      notes,
      completingTechnicianId: args.completingTechnicianId || null,
    });
    if (!planned.send) {
      // GATE_LAWN_WATERING_EVERY_VISIT: the text was due (every earlier skip,
      // such as no phone or a backfill, means it was not) but the visit froze
      // no instruction. One office alert names the product or the clash, so a
      // person can give the customer the steps.
      if (everyVisit && planned.reason === 'no_instruction' && !instruction) {
        return alertNoInstruction({ record, svc, notes, noClaim: args.noClaim }, deps);
      }
      return { status: `skip_${planned.reason}` };
    }

    // Fail closed on a missing/inactive template row: no body, no send. No
    // marker either, so a later retry after the row is fixed can still send.
    const { plan, body } = await renderWithinSegmentTarget(planned, planInput, record, deps);
    const templateKey = plan.templateKey || TEMPLATE_KEY;
    if (!body) {
      logger.warn(`[lawn-watering-sms] template ${templateKey} missing, inactive or unrenderable; no text sent for service_record ${record.id}`);
      return { status: 'skip_no_template' };
    }

    const stamp = async (delta) => {
      await deps.mergeNotes(record.id, delta);
      Object.assign(notes, delta);
      record.structured_notes = { ...parseNotes(record.structured_notes), ...delta };
    };

    // One claim + send; every outcome is final ('failed' = known not delivered).
    const attemptSend = async () => {
      // CLAIM before the provider call. If this write fails nothing was sent and
      // nothing can be deduped, so do not send.
      const attemptedAt = new Date().toISOString();
      try {
        await stamp({
          lawnWateringSmsStatus: 'sending',
          lawnWateringSmsDeliveryUnverifiedAt: attemptedAt,
          lawnWateringSmsAttemptedAt: attemptedAt,
        });
      } catch (claimErr) {
        logger.warn(`[lawn-watering-sms] claim write failed for service_record ${record.id}; not sending: ${claimErr.message}`);
        return { status: 'skip_claim_failed' };
      }

      const sendInput = {
        // The template read, claim write and policy lookups can cross ET
        // midnight or the instruction's deadline: recheck at the handoff.
        preSendCheck: async () => (wateringInstructionFresh(instruction, completedAt, Date.now())
          ? { ok: true }
          : { ok: false, code: STALE_CODE, reason: 'watering instruction went stale before handoff', retryable: false }),
        to: svc.cust_phone,
        body,
        channel: 'sms',
        audience: 'customer',
        purpose: PURPOSE,
        customerId: svc.customer_id,
        appointmentId: svc.id,
        identityTrustLevel: 'phone_matches_customer',
        metadata: {
          original_message_type: TEMPLATE_KEY,
          service_record_id: record.id,
          notificationEventKey: `scheduled-service:${svc.id}:lawn-watering`,
          useCustomerChannel: true,
          templateKey,
        },
      };

      let result;
      try {
        result = deps.throwIfDeliveryUnverified(await deps.sendCustomerMessage(sendInput));
      } catch (sendErr) {
        // Past this point the text MAY have been delivered (the messaging layer
        // throws after provider acceptance when its own audit write fails), so
        // the uncertainty fence stays and blocks any resend.
        const accepted = sendErr?.providerOutcome?.sent === true;
        // A throw that carries a definite provider rejection (deliveryOutcome
        // 'not_sent', e.g. the audit write failed after Twilio refused) is known
        // not delivered: record it as 'failed' (final; one try, then stop).
        const notSent = !accepted && sendErr?.providerOutcome?.deliveryOutcome === 'not_sent';
        try {
          await stamp(accepted
            ? { lawnWateringSmsStatus: 'sent', lawnWateringSmsAt: new Date().toISOString(), lawnWateringSmsDeliveryUnverifiedAt: null }
            : {
              lawnWateringSmsStatus: 'failed',
              lawnWateringSmsError: String(sendErr?.code || sendErr?.name || 'exception').slice(0, 64),
              lawnWateringSmsFailedAt: new Date().toISOString(),
              ...(notSent ? { lawnWateringSmsDeliveryUnverifiedAt: null } : {}),
            });
        } catch (stampErr) {
          logger.warn(`[lawn-watering-sms] post-send status write failed for service_record ${record.id}: ${stampErr.message}`);
        }
        logger.warn(`[lawn-watering-sms] send raised for service_record ${record.id} (${sendErr?.code || sendErr?.name || 'exception'}); resend fenced`);
        return { status: accepted ? 'sent' : (notSent ? 'failed' : 'unverified') };
      }

      if (result && result.sent === true) {
        await stamp({
          lawnWateringSmsStatus: 'sent',
          lawnWateringSmsAt: new Date().toISOString(),
          lawnWateringSmsDeliveryUnverifiedAt: null,
        }).catch((e) => logger.warn(`[lawn-watering-sms] sent-status write failed for service_record ${record.id}: ${e.message}`));
        return { status: 'sent' };
      }

      // Quiet-hours hold: never requeued. The instruction's clock times are
      // anchored to the visit's own day ("until 9 PM tonight", "water in by 8 PM
      // tonight"), so a text held to the next morning would read wrong or past
      // its deadline. Final skip; the report banner still carries the instruction.
      if (result && result.code === 'QUIET_HOURS_HOLD') {
        await stamp({
          lawnWateringSmsStatus: 'skipped_quiet_hours',
          lawnWateringSmsDeliveryUnverifiedAt: null,
        }).catch((e) => logger.warn(`[lawn-watering-sms] quiet-hours status write failed for service_record ${record.id}: ${e.message}`));
        return { status: 'skipped_quiet_hours' };
      }

      // Went stale between the plan and the handoff: final, never resent.
      if (result && result.code === STALE_CODE) {
        await stamp({
          lawnWateringSmsStatus: 'skipped_stale',
          lawnWateringSmsDeliveryUnverifiedAt: null,
        }).catch((e) => logger.warn(`[lawn-watering-sms] stale-status write failed for service_record ${record.id}: ${e.message}`));
        return { status: 'skipped_stale' };
      }

      // A retryable block (consent / suppression lookup failed, a liftable
      // hold) is known not sent but not an opt-out: record it as 'failed'
      // with its code, final like any known-unsent send (one try, then stop).
      if (result && result.blocked && result.retryable === true) {
        await stamp({
          lawnWateringSmsStatus: 'failed',
          lawnWateringSmsError: String(result.code || 'blocked_retryable').slice(0, 64),
          lawnWateringSmsFailedAt: new Date().toISOString(),
          lawnWateringSmsDeliveryUnverifiedAt: null,
        }).catch((e) => logger.warn(`[lawn-watering-sms] retryable-block status write failed for service_record ${record.id}: ${e.message}`));
        logger.warn(`[lawn-watering-sms] retryable messaging block for service_record ${record.id}: ${result.code || 'unknown'}`);
        return { status: 'failed' };
      }

      // Policy block (consent, STOP, suppression): intentional and final.
      if (result && result.blocked) {
        await stamp({
          lawnWateringSmsStatus: 'skipped_blocked',
          lawnWateringSmsBlockCode: String(result.code || 'blocked').slice(0, 64),
          lawnWateringSmsDeliveryUnverifiedAt: null,
        }).catch((e) => logger.warn(`[lawn-watering-sms] blocked-status write failed for service_record ${record.id}: ${e.message}`));
        logger.info(`[lawn-watering-sms] blocked by messaging policy for service_record ${record.id}: ${result.code || 'unknown'}`);
        return { status: 'skipped_blocked' };
      }

      // Definite provider rejection: known not delivered; final (one try, then stop).
      await stamp({
        lawnWateringSmsStatus: 'failed',
        lawnWateringSmsError: String((result && (result.code || result.reason)) || 'send_failed').slice(0, 64),
        lawnWateringSmsFailedAt: new Date().toISOString(),
        lawnWateringSmsDeliveryUnverifiedAt: null,
      }).catch((e) => logger.warn(`[lawn-watering-sms] failed-status write failed for service_record ${record.id}: ${e.message}`));
      logger.warn(`[lawn-watering-sms] send failed for service_record ${record.id}: ${(result && (result.code || result.reason)) || 'unknown'}`);
      return { status: 'failed' };
    };

    return attemptSend();
  } catch (err) {
    logger.warn(`[lawn-watering-sms] unexpected error (completion unaffected): ${err.message}`);
    return { status: 'error' };
  }
}

// ── No instruction: the office alert ─────────────────────────────────────
// The one-sentence why per reason; names are cut to fit the 110-character why.
const NO_INSTRUCTION_WHY = {
  unruled_product: ([a]) => `${a} has no watering rule, so the customer got no watering steps.`,
  unchecked_rules: ([a]) => `${a} has no checked watering rule, so the customer got no watering steps.`,
  water_in_conflict: ([a, b]) => (b ? `${a} and ${b} need opposite watering, so no watering text went out.`
    : `${a} needs watering that clashes with another product, so no watering text went out.`),
  same_day_too_late: ([a]) => `${a} must be watered in today, but the visit ended too late for a run.`,
  inputs_unreadable: () => 'The visit\'s products or watering settings could not be read, so no text went out.',
  no_lawn_read: () => 'Watering steps could not be made for this visit, so no watering text went out.',
  report_not_built: () => 'The lawn report for this visit could not be built, so no watering text went out.',
};
const WHY_MAX = 110;

function noInstructionWhy(noClaim) {
  const { truncateAtWord } = require('../ops-digest');
  const names = (noClaim.products.length ? noClaim.products : ['A product']).slice(0, 2);
  for (const max of [40, 32, 24, 16]) {
    const why = NO_INSTRUCTION_WHY[noClaim.reason](names.map((name) => truncateAtWord(name, max)));
    if (why.length <= WHY_MAX) return why;
  }
  return NO_INSTRUCTION_WHY[noClaim.reason](['A product', 'another product']);
}

// The detail's first sentence per reason, from the product names (or "A product").
const NO_INSTRUCTION_DETAIL = {
  unruled_product: (products) => `${products} has no watering rule in the product catalog`,
  unchecked_rules: (products) => `${products} has only a guessed watering rule`,
  water_in_conflict: (products) => `${products} ask for watering that cannot be done together`,
  same_day_too_late: (products) => `${products} must be watered in the same day, and the visit ended too late to fit a run that day`,
  inputs_unreadable: () => 'The visit\'s products or watering settings could not be read when the visit was completed',
  no_lawn_read: () => 'This visit has no confirmed lawn photos, and watering steps could not be made from its products alone',
  report_not_built: () => 'The lawn report for this visit could not be built when the visit was completed',
};
const RULE_FIX = 'Text the customer the watering steps from the product labels, then ask Claude to fix the product\'s watering rule.';
const READ_FIX = 'Text the customer the watering steps from the product labels, then check the products logged on this visit.';
const PHOTO_FIX = 'Text the customer the watering steps from the product labels.';
const FIX_FOR = { inputs_unreadable: READ_FIX, report_not_built: READ_FIX, no_lawn_read: PHOTO_FIX };

// Technician alerts off (tech-alerts.js): the office reads the words the technician's note would have had.
const sameWordsAsNote = (noClaim) => (require('../tech-alerts').techAlertsOn() || !TECH_NOTE_REASONS.includes(noClaim.reason) ? '' : `${techNoteMessage(noClaim)} `);

async function alertNoInstruction({ record, svc, notes, noClaim }, deps) {
  if (noClaim && noClaim.reason === LATE_CLOSE) return markLateClose({ record, notes }, deps);
  if (!noClaim || !ALERT_REASONS.includes(noClaim.reason) || !Array.isArray(noClaim.products)) {
    return { status: 'skip_no_instruction' };
  }
  // Owner 2026-10-24: a clash the technician fixes on site (water_in_conflict,
  // same_day_too_late) is a Today-screen note to the visit's technician, not an
  // office alert. The alert below is its fallback (no technician, or the card
  // could not be written) and every other reason's path.
  const noted = await sendWateringTechNote({ record, svc, notes, noClaim }, deps);
  if (noted) return { status: noted };
  // The alert first: its dedupe key makes a retry safe, so the visit is marked
  // handled only once the alert is on record (never a marker with no alert).
  const dedupeKey = `lawn-watering-no-instruction:${record.id}`;
  let created = null;
  try {
    const raise = deps.raiseAdminAlert || require('../admin-alert-compose').raiseAdminAlert;
    const products = noClaim.products.join(', ') || 'A product';
    created = await raise('service', {
      area: 'Comms',
      action: 'Lawn watering text not sent',
      why: noInstructionWhy(noClaim),
      severity: 'needs-you',
      who: 'either',
      link: `/admin/customers?customerId=${svc.customer_id}`,
      subject: { type: 'visit', id: String(svc.id) },
      doneWhen: 'customer_given_watering_steps',
    }, {
      bell: true,
      dedupeKey,
      detail: `${sameWordsAsNote(noClaim)}${NO_INSTRUCTION_DETAIL[noClaim.reason](products)}, so this lawn visit froze no watering instruction and the customer got no watering text. ${FIX_FOR[noClaim.reason] || RULE_FIX}`,
      metadata: { reason: noClaim.reason, products: noClaim.products, scheduledServiceId: svc.id, serviceRecordId: record.id, customerId: svc.customer_id, dedupeKey },
    });
  } catch (err) {
    logger.warn(`[lawn-watering-sms] no-instruction alert failed for service_record ${record.id}: ${err.message}`);
    return { status: 'skip_no_instruction' };
  }
  if (!created) {
    logger.warn(`[lawn-watering-sms] no-instruction alert NOT recorded for service_record ${record.id}; a retry raises it`);
    return { status: 'skip_no_instruction' };
  }
  try {
    const marker = { lawnWateringSmsStatus: 'skipped_no_instruction', lawnWateringNoClaimReason: noClaim.reason };
    await deps.mergeNotes(record.id, marker);
    Object.assign(notes, marker);
  } catch (err) {
    logger.warn(`[lawn-watering-sms] no-instruction marker write failed for service_record ${record.id}: ${err.message}`);
  }
  return { status: 'alerted_no_instruction' };
}

// Owner 2026-10-27: a lawn visit closed on a later day than it was worked gets
// no watering text, no office alert and no technician note: its "today" would
// be the close day, and the steps are moot days later. The marker records why
// (a skipped_* status also ends the obligation for a resume); a failed marker
// write changes nothing, since nothing is sent either way.
async function markLateClose({ record, notes }, deps) {
  const marker = { lawnWateringSmsStatus: 'skipped_late_close', lawnWateringNoClaimReason: LATE_CLOSE };
  try {
    await deps.mergeNotes(record.id, marker);
    Object.assign(notes, marker);
  } catch (err) {
    logger.warn(`[lawn-watering-sms] late-close marker write failed for service_record ${record.id}: ${err.message}`);
  }
  return { status: 'skipped_late_close' };
}

module.exports = {
  TEMPLATE_KEY,
  SHORT_TEMPLATE_KEY,
  PURPOSE,
  SENDABLE_STATES,
  EVERY_VISIT_STATES,
  lawnWateringSmsPlan,
  lawnWateringSmsAlreadyHandled,
  frozenVisitInstruction,
  wateringInstructionFresh,
  sendLawnWateringSms,
};
