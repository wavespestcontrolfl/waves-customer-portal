import { isTreeShrubFastCompleteEligible } from "./tree-shrub-fast-complete";
import { TERMITE_FINDINGS_TYPE, TERMITE_INSPECTION_TYPE, isTermiteShortFormKey } from "./termite-short-form";
import { RODENT_TRAPPING_TYPE, isRodentTrappingShortFormKey } from "./rodent-trapping-short-form";
import { MOSQUITO_SHORT_FORM, isMosquitoShortFormProfile } from "./mosquito-short-form";
import { carriesAreaAddOnWork } from "./areaAddOns";
import { isLawnFastCompleteEligible, isLawnReserviceFastCompleteEligible, LAWN_FINDINGS_TYPE } from "./lawn-fast-complete";
import { isBoraCareFastCompleteEligible, isFastCompleteReportEligible, isLaneReportEligible, isTypedReportEligible } from "./pest-fast-complete";
import { isAssessmentFastCompleteEligible } from "./assessment-fast-complete";

export const TERMINAL_VISIT_STATUSES = new Set([
  "completed",
  "cancelled",
  "no_show",
  "skipped",
]);

export function shouldReopenCompletionAfterPayment(service) {
  return !TERMINAL_VISIT_STATUSES.has(
    String(service?.status || "").trim().toLowerCase(),
  );
}

// Every key the schedule row carries as a gate: `...Enabled`. The value comes
// from the fresh row alone: a flag the fresh row no longer sends is dropped from
// the merged service too (undefined, off), not restored from the snapshot.
const ROUTING_FLAG = /Enabled$/;
function routingFlagsOf(freshService, paymentService) {
  const keys = new Set([...Object.keys(freshService), ...Object.keys(paymentService || {})].filter((key) => ROUTING_FLAG.test(key)));
  return Object.fromEntries([...keys].map((key) => [key, freshService[key]]));
}

export function mergePostPaymentService(freshService, paymentService) {
  if (!freshService) return paymentService;
  return {
    ...freshService,
    ...paymentService,
    // The refetch owns lifecycle state. The payment-sheet snapshot can be
    // stale (for example, checkout opened before another actor completed the
    // visit), but its invoice fields still need to ride into completion.
    status: freshService.status || paymentService?.status,
    // The refetch owns every routing flag (`*Enabled`: the gates the schedule
    // row carries). A gate turned off while the payment sheet was open must
    // reach the routing of the reopened completion; the stale snapshot would
    // otherwise restore the old true. One rule for all of them.
    ...routingFlagsOf(freshService, paymentService),
  };
}

// The completion response a pest or lawn re-service sheet hands to
// applyCompletionResult. Those two sheets have always discarded it; only a visit
// GATE_FAST_COMPLETE_INVOICED_VISITS admitted for its invoice passes it on, so
// an unpaid invoice (a draft or sent one from checkout, whose marker is the
// invoice id) still opens the mobile payment prompt the full form would. With the
// gate off, or for a visit with no invoice marker, nothing changes.
export function invoicedSheetResponse(service, response) {
  return returningFromPayment(service) && service?.invoicedVisitFastCompleteEnabled === true
    ? (response || null)
    : null;
}

// Admin Dispatch opens the Tree & Shrub Fast Complete sheet for a visit the
// shared rule makes eligible (same rule as the technician home page). A visit
// returning from the payment flow keeps the full form, whose body marks the
// invoice as handled, unless GATE_FAST_COMPLETE_INVOICED_VISITS is on for the
// row: the sheets then post that same mark (refusesInvoicedVisit below).
// So does a row with no `propertyId` key (the mobile week list's rows carry no
// premise): the sheet checks the routed premise against the live visit, and
// without it a cached row moved to another property could complete unnoticed.
export function shouldOpenTreeShrubFastComplete(service) {
  return isTreeShrubFastCompleteEligible(service)
    && service != null && "propertyId" in service
    && !refusesInvoicedVisit(service);
}

// Admin Dispatch opens the lawn Fast Complete sheet for a visit the shared rule
// makes eligible, on the same terms as the Tree & Shrub sheet above: not a
// visit returning from the payment flow, and not a row with no `propertyId`
// key. The sheet then confirms it with the server's context and hands the visit
// to the full form when the server says it is not eligible.
export function shouldOpenLawnFastComplete(service) {
  return isLawnFastCompleteEligible(service)
    && service != null && "propertyId" in service
    && !refusesInvoicedVisit(service);
}

