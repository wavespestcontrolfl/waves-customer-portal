'use strict';

/**
 * A photo assessment on its customer's estimate (GATE_ASSESSMENT_ESTIMATE_PAGE, owner 2026-12-20, dark by default).
 *
 * One estimate carries at most one photo assessment (a lawn_diagnostics or pest_identifications row): the customer's
 * estimate page opens with what the assessment found, above the price. Staff choose it in the estimate's Send window
 * (owner 2026-12-22 "build"): one box, ticked to begin with, shown while the customer has a ready assessment at that
 * home (sendPreviewOffer). The choice rides the send (sendChoice, checked by assertSendChoiceReady before anything
 * goes out) and is applied only by the freeze below, so a send that reaches nobody changes nothing. The parts, all on
 * estimate_photo_assessment_links (one row per estimate):
 *   - attachToEstimate / detachFromEstimate: staff put an assessment on an estimate or take it off (admin route
 *     POST / DELETE /api/admin/photo-assessments/:type/:id/estimate, which first applies its own release rule).
 *     Only for the same customer at the same home (attachRefusal). Attaching publishes nothing: a draft estimate
 *     stays invisible, and a sent one changes only at its next send. Taking it off is immediate. Attaching a
 *     different assessment drops the copy the customer held, so a copy is always of the attached assessment.
 *   - freezePhotoAssessmentForEstimate: at every send with a real provider handoff, apply the Send window's choice,
 *     then copy the assessment's customer report (nextSendReport: the builder its own report page uses) into the row,
 *     with that handoff's time. A ticked box sends staff's latest saved edits: the copy carries them and the same
 *     transaction releases them on the assessment, so its own report link and the estimate page read the same. A send
 *     with no choice (automatic, or a grouped property) copies only edits already released. Between sends the copy
 *     never changes, so a later edit cannot alter a page the customer already holds. Fail-soft: it never throws, so it
 *     can never block or fail a send.
 *   - photoAssessmentDocBlock: the /data key `{ photoAssessment: { type, report } }`, or `{}` so a response with
 *     nothing to show stays byte-identical. The copy is shown while it belongs to the estimate's latest handoff and
 *     the estimate still has the customer and the home it had at that send. A verified staff preview shows what the
 *     next send would freeze, marked `preview: true`.
 *
 * The copy leaves out what belongs to the report's own page: its greeting (first_name, city), its price (pricing)
 * and the pest report's closing sentence (next_step, "request your quote below", which points at that page's form).
 * The estimate page greets the customer itself, and the estimate is the price and the next step.
 *
 * Not in the emailed PDF (plan sign-off, 2026-12-20): the block is empty on the document render pass.
 *
 * Not on a WDO inspection or pre-slab termite estimate either. That page is a compliance document (AGENTS.md: no AI
 * narrative on it), so the block is empty there for the customer and for a staff preview, as the walkthrough photos
 * are. The route makes that decision once (isRegulatedCertificateSurface) and passes it in as regulatedSurface.
 */

const db = require('../models/db');
const logger = require('./logger');
const featureGates = require('../config/feature-gates');
const { isUuid, parseJson, sameHome, copyIsCurrent } = require('./estimate-walkthrough-snapshot');
const { etDateString, formatETDateWithYear } = require('../utils/datetime-et');
const { asIfReleased, RELEASE_DRAFT_SQL } = require('./assessment-staff-edits');
const { withCardPhotos, recheckCards } = require('./lawn-cards/page');

const TABLE = 'estimate_photo_assessment_links';
// The estimate page has its own greeting, its own price and its own next step.
const LEFT_OUT = ['first_name', 'city', 'pricing', 'next_step'];
// Knex puts bound values (addresses, ids) in err.message: log the code only.
const errCode = (err) => err?.code || 'error';
const timeMs = (v) => (v ? new Date(v).getTime() : NaN);
const sameId = (a, b) => Boolean(a) && Boolean(b) && String(a).toLowerCase() === String(b).toLowerCase();
const enabled = () => Boolean(featureGates.assessmentEstimatePageLive?.());
// Required at call time: the per-type config module loads the report routes, which must not load this one first.
const configFor = (type) => require('./photo-assessment-create').configFor(type);
const releaseRefusal = (config, row) => require('./photo-assessment-create').releaseRefusal(config, row, 'put this assessment on an estimate');
// The types with a customer report page, and how the Send window names each.
const TYPE_LABELS = { lawn: 'Lawn assessment', pest: 'Pest identification' };

const streetLine = (address) => (address?.line1
  ? [address.line1, address.city, address.state, address.zip].filter(Boolean).join(', ')
  : '');
// The street address recorded on the assessment, as one line. '' when it has none: an assessment staff create
// carries no address, and a city or a ZIP alone does not name a home.
const assessmentStreetAddress = (assessment) => streetLine(parseJson(assessment.address_snapshot, null));

