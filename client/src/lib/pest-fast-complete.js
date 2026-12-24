// client/src/lib/pest-fast-complete.js
//
// The one rule for "this pest visit opens the Fast Complete sheet in its report
// flow", used by the technician home page and, since owner 2026-10-05, by admin
// Dispatch (the owner completed a regular quarterly pest visit from Dispatch and
// got the long form). Moved out of TechHomePage so the two surfaces cannot drift.
//
// GATE_FAST_COMPLETE_REPORT (owner "ok go" 2026-10-01): `fastCompleteReportEnabled`
// rides the schedule row, true only while the gate is live and the visit is not a
// combined service or a typed one (server/routes/admin-schedule.js). Off, pest
// visits route exactly as before.
import { carriesAreaAddOnWork } from './areaAddOns';
import { resolveSpecialtyServiceKey } from './service-completion-presets';
import { STATION_TYPE_PROGRAM } from './typed-findings-rules';
import { stationSheetProgram } from './station-checks';

const TERMINAL_SERVICE_STATUSES = new Set(['completed', 'cancelled', 'skipped', 'no_show']);

// A re-service: the pest re-service itself, or a free callback booked under a regular service key. Neither gets a
// pay link or a review ask. `visit` carries { serviceKey, isCallback } (the sheet's context visit).
export const isReserviceVisit = (visit) => visit?.serviceKey === 'pest_re_service' || visit?.isCallback === true;

// Pest control services get the lightweight ServiceRecapModal instead of the
// heavy CreateProjectModal. completionProfile.category is the services-table
// backed signal (the schedule API attaches it).
export function isPestControlService(service) {
  return service?.completionProfile?.category === 'pest_control'
    // An area add-on (the web sweep is pest control by family) is generic work, and a
    // visit with an add-on row has work the recap cannot record.
    && !carriesAreaAddOnWork(service);
}

// With `fastCompleteReportEnabled` on the schedule row, every open untyped pest
// visit, a re-service or a regular visit, opens the one-screen sheet in its
// report flow (talk, generate the AI report, read it, trace, send; billed and
// texted as the full form).
export function isFastCompleteReportEligible(service) {
  return service?.fastCompleteReportEnabled === true
    && isPestControlService(service)
    // The report flow traces a perimeter: a visit traced as an outline (a
    // yard treatment such as tick control, under trace eligibility) keeps its
    // existing path, whose tracer draws that outline (codex local r15).
    && service?.traceVariant !== 'outline'
    // A linked-project lookup that failed is not "no project": the visit
    // keeps its existing path (a lane visit filed under pest control would
    // otherwise fall through to here and complete on its own record).
    && service?.linkedProjectLookupFailed !== true
    // A closed visit stays on the recap editor, which updates the existing
    // record (/complete would answer service_already_completed).
    && !TERMINAL_SERVICE_STATUSES.has(String(service?.status || ''));
}

// A visit closed out as a whole (every service on it in one packet).
export function closesOutAsVisit(service) {
  return !!((service?.visitId || service?.visit_id) && (service?.visitCloseoutEnabled || service?.visitCloseoutPacket));
}

// Lane voice fill (GATE_LANE_VOICE_FILL, Fast Complete step 2): a specialty
// visit whose lane the reader reads (bed bug, fire ant, tick, bee & wasp,
// mud dauber, mosquito; the schedule row's `laneVoiceFillEnabled`) opens the
// one-screen sheet in the report flow, its own record read from the note,
// while the report flow is on. Off, it opens the project editor as before,
// and so does a visit that completes through a project (its profile says
// so, a project is already linked, or the profile could not be read).
export function isBoraCareFastCompleteEligible(service) {
  return service?.boraCareFastCompleteEnabled === true
    && service?.fastCompleteReportEnabled === true
    && !(service?.completionProfile?.companions || []).length
    && !service?.visitCloseoutPacket
    && !closesOutAsVisit(service)
    && completesOnOwnRecord(service);
}

export function isLaneReportEligible(service) {
  return service?.laneVoiceFillEnabled === true
    && service?.fastCompleteReportEnabled === true
    && completesOnOwnRecord(service);
}
// A visit the report-flow sheet may complete on its own record: open, its
// profile and linked-project reads answered, and not completing through a
// project.
export function completesOnOwnRecord(service) {
  const profile = service?.completionProfile;
  return service?.completionProfileLookupFailed !== true
    && service?.linkedProjectLookupFailed !== true
    && !profile?.projectBacked && !profile?.requiresProject && !service?.linkedProject?.id
    && !TERMINAL_SERVICE_STATUSES.has(String(service?.status || ''));
}
// Typed voice fill (GATE_TYPED_VOICE_FILL, Fast Complete step 3): a typed
// visit whose form the reader reads (cockroach, the roach knockdowns, flea,
// pest inspection, mosquito event, wildlife trapping, rodent exclusion,
// sanitation and inspection; the schedule row's `typedReportFlowEnabled`)
// opens the one-screen sheet in the report flow, its own record read from
// the note, in place of the Dispatch typed form. Off, it opens the typed
// form as before, and so does a visit closed out as a whole visit (its
// packet completes every service on it), a visit that completes through a
// project, a row whose profile or form could not be read, or a closed visit.
// A station visit (termite or rodent bait stations, a trap check) opens the
// sheet only once the tech's station map (station-map-v1) is known to be off:
// with it on, the typed form records a check for every station and the sheet
// carries no map (Codex P1 on #5638).
// GATE_STATION_FAST_COMPLETE (owner 2026-10-08): while the map is known ON, a
// termite or rodent bait station visit also opens the sheet, which then carries
// the station checks itself (FastCompleteStations.jsx): `stationSheetOn` (the
// map known on, as stationMapKnownOn answers) with the schedule row's
// `stationFastCompleteEnabled`, and no companion form.
// Owner ruling 2026-12-04 (`all rec`): rodent_trapping routes to the Fast
// Complete sheet by service/findings type regardless of `station-map-v1` (with
// `stationsFlow: false` so legacy pins are never modified, and a 1-tap Full
// form button always shown for pinned properties).
// Station-backed typed forms that still gate on `station-map-v1` (termite &
// rodent bait stations only; rodent_trapping routes by service/findings type
// with `stationsFlow: false`, owner 2026-12-04).
const STATION_MAP_GATED_TYPES = new Set(
  Object.keys(STATION_TYPE_PROGRAM).filter((type) => type !== 'rodent_trapping'),
);