// Admin Dispatch opens the lawn re-service's own Fast Complete sheet for a
// visit the shared rule makes eligible (owner 2026-10-08: the technician home
// already did), on the same terms as the sheets above.
// It also asks what the server's own check refuses and the row already
// shows (lawnReserviceIneligibleReason: not the typed lawn form, a project,
// companion findings, a grouped stop), so those visits open the
// working form and not a blocked sheet.
export function shouldOpenLawnReserviceFastComplete(service) {
  return isLawnReserviceFastCompleteEligible(service)
    && !lawnReserviceServerRefuses(service)
    && "propertyId" in service
    && !refusesInvoicedVisit(service);
}

function lawnReserviceServerRefuses(service) {
  return service.completionProfile.findingsType !== LAWN_FINDINGS_TYPE || ownRecordRefused(service);
}

// A project, companion findings or a grouped stop: the full form's work.
function ownRecordRefused(service) {
  const profile = service.completionProfile;
  if (profile.projectBacked || profile.requiresProject || service.linkedProject?.id) return true;
  if ((profile.companions || []).length) return true;
  // Any grouped stop: the server refuses every visit id that is not a
  // dissolved one (grouped_visit), which the row cannot tell apart.
  return !!(service.visitCloseoutPacket || service.visitId || service.visit_id);
}

const TERMITE_CLOSED_STATUSES = new Set(["completed", "cancelled", "skipped", "no_show"]);
// The short form a termite, rodent trapping or mosquito visit's own type takes, or null: a treatment (trenching,
// liquid, foam, spot) or an inspection (owner 2026-12-23). New-construction
// pre-treats share the treatment's typed form and keep the full one.
// A trapping visit takes its own (owner 2026-12-23), but not one booked with sealing or
// cleanup, which records that work too and keeps the sheet or form it had.
// Mosquito plans and the one-time spray share one (owner 2026-12-23); misting systems have none.
function shortFormOf(profile) {
  if (isMosquitoShortFormProfile(profile)) return MOSQUITO_SHORT_FORM;
  if (profile?.findingsType === TERMITE_INSPECTION_TYPE) return TERMITE_INSPECTION_TYPE;
  if (profile?.findingsType === RODENT_TRAPPING_TYPE) return isRodentTrappingShortFormKey(profile.serviceKey) ? RODENT_TRAPPING_TYPE : null;
  return profile?.findingsType === TERMITE_FINDINGS_TYPE && isTermiteShortFormKey(profile.serviceKey) ? TERMITE_FINDINGS_TYPE : null;
}

function shouldOpenShortForm(service) {
  return shortFormOf(service?.completionProfile) != null
    && !TERMITE_CLOSED_STATUSES.has(String(service.status || ""))
    && !carriesAreaAddOnWork(service)
    && !ownRecordRefused(service)
    && "propertyId" in service
    && !refusesInvoicedVisit(service);
}

// Which short form a row in the pages' one short-form slot opens: a saved attempt the
// sheet that made it (its off-route row has no profile), any other by the visit's type.
export function shortFormKindOf(row) {
  return row?.savedCompletionKind || shortFormOf(row?.completionProfile);
}

// A visit returning from the payment flow, or already invoiced.
function returningFromPayment(service) {
  return !!(service?.completionInvoiceAlreadySent || service?.checkoutInvoiceId || service?.checkoutInvoiceToken);
}

// Whether the sheets refuse a visit for its invoice. They do unless the schedule
// row carries GATE_FAST_COMPLETE_INVOICED_VISITS (`invoicedVisitFastCompleteEnabled`,
// exactly true): then the sheet opens, and posts the full form's own
// invoiceAlreadySent (lib/completion-invoice-fields.js), so /complete takes the
// branch the full form's body selects for the same visit.
function refusesInvoicedVisit(service) {
  return returningFromPayment(service) && service?.invoicedVisitFastCompleteEnabled !== true;
}

// Admin Dispatch opens the pest Fast Complete sheet, in its report flow, for the
// regular pest visits and pest re-services the technician home already sends
// there (owner 2026-10-05: the long form was slow for a regular quarterly
// visit). It is the shared pest rule, with this page's guards on top: not a
// typed or combined profile (their forms keep the Dispatch completion panel),
// not a visit returning from the payment flow, and not a row with no
// `propertyId` key (the mobile week list), all on the same terms as the lawn
// sheet above. The sheet's own "Full form" button hands the visit to the full
// form.
export function shouldOpenPestFastComplete(service) {
  const profile = service?.completionProfile;
  return isFastCompleteReportEligible(service)
    && !profile?.findingsType
    && !(profile?.companions || []).length
    && service != null && "propertyId" in service
    && !refusesInvoicedVisit(service);
}