/**
 * Why this assessment may not go on this estimate, or null. The same customer on both rows, and the same home: an
 * address recorded on the assessment must be the estimate's (sameHome, the rule the estimate's walkthrough photos
 * use). An assessment with no recorded address stands on the customer match alone.
 */
function attachRefusal(assessment, estimate) {
  if (!assessment.customer_id) return 'Link this assessment to its customer first.';
  if (!estimate.customer_id) return 'This estimate is not tied to a customer yet. Send the assessment and the estimate separately.';
  if (!sameId(assessment.customer_id, estimate.customer_id)) {
    return 'This estimate belongs to a different customer. Send the assessment and the estimate separately.';
  }
  const street = assessmentStreetAddress(assessment);
  if (street && !sameHome(street, estimate.address)) {
    return 'This assessment was recorded for a different address than the estimate. Send them separately.';
  }
  return null;
}

// The estimate's one row, now naming this assessment. Another assessment's row goes with its copy; the same assessment
// keeps the copy the customer holds.
async function nameAssessment(trx, { estimateId, type, assessmentId, actorId }) {
  const link = { assessment_type: type, assessment_id: assessmentId, attached_by: actorId, updated_at: trx.fn.now() };
  await trx(TABLE).where({ estimate_id: estimateId }).whereNot({ assessment_id: assessmentId }).del();
  await trx(TABLE).insert({ estimate_id: estimateId, ...link }).onConflict('estimate_id').merge(link);
}

async function attachToEstimate({ type, assessment, estimateId, actorId = null, knex = db }) {
  const estimate = isUuid(estimateId)
    ? await knex('estimates').where({ id: estimateId }).first('id', 'customer_id', 'address')
    : null;
  if (!estimate) return { status: 404, error: 'Estimate not found' };
  const refusal = attachRefusal(assessment, estimate);
  if (refusal) return { status: 409, error: refusal };
  await knex.transaction((trx) => nameAssessment(trx, { estimateId: estimate.id, type, assessmentId: assessment.id, actorId }));
  return { estimateId: estimate.id };
}

// Take the assessment off the estimate. Immediate: the customer page stops showing it with this delete.
async function detachFromEstimate({ assessmentId, estimateId, knex = db }) {
  if (!isUuid(estimateId)) return false;
  return (await knex(TABLE).where({ estimate_id: estimateId, assessment_id: assessmentId }).del()) > 0;
}