export function isTypedReportEligible(service, options = {}) {
  if (!service || service.typedReportFlowEnabled !== true) return false;
  const type = service.completionProfile?.findingsType;
  if (!type || service.findingsSchema?.type !== type) return false;
  const stationAllowed = Boolean(options.stationMapOff)
    || !STATION_MAP_GATED_TYPES.has(type)
    || stationSheetEligible(service, options);
  return stationAllowed
    && !service.visitCloseoutPacket
    && !closesOutAsVisit(service)
    && completesOnOwnRecord(service);
}
// A station visit the sheet takes with the station map on: the row flag, the
// map known on, one of the two bait station forms (STATION_TYPE_PROGRAM of the
// primary form only; rodent_trapping routes through the typed sheet with
// stationsFlow off so legacy trap pins stay untouched) and no companion form.
export function stationSheetEligible(service, { stationSheetOn = false } = {}) {
  return stationSheetOn === true
    && service?.stationFastCompleteEnabled === true
    && stationSheetProgram(service?.completionProfile?.findingsType) != null
    && !(service?.completionProfile?.companions || []).length;
}
// The inspection credit a typed inspection visit offers on the sheet, as the
// office form offers it (SchedulePage isInspectionVisit): an inspection
// profile, or the typed rodent and termite inspection keys, while the
// schedule row says a credit is available. The server re-checks.
export function offersInspectionCredit(service) {
  const profile = service?.completionProfile;
  return (profile?.category === 'inspection' || ['rodent_inspection', 'termite_inspection'].includes(profile?.serviceKey))
    && service?.inspectionCreditAvailable === true;
}
const laneKeyOf = (service) => resolveSpecialtyServiceKey({
  serviceKey: service?.completionProfile?.serviceKey,
  serviceType: service?.serviceTypeRaw || service?.serviceType || service?.service_type,
});

// What the sheet reads of the report flow from the row: whether it runs, for
// a lane visit its lane and for a typed visit its form (each read from the
// note), and no trace on the sheet for either (a trace stays on the full
// form).
function specialtyFlowSelection(service, options) {
  const boraCareFlow = isBoraCareFastCompleteEligible(service);
  if (boraCareFlow) return { boraCareFlow: true, laneFlow: false, typedFlow: false };
  return {
    boraCareFlow: false,
    laneFlow: isLaneReportEligible(service),
    typedFlow: isTypedReportEligible(service, options),
  };
}

export function reportFlowFields(service, { stationMapOff = false, stationSheetOn = false } = {}) {
  const { boraCareFlow, laneFlow, typedFlow } = specialtyFlowSelection(service, { stationMapOff, stationSheetOn });
  const anySpecialty = laneFlow || typedFlow || boraCareFlow;
  return {
    // A saved report-flow attempt reopens in the report flow whatever the
    // row says now (useSavedFastCompletions).
    reportFlow: service.fastCompletionRecoveryReportFlow === true || isFastCompleteReportEligible(service) || anySpecialty,
    boraCareFlow,
    laneFlow,
    laneKey: laneFlow ? laneKeyOf(service) : null,
    // The add-on that is the visit, with its governed product and rate (lib/area-addon-report-rows.js).
    areaAddOnOwn: service.areaAddOnOwn,
    typedFlow,
    typedType: typedFlow ? service.completionProfile.findingsType : null,
    // The sheet carries the station checks (GATE_STATION_FAST_COMPLETE): a
    // station visit routed with the map on. With the map off the sheet has no
    // station section, as before.
    stationsFlow: typedFlow && !stationMapOff && stationSheetEligible(service, { stationSheetOn }),
    typedSchema: typedFlow ? service.findingsSchema : null,
    inspectionCredit: typedFlow && offersInspectionCredit(service),
    traceEligible: service.traceEligible !== false && !anySpecialty,
  };
}

// The station map is known to be off: the flags were read from the server and
// `station-map-v1` is off. A load still in flight, or one that failed (the
// hook then answers off, fail closed), is not that answer: a station visit
// keeps the full form, whose map records a check for every station.
export function stationMapKnownOff(stationMap) {
  return stationMap?.ready === true && stationMap?.known === true && stationMap?.enabled === false;
}

// The station map is known to be ON: the flags were read from the server and
// `station-map-v1` is on. The mirror of stationMapKnownOff, and as fail-closed:
// a load still in flight, or one that failed, is neither answer, and a station
// visit then keeps the full form.
export function stationMapKnownOn(stationMap) {
  return stationMap?.ready === true && stationMap?.known === true && stationMap?.enabled === true;
}