// Admin Dispatch opens the same sheet, in its report flow, for the specialty
// visits the technician home already sends there (owner 2026-10-08: the
// Schedule screen sent every specialty visit to the long form): a lane visit
// under the lane voice fill, or a typed visit the reader reads (a station
// visit only once the station map is known to be off; under
// GATE_STATION_FAST_COMPLETE also a termite or rodent bait station visit with
// the map on, the sheet then carrying the station checks, never a trap
// check). The shared rules
// already leave out a visit that completes through a project (a WDO
// inspection, a pre-treat), a whole-visit closeout and a closed visit; this
// page's guards go on top, as for the pest sheet above. The sheet's "Full
// form" hands the visit to the Dispatch completion panel.
export function shouldOpenSpecialtyFastComplete(service, { stationMapOff = false, stationSheetOn = false } = {}) {
  return (isLaneReportEligible(service) || isTypedReportEligible(service, { stationMapOff, stationSheetOn }) || isBoraCareFastCompleteEligible(service))
    && !(service?.completionProfile?.companions || []).length
    && "propertyId" in service
    && !refusesInvoicedVisit(service);
}

// Admin Dispatch opens the Waves Assessment's one-screen sheet for a visit the
// shared rule makes eligible (GATE_ASSESSMENT_FAST_COMPLETE), on the same terms
// as the sheets above: not a visit returning from the payment flow, and not a
// row with no `propertyId` key (the sheet sends the row's premise for the
// server to check, and a row without it has none).
export function shouldOpenAssessmentFastComplete(service) {
  return isAssessmentFastCompleteEligible(service)
    && "propertyId" in service
    && !returningFromPayment(service);
}

// Whether a visit completes through the Projects flow (the project editor)
// and not /complete. Admin Dispatch asks it before any sheet, and the Today
// page asks it for a visit that is neither typed nor pest, so both send the
// same visits to the project editor.
// projectBacked covers BOTH special projects (WDO/pre-treat) and the
// still-project_required one-time types — those must keep routing to the
// Projects flow or the server 409s them out of /complete. Typed
// service_report profiles serialize projectBacked:false, so cut-over
// jobs fall through to CompletionPanel.
export function isProjectBackedCompletion(service) {
  const profile = service?.completionProfile;
  // An explicit profile is authoritative (house review on #2717): cut-over
  // visits keep their legacy project linked via scheduled_service_id, but
  // the server's /complete gate reads the PROFILE, not the link — treating
  // the leftover link as project-backed dead-ended the post-payment punches
  // (and the row button) on visits the server would happily complete. The
  // link heuristic only backstops rows whose payload carries no profile
  // (e.g. week-list rows).
  if (profile && typeof profile.projectBacked === "boolean") {
    return !!(profile.projectBacked || profile.requiresProject);
  }
  return !!(profile?.projectBacked || profile?.requiresProject || service?.linkedProject?.id);
}

// A visit that completes through its project, whose report is sent or closed:
// a delivered record, nothing left to complete. The Today page's Report entry
// points ask it, so a service-report visit with a leftover legacy project
// stays reachable, as on Dispatch (handleComplete asks a project's status only
// for a project-backed visit).
export function projectReportClosed(service) {
  return isProjectBackedCompletion(service) && ["sent", "closed"].includes(service?.linkedProject?.status);
}

// Which one-screen sheet admin Dispatch opens for a visit, or null for the
// full form. Order matters: a lawn re-service is a typed lawn visit, so it is
// asked first (as on the technician home) and no later rule may claim it.
export function fastCompleteSheetFor(service, { stationMapOff = false, stationSheetOn = false } = {}) {
  if (service == null) return null;
  if (shouldOpenLawnReserviceFastComplete(service)) return "lawn_reservice";
  if (shouldOpenTreeShrubFastComplete(service)) return "tree_shrub";
  if (shouldOpenShortForm(service)) return shortFormOf(service.completionProfile);
  if (shouldOpenLawnFastComplete(service)) return "lawn";
  if (shouldOpenAssessmentFastComplete(service)) return "assessment";
  if (shouldOpenPestFastComplete(service) || shouldOpenSpecialtyFastComplete(service, { stationMapOff, stationSheetOn })) return "pest";
  return null;
}