async function photoCountOf(config, assessmentId, knex) {
  const counted = await knex(config.photoTable).where({ [config.photoFk]: assessmentId }).count('id as count').first();
  const n = Number(counted && counted.count);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * What a send of the estimate would freeze: the assessment's customer report, built by the builder its own report page
 * uses, without LEFT_OUT. `saved` builds it with staff's latest saved edits (a ticked box, or a staff preview of one),
 * otherwise with the edits already released. Null when the assessment is gone, may not be released
 * (archived since, or a prospect's own unlock still open), has no customer report, or is no longer this estimate's
 * customer and home (attachRefusal, judged now).
 */
async function nextSendReport(link, estimate, knex, { saved = false, lock = false } = {}) {
  const config = configFor(link.assessment_type);
  if (!config || !config.reportPath) return null;
  let query = knex(config.table).where({ id: link.assessment_id });
  if (config.scope) query = config.scope(query);
  if (lock) query = query.forUpdate();
  const assessment = await query.first();
  if (!assessment || releaseRefusal(config, assessment) || attachRefusal(assessment, estimate)) return null;
  const built = config.customerPreview(saved ? asIfReleased(assessment) : assessment, { photoCount: await photoCountOf(config, assessment.id, knex) });
  if (!built) return null;
  const report = { ...built };
  LEFT_OUT.forEach((key) => { delete report[key]; });
  return report;
}

// Is this the home the assessment was made at? Stricter than attachRefusal, because the Send window's box starts
// ticked: an assessment with no recorded address counts as the customer's own home, and only while the customer has
// no second property on file.
async function isAssessedHome(assessment, estimate, knex) {
  let street = assessmentStreetAddress(assessment);
  if (!street) {
    const properties = await knex('customer_properties').where({ customer_id: assessment.customer_id }).limit(2).select('id');
    const home = properties.length > 1 ? null : await knex('customers').where({ id: assessment.customer_id })
      .first('address_line1 as line1', 'city', 'state', 'zip');
    street = streetLine(home);
  }
  return Boolean(street) && sameHome(street, estimate.address);
}

// May this assessment's own page point at this estimate (lawn-cards/quote.js)? The rule the Send window's box uses.
async function assessmentIsForEstimate(assessment, estimate, knex = db) {
  return !attachRefusal(assessment, estimate) && isAssessedHome(assessment, estimate, knex);
}

// The report the box would put on this estimate, or null when the box may not offer this assessment.
async function offeredReport(type, assessment, estimate, knex, { lock = false } = {}) {
  const report = await nextSendReport({ assessment_type: type, assessment_id: assessment.id }, estimate, knex, { saved: true, lock });
  return report && (await isAssessedHome(assessment, estimate, knex)) ? report : null;
}

// "Lawn assessment, Dec 21, 2026: chinch bug activity": which assessment staff are about to show.
function offerLabel(type, assessment, report) {
  const found = type === 'lawn' ? report.cards?.findings[0]?.title || report.primary_finding || report.overall_status : report.identified?.label;
  return `${TYPE_LABELS[type]}, ${formatETDateWithYear(etDateString(new Date(assessment.created_at)))}${found ? `: ${found}` : ''}`;
}

// Every assessment of the customer's that may be released: one at another home never hides one at this home.
async function releasableAssessments(type, customerId, knex) {
  const config = configFor(type);
  const rows = await config.scope(knex(config.table).where({ customer_id: customerId }))
    .select('id', 'customer_id', 'address_snapshot', 'created_at', 'status', 'source', 'claimed_at');
  return rows.filter((assessment) => !releaseRefusal(config, assessment)).map((assessment) => ({ type, assessment }));
}

/**
 * The Send window's box: `{ photoAssessmentOffer: { type, id, label } }` for the customer's newest ready assessment at
 * this home, or `{}`. A WDO or pre-slab estimate never offers one (its page prints no assessment). An error shows no
 * box: it never holds the preview, or the send behind it.
 */
async function sendPreviewOffer(estimate, { knex = db } = {}) {
  if (!enabled() || !estimate?.customer_id) return {};
  try {
    if (require('./estimate-walkthrough-photos').isRegulatedEstimate(estimate)) return {};
    const lists = await Promise.all(Object.keys(TYPE_LABELS).map((type) => releasableAssessments(type, estimate.customer_id, knex)));
    const newest = lists.flat().sort((a, b) => timeMs(b.assessment.created_at) - timeMs(a.assessment.created_at));
    for (const { type, assessment } of newest) {
      const report = await offeredReport(type, assessment, estimate, knex);
      if (report) return { photoAssessmentOffer: { type, id: assessment.id, label: offerLabel(type, assessment, report) } };
    }
  } catch (err) {
    logger.warn(`[estimate-photo-assessment] send offer skipped for estimate ${estimate.id}: ${errCode(err)}`);
  }
  return {};
}

const refuse = (statusCode, code, message) => Object.assign(new Error(message), { statusCode, code });

/**
 * The box as a send request posts it, in body.photoAssessment: { type, id } ticked, false unticked, absent when the
 * window showed no box (the estimate then keeps whatever assessment it carries). `binding` joins the attempt's
 * identity and `field` the send's options, so a retry and a scheduled send carry the choice staff made.
 */
function sendChoice(body, actorId = null) {
  const posted = body?.photoAssessment;
  if (posted === undefined) return { binding: [], field: {} };
  if (posted === false) return { binding: [{ photoAssessment: false }], field: { photoAssessment: false } };
  if (!Object.hasOwn(TYPE_LABELS, String(posted?.type)) || !isUuid(posted?.id)) {
    throw refuse(400, 'INVALID_PHOTO_ASSESSMENT', 'Pick a lawn or pest assessment to show on the estimate page.');
  }
  const { type, id } = posted;
  return { binding: [{ photoAssessment: { type, id } }], field: { photoAssessment: { type, id, actorId } } };
}

// The report a ticked box puts on the page, by the same rule that offered the box. Null when it no longer may.
async function chosenReport(choice, estimate, knex, options) {
  const config = configFor(choice.type);
  const assessment = await config.scope(knex(config.table).where({ id: choice.id })).first();
  return assessment ? offeredReport(choice.type, assessment, estimate, knex, options) : null;
}

// Before anything goes out: a ticked assessment must still be one the box may offer. Throws the refusal (409).
async function assertSendChoiceReady({ photoAssessment: choice }, estimate, { knex = db } = {}) {
  if (!choice) return;
  if (!enabled() || !(await chosenReport(choice, estimate, knex))) {
    throw refuse(409, 'PHOTO_ASSESSMENT_NOT_READY', 'That photo assessment can no longer go on this estimate. Nothing was sent. Check the box again, then send.');
  }
}

// Staff's saved edits go out with the page that carries them.
const releaseEdits = (trx, choice) => trx(configFor(choice.type).table).where({ id: choice.id }).whereNotNull('staff_edits')
  .update({ staff_edits: trx.raw(RELEASE_DRAFT_SQL), updated_at: trx.fn.now() });

// The freeze, in one transaction: the choice, the copy and the release of staff's edits land together or not at all.
async function freezeInTransaction(trx, estimate, at, choice) {
  const row = () => trx(TABLE).where({ estimate_id: estimate.id });
  const link = await row().forUpdate().first();
  // A send never undoes what a later handoff wrote.
  if (link && timeMs(link.delivered_at) > timeMs(at)) return 'skipped';
  if (choice === false) {
    await row().del();
    return 'none';
  }
  if (!choice && !link) return 'none';
  if (choice) await nameAssessment(trx, { estimateId: estimate.id, type: choice.type, assessmentId: choice.id, actorId: choice.actorId });
  // Read under a lock: the edits this copies are the edits it releases.
  const report = choice
    ? await chosenReport(choice, estimate, trx, { lock: true })
    : await nextSendReport(link, estimate, trx, { lock: true });
  // The write names the assessment it read, so one assessment's copy never lands on another's row.
  const written = await row().where({ assessment_id: choice ? choice.id : link.assessment_id }).update({
    snapshot: report ? JSON.stringify(report) : null,
    // Who and where this copy is for: the page shows it only while the estimate still has both (copyServable).
    customer_id: estimate.customer_id || null,
    address: String(estimate.address || ''),
    delivered_at: at,
    frozen_at: trx.fn.now(),
  });
  if (!written) return 'skipped';
  if (!report) return 'cleared';
  if (choice) await releaseEdits(trx, choice);
  return 'frozen';
}

/**
 * Freeze (or clear) the estimate's assessment copy for the send handed off at `deliveredAt` (the lastDeliveredAt that
 * send stamps on the estimate), after applying the Send window's `choice` (sendChoice; undefined changes nothing).
 * Returns 'frozen', 'cleared', 'none' (nothing on the estimate) or 'skipped' (switch off, a storage error, or a later
 * handoff already wrote the copy). Never throws.
 */
async function freezePhotoAssessmentForEstimate(estimate, { deliveredAt, choice, knex = db } = {}) {
  if (!enabled() || !estimate?.id || !Number.isFinite(timeMs(deliveredAt))) return 'skipped';
  try {
    return await knex.transaction((trx) => freezeInTransaction(trx, estimate, new Date(deliveredAt).toISOString(), choice));
  } catch (err) {
    logger.warn(`[estimate-photo-assessment] freeze skipped for estimate ${estimate.id}: ${errCode(err)}`);
    return 'skipped';
  }
}

// What the send tells staff about a ticked box: 'frozen' when the page now shows the assessment, else why not.
const sendResultField = (choice, outcome) => (choice ? { photoAssessment: outcome || 'skipped' } : {});

// May the frozen copy be shown now: it belongs to the estimate's latest handoff (a later send could not replace or
// clear it otherwise), and the estimate still has the customer and the home it had at that send.
function copyServable(link, estimate) {
  if (!link.snapshot || !copyIsCurrent(link, estimate) || !sameId(link.customer_id, estimate.customer_id)) return false;
  return String(link.address || '') === String(estimate.address || '') || sameHome(link.address, estimate.address);
}

// A copy with photo cards, for this page view: its lines pass today's checks, and its photos are signed now.
async function cardsServedNow(report, diagnosticId, knex) {
  const row = await knex('lawn_diagnostics').where({ id: diagnosticId }).first('report_contract');
  return withCardPhotos(recheckCards(report, parseJson(row?.report_contract)), { diagnosticId, knex });
}

async function photoAssessmentDocBlock(estimate, { staffPreview = false, isPdfRenderPass = false, regulatedSurface, knex = db } = {}) {
  if (!enabled() || isPdfRenderPass || regulatedSurface === true || !estimate?.id) return {};
  try {
    const link = await knex(TABLE).where({ estimate_id: estimate.id }).first();
    if (!link) return {};
    const type = link.assessment_type;
    const served = (report) => (report?.cards ? cardsServedNow(report, link.assessment_id, knex) : report);
    if (copyServable(link, estimate)) return { photoAssessment: { type, report: await served(parseJson(link.snapshot)) } };
    if (!staffPreview) return {};
    const report = await nextSendReport(link, estimate, knex, { saved: true });
    return report ? { photoAssessment: { type, report: await served(report), preview: true } } : {};
  } catch (err) {
    logger.warn(`[estimate-photo-assessment] doc block skipped for estimate ${estimate.id}: ${errCode(err)}`);
    return {};
  }
}

module.exports = {
  TABLE, enabled, attachRefusal, assessmentIsForEstimate, attachToEstimate, detachFromEstimate,
  sendPreviewOffer, sendChoice, assertSendChoiceReady, sendResultField,
  freezePhotoAssessmentForEstimate, photoAssessmentDocBlock,
};
