// client/src/pages/tech/TechHomePage.jsx
//
// Tech portal home page (/tech). Mobile-first; the dashboard a tech
// sees when they open the app on their phone in the field. Renders
// the day's route, quick actions (start service, complete service,
// mark en-route, notice acknowledge), and the
// TechIntelligenceBar (read-only Claude-powered Q&A scoped to
// tech-tools).
//
// Endpoints:
//   GET   /api/tech/services?date=…           (today's route)
//   PATCH /api/tech/services/:id/start        (begin service)
//   PATCH /api/tech/services/:id/complete     (finish service)
//   PATCH /api/tech/services/:id/skip         (skip with reason)
//   POST  /api/tech/services/:id/en-route     (begin drive)
//   POST  /api/tech/services/:id/on-site      (arrive at property)
//   GET   /api/tech/notifications             (notice cards;
//                                              polled every 10s by
//                                              TechNoticeFeed)
//   POST  /api/tech/notifications/:id/ack
//   POST  /api/tech/projects                  (CreateProjectModal save)
//
// Lifecycle a tech moves an appointment through:
//   pending -> en_route -> on_site -> completed
//                                \--> skipped (with reason)
//
// Renders inside TechFieldShell (the field workspace in the Waves Admin
// look).
//
// Audit focus:
// - State transitions: confirm a tech can't accidentally skip an
//   appointment they're already on-site for, and can't complete one
//   that hasn't been started.
// - TechNoticeFeed polling: 10s interval. What happens on
//   network loss / backgrounded tab? Does it stack toasts?
// - CreateProjectModal save: photo uploads + draft save. Verify the
//   photos make it to the server before "save as draft" returns
//   success — silent photo failure here loses field data.
// - Route refresh: when a service status changes, does the rest of
//   the day's route re-fetch / re-render correctly? Stale rows are
//   common here.
import { Suspense, useCallback, useEffect, useLayoutEffect, useState, useRef } from 'react';
import { lazyPanel } from '../../components/LazyPanel';
import { useFieldPortalClass } from '../../components/tech/fieldPortal';
import { createPortal } from 'react-dom';
import { io } from 'socket.io-client';
import { Link, useNavigate, useOutletContext, useSearchParams } from 'react-router-dom';
import { buildScheduleMessageTarget } from '../../components/schedule/customerMessageHref';
import { buildScheduleQuickReplies } from '../../lib/scheduleQuickReplies';
import { useCustomerSms } from '../../components/admin/customer360/CustomerSmsPanel';
import TechFieldHome from './TechFieldHome';
import TechHeldVisits from './TechHeldVisits';
import TechScheduleChanges, { HandoffCards } from './TechScheduleChanges';
import CalendarRemindersStrip, { EditReminderModal } from '../../components/schedule/CalendarRemindersStrip';
import { computeTechInlineReminders } from '../../components/schedule/inlineReminders';
import TechFieldVisit from './TechFieldVisit';
import TechIntelligenceBar from '../../components/tech/TechIntelligenceBar';
import { useCloseStopVoiceCommand } from '../../components/tech/wavesVoiceCommands';
import TechNoticeFeed from '../../components/tech/TechNoticeFeed';
import { useTechBasePath } from '../../components/tech/techBasePath';
import CreateProjectModal, { wdoFeeSeedFromVisit } from '../../components/tech/CreateProjectModal';
import ServiceRecapModal from '../../components/ServiceRecapModal';
import FastCompleteSheet from '../../components/tech/FastCompleteSheet';
import FastCompleteTreeShrubSheet from '../../components/tech/FastCompleteTreeShrubSheet';
import FastCompleteLawnReserviceSheet from '../../components/tech/FastCompleteLawnReserviceSheet';
import FastCompleteLawnSheet from '../../components/tech/FastCompleteLawnSheet';
import FastCompleteAssessmentSheet from '../../components/tech/FastCompleteAssessmentSheet';
import { BackgroundHoldStrip, DriveOffGuardModal } from '../../components/tech/SameDrivewayParts';
import { useDrivewaySheetBridge } from './sameDrivewayFlow';
import {
  fastCompleteSheetFor, isProjectBackedCompletion, projectReportClosed,
} from '../../lib/dispatchCompletionRouting';
import { lawnSheetService } from './lawnSheetService';
import { carriesAreaAddOnWork } from '../../lib/areaAddOns';
import { onSiteTimeOf } from '../../lib/on-site-time';
import { completionBillingFacts, wrapUpSheetFields } from '../../lib/completion-billing-facts';
import { accessSheetFields } from '../../lib/schedule-access';
import ConsultationOutcomeSheet from '../../components/ConsultationOutcomeSheet';
import MobileAppointmentDetailSheet from '../../components/schedule/MobileAppointmentDetailSheet';
import MobilePaymentSheet from '../../components/schedule/MobilePaymentSheet';
import RouteShiftNotice from '../../components/schedule/RouteShiftNotice';
import TechRecapCapture from './TechRecapCapture';
import { useRecapRecoveryHold } from '../../lib/recapUploads';
import { pruneRecapClipDrafts } from '../../lib/completion-resume-store';
import useVisiblePageRefresh from '../../hooks/useVisiblePageRefresh';
import useSavedFastCompletions, { projectReportTool, savedAtLabel, withSavedCompletions } from '../../hooks/useSavedFastCompletions';
import TechServicePhotosModal from '../../components/tech/TechServicePhotosModal';
import TechTreatmentZoneModal from '../../components/tech/TechTreatmentZoneModal';
import { detectServiceCategory } from '../../lib/service-colors';
import TechTimeTrackingCard from '../../components/tech/TechTimeTrackingCard';
import TechMyHoursCard from '../../components/tech/TechMyHoursCard';
import TechFollowThroughCards from '../../components/tech/TechFollowThroughCards';
import TechTruckCheckCard from '../../components/tech/TechTruckCheckCard';
import useTruckKit from '../../components/tech/useTruckKit';
import FieldLeadModal from '../../components/tech/FieldLeadModal';
import TechEstimateSheet from '../../components/tech/TechEstimateSheet';
import useTechEstimateSetup from '../../components/tech/useTechEstimates';
import VisualNotesPanel from '../../components/tech/VisualNotesPanel';
import { useFeatureFlag, useFeatureFlagReady } from '../../hooks/useFeatureFlag';
import {
  bindStaffSocketTokenExpiry,
  clearStaffDeviceData,
  getAdminAuthToken,
  getAdminDisplayName,
  getAdminUser,
  subscribeAdminTokenRefresh,
} from '../../lib/adminAuth';
import { etDateString } from '../../lib/timezone';
import {
  PICK_KEY, customerFirstName, customerLastName, readOptionsAnswer, summarizeCustomerPickResult, summarizeQuickMoveResult, usablePick,
} from '../../lib/quickMoveResult';
import {
  closesOutAsVisit, isFastCompleteReportEligible, isLaneReportEligible, isPestControlService, reportFlowFields,
  stationMapKnownOff, stationMapKnownOn,
} from '../../lib/pest-fast-complete';
import { ROUTE_FETCH_TIMEOUT_MS, loadRouteSnapshot, saveRouteSnapshot, savedRouteNotice, formatSnapshotTime } from './routeSnapshot';
import {
  applyOfflineOnSite,
  isOfflineNetworkError,
  loadOfflineOnSiteIds,
  queueOfflineOnSite,
  removeOfflineOnSite,
  replayOfflineOnSite,
} from './offlineOnSite';
import VisitBriefPanel from './VisitBriefPanel';
import OnboardingCard from '../../components/staffDocuments/OnboardingCard';
import { recordlessVisitNeedsCloseout, shortAddress } from './visitBrief';

// In-place report editor for project-backed visits (WDO, pre-treat cert —
// owner ask 2026-07-13): tapping a visit whose report already exists opens
// that report right here, like the pest completion, instead of re-opening
// a create form (duplicate risk) or leaving the portal. Lazy so the admin
// Jobs module stays out of the tech bundle until first use. Its Close is the
// editor's own, so when a deploy removed its code, its Reload prompt shows in
// a "Report" dialog whose Close or Escape closes the editor (`dialog` in
// LazyPanel.jsx): in the editor's place, the overlay would have no Close.
export const ProjectDetail = lazyPanel(
  () => import('../admin/ProjectsPage').then((m) => ({ default: m.ProjectDetail })),
  { dialog: 'Report' },
);

// The visit job card (product checks, mix amounts, label limits, Order more)
// is the Schedule's ProtocolPanel, opened here from the Today visit (owner
// 2026-11-04). It reads the same technician-scoped job-card route. Lazy so the
// Schedule page stays out of the Today bundle until first use. It draws its
// own dialog, so when a deploy removed its code, its Reload prompt shows in a
// "Job card" dialog whose Close clears the visit (`dialog` in LazyPanel.jsx).
const ProtocolPanel = lazyPanel(
  () => import('../admin/SchedulePage').then((m) => ({ default: m.ProtocolPanel })),
  { dialog: 'Job card' },
);

export function JobCardOverlay({ service, onClose }) {
  if (!service) return null;
  return <Suspense fallback={null}><ProtocolPanel service={service} onClose={onClose} /></Suspense>;
}

// The Waves Admin field palette (tech-field.css values) for the inline-styled
// timecard card, Quick Move sheet and project picker below.
const FIELD = {
  bg: '#fafaf9',
  card: '#ffffff',
  border: '#d6d3d1',
  ink: '#1c1917',
  text: '#1c1917',
  muted: '#57534e',
};

const API = import.meta.env.VITE_API_URL || '';
// What the lawn sheet says in place of its form when the catalog read fails.
const LAWN_CATALOG_ERROR = 'Could not load the product list. Close this, check your signal, then tap Report again.';

const EN_ROUTE_GEO_TIMEOUT_MS = 1200;
const EN_ROUTE_GEO_DEADLINE_MS = 1500;
const EN_ROUTE_GEO_MAX_AGE_MS = 120000;
const EN_ROUTE_GEO_MAX_ACCURACY_M = 1000;

export function formatEnRouteGeoPosition(pos) {
  const lat = Number(pos?.coords?.latitude);
  const lng = Number(pos?.coords?.longitude);
  const accuracy = Number(pos?.coords?.accuracy);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || (lat === 0 && lng === 0)) return null;
  if (Number.isFinite(accuracy) && accuracy > EN_ROUTE_GEO_MAX_ACCURACY_M) return null;
  const capturedAt = Number.isFinite(pos?.timestamp) && pos.timestamp > 0
    ? new Date(pos.timestamp).toISOString()
    : new Date().toISOString();
  return {
    lat,
    lng,
    ...(Number.isFinite(accuracy) && accuracy >= 0 ? { accuracyMeters: Math.round(accuracy) } : {}),
    capturedAt,
  };
}

// Best-effort phone GPS for the en-route SMS ETA when the truck's Bouncie
// tracker is offline or buffered. Bounded by a hard deadline so an undecided
// permission prompt or cold GPS lock never blocks the On the Way tap.
export function captureEnRoutePhoneLocation() {
  if (typeof navigator === 'undefined' || !navigator.geolocation || typeof navigator.geolocation.getCurrentPosition !== 'function') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(value);
    };
    const deadline = setTimeout(() => done(null), EN_ROUTE_GEO_DEADLINE_MS);
    try {
      navigator.geolocation.getCurrentPosition(
        (pos) => done(formatEnRouteGeoPosition(pos)),
        () => done(null),
        { enableHighAccuracy: false, timeout: EN_ROUTE_GEO_TIMEOUT_MS, maximumAge: EN_ROUTE_GEO_MAX_AGE_MS },
      );
    } catch {
      done(null);
    }
  });
}

// Fast Complete (PR C, GATE_RESERVICE_FAST_COMPLETE): a pest re-service
// (free between-visit callback, completionProfile.serviceKey ===
// 'pest_re_service') opens the one-screen FastCompleteSheet instead of the
// full ServiceRecapModal when the gate is on. `reserviceFastCompleteEnabled`
// rides the schedule payload per service (mirrors inspectionCreditAvailable
// — server/routes/admin-schedule.js) so the gate needs no client redeploy.
// Gate off, or any other service, is byte-identical to today's routing.
function isReserviceFastCompleteEligible(service) {
  return service?.reserviceFastCompleteEnabled === true
    && !carriesAreaAddOnWork(service)
    && service?.completionProfile?.serviceKey === 'pest_re_service'
    // A completed (or otherwise closed) re-service stays on the recap
    // editor, which updates an existing record; /complete would only
    // answer service_already_completed and drop the tech's corrections.
    && !TERMINAL_SERVICE_STATUSES.has(String(service?.status || ''));
}

const isAddonSpotFlagBlocked = (service, savedIds) => (
  !service || TERMINAL_STATUSES_VISIT.has(service.status) || savedIds.has(String(service.id))
  || isReserviceFastCompleteEligible(service) || service.isReservice === true || service.isCallback === true
);

// Which Fast Complete sheet (with SendEstimateBar) a Visit Brief add-on prompt tap opens, or null to fall back to FieldLeadModal.
function resolveAddonSpotFlagKind(service, savedIds, stationOpts) {
  if (isAddonSpotFlagBlocked(service, savedIds)) return null;
  if (!usesDispatchCompletion(service) && isPestControlService(service)) {
    return (isLaneReportEligible(service) || isFastCompleteReportEligible(service)) ? 'pest' : null;
  }
  if (closesOutAsVisit(service) || isProjectBackedCompletion(service)) return null;
  const kind = fastCompleteSheetFor(service, stationOpts);
  return ['pest', 'tree_shrub', 'lawn'].includes(kind) ? kind : null;
}

function useAddonSpotFlagOpener({ savedIds, stationMapOff, stationSheetOn, openLawnSheet, setFastCompleteService, setTreeShrubFastService, setLeadServiceType, setLeadTarget }) {
  return useCallback((service, targetFamily, fallbackLeadType = '') => {
    const kind = targetFamily ? resolveAddonSpotFlagKind(service, savedIds, { stationMapOff, stationSheetOn }) : null;
    const openers = { pest: setFastCompleteService, tree_shrub: setTreeShrubFastService, lawn: openLawnSheet };
    if (kind && openers[kind]) openers[kind]({ ...service, initialSpotFlag: { serviceKey: targetFamily } });
    else { setLeadServiceType(typeof fallbackLeadType === 'string' ? fallbackLeadType : ''); setLeadTarget(service); }
  }, [savedIds, stationMapOff, stationSheetOn, openLawnSheet, setFastCompleteService, setTreeShrubFastService, setLeadServiceType, setLeadTarget]);
}

// Fast Complete report flow (GATE_FAST_COMPLETE_REPORT): isFastCompleteReportEligible
// lives in lib/pest-fast-complete.js, shared with admin Dispatch (owner 2026-10-05).

// The lane (GATE_LANE_VOICE_FILL) and typed (GATE_TYPED_VOICE_FILL) report-flow
// rules, and the fields the sheet reads from the row, live in
// lib/pest-fast-complete.js too, shared with admin Dispatch (owner 2026-10-08).

// The lawn re-service, tree & shrub, lawn and specialty sheets open by admin
// Dispatch's own rules (lib/dispatchCompletionRouting.js): the shared rule of
// each sheet with Dispatch's guards on top (no invoiced visit while
// GATE_FAST_COMPLETE_INVOICED_VISITS is off, a row with its `propertyId` key).

// Typed specialty jobs (profile cut over to the service-report flow with a
// findings schema) complete through the Dispatch completion form — neither
// the recap modal (no findings/billing gate) nor project creation (server
// 422s appointment-managed types) is the right surface.
function usesDispatchCompletion(service) {
  return !!service?.completionProfile?.findingsType || closesOutAsVisit(service);
}

// C4 (universal one-time services, ratified Q9): instead of an alert telling
// the tech to go find the job in Dispatch, deep-link straight into the
// dispatch completion for this service — DispatchPageV2 consumes
// ?completeService and opens the typed completion panel (the only tech is
// the owner, so the admin surface is always reachable). Terminal visits
// refuse the deep-link (Codex P1): the completion endpoint would accept a
// re-submission with a fresh idempotency key, minting duplicate
// artifacts/invoices/SMS.
// The link opens the full form (a Fast Complete sheet's "Full form" escape).
// `sheet` adds &completeSheet=1: Dispatch opens the visit as its Complete
// button does, for the sheet only Dispatch has (the Waves Assessment).
const TERMINAL_SERVICE_STATUSES = new Set(["completed", "cancelled", "skipped", "no_show"]);
function openTypedCompletion(service, { sheet = false } = {}) {
  const status = String(service?.status || "");
  if (TERMINAL_SERVICE_STATUSES.has(status) && !service?.visitCloseoutPacket && !recordlessVisitNeedsCloseout(service)) {
    alert(`This visit is already ${status} — nothing to complete.`);
    return;
  }
  // On the visit's own day: Dispatch looks for the visit in the day it loads,
  // and a Today page left open past midnight would send it to the next day.
  const asComplete = sheet ? '&completeSheet=1' : '';
  window.location.assign(`/admin/dispatch?tab=schedule&date=${encodeURIComponent(dispatchDayOf(service))}&completeService=${encodeURIComponent(service.id)}${asComplete}`);
}

// The assessment sheet opened here for a saved attempt alone (`recoveryOnly`):
// a fresh assessment completes on Dispatch's sheet. The retry resends the saved
// body, which carries the visit it was made for, so only the header is built.
function assessmentRecoveryService(row) {
  return {
    id: row.id,
    customerName: row.customer_name || row.customerName,
    serviceType: row.service_type || row.serviceType,
    address: shortAddress(row.address) || row.address || '',
    ...accessSheetFields(row),
    timeLabel: serviceWindowLabel(row) || '',
    recoveryOnly: true,
  };
}

// The day a Dispatch deep link opens for a visit: its own date, else today.
function dispatchDayOf(service) {
  const day = String(service?.scheduledDate || '').split('T')[0];
  return /^\d{4}-\d{2}-\d{2}$/.test(day) ? day : etDateString();
}

// The appointment details sheet's Dispatch-only destinations (edit, checkout,
// treatment plan, book next) reopen the same sheet on Dispatch, which carries
// them: ?appointment= is the detail-sheet deep link DispatchPageV2 consumes,
// on the visit's own day.
function openDispatchDetails(service) {
  window.location.assign(`/admin/dispatch?tab=schedule&date=${encodeURIComponent(dispatchDayOf(service))}&appointment=${encodeURIComponent(service.id)}`);
}

// One outcome per route read, so the page decides once:
//   live     — a usable route payload;
//   offline  — no usable answer reached the phone: fetch rejected (dead
//              zone, timeout abort), or a 2xx whose body stalled, dropped or
//              is not a route (captive portal HTML) — never an empty route;
//   refused  — the server said no to this login (401/403);
//   failed   — any other server answer (5xx...), with its message.
async function readRoute(date, token, signal) {
  let res;
  try {
    res = await fetch(`${API}/api/admin/schedule?date=${date}`, {
      headers: { Authorization: `Bearer ${token}` },
      ...(signal ? { signal } : {}),
    });
  } catch {
    return { kind: 'offline' };
  }
  const data = await res.json().catch(() => null);
  if (res.ok) return isSchedulePayload(data) ? { kind: 'live', data } : { kind: 'offline' };
  const message = data?.error || `Route failed to load (${res.status})`;
  return { kind: res.status === 401 || res.status === 403 ? 'refused' : 'failed', message };
}

// adminFetch-style helper for the tech portal: bearer-token fetch against
// /api/* that returns parsed JSON and throws on non-2xx. Lets the shared
// ServiceRecapModal use the same `request(path, options)` contract as the
// admin surface (which passes adminFetch). A refusal keeps its body as
// err.details (the lawn sheet marks a refused product and place from it). A
// 204 has no body: {}. `strict`: see sheetRequest below.
async function techRequest(path, options = {}, { strict = false } = {}) {
  const token = getAdminAuthToken();
  const res = await fetch(`${API}/api${path}`, {
    ...options,
    headers: {
      // A FormData body (a recorded clip) sets its own multipart boundary.
      ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }),
      Authorization: `Bearer ${token}`,
      ...(options.headers || {}),
    },
  });
  if (res.status === 204) return {};
  let unreadable = false;
  const data = await res.json().catch(() => { unreadable = true; return {}; });
  if (!res.ok) {
    const error = new Error(data?.error || `Request failed (${res.status})`);
    error.status = res.status;
    error.code = data?.code;
    if (!unreadable && data && typeof data === 'object') error.details = data;
    throw error;
  }
  if (unreadable && strict) throw new Error('The server\'s answer could not be read.');
  return data;
}

// The request the Fast Complete sheets get, strict as utils/admin-fetch is for
// them on Dispatch: a 2xx whose body is not JSON (a captive portal page, a body
// cut off) throws with no status. Its outcome is unknown, so the submit hook
// keeps the saved attempt for a same-key retry instead of reading {} as saved.
// The page's other requests read such a body as {}, as before.
function sheetRequest(path, options) {
  return techRequest(path, options, { strict: true });
}

// Same socketOrigin shape as TrackPage / useDispatchBoard. Empty
// string or relative path → undefined → io() defaults to same-origin
// (works in production where SPA + API share a host, plus Vite dev
// with the /socket.io ws proxy). Full URL → return its origin so the
// socket handshake hits the same backend the HTTP fetches do.
function socketOrigin() {
  if (!API || API.startsWith('/')) return undefined;
  try {
    return new URL(API).origin;
  } catch {
    return undefined;
  }
}

// Only a payload that actually carries a route may be rendered as one or
// saved over the last good snapshot.
function isSchedulePayload(data) {
  return Array.isArray(data) || Array.isArray(data?.services) || Array.isArray(data?.schedule);
}

function scheduleRowsFromResponse(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.services)) return data.services;
  if (Array.isArray(data?.schedule)) return data.schedule;
  return [];
}

// One shape for the live payload and the saved snapshot of it, so the
// offline fallback renders exactly what the last good load rendered.
const EMPTY_ROUTE_STATE = Object.freeze({ rows: [], unfinishedPriorVisits: [] });

function initialRouteFromSnapshot(snapshot) {
  return snapshot ? scheduleStateFromResponse(snapshot.data) : EMPTY_ROUTE_STATE;
}

function filterPriorVisitsForTech(visits, techId) {
  if (!Array.isArray(visits)) return [];
  return techId ? visits.filter((v) => String(v.technicianId) === String(techId)) : visits;
}

function scheduleStateFromResponse(data) {
  return {
    rows: scheduleRowsFromResponse(data).map((service) => ({
      ...service, visitCloseoutEnabled: service.visitCloseoutEnabled === true || data.visitCloseout === true,
    })),
    unfinishedPriorVisits: Array.isArray(data.unfinishedPriorVisits) ? data.unfinishedPriorVisits : [],
    rainChance: typeof data.rainChance === 'number' ? data.rainChance : null,
  };
}

// How often the visible page re-reads the route in the background.
const ROUTE_REFRESH_INTERVAL_MS = 60_000;

// fetchSchedule is also wired to event handlers, which pass an event or
// nothing; only the timed re-read passes `{ background: true }`.
const isBackgroundRead = (options) => options?.background === true;

// A timed re-read keeps the route on screen through a passing failure (no
// connection, a server error), never through a refusal (401/403): then the
// route and its customers leave the screen as on any other read.
const backgroundKeepsRoute = (background, result) => background && result.kind !== 'refused';

function refreshingRouteNotice(savedAt) {
  const time = formatSnapshotTime(savedAt);
  return `Refreshing your route — showing the copy saved${time ? ` at ${time}` : ''}.`;
}

function serviceTechnicianId(service) {
  return service?.technicianId || service?.technician_id || service?.tech_id || '';
}

import {
  serviceWindowLabel, groupServicesIntoStops, currentStopOf, findSelectedStop, resolveTrackingStop,
  findStopMember, resolveSelectedService, isStoredVisitGroupService, findTrackingNoticeForVisit,
  resolveAlertVisitTarget, quickMoveReasonForStop, visitActionService,
  TERMINAL_STATUSES as TERMINAL_STATUSES_VISIT,
} from './routeStops';
import useWavesBridgeCall from './useWavesBridgeCall';
import { buildArrivalAlertProps, ReadOnlyAlertVisitSheet } from './ArrivalAlertOverlay';

// The Tools tile for the truck check: present once the kit has been read.
// Kept out of the page component's decision count.
const toolGapsOf = (kit) => (kit ? kit.gaps : undefined);
function truckCheckTool(kit, onClick) {
  if (!kit) return [];
  return [{ label: 'Truck check', description: 'Confirm what is on your truck', icon: 'truck', onClick }];
}

function openStopMessagesSheet(openMessages, svc, isAdminRole) {
  const target = buildScheduleMessageTarget(svc, isAdminRole);
  if (!target) return;
  openMessages?.(target.customer, {
    layout: 'sheet',
    subtitle: target.subtitle,
    quickReplies: buildScheduleQuickReplies(target.greetingFirstName),
  });
}

function useTrackingCardActions({ stops, todayET, loading, scheduleError, routeNotice, pending, staffProfile, techRole, openQuickMove, openMessages, drivewayBridge, openFieldVisit }) {
  const routeLive = !loading && !scheduleError && !routeNotice;
  const isAdminRole = (staffProfile?.role || techRole) === 'admin';
  const ctxRef = useRef(null);
  ctxRef.current = { stops, todayET, routeLive, pending, isAdminRole };
  return useCallback((notice) => {
    const match = resolveTrackingStop(notice, ctxRef.current);
    if (!match) return null;
    const fresh = () => resolveTrackingStop(notice, ctxRef.current);
    const canMessage = Boolean(buildScheduleMessageTarget(match.service, ctxRef.current.isAdminRole));
    return {
      onQuickMove: () => { const live = fresh(); if (live) openQuickMove(live.service, 'running_late'); },
      onMessage: canMessage ? () => { const live = fresh(); if (live) openStopMessagesSheet(openMessages, live.service, ctxRef.current.isAdminRole); } : null,
      onEnRoute: match.canEnRoute ? () => { const live = fresh(); if (live?.canEnRoute) drivewayBridge.handleEnRoute(live.service.id); } : null,
      onOpenStop: () => { const live = fresh(); if (live) openFieldVisit(live.stop); },
    };
  }, [stops, todayET, routeLive, pending, isAdminRole, openQuickMove, openMessages, drivewayBridge, openFieldVisit]);
}

export default function TechHomePage({ section = 'today' }) {
  const fieldPortalClass = useFieldPortalClass();
  const navigate = useNavigate();
  const openMessages = useCustomerSms();
  const base = useTechBasePath();
  const { documentsAvailable = false, setNavigationBusy, staffProfile = null, techRole = null } = useOutletContext() || {};
  // Identity comes from the profile the shell verified; the stored copy is
  // only a fallback (a failed cache write can leave it missing or stale).
  const staff = staffProfile?.id ? staffProfile : getAdminUser();
  const staffIdForDevice = staff?.id ? String(staff.id) : '';
  const staffRef = useRef(staff);
  staffRef.current = staff;
  const [searchParams, setSearchParams] = useSearchParams();
  const selectedVisitKey = searchParams.get('visit');
  const alertVisitId = section === 'today' ? searchParams.get('alertVisit') : null;
  const closeAlertVisit = useCallback(() => {
    setSearchParams((params) => { params.delete('alertVisit'); return params; }, { replace: true });
  }, [setSearchParams]);
  // The inline schedule-change feed has loaded (TechScheduleChanges onReady).
  const [scheduleFeedReady, setScheduleFeedReady] = useState(false);
  const visitSearch = selectedVisitKey ? `?visit=${encodeURIComponent(selectedVisitKey)}` : '';
  const [recapRecoveryStore] = useState(() => ({ failedDrafts: new Map(), latestAttempts: new Map(), inFlightAttempts: new Map(), discardedMedia: new Set(), refreshServices: new Set(), nextAttempt: 0 }));
  const [recapRecoveryRevision, setRecapRecoveryRevision] = useState(0);
  const [remindersRefreshKey, setRemindersRefreshKey] = useState(0);
  const [remindersState, setRemindersState] = useState({ reminders: [], active: [], busyId: null, onStatusChange: null });
  const [editingReminder, setEditingReminder] = useState(null);
  const notifyRecapRecoveryChange = useCallback(() => setRecapRecoveryRevision((revision) => revision + 1), []);
  // Failed recap clips stay here while the visit sheet is closed: they hold
  // the reload of an out-of-date tab for as long as this page lives.
  useRecapRecoveryHold(recapRecoveryStore);
  // Last good route this device saw for this tech today (routeSnapshot.js).
  // Hydrated before the first fetch so a reopen in a dead zone shows the
  // saved stops at once instead of a spinner that ends in a red banner.
  const [initialSnapshot] = useState(() => loadRouteSnapshot({ techId: staff?.id, date: etDateString() }));
  const initialRoute = initialRouteFromSnapshot(initialSnapshot);
  const [schedule, setSchedule] = useState(initialRoute.rows);
  const [unfinishedPriorVisits, setUnfinishedPriorVisits] = useState(initialRoute.unfinishedPriorVisits);
  // '' while the route on screen is live; otherwise the sentence that tells
  // the tech they are looking at a saved copy (refreshing, or offline).
  const [routeNotice, setRouteNotice] = useState(() => (initialSnapshot ? refreshingRouteNotice(initialSnapshot.savedAt) : ''));
  // The tech's own Twilio line, if they hold one (GET /api/tech/line):
  // the brief panel's Call/Text then go through the line. Null = personal
  // phone links as before. Re-read with every schedule refresh (mount,
  // dispatch broadcast, retry): a line cleared or reassigned — or the gate
  // switched off — while the PWA stays open must bring the personal-phone
  // links back instead of buttons that only 409 (codex #4072 r3 P2). A
  // failed read keeps a KNOWN LINE (buttons that may 409 are the safe
  // side) but never a cached { line: null }: a line assigned since that
  // answer must not stay hidden behind the personal links, so the failure
  // falls back to `{ unknown: true }` — "line couldn't be checked", NO
  // contact links (never the personal phone on a lookup error, codex #4072
  // r5 + r14 P2); only an authoritative { line: null } shows the personal
  // links.
  const [techLine, setTechLine] = useState({ unknown: true });
  // Overlapping refreshes start overlapping lookups; only the NEWEST one
  // may set state — an older `{ line: null }` landing last would expose
  // the personal links after an assignment, an older assigned-line answer
  // would restore the buttons after a revoke (codex #4072 r9 P2).
  const lineLookupSeq = useRef(0);
  const fetchTechLine = useCallback(async () => {
    const seq = ++lineLookupSeq.current;
    try {
      const d = await techRequest('/tech/line');
      if (seq !== lineLookupSeq.current) return;
      setTechLine(d?.line ? d : null);
    } catch {
      if (seq !== lineLookupSeq.current) return;
      setTechLine((prev) => (prev?.line ? prev : { unknown: true }));
    }
  }, []);
  const [loading, setLoading] = useState(!initialSnapshot);
  // A route read is in flight. Separate from `loading` (which hides the
  // route): saved stops stay on screen while the retry controls are held,
  // so taps on a weak connection cannot stack schedule reads.
  const [refreshing, setRefreshing] = useState(false);
  const [scheduleError, setScheduleError] = useState('');
  const [showCreateProject, setShowCreateProject] = useState(false);
  const [createProjectHasPendingPhotos, setCreateProjectHasPendingPhotos] = useState(false);
  const [continueProjectId, setContinueProjectId] = useState(null);
  const [projectEditorDirty, setProjectEditorDirty] = useState(false);
  const [showProjectPicker, setShowProjectPicker] = useState(false);
  const [projectDefaults, setProjectDefaults] = useState(null);
  const [photoTarget, setPhotoTarget] = useState(null); // { id, customerName }
  const [paymentTarget, setPaymentTarget] = useState(null); // { service, invoiceId, amount }
  const [offlineOnSiteIds, setOfflineOnSiteIds] = useState(() => loadOfflineOnSiteIds({ techId: staff?.id, date: etDateString() }));
  const flushingOfflineOnSiteRef = useRef(false);
  const [zoneTarget, setZoneTarget] = useState(null); // schedule row → treatment-zone mapper open
  const [leadTarget, setLeadTarget] = useState(null);
  const [leadServiceType, setLeadServiceType] = useState('');
  // The estimate tool: its setup is read once for the workspace (null = off, nothing of it shows). The sheet's
  // `service` is the visit it opened from; `leadProspect` fills the flag form when the office must price it.
  const estimateSetup = useTechEstimateSetup();
  const [estimateTarget, setEstimateTarget] = useState(null);
  const [leadProspect, setLeadProspect] = useState(null);
  const [outcomeTarget, setOutcomeTarget] = useState(null);
  const [recapService, setRecapService] = useState(null);
  const [fastCompleteService, setFastCompleteService] = useState(null);
  const [treeShrubFastService, setTreeShrubFastService] = useState(null);
  const [lawnReserviceFastService, setLawnReserviceFastService] = useState(null);
  // The lawn visit's own sheet (GATE_LAWN_FAST_COMPLETE), as admin Dispatch
  // opens it: { service, catalog }. The sheet builds its planned rows (units,
  // stock) from the product catalog, so it opens with the catalog it was read
  // with (openLawnSheet below).
  const [lawnFast, setLawnFast] = useState(null);
  const lawnFastService = lawnFast?.service;
  // A saved Waves Assessment attempt, to retry or discard (assessmentRecoveryService).
  const [assessmentRecovery, setAssessmentRecovery] = useState(null);
  // The one-screen Fast Complete sheets (each null while closed).
  const fastSheets = [fastCompleteService, treeShrubFastService, lawnReserviceFastService, lawnFastService, assessmentRecovery];
  // The appointment details sheet (quick move, cancel, reschedule, price
  // edit) a Fast Complete sheet's Details pill opens (owner 2026-10-09):
  // the same sheet Dispatch opens, over the same /admin/schedule row.
  const [detailService, setDetailService] = useState(null);
  // Pin the alert sheet service only while nested Quick Move is open so background refreshes
  // cannot unmount RainOutSheet before or after a move warning renders.
  const [pinnedRainOutService, setPinnedRainOutService] = useState(null);
  // A sheet's Details pill, for the row the sheet opened on. None on an
  // off-route saved attempt's row (useSavedFastCompletions): it holds only the
  // visit id and summary, so the editor would show a blank note, and a note
  // typed there would replace the stored one.
  const detailsFor = (row) => (row?.fastCompletionRecoveryOnly ? undefined : () => setDetailService(row));
  // A fast sheet left mounted (suspended) behind the details sheet; plain
  // Close returns to it, a change to the visit closes it (owner 2026-10-09).
  const fastSheetBehindDetails = !!detailService && fastSheets.some(Boolean);
  const closeFastSheetsBehindDetails = useCallback(() => {
    setFastCompleteService(null);
    setTreeShrubFastService(null);
    setLawnReserviceFastService(null);
    setLawnFast(null);
    setAssessmentRecovery(null);
  }, []);
  const [enRouteState, setEnRouteState] = useState({ pendingId: null, message: '', isError: false });
  const [onSiteState, setOnSiteState] = useState({ pendingId: null, message: '', isError: false });
  const [rainOutModal, setRainOutModal] = useState(null);
  const openQuickMove = useCallback((service, initialReason) => setRainOutModal({ service, initialReason }), []);
  const closeQuickMove = useCallback(() => setRainOutModal(null), []);
  const [jobCardService, setJobCardService] = useState(null); // service object → job card open
  const [rainOutResult, setRainOutResult] = useState(''); // post-commit banner
  const [handoffs, setHandoffs] = useState([]); // stops handed to the customer to pick a day
  // The banner-clear timers (en route, on site, rain-out). Cleared on unmount,
  // so a late tick never sets state after the page is gone, a test's teardown
  // included (CI 2026-10-28: "window is not defined" from the on-site timer).
  const bannerTimers = useRef(new Set());
  const clearBannerLater = useCallback((clear, ms) => {
    const id = setTimeout(() => { bannerTimers.current.delete(id); clear(); }, ms);
    bannerTimers.current.add(id);
  }, []);
  useEffect(() => {
    const timers = bannerTimers.current;
    return () => { timers.forEach(clearTimeout); timers.clear(); };
  }, []);
  // Today's NWS rain chance (0-100|null) — rides the schedule payload.
  // GATE_VISIT_HOLD (the route feed's visitHold): the hold action shows on the visit sheet only while true.
  const [visitHold, setVisitHold] = useState(false);
  const [rainChance, setRainChance] = useState(() => (initialSnapshot ? scheduleStateFromResponse(initialSnapshot.data).rainChance : null));
  // Per-stop session cache of the open visit's two detail fetches
  // (estimate-source + visit-brief), keyed by the stop's primary service id.
  const [stopDetail, setStopDetail] = useState({});
  const visualServiceNotesEnabled = useFeatureFlag('visual_service_notes_enabled', false);
  const socialPostEnabled = useFeatureFlag('tech_social_enabled', false);
  // Truck check: the Tools tile and the Today card read this one status;
  // until it has been read, neither renders.
  const truckKit = useTruckKit();
  const recapCaptureEnabled = useFeatureFlag('pest-recap-v1', false);
  // The tech's station map: a station visit opens the sheet only once the
  // flag has loaded and is off (isTypedReportEligible).
  const stationMap = useFeatureFlagReady('station-map-v1');
  const stationMapOff = stationMapKnownOff(stationMap);
  // GATE_STATION_FAST_COMPLETE: with the map known ON, a termite or rodent bait
  // station visit also opens the sheet, which carries the station checks (as
  // on admin Dispatch).
  const stationSheetOn = stationMapKnownOn(stationMap);
  // The verified profile's name first: the timecard signature pre-fill must
  // not fall back to a stale or missing stored copy.
  const techName = staff?.name || getAdminDisplayName('Tech');
  // Login persists `waves_admin_user` as JSON ({ id, name, email, role }).
  // Use it to scope `schedule` to this tech's own jobs — /api/admin/schedule
  // returns the whole route board (not tech-filtered), so without this
  // guard nextStop could land on another tech's job and the En Route
  // POST would 403 server-side (tech-track.js ownership guard).
  const currentTechId = staff?.id || null;
  // The admin shell refreshes this from /admin/auth/me on every load, so the
  // stored role tracks the server; hiding is UX only — the estimate APIs
  // enforce owner-only server-side regardless.
  const currentRole = staff?.role || null;

  const scheduleSeq = useRef(0);
  // `{ background: true }` is the timed re-read: it leaves the button and the
  // line lookup alone, and a failed read keeps the route on screen. Other
  // callers pass nothing (some are used as event handlers).
  const fetchSchedule = useCallback(async (options) => {
    const background = isBackgroundRead(options);
    const seq = ++scheduleSeq.current;
    // Runs alongside the schedule read but never gates it: the route must
    // render even when the line lookup hangs on a poor connection (codex
    // #4072 r8 P2). The first render cannot show the personal-phone links
    // while the answer is in flight — the initial `{ unknown: true }` hides
    // every contact link until the lookup succeeds (r4 / r5 P2s).
    if (!background) { setRefreshing(true); fetchTechLine(); }
    const today = etDateString();
    const techId = staffRef.current?.id || null;
    // A request that hangs in a dead zone must not hold the page: cut it
    // off and fall back to the saved route (below) instead.
    const abort = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = abort ? setTimeout(() => abort.abort(), ROUTE_FETCH_TIMEOUT_MS) : null;
    const token = getAdminAuthToken();
    // A reply that lands after this login ended (logout here or in another
    // tab, a different login since) must not write the route back to the
    // device or onto the screen.
    const sessionEnded = () => getAdminAuthToken() !== token;
    try {
      const result = await readRoute(today, token, abort?.signal);
      // The server refused this login's route: the saved copy and offline
      // pass go now (the session guard ends a 401'd session). Skipped when
      // another login has taken over since the request left.
      if (result.kind === 'refused' && !sessionEnded()) clearStaffDeviceData();
      if (seq !== scheduleSeq.current || sessionEnded()) return;
      if (result.kind === 'live') {
        const next = scheduleStateFromResponse(result.data);
        setScheduleError(''); setRouteNotice(''); setSchedule(next.rows); setUnfinishedPriorVisits(next.unfinishedPriorVisits); setRainChance(next.rainChance);
        setVisitHold(result.data?.visitHold === true);
        // Keep only this tech's own stops on the device: the board payload
        // carries every tech's route, and the saved copy needs just the rows
        // this page would render for this login.
        saveRouteSnapshot({ techId, date: today, data: {
          visitCloseout: result.data?.visitCloseout === true, rainChance: next.rainChance,
          unfinishedPriorVisits: filterPriorVisitsForTech(next.unfinishedPriorVisits, techId),
          services: scheduleRowsFromResponse(result.data).filter((s) => String(serviceTechnicianId(s)) === String(techId)),
        } });
        // Live signal confirmed: replay any queued offline "On site" taps.
        if (techId && loadOfflineOnSiteIds({ techId, date: today }).length > 0 && !flushingOfflineOnSiteRef.current) {
          flushingOfflineOnSiteRef.current = true;
          void replayOfflineOnSite({ apiBase: API, token, techId, date: today })
            .then(({ synced, remaining }) => {
              if (!sessionEnded()) {
                setOfflineOnSiteIds(remaining);
                if (synced > 0) void fetchSchedule({ background: true });
              }
            })
            .finally(() => { flushingOfflineOnSiteRef.current = false; });
        }
        // The fresh rows, for a caller that needs one visit's current row
        // (Details → Access after a gate code change). Every other path
        // answers nothing.
        return next.rows;
      }
      console.error('Failed to fetch schedule:', result.kind, result.message || '');
      // A timed re-read that fails for a moment keeps the route already on
      // screen; the tech's own Refresh or the next timed read shows a real
      // error (backgroundKeepsRoute).
      if (backgroundKeepsRoute(background, result)) return;
      // Offline fallback: the last good route this tech loaded today, read
      // fresh each time (another tab or a later login may have replaced it).
      // A server answer of any kind keeps the saved copy hidden behind the
      // real error.
      const snapshot = result.kind === 'offline' ? loadRouteSnapshot({ techId, date: today }) : null;
      if (snapshot) {
        const saved = scheduleStateFromResponse(snapshot.data);
        setSchedule(saved.rows); setUnfinishedPriorVisits(saved.unfinishedPriorVisits); setRainChance(saved.rainChance);
        setScheduleError('');
        setRouteNotice(savedRouteNotice(snapshot.savedAt));
      } else {
        // The server answered (or there is nothing saved): drop any copy
        // hydrated at mount so stale stops never sit under a real error.
        setSchedule([]);
        setRainChance(null);
        setRouteNotice('');
        setScheduleError(result.kind === 'offline' ? 'Your route could not be loaded (no connection).' : result.message);
      }
    } finally {
      if (timer) clearTimeout(timer);
      if (seq === scheduleSeq.current) { setLoading(false); setRefreshing(false); }
    }
  }, [fetchTechLine]);
  // A route refresh (the button, or a dispatch job update) re-reads the
  // truck kit too, so a stop added mid-day shows its missing-tool line.
  const refreshRoute = useCallback(() => { fetchSchedule(); truckKit.reload(); setRemindersRefreshKey((k) => k + 1); }, [fetchSchedule, truckKit.reload]);

  // Office and customer moves send no socket event, so re-read the route
  // every minute while the page is visible, and on resume. Starts after the
  // first load so it can never replace that read, and skips while a Refresh
  // or status tap is still reading: a newer read would discard its answer.
  const backgroundRouteRead = useCallback(() => (refreshing ? undefined : fetchSchedule({ background: true })), [fetchSchedule, refreshing]);
  useVisiblePageRefresh(backgroundRouteRead, { intervalMs: ROUTE_REFRESH_INTERVAL_MS, enabled: !loading });

  // Recap clips kept on this device past the draft retention window are
  // abandoned (the visit left the route): sweep them here, since a tech who
  // stays in this page never runs the admin schedule's full sweep.
  useEffect(() => { pruneRecapClipDrafts().catch(() => {}); }, []);

  useEffect(() => {
    fetchSchedule();
    // Unmount (logout navigates away) orphans any read still in flight so
    // it can neither set state nor save the route afterwards.
    return () => { scheduleSeq.current += 1; };
  }, [fetchSchedule]);

  // Mark En Route — POST /api/tech/services/:id/en-route. The server
  // owns the source-status gate (pending/confirmed/rescheduled, plus
  // an idempotent en_route re-tap) and broadcasts dispatch:job_update
  // post-commit, which our socket listener catches to refetch the
  // schedule. We don't need to mutate `schedule` here.
  //
  // Errors we surface inline rather than a global toast:
  //   - 403 (not assigned)            — defensive; routing prevents this
  //   - 404 (service vanished)        — race window during cancellation
  //   - 409 (terminal status / drift) — the server message is already
  //                                     user-friendly ("Cannot mark
  //                                     en-route from status 'completed'")
  // Success message auto-clears after 3s; the schedule refresh from
  // the broadcast typically replaces "Pending" with "En route" in the
  // status pill before the timeout fires.
  const handleEnRoute = useCallback(async (serviceId) => {
    if (!serviceId || enRouteState.pendingId) return;
    setEnRouteState({ pendingId: serviceId, message: '', isError: false });
    try {
      const phoneLocation = await captureEnRoutePhoneLocation();
      const token = getAdminAuthToken();
      const res = await fetch(`${API}/api/tech/services/${serviceId}/en-route`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          ...(phoneLocation ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(phoneLocation ? { body: JSON.stringify({ phoneLocation }) } : {}),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      const msg = data.alreadyEnRoute ? 'Already en route' : 'Marked en route';
      setEnRouteState({ pendingId: null, serviceId, message: msg, isError: false });
      // Belt + suspenders refresh: the dispatch:job_update broadcast
      // is the primary path, but if the socket is mid-reconnect the
      // event can be missed, leaving the card stale. A retry then
      // hits the idempotent alreadyEnRoute branch on the server,
      // which does NOT re-broadcast (no status transition occurred),
      // so the stale card would persist until a manual reload. An
      // explicit fetch closes that drift window.
      fetchSchedule();
      clearBannerLater(() => setEnRouteState((s) => s.message === msg ? { pendingId: null, message: '', isError: false } : s), 3000);
    } catch (err) {
      setEnRouteState({ pendingId: null, serviceId, message: err.message || 'Failed to mark en route', isError: true });
    }
  }, [enRouteState.pendingId, fetchSchedule, clearBannerLater]);

  const flushOfflineOnSite = useCallback(async ({ refreshOnSync = true } = {}) => {
    if (flushingOfflineOnSiteRef.current) return;
    const techId = staffRef.current?.id || null;
    const token = getAdminAuthToken();
    const today = etDateString();
    if (!techId || !token) return;
    const queued = loadOfflineOnSiteIds({ techId, date: today });
    if (!queued.length) {
      setOfflineOnSiteIds([]);
      return;
    }
    flushingOfflineOnSiteRef.current = true;
    try {
      const { synced, remaining } = await replayOfflineOnSite({ apiBase: API, token, techId, date: today });
      setOfflineOnSiteIds(remaining);
      if (synced > 0 && refreshOnSync) fetchSchedule({ background: true });
    } finally {
      flushingOfflineOnSiteRef.current = false;
    }
  }, [fetchSchedule]);

  useEffect(() => {
    const onOnline = () => { void flushOfflineOnSite({ refreshOnSync: true }); };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [flushOfflineOnSite]);

  const handleOnSite = useCallback(async (serviceId) => {
    if (!serviceId || onSiteState.pendingId) return;
    setOnSiteState({ pendingId: serviceId, message: '', isError: false });
    const techId = staffRef.current?.id || null;
    const today = etDateString();
    try {
      const token = getAdminAuthToken();
      const res = await fetch(`${API}/api/tech/services/${serviceId}/on-site`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      if (techId) setOfflineOnSiteIds(removeOfflineOnSite({ techId, date: today, serviceId }).ids);
      const msg = data.alreadyOnSite ? 'Already marked on site' : 'Marked on site';
      setOnSiteState({ pendingId: null, serviceId, message: msg, isError: false });
      fetchSchedule();
      clearBannerLater(() => setOnSiteState((s) => s.message === msg ? { pendingId: null, message: '', isError: false } : s), 3000);
    } catch (err) {
      if (techId && isOfflineNetworkError(err)) {
        const queued = queueOfflineOnSite({ techId, date: today, serviceId });
        setOfflineOnSiteIds(queued.ids);
        setOnSiteState({
          pendingId: null,
          serviceId,
          message: queued.saved
            ? 'Saved on site offline — will sync when signal returns'
            : 'No connection and device storage is full or blocked — tap On site again when signal returns.',
          isError: !queued.saved,
        });
        return;
      }
      setOnSiteState({ pendingId: null, serviceId, message: err.message || 'Failed to mark on site', isError: true });
    }
  }, [fetchSchedule, onSiteState.pendingId, clearBannerLater]);

  // Live updates via Socket.io. With GATE_TECH_LOGIN_PRIVACY on, a tech JWT
  // joins a room of its own (tech:<id>, server/sockets/index.js), not the
  // office-wide dispatch:admins room. The server sends that room a
  // dispatch:job_update ping, ids and status only, for this tech's own visits
  // (a reassignment pings the old and the new tech), and a payload-free ping
  // when it cannot tell whose visit changed. Gate off: the old shared room
  // and full payload. We read neither payload. On any
  // event we refetch the schedule — refresh shape is simpler than
  // merging a narrow broadcast payload into our full row shape, and
  // a same-tab "Mark En Route" tap doesn't double-render because
  // we already setSchedule from its response.
  //
  // Filtering by tech_id on the client is possible (broadcast carries
  // it), but reassignment FROM this tech to another would carry the
  // NEW tech's id and we'd miss the un-assignment. Refetch
  // unconditionally — cheap, correct.
  //
  // Cleanup: socket.off + socket.disconnect on unmount, matching the
  // pattern in useDispatchAlerts / useDispatchBoard / TrackPage.
  // Either alone leaks on every navigation away from the tech home.
  const [socketAuthEpoch, setSocketAuthEpoch] = useState(0);
  useEffect(() => subscribeAdminTokenRefresh(() => setSocketAuthEpoch((n) => n + 1)), []);

  useEffect(() => {
    const token = getAdminAuthToken();
    if (!token) return undefined;
    const origin = socketOrigin();
    const opts = { auth: { token }, transports: ['websocket', 'polling'], reconnection: true };
    const socket = origin ? io(origin, opts) : io(opts);

    function handleJobUpdate() {
      refreshRoute();
    }
    const unbindTokenExpiry = bindStaffSocketTokenExpiry(socket, token);
    socket.on('dispatch:job_update', handleJobUpdate);

    return () => {
      unbindTokenExpiry();
      socket.off('dispatch:job_update', handleJobUpdate);
      socket.disconnect();
    };
  }, [refreshRoute, socketAuthEpoch]);

  // Scope to this tech's own jobs. /api/admin/schedule returns the
  // entire dispatch board, so nextStop, counts, and the Today's
  // Services list all need filtering before they're consumed.
  const myServices = currentTechId
    ? applyOfflineOnSite(
      schedule.filter((s) => String(serviceTechnicianId(s)) === String(currentTechId)),
      offlineOnSiteIds,
    )
    : [];
  // This device's saved Fast Complete attempts (useSavedFastCompletions).
  const saved = useSavedFastCompletions({
    operatorId: staffIdForDevice,
    schedule,
    openSheets: fastSheets,
  });
  // "Next Stop" = first non-terminal service in the day's route.
  // Skipping past completed/skipped/cancelled/no_show means a tech with
  // an earlier dead job (skipped or no-showed) sees the actual upcoming
  // pending one, not the dead row. on_site / en_route still show — they
  // ARE the current focus, the En Route CTA is disabled there because the
  // server's PRE_EN_ROUTE gate rejects those.
  // Visit groups (visit-group-scope.md §3): rows sharing a visit are ONE
  // stop — one card, one En Route / On Site tap (the server fans out to the
  // siblings). Ungrouped rows are their own stop, exactly as before.
  const stops = groupServicesIntoStops(myServices);
  const selectedVisit = findSelectedStop(stops, selectedVisitKey);
  const selectedTargetService = resolveSelectedService(selectedVisit, selectedVisitKey);
  // The stop the tech is at: of the stops on site, the one arrived at last.
  const fieldNextStop = currentStopOf(stops);
  // Reconcile FORWARD to the most advanced live member (codex r4): a sibling
  // that an admin/GPS signal already put on site pulls the whole stop to
  // on_site; the server's on-site path accepts an en_route primary.
  const handleSyncStop = (stop) => {
    if (!stop) return;
    const live = stop.services.filter((s) => !TERMINAL_STATUSES_VISIT.has(s.status));
    const target = live.some((s) => s.status === 'on_site') ? 'on_site'
      : live.some((s) => s.status === 'en_route') ? 'en_route' : null;
    if (target === 'on_site') handleOnSite(stop.primary.id);
    else if (target === 'en_route') handleEnRoute(stop.primary.id);
  };
  // Visit Brief detail loader — one estimate-source + one visit-brief
  // fetch per MEMBER service of the stop (grouped siblings keep their own
  // line-scoped history and possibly separate estimate provenance),
  // cached for the session under the stop's primary id. Partial success
  // preserves each previously loaded section and exposes Retry. A 404
  // (ownership filter / older stop) reads as
  // "nothing linked", not an error.
  const stopDetailSeq = useRef(new Map());
  const loadStopDetail = useCallback(async (stop) => {
    const key = stop.primary.id;
    const seq = (stopDetailSeq.current.get(key) || 0) + 1;
    stopDetailSeq.current.set(key, seq);
    // A refresh keeps the previous data visible while it fetches — codes
    // and money must not flicker away on reopen.
    setStopDetail((d) => ({
      ...d,
      [key]: { status: 'loading', byService: d[key]?.byService || {} },
    }));
    const soft = (path) => techRequest(path).catch((err) => {
      if (/not found/i.test(err?.message || '')) return null;
      throw err;
    });
    const results = await Promise.allSettled(stop.services.flatMap((s) => [
      soft(`/admin/schedule/${s.id}/estimate-source`).then((v) => ['estimate', s.id, v]),
      soft(`/admin/schedule/${s.id}/visit-brief`).then((v) => ['brief', s.id, v]),
    ]));
    const byService = {};
    let fulfilled = 0;
    for (const r of results) {
      if (r.status !== 'fulfilled') continue;
      fulfilled += 1;
      const [kind, id, value] = r.value;
      byService[id] = { ...byService[id], [kind]: value };
    }
    setStopDetail((d) => {
      if (stopDetailSeq.current.get(key) !== seq) return d;
      return {
        ...d,
        [key]: {
          status: fulfilled === results.length ? 'ready' : 'error',
          byService: Object.fromEntries(stop.services.map(({ id }) => [id, {
            ...d[key]?.byService?.[id], ...byService[id],
          }])),
        },
      };
    });
  }, []);
  // Which stop's brief has an own-line text or bridge in flight. Tracked
  // at the list level, not per row: the accordion shows ONE stop, so a
  // sibling header would otherwise swap the expanded stop and unmount the
  // busy panel — letting the action go out twice, and clearing the bridge
  // lock timer before it could release (codex #4072 r19 P2). No header
  // moves the accordion until the action settles.
  const [busyStopId, setBusyStopId] = useState(null);
  // A Reply sending from a Today text card (TechNoticeFeed) holds navigation the same way.
  const [noticeReplySending, setNoticeReplySending] = useState(false);
  const [callBridgeBusy, setCallBridgeBusy] = useState(false);
  const [trackingFeed, setTrackingFeed] = useState({ notices: [], dismiss: null, loaded: false, error: false, refresh: null });
  const [alertFeedPending, setAlertFeedPending] = useState(false);
  const trackingRefreshRef = useRef(null);
  trackingRefreshRef.current = trackingFeed.refresh;
  useEffect(() => {
    if (!alertVisitId || !trackingRefreshRef.current) return undefined;
    let active = true;
    setAlertFeedPending(true);
    Promise.resolve(trackingRefreshRef.current()).finally(() => {
      if (active) setAlertFeedPending(false);
    });
    return () => { active = false; };
  }, [alertVisitId]);
  const callBridge = useWavesBridgeCall({ techLine, request: techRequest, onBusyChange: setCallBridgeBusy });
  const todayET = etDateString();
  const routeLive = !loading && !scheduleError && !routeNotice;
  const routePending = Boolean(busyStopId || enRouteState.pendingId || onSiteState.pendingId || noticeReplySending);
  const alertTarget = alertVisitId
    ? resolveAlertVisitTarget(alertVisitId, { stops, notices: trackingFeed.notices, todayET, routeLive, pending: routePending, feedError: trackingFeed.error })
    : null;
  const navigationBusy = Boolean(
    routePending || callBridgeBusy || Boolean(detailService) || Boolean(pinnedRainOutService) || alertTarget?.status === 'ready'
      || fastSheets.some(Boolean) || createProjectHasPendingPhotos || projectEditorDirty
  );
  useLayoutEffect(() => {
    setNavigationBusy?.(navigationBusy);
    return () => setNavigationBusy?.(false);
  }, [navigationBusy, setNavigationBusy]);
  const onStopBusyChange = useCallback((stop, busy) => {
    setBusyStopId((cur) => (busy ? stop.primary.id : (cur === stop.primary.id ? null : cur)));
  }, []);
  useEffect(() => {
    if (section === 'today' && selectedVisit && !scheduleError) void loadStopDetail(selectedVisit);
  }, [section, selectedVisitKey, schedule, scheduleError, loadStopDetail]);

  const openProjectForService = useCallback((service) => {
    setCreateProjectHasPendingPhotos(false);
    setProjectDefaults(service ? {
      customerId: service.customer_id || service.customerId || '',
      customerLabel: service.customer_name || service.customerName || '',
      scheduledServiceId: service.id || '',
      // The visit's own calendar date, NOT "today at tap time": the day-view
      // payload is camelCase (scheduledDate, already 'YYYY-MM-DD'), so the
      // old snake_case read always fell through to etDateString() and a
      // report opened after midnight for yesterday's route stamped the wrong
      // inspection date. slice(0,10) also guards a raw ISO-serialized DATE
      // column from an alternate payload shape.
      projectDate: String(service.scheduledDate || service.scheduled_date || '').slice(0, 10) || etDateString(),
      // The WDO line's own net price (never the pre-discount base, never a
      // multi-service group total) — see wdoFeeSeedFromVisit.
      visitPrice: wdoFeeSeedFromVisit(service),
      // The linked service's own profile picks the project type (same as the
      // DispatchPageV2 path) — the explicit allowedProjectTypes override also
      // keeps project_required keys creatable after their project type became
      // appointment-managed for OTHER (cut-over) services.
      projectType: service.completionProfile?.projectType || '',
    } : {});
    setShowCreateProject(true);
  }, []);
  // A visit whose report already exists (linkedProject rides the schedule
  // payload) CONTINUES that report in place — re-opening the create form
  // would mint a duplicate project for the same visit.
  // Mirrors ProjectDetail's dirty state so editor and browser navigation
  // cannot silently discard report edits.
  const closeProjectEditor = useCallback(() => {
    if (projectEditorDirty && !confirm('Discard unsaved report edits?')) return;
    setProjectEditorDirty(false);
    setContinueProjectId(null);
    fetchSchedule();
  }, [fetchSchedule, projectEditorDirty]);
  const [projectTypesRegistry, setProjectTypesRegistry] = useState(null);
  useEffect(() => {
    if (!continueProjectId || projectTypesRegistry) return;
    fetch(`${API}/api/admin/projects/types`, {
      headers: { Authorization: `Bearer ${getAdminAuthToken()}` },
    })
      .then((r) => r.json())
      .then((d) => setProjectTypesRegistry(d.types || {}))
      .catch(() => setProjectTypesRegistry({}));
  }, [continueProjectId, projectTypesRegistry]);
  const openProjectOrContinue = useCallback((service) => {
    // Terminal guard (Codex P1 + r3, stricter than DispatchPageV2's
    // projectCompletionIsClosed on purpose): a completed visit, a closed
    // report, or a SENT report is a delivered customer-facing compliance
    // record — the field portal must not reopen it for editing. Admin
    // corrections go through the Jobs page / dispatch.
    const linkedStatus = service?.linkedProject?.status;
    if (linkedStatus === 'closed' || linkedStatus === 'sent' || service?.status === 'completed') return;
    if (service?.linkedProject?.id) {
      setProjectEditorDirty(false);
      setContinueProjectId(service.linkedProject.id);
      return;
    }
    openProjectForService(service);
  }, [openProjectForService]);
  // The lawn visit sheet opens at once, and reads the product catalog at the
  // tap (Dispatch passes the one it read with the route). The sheet holds its
  // form until the catalog arrives (its planned rows take units and stock from
  // it), and says so when the read fails. Its saved-attempt view needs no
  // catalog, so a same-key retry or a discard never waits on one.
  const openLawnSheet = useCallback((service) => {
    const open = { service, catalog: null, catalogError: '' };
    setLawnFast(open);
    techRequest('/admin/dispatch/products/catalog')
      .then((data) => (Array.isArray(data?.products) ? { catalog: data.products } : null))
      .catch(() => null)
      // Only onto the sheet this tap opened: not one closed or opened since.
      .then((read) => setLawnFast((current) => (current === open
        ? { ...open, ...(read || { catalogError: LAWN_CATALOG_ERROR }) }
        : current)));
  }, []);
  // The one-screen sheet admin Dispatch's own decision picks for a visit
  // (fastCompleteSheetFor, in handleComplete), opened on this page: the lawn
  // re-service, tree & shrub and lawn sheets, then the report-flow sheet (a
  // lane visit, or a typed visit the reader reads, with the station checks
  // under GATE_STATION_FAST_COMPLETE). The Waves Assessment's sheet is only
  // on Dispatch: its link asks Dispatch to open the visit as its Complete
  // button does. No sheet: the Dispatch completion form.
  const openDispatchChoice = useCallback((service) => {
    const kind = fastCompleteSheetFor(service, { stationMapOff, stationSheetOn });
    const open = {
      lawn_reservice: setLawnReserviceFastService, tree_shrub: setTreeShrubFastService, lawn: openLawnSheet, pest: setFastCompleteService,
    }[kind];
    if (open) open(service);
    else openTypedCompletion(service, { sheet: kind === 'assessment' });
  }, [stationMapOff, stationSheetOn, openLawnSheet]);
  // A visit that is neither typed nor pest control, routed as admin Dispatch
  // routes it (handleComplete): a visit that completes through a project opens
  // the project editor; any other takes Dispatch's own choice above. The
  // project editor is only for a project-backed visit: for any other, it made
  // a project, not the visit's own record.
  const openUntypedVisit = useCallback((service) => {
    if (isProjectBackedCompletion(service)) openProjectOrContinue(service);
    else openDispatchChoice(service);
  }, [openProjectOrContinue, openDispatchChoice]);
  // A sent or closed linked report ends only a visit that completes through
  // its project (isProjectBackedCompletion, as Dispatch asks it): a service-
  // report visit with a leftover legacy project still opens its own sheet or
  // form.
  const projectServices = withSavedCompletions((selectedVisitKey ? (selectedVisit?.services || []) : myServices).filter((service) => (
    !!service.visitCloseoutPacket || recordlessVisitNeedsCloseout(service)
    || saved.serviceIds.has(String(service.id))
    || (!TERMINAL_STATUSES_VISIT.has(service.status) && !projectReportClosed(service))
  )), { saved, myServices, scheduleError, selectedVisitKey });
  // Shared by every entry point that would otherwise call setRecapService
  // directly: a pest re-service under the gate opens the one-screen Fast
  // Complete sheet instead of the full recap modal. Everything else routes
  // exactly as before.
  const openPestCompletion = useCallback((service) => {
    // A lane visit filed under pest control still opens as its lane.
    if (isLaneReportEligible(service) || isFastCompleteReportEligible(service) || isReserviceFastCompleteEligible(service)) setFastCompleteService(service);
    else setRecapService(service);
  }, []);
  // A typed visit or a whole-visit closeout, in admin Dispatch's order
  // (handleComplete): a closeout or a project-backed visit takes the Dispatch
  // deep link, which handles those first; any other takes Dispatch's own
  // choice (openDispatchChoice).
  const openTypedVisit = useCallback((service) => {
    if (closesOutAsVisit(service) || isProjectBackedCompletion(service)) openTypedCompletion(service);
    else openDispatchChoice(service);
  }, [openDispatchChoice]);
  // A saved attempt on this device opens the sheet that made it, before any
  // normal eligibility decision: a successful /complete may already have made
  // the row terminal while its saved body still needs the same-key retry.
  const { resolveTap } = saved;
  const openServiceReport = useCallback(async (service) => {
    const tap = await resolveTap(service);
    if (!tap) return;
    if (tap.kind) {
      const savedSheet = {
        tree_shrub: setTreeShrubFastService, lawn_reservice: setLawnReserviceFastService, lawn_visit: openLawnSheet,
        assessment: setAssessmentRecovery,
      }[tap.kind] || setFastCompleteService;
      savedSheet({ ...service, fastCompletionRecoveryReportFlow: tap.kind === 'report' });
      return;
    }
    if (TERMINAL_STATUSES_VISIT.has(service.status) && !service.visitCloseoutPacket && !recordlessVisitNeedsCloseout(service)) return;
    // Same routing for the row, the picker and the quick action: a cut-over
    // typed job must not open CreateProjectModal.
    if (usesDispatchCompletion(service)) openTypedVisit(service);
    else if (isPestControlService(service)) openPestCompletion(service);
    else openUntypedVisit(service);
  }, [resolveTap, openLawnSheet, openTypedVisit, openPestCompletion, openUntypedVisit]); const openAddonSpotFlag = useAddonSpotFlagOpener({ savedIds: saved.serviceIds, stationMapOff, stationSheetOn, openLawnSheet, setFastCompleteService, setTreeShrubFastService, setLeadServiceType, setLeadTarget });
  const drivewayBridge = useDrivewaySheetBridge({
    stops,
    operatorId: staffIdForDevice,
    request: sheetRequest,
    rawHandleEnRoute: handleEnRoute,
    openServiceReport,
    clearActiveSheets: closeFastSheetsBehindDetails,
    fetchSchedule,
  });
  const backgroundHoldsStrip = (
    <BackgroundHoldStrip holds={drivewayBridge.holds} onOpenService={drivewayBridge.reopenHeldService} onCancelHold={drivewayBridge.cancelHold} cancellingId={drivewayBridge.cancellingId} />
  );
  const { rescanIfUnread } = saved;
  const handleProjectQuickAction = useCallback(() => {
    rescanIfUnread();
    // With nothing to open, a tap after a failed read only scans again.
    if (projectServices.length === 0) return;
    if (projectServices.length === 1) { openServiceReport(projectServices[0]); return; }
    setShowProjectPicker(true);
  }, [projectServices, openServiceReport, rescanIfUnread]);
  useCloseStopVoiceCommand(handleProjectQuickAction);

  const openFieldVisit = (stop, exactService = null, { force = false } = {}) => {
    if (!force && navigationBusy) return;
    const key = exactService?.id ? `row:${exactService.id}` : stop.key;
    navigate(`${base}?visit=${encodeURIComponent(key)}`);
  };
  const closeFieldVisit = () => {
    if (navigationBusy) return;
    setSearchParams((params) => { params.delete('visit'); return params; });
  };
  const fieldTools = [
    { label: 'Protocols', description: 'Mix amounts, safety rules, and full SOPs', icon: 'reference', onClick: () => navigate(`${base}/reference${visitSearch}`) },
    { label: 'ID guide and scripts', description: 'Pest ID photos, customer scripts, and equipment checklists', icon: 'protocol', onClick: () => navigate(`${base}/protocols${visitSearch}`) },
    ...truckCheckTool(truckKit.data, () => navigate(`${base}/truck-check${visitSearch}`)),
    { label: 'Lawn Diagnostic', description: 'Inspect and document lawn conditions', icon: 'lawn', onClick: () => navigate(`${base}/lawn-diagnostic${visitSearch}`) },
    projectReportTool({ saved, projectServices, loading, onClick: handleProjectQuickAction }),
    ...(estimateSetup ? [{ label: 'Estimates', description: 'Quote a customer or a new person, and see your estimates', icon: 'estimate', onClick: () => setEstimateTarget({ service: null }) }] : []),
    ...(currentRole === 'admin' ? [{ label: 'Field Estimator', description: 'Create an estimate in the office pipeline', icon: 'estimate', onClick: () => navigate(`${base}/estimate`) }] : []),
    ...(socialPostEnabled ? [{ label: 'Social Post', description: 'Prepare field photos for a post', icon: 'social', onClick: () => navigate(`${base}/social-post${visitSearch}`) }] : []),
  ];
  const isAdminRole = (staffProfile?.role || techRole || staff?.role) === 'admin';
  const resolveTrackingActions = useTrackingCardActions({ stops, todayET, loading, scheduleError, routeNotice, pending: routePending, staffProfile, techRole, openQuickMove, openMessages, drivewayBridge, openFieldVisit });
  const readyAlertFor = (visitId) => {
    const res = visitId ? resolveAlertVisitTarget(visitId, { stops, notices: trackingFeed.notices, todayET, routeLive, pending: routePending }) : null;
    return res?.status === 'ready' ? res : null;
  };
  const selectedReadyAlert = readyAlertFor(selectedTargetService?.id);
  const activeSheetService = detailService || (alertTarget?.status === 'ready' ? alertTarget.service : pinnedRainOutService);
  const activeSheetStop = activeSheetService ? findStopMember(stops, activeSheetService.id)?.stop : null;
  const activeSheetAlertTarget = detailService
    ? (findTrackingNoticeForVisit(trackingFeed.notices, detailService.id)
      ? resolveAlertVisitTarget(detailService.id, { stops, notices: trackingFeed.notices, todayET, routeLive, pending: routePending })
      : null)
    : alertTarget;
  const closeActiveDetailSheet = () => {
    setPinnedRainOutService(null);
    if (detailService) {
      if (alertVisitId && String(detailService.id) === String(alertVisitId)) closeAlertVisit();
      setDetailService(null);
    } else if (alertVisitId) {
      closeAlertVisit();
    }
  };
  const activeArrivalAlert = buildArrivalAlertProps({
    target: activeSheetAlertTarget,
    isAdminRole,
    callBridge,
    onClose: closeActiveDetailSheet,
    onQuickMove: openQuickMove,
    onMessage: (svc) => openStopMessagesSheet(openMessages, svc, isAdminRole),
    onEnRoute: (id) => drivewayBridge.handleEnRoute(id),
    onOpenFullStop: (stop, svc) => openFieldVisit(stop, svc, { force: true }),
    onDismissNotice: trackingFeed.dismiss,
  });
  const techInlineReminders = computeTechInlineReminders({ active: remindersState.active, date: todayET, stops, staff, loading, error: scheduleError });
  return (
    <div style={{ margin: '0 auto' }}>
      <TechNoticeFeed
        // The field workspace's Today overview shows schedule changes in the
        // page (TechScheduleChanges) once its feed has loaded; a feed that has
        // not loaded keeps the visit cards in the flow (pre-push audit P1,
        // Codex #5786 P2). The cards sit in the page on Today; on Tools, More
        // and an open visit only the arrival cards float and one line points
        // to Today (owner 2026-10-05).
        inlineScheduleChanges={section === 'today' && !selectedVisitKey && scheduleFeedReady}
        placement={section === 'today' && !selectedVisitKey ? 'page' : 'elsewhere'}
        navigationBusy={navigationBusy}
        // A text card's Reply sends from the tech's own line; a send in flight holds navigation.
        techLine={techLine}
        request={techRequest}
        onReplySending={setNoticeReplySending}
        resolveTrackingActions={resolveTrackingActions}
        onTrackingNoticesChange={setTrackingFeed}
        onStormReview={(payload) => {
          const svc = myServices.find((s) => String(s.id) === String(payload.job_id));
          openQuickMove(svc || { id: payload.job_id, customer_name: payload.city ? `${payload.city} stop` : 'Upcoming stop', service_type: payload.service_type || null }, 'weather_rain');
        }}
      />
        <TechFieldHome
          section={section} stops={stops} nextStop={fieldNextStop} inlineReminders={techInlineReminders.inline}
          onReminderStatusChange={remindersState.onStatusChange} onEditReminder={setEditingReminder} reminderBusyId={remindersState.busyId}
          loading={loading} refreshing={refreshing} error={scheduleError} notice={[routeNotice, saved.readNotice].filter(Boolean).join(' ')} rainChance={rainChance}
          onRetry={refreshRoute} onOpen={openFieldVisit} busy={navigationBusy} tools={fieldTools} followThrough={<TechFollowThroughCards />}
          handoffCards={handoffs.length > 0 ? <HandoffCards cards={handoffs} onDismiss={(id) => setHandoffs((prev) => prev.filter((h) => h.id !== id))} /> : null}
          scheduleChanges={<TechScheduleChanges canOpenDispatch={techRole === 'admin'} onReady={setScheduleFeedReady} />}
          reminders={<CalendarRemindersStrip date={todayET} role={techRole} staff={staff} refreshKey={remindersRefreshKey} inlineIds={techInlineReminders.inlineIds} onRemindersChange={setRemindersState} onMutate={() => refreshRoute()} onEdit={setEditingReminder} request={sheetRequest} />}
          backgroundHolds={backgroundHoldsStrip} unfinishedPriorVisits={filterPriorVisitsForTech(unfinishedPriorVisits, currentTechId)} heldVisits={techRole === 'admin' ? <TechHeldVisits /> : null}
          timeClock={<><TechTimeTrackingCard nextStop={fieldNextStop?.primary} /><TechMyHoursCard /></>}
          truckCheck={<TechTruckCheckCard kit={truckKit.data} base={base} visitSearch={visitSearch} />} toolGaps={toolGapsOf(truckKit.data)}
          onboarding={<OnboardingCard available={documentsAvailable} base={base} visitSearch={visitSearch} />}
          timekeeping={<>
            <div className="tf-existing"><TimecardSignoffCard techName={techName} /></div>
            <div className="tf-existing"><TechIntelligenceBar /></div>
            {documentsAvailable && <div className="tf-actions"><Link className="tf-button" to={`${base}/documents${visitSearch}`}>Staff documents</Link></div>}
            <AlertSettings />
          </>}
          visit={selectedVisitKey && section === 'today' ? (
            <TechFieldVisit
              stop={selectedVisit} targetService={selectedTargetService} loading={loading} error={scheduleError}
              onBack={closeFieldVisit} onRetry={refreshRoute} busy={navigationBusy}
              enRouteState={enRouteState} onSiteState={onSiteState}
              onEnRoute={drivewayBridge.handleEnRoute} onSite={handleOnSite} onSync={handleSyncStop}
              onMove={(svc) => openQuickMove(svc, quickMoveReasonForStop({ service: svc, notice: readyAlertFor(svc?.id)?.notice || null, todayET }))}
              onManage={(svc) => setDetailService(svc)}
              arrivalBanner={selectedReadyAlert ? (
                <div className="tf-alert" data-testid="visit-arrival-banner" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <span>{Number(selectedReadyAlert.notice.payload?.stage) === 2 ? 'Arrival window passed' : 'Arrival window ending soon'}</span>
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button type="button" className="tf-button" onClick={() => setDetailService(selectedReadyAlert.service)}>Actions</button>
                    {trackingFeed.dismiss && <button type="button" className="tf-button" onClick={() => trackingFeed.dismiss(selectedReadyAlert.notice.id)}>Got it</button>}
                  </div>
                </div>
              ) : null}
              onJobCard={setJobCardService} backgroundHolds={backgroundHoldsStrip}
            >
              {selectedVisit && <div className="tf-existing"><VisitBriefPanel
                stop={selectedVisit} detail={stopDetail[selectedVisit.primary.id]}
                onRetry={() => loadStopDetail(selectedVisit)}
                onPhotos={(service) => setPhotoTarget({ id: service.id, customerName: service.customerName || service.customer_name || 'Customer' })}
                onProject={openServiceReport} onZone={setZoneTarget}
                onLead={(service, initialType = '') => { setLeadServiceType(typeof initialType === 'string' ? initialType : ''); setLeadTarget(service); }} onSpotFlag={openAddonSpotFlag}
                onEstimate={estimateSetup ? (service) => setEstimateTarget({ service }) : null}
                onTakePayment={(service, invoice) => setPaymentTarget({ service, invoiceId: invoice.id, amount: invoice.amountDue })}
                onOutcome={setOutcomeTarget}
                techLine={techLine} request={techRequest}
                onBusyChange={(busy) => onStopBusyChange(selectedVisit, busy)}
                onGateChanged={fetchSchedule}
              /></div>}
              {selectedVisit?.primary.status === 'on_site' && <>
                {visualServiceNotesEnabled && <VisualNotesPanel service={selectedVisit.primary} />}
                {recapCaptureEnabled && isPestControlService(selectedVisit.primary) && <TechRecapCapture
                  service={selectedVisit.primary} request={techRequest} staffId={staffIdForDevice}
                  recoveryStore={recapRecoveryStore} recoveryRevision={recapRecoveryRevision}
                  onRecoveryChange={notifyRecapRecoveryChange}
                />}
              </>}
            </TechFieldVisit>
          ) : null}
        />
        <DriveOffGuardModal {...drivewayBridge.guardProps} />
        <EditReminderModal reminder={editingReminder} isAdmin={techRole === 'admin'} currentUserId={staffIdForDevice} request={sheetRequest} onSaved={() => { setRemindersRefreshKey((k) => k + 1); refreshRoute(); }} onClose={() => setEditingReminder(null)} />

      {showCreateProject && (
        <CreateProjectModal
          theme="light"
          presentation={projectDefaults?.scheduledServiceId ? 'sheet' : 'modal'}
          defaultCustomerId={projectDefaults?.customerId || ''}
          defaultCustomerLabel={projectDefaults?.customerLabel || ''}
          defaultScheduledServiceId={projectDefaults?.scheduledServiceId || ''}
          defaultProjectDate={projectDefaults?.projectDate || ''}
          defaultInspectionFee={projectDefaults?.visitPrice ?? ''}
          defaultProjectType={projectDefaults?.projectType || ''}
          allowedProjectTypes={projectDefaults?.projectType ? [projectDefaults.projectType] : null}
          onPendingPhotosChange={setCreateProjectHasPendingPhotos}
          onClose={() => { setCreateProjectHasPendingPhotos(false); setShowCreateProject(false); setProjectDefaults(null); }}
          onCreated={(project, outcome) => {
            setCreateProjectHasPendingPhotos(false);
            setShowCreateProject(false);
            setProjectDefaults(null);
            setProjectEditorDirty(false);
            if (project?.id && !outcome?.completed) setContinueProjectId(project.id);
            fetchSchedule();
          }}
        />
      )}

      {continueProjectId && createPortal(
        <div
          className={fieldPortalClass || undefined}
          /* Portaled to document.body at zIndex 50 so the stack lands right
             (Codex P2): the overlay mounts AFTER #root, so it paints above
             the shell bottom nav (also z-50, inside #root) — and
             ProjectDetail's confirmations use the shared Dialog portal
             (z-50), which mounts LATER at body-end and therefore paints
             above this scrim. A higher z here would bury the dialogs. */
          /* Inside Waves Admin the fixed sidebar is z-100: sit above it but below
             the shared Dialog layer (120) so confirmations still paint on top. */
          style={{
            position: 'fixed', inset: 0, zIndex: base === '/tech' ? 50 : 105,
            background: 'rgba(0,0,0,0.6)', overflowY: 'auto', boxSizing: 'border-box',
            padding: 'env(safe-area-inset-top, 0px) env(safe-area-inset-right, 0px) env(safe-area-inset-bottom, 0px) env(safe-area-inset-left, 0px)',
          }}
          onClick={closeProjectEditor}
        >
          {/* The report editor is a customer-document surface — it renders
              light (V2) over the dark portal, same as the report preview. */}
          <div
            style={{ maxWidth: 900, margin: '20px auto', padding: '0 12px' }}
            onClick={(e) => e.stopPropagation()}
          >
            <Suspense fallback={(
              <div style={{ background: '#fff', borderRadius: 6, padding: 24, textAlign: 'center', color: '#71717A' }}>
                Loading report…
              </div>
            )}>
              <ProjectDetail
                projectId={continueProjectId}
                typesRegistry={projectTypesRegistry}
                onDirtyChange={setProjectEditorDirty}
                onClose={closeProjectEditor}
                onChanged={() => fetchSchedule()}
                canAdminActions={staff?.role === 'admin'}
              />
            </Suspense>
          </div>
        </div>,
        document.body,
      )}

      {showProjectPicker && (
        <ProjectServicePicker
          services={projectServices}
          recoveryServiceIds={saved.serviceIds}
          onClose={() => setShowProjectPicker(false)}
          onSelect={(service) => {
            setShowProjectPicker(false);
            openServiceReport(service);
          }}
        />
      )}

      {recapService && (
        <ServiceRecapModal
          key={recapService.id}
          service={{
            id: recapService.id,
            customerName: recapService.customer_name || recapService.customerName,
            serviceType: recapService.service_type || recapService.serviceType,
            // The catalog key lets the recap recognize a one-time pest job
            // booked under the bare "Pest Control Service" label, which the
            // label alone deliberately doesn't match (Codex r4, PR #5049).
            serviceKey: recapService.completionProfile?.serviceKey
              || recapService.serviceKey || recapService.service_key_snapshot || null,
          }}
          request={techRequest}
          onClose={() => setRecapService(null)}
          onCompleted={() => { setRecapService(null); fetchSchedule(); }}
        />
      )}

      {fastCompleteService && (
        <FastCompleteSheet
          key={fastCompleteService.id}
          service={{
            // What the Wrap-up reads: billing facts, the customer, the check-in time.
            ...wrapUpSheetFields(fastCompleteService),
            // The stop's gate and access codes for the sheet header.
            ...accessSheetFields(fastCompleteService),
            ...drivewayBridge.fieldsFor(fastCompleteService),
            id: fastCompleteService.id,
            customerName: fastCompleteService.customer_name || fastCompleteService.customerName,
            serviceType: fastCompleteService.service_type || fastCompleteService.serviceType,
            address: shortAddress(fastCompleteService.address) || fastCompleteService.address || '',
            timeLabel: serviceWindowLabel(fastCompleteService) || '',
            // The visit the tech tapped, checked against the live context:
            // a row that went stale (moved to another customer or day) must
            // not complete against the new visit.
            routedCustomerId: fastCompleteService.customerId || fastCompleteService.customer_id || null,
            routedScheduledDate: fastCompleteService.scheduledDate || fastCompleteService.scheduled_date || null,
            // The row's property (null = never stamped with one; absent on
            // an older payload = no verdict), then its full address ("line1
            // line2, city, state zip", built from the same visit-then-customer
            // address the context resolves) for visits without a property.
            routedPropertyId: 'propertyId' in fastCompleteService ? fastCompleteService.propertyId : undefined,
            routedAddress: typeof fastCompleteService.address === 'string' ? fastCompleteService.address : null,
            // The row's service, so the report flow (any open pest visit) can
            // tell an office edit to another service from the one tapped: its
            // stored label (the schedule's serviceType is cleaned up) and key.
            routedServiceType: fastCompleteService.serviceTypeRaw ?? null,
            routedServiceKey: fastCompleteService.completionProfile?.serviceKey || null,
            // GATE_FAST_COMPLETE_RECAP rides the same schedule row: only an
            // exact true turns the customer recap on (see the sheet). Absent
            // (an older payload) or false = the sheet sends no customer text.
            recapEnabled: fastCompleteService.fastCompleteRecapEnabled === true,
            // GATE_FAST_COMPLETE_REPORT: the report flow, with what its trace
            // step needs from the row (the tracer's map center and whether
            // this visit takes a satellite trace at all).
            ...reportFlowFields(fastCompleteService, { stationMapOff, stationSheetOn }),
            // GATE_NOTE_BOX_PHOTOS rides the same row: only an exact true puts
            // the visit's photos in the note's box (the report flow only;
            // never lawn or tree, shrub & palm, which the payload leaves off).
            noteBoxPhotosEnabled: fastCompleteService.noteBoxPhotosEnabled === true,
            // GATE_RESERVICE_ASKS rides the same row: only an exact true shows "They told us" on the sheet.
            reserviceAsksEnabled: fastCompleteService.reserviceAsksEnabled === true,
            technicianName: fastCompleteService.technicianName || fastCompleteService.technician_name || null,
            lat: fastCompleteService.lat ?? null,
            lng: fastCompleteService.lng ?? null, initialSpotFlag: fastCompleteService.initialSpotFlag,
          }}
          request={sheetRequest}
          operatorId={staffIdForDevice}
          // GATE_FAST_COMPLETE_VOICE_FILL rides the same schedule row: only an
          // exact true shows the mic, the Check chips and the office note.
          voiceFillEnabled={fastCompleteService.fastCompleteVoiceFillEnabled === true}
          onClose={(options) => {
            setFastCompleteService(null);
            // A sheet blocked on a stale row asks for a refresh, so reopening
            // routes from the live schedule instead of the same old row.
            if (options?.refresh) fetchSchedule();
          }}
          onCompleted={() => { drivewayBridge.clearHold(fastCompleteService.id); setFastCompleteService(null); fetchSchedule(); }}
          // "Full form" and "+ Other product" go to the full completion screen
          // (the Dispatch CompletionPanel deep link typed jobs already use): it
          // loads the live visit and records every product's method, amount,
          // targets and area, which the recap modal's /pest-recap path cannot.
          onFullForm={() => {
            const raw = fastCompleteService;
            setFastCompleteService(null);
            // A lane visit's too: its own completion form (the lane's places,
            // findings and actions), never the project editor, whose bed bug
            // form is retired (codex local r1 on #5629).
            openTypedCompletion(raw);
          }}
          // Details opens the appointment details sheet over this visit; the fast
          // sheet stays mounted (suspended) so its entries survive (owner 2026-10-09).
          onViewDetails={detailsFor(fastCompleteService)}
          suspended={!!detailService}
        />
      )}

      {treeShrubFastService && (
        <FastCompleteTreeShrubSheet
          key={treeShrubFastService.id}
          service={{
            id: treeShrubFastService.id,
            customerName: treeShrubFastService.customer_name || treeShrubFastService.customerName,
            serviceType: treeShrubFastService.service_type || treeShrubFastService.serviceType,
            address: shortAddress(treeShrubFastService.address) || treeShrubFastService.address || '',
            timeLabel: serviceWindowLabel(treeShrubFastService) || '',
            // The Wrap-up: the customer for the next visit, the Time on-site clock, and the billing keys.
            customerId: treeShrubFastService.customerId || treeShrubFastService.customer_id || null,
            onSiteAt: onSiteTimeOf(treeShrubFastService) || null,
            ...completionBillingFacts(treeShrubFastService),
            // The stop's gate and access codes for the sheet header.
            ...accessSheetFields(treeShrubFastService),
            ...drivewayBridge.fieldsFor(treeShrubFastService),
            // The visit the tech tapped, checked against the live context
            // (same fields the pest sheet routes with).
            routedCustomerId: treeShrubFastService.customerId || treeShrubFastService.customer_id || null,
            routedScheduledDate: treeShrubFastService.scheduledDate || treeShrubFastService.scheduled_date || null,
            routedPropertyId: 'propertyId' in treeShrubFastService ? treeShrubFastService.propertyId : undefined,
            routedAddress: typeof treeShrubFastService.address === 'string' ? treeShrubFastService.address : null, initialSpotFlag: treeShrubFastService.initialSpotFlag,
          }}
          request={sheetRequest}
          operatorId={staffIdForDevice}
          onClose={(options) => {
            setTreeShrubFastService(null);
            if (options?.refresh) fetchSchedule();
          }}
          onCompleted={() => { drivewayBridge.clearHold(treeShrubFastService.id); setTreeShrubFastService(null); fetchSchedule(); }}
          // Take payment now on the saved view, as the report sheet offers it:
          // this page opens no payment prompt of its own (Dispatch does).
          collectOnSheet
          // "Full form" and "+ Other product" with no catalog go to the full
          // completion screen (the Dispatch typed-completion deep link).
          onFullForm={() => {
            const raw = treeShrubFastService;
            setTreeShrubFastService(null);
            openTypedCompletion(raw);
          }}
          // Details opens the appointment details sheet over this visit; the fast
          // sheet stays mounted (suspended) so its entries survive (owner 2026-10-09).
          onViewDetails={detailsFor(treeShrubFastService)}
          suspended={!!detailService}
        />
      )}

      {lawnReserviceFastService && (
        <FastCompleteLawnReserviceSheet
          key={lawnReserviceFastService.id}
          service={{
            // What the Wrap-up reads: billing facts, the customer, the check-in time.
            ...wrapUpSheetFields(lawnReserviceFastService),
            // The stop's gate and access codes for the sheet header.
            ...accessSheetFields(lawnReserviceFastService), ...drivewayBridge.fieldsFor(lawnReserviceFastService),
            id: lawnReserviceFastService.id,
            customerName: lawnReserviceFastService.customer_name || lawnReserviceFastService.customerName,
            serviceType: lawnReserviceFastService.service_type || lawnReserviceFastService.serviceType,
            address: shortAddress(lawnReserviceFastService.address) || lawnReserviceFastService.address || '',
            timeLabel: serviceWindowLabel(lawnReserviceFastService) || '',
            // The visit the tech tapped, checked against the live context
            // (same fields the pest and tree & shrub sheets route with).
            routedCustomerId: lawnReserviceFastService.customerId || lawnReserviceFastService.customer_id || null,
            routedScheduledDate: lawnReserviceFastService.scheduledDate || lawnReserviceFastService.scheduled_date || null,
            routedPropertyId: 'propertyId' in lawnReserviceFastService ? lawnReserviceFastService.propertyId : undefined,
            routedAddress: typeof lawnReserviceFastService.address === 'string' ? lawnReserviceFastService.address : null,
            // GATE_RESERVICE_ASKS rides the same row: only an exact true shows "They told us" on the sheet.
            reserviceAsksEnabled: lawnReserviceFastService.reserviceAsksEnabled === true,
          }}
          request={sheetRequest}
          operatorId={staffIdForDevice}
          // One gate for every sheet's voice fill: only an exact true turns it on.
          voiceFillEnabled={lawnReserviceFastService.fastCompleteVoiceFillEnabled === true}
          onClose={(options) => {
            setLawnReserviceFastService(null);
            if (options?.refresh) fetchSchedule();
          }}
          onCompleted={() => { drivewayBridge.clearHold(lawnReserviceFastService.id); setLawnReserviceFastService(null); fetchSchedule(); }}
          // "Full form" and "+ Other product" with no catalog go to the full
          // completion screen (the Dispatch typed-completion deep link).
          onFullForm={() => {
            const raw = lawnReserviceFastService;
            setLawnReserviceFastService(null);
            openTypedCompletion(raw);
          }}
          // Details opens the appointment details sheet over this visit; the fast
          // sheet stays mounted (suspended) so its entries survive (owner 2026-10-09).
          onViewDetails={detailsFor(lawnReserviceFastService)}
          suspended={!!detailService}
        />
      )}

      {lawnFastService && (
        <FastCompleteLawnSheet
          key={lawnFastService.id}
          service={{ ...lawnSheetService(lawnFastService), ...drivewayBridge.fieldsFor(lawnFastService), initialSpotFlag: lawnFastService.initialSpotFlag }}
          request={sheetRequest}
          operatorId={staffIdForDevice}
          catalog={lawnFast.catalog}
          catalogError={lawnFast.catalogError}
          // Take payment now on the saved view (as on the tree & shrub sheet above).
          collectOnSheet
          onClose={(options) => {
            setLawnFast(null);
            if (options?.refresh) fetchSchedule();
          }}
          onCompleted={() => { drivewayBridge.clearHold(lawnFastService.id); setLawnFast(null); fetchSchedule(); }}
          // "Full form" and "+ Other product" with no catalog go to the full
          // completion screen (the Dispatch completion deep link).
          onFullForm={() => {
            const raw = lawnFastService;
            setLawnFast(null);
            openTypedCompletion(raw);
          }}
          // Details opens the appointment details sheet over this visit; the fast
          // sheet stays mounted (suspended) so its entries survive (owner 2026-10-09).
          onViewDetails={detailsFor(lawnFastService)}
          suspended={!!detailService}
        />
      )}

      {assessmentRecovery && (
        <FastCompleteAssessmentSheet
          key={assessmentRecovery.id}
          service={assessmentRecoveryService(assessmentRecovery)}
          request={sheetRequest}
          operatorId={staffIdForDevice}
          onClose={(options) => {
            setAssessmentRecovery(null);
            if (options?.refresh) fetchSchedule();
          }}
          onCompleted={() => { setAssessmentRecovery(null); fetchSchedule(); }}
        />
      )}

      {!detailService && !pinnedRainOutService && alertVisitId && alertTarget && alertTarget.status !== 'ready' && (
        <ReadOnlyAlertVisitSheet
          target={alertTarget}
          isAdminRole={isAdminRole}
          loading={loading || alertFeedPending || (!trackingFeed.loaded && !trackingFeed.error)}
          feedError={trackingFeed.error}
          onClose={closeAlertVisit}
          onRetry={() => { fetchSchedule(); trackingFeed.refresh?.(); }}
          onDismissNotice={trackingFeed.dismiss}
          onOpenDispatch={() => navigate(`/admin/dispatch?tab=schedule&date=${encodeURIComponent(todayET)}`)}
        />
      )}

      {activeSheetService && (
        <MobileAppointmentDetailSheet
          key={activeSheetService.id}
          service={activeSheetService}
          onClose={closeActiveDetailSheet}
          // Office-only controls stay hidden for a technician login: the
          // server refuses series cancels, whole-route moves and card sends.
          adminActions={isAdminRole}
          visitHold={visitHold}
          isStoredVisitGroup={isStoredVisitGroupService(activeSheetStop, activeSheetService)}
          notesEditable={Object.prototype.hasOwnProperty.call(activeSheetService, 'notes') && activeSheetService.notes !== undefined}
          onRainOutOpenChange={(open, svc) => setPinnedRainOutService(open && !detailService ? svc : null)}
          arrivalAlert={activeArrivalAlert}
          callAction={callBridge.forService(activeSheetService)}
          onHoldChanged={() => { closeFastSheetsBehindDetails(); closeActiveDetailSheet(); fetchSchedule(); }}
          // A move, cancel or billing change here lands on the route at once.
          onCancelled={() => { closeFastSheetsBehindDetails(); closeActiveDetailSheet(); fetchSchedule(); }}
          onRescheduled={() => { closeFastSheetsBehindDetails(); fetchSchedule(); }}
          onBillingChanged={() => { closeFastSheetsBehindDetails(); closeActiveDetailSheet(); fetchSchedule(); }}
          // After Wrong code or Add gate code in
          // Details → Access, reload the route and hand the section this
          // visit's fresh row (null when the reload did not bring it back).
          onAccessChanged={async () => {
            const visitId = activeSheetService?.id;
            const rows = await fetchSchedule();
            return (rows || []).find((r) => String(r.id) === String(visitId)) || null;
          }}
          // Complete from the details sheet: back to the fast sheet behind it,
          // entries intact, or into this visit's own sheet when none is open.
          onCompleteService={(svc) => {
            closeActiveDetailSheet();
            if (!fastSheetBehindDetails) openServiceReport(svc);
          }}
          // Edit, checkout, treatment plan and book-next live on Dispatch;
          // the sheet reopens there (?appointment=, DispatchPageV2) with
          // those destinations, as the typed-completion deep link does.
          onEdit={openDispatchDetails}
          onMessage={(svc) => {
            closeFastSheetsBehindDetails();
            openStopMessagesSheet(openMessages, svc, isAdminRole);
          }}
          onReviewCheckout={openDispatchDetails}
          onTreatmentPlan={openDispatchDetails}
          onBookNext={openDispatchDetails}
        />
      )}

      {photoTarget && (
        <TechServicePhotosModal
          key={photoTarget.id}
          serviceId={photoTarget.id}
          customerName={photoTarget.customerName}
          onClose={() => setPhotoTarget(null)}
        />
      )}

      {paymentTarget && (
        <MobilePaymentSheet
          desktopVisible
          hideInvoiceTender
          service={paymentTarget.service}
          invoiceId={paymentTarget.invoiceId}
          amount={paymentTarget.amount}
          onClose={() => setPaymentTarget(null)}
          onChargeSuccess={() => { setPaymentTarget(null); fetchSchedule(); }}
          onPrepaidRecorded={() => { setPaymentTarget(null); fetchSchedule(); }}
        />
      )}

      {zoneTarget && (
        <TechTreatmentZoneModal
          serviceId={zoneTarget.id}
          // The property the schedule row was loaded at: a save that lands
          // after the office moved the visit is refused (Codex #5538).
          expectedPropertyId={'propertyId' in zoneTarget ? (zoneTarget.propertyId ?? null) : undefined}
          customerName={zoneTarget.customer_name || zoneTarget.customerName || 'Customer'}
          address={zoneTarget.address || ''}
          lat={zoneTarget.lat}
          lng={zoneTarget.lng}
          onClose={() => setZoneTarget(null)}
          /* Shared category detection (mirrors server service-normalizer) —
             a bare lawn|turf regex missed lawn jobs like Weed Control and
             Dethatching (codex P1 #3038 r3). Mosquito uses the outline
             workflow in YARD mode: the traced boundary is turf + landscape
             beds, saved as captureMode 'yard' (owner 2026-08-11). The
             feed's captionKey wins when present (codex P2 on #3354): a
             mosquito ADD-ON rescuing an ineligible primary carries
             'yardCoverage', which the primary's name cannot reveal. */
          lawnMode={zoneTarget.traceVariant
            ? zoneTarget.traceVariant === 'outline'
            : ['lawn', 'mosquito'].includes(
              detectServiceCategory(zoneTarget.service_type || zoneTarget.serviceType)
            )}
          yardMode={zoneTarget.traceCaptionKey
            ? zoneTarget.traceCaptionKey === 'yardCoverage'
            : detectServiceCategory(zoneTarget.service_type || zoneTarget.serviceType) === 'mosquito'}
        />
      )}

      {outcomeTarget && (
        <ConsultationOutcomeSheet
          key={outcomeTarget.id}
          theme="light"
          serviceId={outcomeTarget.id}
          customerName={outcomeTarget.customer_name || outcomeTarget.customerName || 'Customer'}
          request={techRequest}
          onClose={() => setOutcomeTarget(null)}
          onSaved={() => setOutcomeTarget(null)}
        />
      )}

      {leadTarget && (
        <FieldLeadModal
          service={leadTarget}
          initialProspect={leadProspect}
          initialServiceType={leadServiceType}
          onClose={() => { setLeadTarget(null); setLeadProspect(null); setLeadServiceType(''); }}
        />
      )}

      {estimateTarget && estimateSetup && (
        <TechEstimateSheet
          setup={estimateSetup}
          service={estimateTarget.service}
          onClose={() => setEstimateTarget(null)}
          onHandOff={({ service, prospect }) => { setEstimateTarget(null); setLeadProspect(prospect); setLeadTarget(service || {}); }}
        />
      )}

      <JobCardOverlay service={jobCardService} onClose={() => setJobCardService(null)} />

      {rainOutModal && (
        <RainOutSheet service={rainOutModal.service} initialReason={rainOutModal.initialReason} onClose={closeQuickMove}
          stopName={(id) => customerNameOf(schedule.find((r) => String(r.id) === String(id)))}
          onDone={(result) => {
            // Some stops moved: refresh the route either way.
            fetchSchedule();
            // A result that needs attention (a failed stop, a customer not
            // texted, a stop moved onto an occupied slot) stays on screen in
            // the sheet until the tech dismisses it; the six-second banner is
            // only for a clean move.
            if (result.needsAttention) return;
            closeQuickMove();
            setRainOutResult(result.summary);
            // A hand-off leaves a card on Today until the tech clears it.
            if (result.handoff) setHandoffs((prev) => [...prev.filter((h) => h.id !== result.handoff.id), result.handoff]);
            clearBannerLater(() => setRainOutResult(''), 6000);
          }}
        />
      )}

      {rainOutResult && (
        <div style={{
          position: 'fixed', bottom: 16, left: 16, right: 16, zIndex: 1100,
          padding: '10px 14px', borderRadius: 6, fontSize: 14, fontWeight: 500,
          background: '#f5f5f4', border: '1px solid #1c1917', color: '#1c1917',
        }}>
          {rainOutResult}
        </div>
      )}
      {enRouteState.message && !(selectedVisit && section === 'today' && !loading && !scheduleError && String(visitActionService(selectedVisit, selectedTargetService)?.id) === String(enRouteState.serviceId)) && (
        <div
          data-testid="today-en-route-feedback"
          role={enRouteState.isError ? 'alert' : 'status'}
          style={{
            position: 'fixed', bottom: rainOutResult ? 68 : 16, left: 16, right: 16, zIndex: 1100,
            padding: '10px 14px', borderRadius: 6, fontSize: 14, fontWeight: 500,
            display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10,
            background: enRouteState.isError ? '#fef2f2' : '#f5f5f4',
            border: `1px solid ${enRouteState.isError ? '#b91c1c' : '#1c1917'}`,
            color: enRouteState.isError ? '#991b1b' : '#1c1917',
          }}
        >
          <span>{[customerNameOf(schedule.find((r) => String(r.id) === String(enRouteState.serviceId))), enRouteState.message].filter(Boolean).join(' — ')}</span>
          {enRouteState.isError && (
            <button type="button" onClick={() => setEnRouteState({ pendingId: null, message: '', isError: false })}
              style={{ border: '1px solid #b91c1c', borderRadius: 4, background: '#fff', color: '#991b1b', padding: '4px 10px', fontSize: 13, fontWeight: 600 }}>
              Dismiss
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function ProjectServicePicker({ services, recoveryServiceIds, onClose, onSelect }) {
  const fieldPortalClass = useFieldPortalClass();
  return createPortal(
    <div
      className={fieldPortalClass || undefined}
      role="dialog"
      aria-modal="true"
      style={{
        position: 'fixed', inset: 0, zIndex: 200, background: 'rgba(0,0,0,0.6)',
        display: 'flex', alignItems: 'flex-start', justifyContent: 'center',
        overflowY: 'auto', boxSizing: 'border-box',
        padding: 'calc(16px + env(safe-area-inset-top, 0px)) calc(12px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(12px + env(safe-area-inset-left, 0px))',
      }}
      onClick={(e) => { if (e.target === e.currentTarget) onClose?.(); }}
    >
      <div style={{
        width: '100%', maxWidth: 460,
        background: FIELD.card, border: `1px solid ${FIELD.border}`,
        borderRadius: 6, padding: 14, boxSizing: 'border-box',
      }}>
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between',
          marginBottom: 12,
        }}>
          <div>
            <div style={{
              fontSize: 16, fontWeight: 500, color: FIELD.text,
            }}>
              Select service
            </div>
            <div style={{ fontSize: 14, color: FIELD.muted, marginTop: 2 }}>
              Link the report to the visit it documents.
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close"
            style={{
              background: 'transparent', border: 'none', color: FIELD.muted,
              fontSize: 24, cursor: 'pointer', padding: '4px 10px',
            }}
          >×</button>
        </div>
        {services.length === 0 ? (
          <div style={{
            padding: 16, border: `1px solid ${FIELD.border}`, borderRadius: 4,
            color: FIELD.muted, fontSize: 14,
          }}>
            No services scheduled today.
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {services.map((service) => {
              const status = service.status || 'pending';
              return (
                <button
                  key={service.id}
                  type="button"
                  onClick={() => onSelect(service)}
                  style={{
                    textAlign: 'left', padding: '10px 12px', borderRadius: 4,
                    border: `1px solid ${FIELD.border}`, background: FIELD.bg,
                    color: FIELD.text, cursor: 'pointer',
                  }}
                >
                  <div style={{ fontSize: 14, fontWeight: 500 }}>
                    {service.fastCompletionRecoveryOnly
                      ? [service.customerName, savedAtLabel(service.savedAt)].filter(Boolean).join(' · ')
                      : service.customer_name || service.customerName || 'Customer'}
                  </div>
                  <div style={{ fontSize: 14, color: FIELD.muted, marginTop: 3 }}>
                    {service.fastCompletionRecoveryOnly ? `saved on this device · ${service.serviceType}` : status.replace(/_/g, ' ')}
                    {serviceWindowLabel(service) ? ` · ${serviceWindowLabel(service)}` : ''}
                    {recoveryServiceIds?.has(String(service.id)) ? ' · saved completion on this device' : ''}
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

// Alert settings on More (owner 2026-11-04): the Push Settings page, which for a
// technician login lists only the alert types a technician can receive and
// saves a mute per type. The bell's "Notification settings" link lands here
// (#notifications). Lazy and closed until opened, so nothing is read before.
const PushSettingsV2 = lazyPanel(() => import('../../components/admin/PushSettingsV2'));
function AlertSettings() {
  const [open, setOpen] = useState(() => typeof window !== 'undefined' && window.location.hash === '#notifications');
  return (
    <div id="alert-settings">
      <div className="tf-actions">
        <button type="button" className="tf-button" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
          {open ? 'Hide alert settings' : 'Alert settings'}
        </button>
      </div>
      {open && <div className="tf-existing"><Suspense fallback={<p role="status">Loading alert settings…</p>}><PushSettingsV2 /></Suspense></div>}
    </div>
  );
}

const SIGNOFF_FEEDBACK_TONE = {
  error: { background: '#FEF2F2', border: '1px solid #FECACA', color: '#991B1B' },
  ok: { background: '#ECFDF5', border: '1px solid #A7F3D0', color: '#065F46' },
};

function isValidSignoffName(value) {
  const cleaned = String(value || '').replace(/\s+/g, ' ').trim();
  return cleaned.length >= 3 && cleaned.length <= 180 && /^\S+(\s+\S+)+$/.test(cleaned);
}

function summarizeSignoffWeek(weekly, fallbackWeekStart) {
  const unpaidLunchMin = parseFloat(weekly.unpaid_meal_minutes) || 0;
  const otMin = parseFloat(weekly.overtime_minutes) || 0;
  const regMin = parseFloat(weekly.regular_minutes) || 0;
  const totalMin = parseFloat(weekly.total_shift_minutes) || 0;
  const hasUnpaidLunch = unpaidLunchMin > 0;
  const hoursMin = hasUnpaidLunch ? regMin + otMin : totalMin;
  return {
    weekLabel: weekly.week_start ? String(weekly.week_start).split('T')[0] : fallbackWeekStart,
    hours: (hoursMin / 60).toFixed(1),
    hoursLabel: hasUnpaidLunch ? 'paid' : 'total',
    hasUnpaidLunch,
    unpaidLunchHrs: (unpaidLunchMin / 60).toFixed(1),
    otHrs: (otMin / 60).toFixed(1),
    jobCount: weekly.job_count || 0,
  };
}

// Sign-off card — surfaces last week's weekly summary and a "Sign
// timecard" button when the tech hasn't yet acknowledged the hours.
// Quietly hides itself when there's no last-week data, when the week
// is already approved by admin (sign-off is moot), or when the tech
// has already signed. Lets the employee attest their own hours
// before manager approval, which is the audit value here.
export function TimecardSignoffCard({ techName }) {
  const [weekly, setWeekly] = useState(null);
  const [weekStart, setWeekStart] = useState(null);
  const [reviewToken, setReviewToken] = useState(null);
  const [pending, setPending] = useState(false);
  const [loading, setLoading] = useState(true);
  const [signature, setSignature] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState(null); // {message, isError}

  const load = useCallback(async () => {
    setLoading(true);
    try {
      // Server is the source of truth for "what week should this tech
      // sign right now?" — Railway runs UTC, browser may not be in ET,
      // so computing the boundary client-side drifts near midnight.
      // The endpoint anchors on ET via shared helpers.
      const token = getAdminAuthToken();
      const res = await fetch(`${API}/api/tech/timetracking/pending-signoff`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        setWeekly(null);
        setPending(false);
        setReviewToken(null);
      } else {
        const data = await res.json();
        setWeekly(data.weekly || null);
        setWeekStart(data.weekStart || null);
        setReviewToken(data.reviewToken || null);
        setPending(data.pending === true);
      }
    } catch {
      setWeekly(null);
      setReviewToken(null);
    } finally {
      // Always clear loading — a non-OK fetch used to early-return
      // before this line, leaving loading stuck true and the card
      // permanently null until a full page reload.
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  if (loading || !weekly) return null;
  // Server is authoritative on whether sign-off is pending. pending
  // is false for both "already signed" AND "already approved" — split
  // those: approved weeks render nothing (the week is final, no need
  // to surface anything to the tech), signed-but-not-yet-approved
  // weeks render the green "awaiting" confirmation.
  if (!pending) {
    if (weekly.status === 'approved' || !weekly.tech_signed_at) return null;
    const signedAs = weekly.tech_signature ? ` as "${weekly.tech_signature}"` : '';
    return (
      <div style={{
        background: '#ECFDF5', border: '1px solid #A7F3D0', borderLeft: '4px solid #065F46', borderRadius: 8,
        padding: 12, margin: '20px 0',
        fontSize: 14, color: '#065F46', fontWeight: 500,
      }}>
        Last week signed{signedAs} — awaiting admin approval.
      </div>
    );
  }

  // What the tech attests is what payroll pays: with an unpaid lunch on the
  // week, show paid hours (regular + overtime, both from the server) and the
  // lunch taken off. With none (gate off), the card is exactly as before.
  const summary = summarizeSignoffWeek(weekly, weekStart);
  const canSign = isValidSignoffName(signature);
  const disabled = submitting || !canSign;
  const feedbackTone = feedback ? SIGNOFF_FEEDBACK_TONE[feedback.isError ? 'error' : 'ok'] : null;

  const handleSign = async () => {
    if (!canSign) {
      setFeedback({ message: 'Type your full name (first and last) to sign', isError: true });
      return;
    }
    setSubmitting(true);
    setFeedback(null);
    try {
      const token = getAdminAuthToken();
      const r = await fetch(`${API}/api/tech/timetracking/sign-week`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          weekStart,
          signature: signature.trim(),
          reviewToken,
        }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
      setSignature('');
      setFeedback({ message: 'Timecard signed', isError: false });
      load();
    } catch (e) {
      setFeedback({ message: e.message || 'Sign failed', isError: true });
    }
    setSubmitting(false);
  };

  return (
    <div style={{
      background: FIELD.card, borderRadius: 8, border: '1px solid #D5DEE5', borderLeft: '4px solid #009CDE',
      padding: 16, margin: '20px 0',
    }}>
      <div style={{ fontSize: 14, fontWeight: 700, color: '#04395E', marginBottom: 4, textTransform: 'uppercase', letterSpacing: 0.6 }}>
        Sign Last Week's Timecard
      </div>
      <div style={{ fontSize: 14, color: FIELD.muted, marginBottom: 10 }}>
        Week of {summary.weekLabel} — review and attest these hours.
      </div>
      <div style={{ display: 'flex', gap: 16, marginBottom: 12, fontSize: 14, color: FIELD.text }}>
        <div><strong style={{ color: '#04395E' }}>{summary.hours}h</strong> <span style={{ color: FIELD.muted }}>{summary.hoursLabel}</span></div>
        {summary.hasUnpaidLunch && (
          <div><span style={{ color: FIELD.muted }}>Unpaid lunch</span> <strong style={{ color: '#04395E' }}>{summary.unpaidLunchHrs}h</strong></div>
        )}
        <div><strong style={{ color: '#04395E' }}>{summary.otHrs}h</strong> <span style={{ color: FIELD.muted }}>OT</span></div>
        <div><strong style={{ color: '#04395E' }}>{summary.jobCount}</strong> <span style={{ color: FIELD.muted }}>jobs</span></div>
      </div>
      <div style={{ fontSize: 14, fontWeight: 600, color: '#04395E', marginBottom: 4 }}>Type your full name (first and last) to sign:</div>
      <input
        value={signature}
        onChange={(e) => setSignature(e.target.value)}
        placeholder={techName ? `e.g. ${techName}` : 'Your full name'}
        autoComplete="name"
        style={{
          width: '100%', boxSizing: 'border-box', minHeight: 44,
          padding: '10px 12px', fontSize: 15,
          background: FIELD.card, color: FIELD.text,
          border: '1px solid #D5DEE5', borderRadius: 8,
          marginBottom: 10,
        }}
      />
      <button
        onClick={handleSign}
        disabled={disabled}
        style={{
          width: '100%', minHeight: 44, padding: '10px', fontSize: 14, fontWeight: 600,
          background: '#04395E', color: '#fff', border: 'none', borderRadius: 8,
          cursor: submitting ? 'wait' : disabled ? 'not-allowed' : 'pointer',
          opacity: disabled ? 0.6 : 1,
        }}
      >
        {submitting ? 'Signing…' : 'Sign Timecard'}
      </button>
      {feedback && (
        <div style={{
          marginTop: 10, fontSize: 14, padding: '8px 10px', borderRadius: 6,
          ...feedbackTone,
        }}>{feedback.message}</div>
      )}
    </div>
  );
}

// Quick Move sheet. Storm rolls in mid-route (or the day runs long) →
// the tech picks where this visit (or the rest of today's route) goes.
// "Later today" options lead because SWFL cells usually pass within a
// couple hours; day options carry NWS rain % so the tech doesn't
// reschedule into tomorrow's storms. The server moves the job(s)
// immediately and texts the customer a self-serve reschedule link.
// The non-weather reasons render only when the options payload says
// GATE_QUICKMOVE_EXTRA_REASONS is on (server enforces). "No-show" is the
// SOFT path — visit rebooked + texted; the terminal no-show (fee/notice)
// lives on the admin appointment detail sheet.
const RAIN_REASONS = [
  { code: 'weather_rain', label: 'Rain' },
  { code: 'weather_lightning', label: 'Thunderstorms & lightning' },
  { code: 'weather_flood', label: 'Flooding / flood watch' },
  { code: 'weather_tropical', label: 'Tropical storm' },
  { code: 'weather_hurricane', label: 'Hurricane' },
  { code: 'weather_wind', label: 'High winds' },
  { code: 'weather_heat', label: 'Extreme heat' },
];
const EXTRA_REASONS = [
  { code: 'running_late', label: 'Running late' },
  { code: 'equipment_issue', label: 'Equipment trouble' },
  { code: 'tech_emergency', label: 'Emergency' },
  { code: 'tech_sick', label: 'Tech sick' },
  { code: 'tech_injury', label: 'Tech injury' },
  { code: 'customer_noshow', label: 'No-show' },
  // Single stop only, like No-show (server enforces gate_route_scope);
  // the SMS adds a portal nudge so the customer can put gate access on
  // file, then the reschedule link.
  { code: 'gate_locked', label: "Can't access gate" },
];
const EXTRA_REASON_CODES = new Set(EXTRA_REASONS.map((r) => r.code));
// A schedule row's customer name (snake or camel case), '' when it has none.
const customerNameOf = (row) => row?.customer_name || row?.customerName || '';
// Reasons that move this stop only (the server rejects a route scope for them).
const SINGLE_STOP_REASONS = new Set(['customer_noshow', 'gate_locked']);

// Friendly copy for the server's structured rejections.
const EXTRA_REASON_ERROR_COPY = {
  noshow_route_scope: 'No-show moves apply to this stop only.',
  gate_route_scope: 'Gate-access moves apply to this stop only.',
  target_not_later: 'Running late needs a time after the current window — pick a later slot.',
};

// "Let {first} pick a day": the one MOVE TO row
// that hands the stop to the customer instead of booking a time. Styled like
// the day rows beside it; the muted second line says what the text offers.
function PickRow({ first, pick, active, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        textAlign: 'left', padding: '11px 13px', borderRadius: 6, fontSize: 14,
        border: `1px solid ${active ? FIELD.ink : FIELD.border}`,
        background: active ? 'rgba(28, 25, 23, .06)' : 'transparent', color: FIELD.text,
        cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: 2,
      }}
    >
      <span style={{ fontWeight: 500 }}>{`📅 Let ${first} pick a day`}</span>
      <span style={{ color: FIELD.muted }}>{`Texts ${first} 6 route-fit times · pick by ${pick.pickByLabel}`}</span>
    </button>
  );
}

// The text the customer gets, shown while the pick row is selected.
function PickPreview({ first, pick, reason }) {
  return (
    <>
      <div style={{ fontSize: 14, fontWeight: 500, color: FIELD.muted, marginBottom: 6 }}>{`${first.toUpperCase()} GETS THIS TEXT`}</div>
      <div style={{
        background: '#f5f5f4', border: '0.5px solid #e7e5e4', borderRadius: 6, padding: '10px 12px',
        fontSize: 14, color: FIELD.text, whiteSpace: 'pre-line', marginBottom: 16,
      }}
      >
        {pick.previewByReason?.[reason]}
      </div>
    </>
  );
}

// A small text button under MOVE TO that swaps the pick row and the day rows.
function PickSwap({ label, onClick }) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        alignSelf: 'flex-start', background: 'transparent', border: 'none', padding: 0, marginBottom: 16,
        fontSize: 14, color: FIELD.muted, textDecoration: 'underline', cursor: 'pointer',
      }}
    >
      {label}
    </button>
  );
}

function hhmmToMin(v) {
  const m = String(v || '').match(/^(\d{1,2}):(\d{2})/);
  return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : null;
}

function optionVisibleForReason(opt, reasonCode, currentStartMin) {
  if (reasonCode !== 'running_late' || opt.kind !== 'same_day' || currentStartMin == null) return true;
  const startMin = hhmmToMin(opt.window?.start);
  return startMin != null && startMin > currentStartMin;
}

function initialSelectedKeyFor(loaded, reasonCode) {
  const opts = loaded && loaded.options;
  if (!opts || loaded.selectedKey === PICK_KEY || opts.customerPickOnly) return loaded ? loaded.selectedKey : null;
  const pickShown = Boolean(usablePick(opts, reasonCode));
  const currentStartMin = hhmmToMin(opts.service && opts.service.window && opts.service.window.start);
  const sameDay = opts.sameDay || [];
  const pool = pickShown ? sameDay : sameDay.concat(opts.days || []);
  const visible = pool.filter((opt) => optionVisibleForReason(opt, reasonCode, currentStartMin));
  const keyOf = (opt) => `${opt.kind}:${opt.date}:${opt.window.start}`;
  const keep = visible.find((opt) => keyOf(opt) === loaded.selectedKey) || visible[0];
  if (keep) return keyOf(keep);
  return pickShown ? PICK_KEY : null;
}

function resolveLoadedReason(loaded, currentReason) {
  const isExtra = EXTRA_REASONS.some((r) => r.code === currentReason);
  return isExtra && !loaded.options?.extraReasonsEnabled ? 'weather_rain' : currentReason;
}

function applyInitialReasonAndSlot(loaded, reason, setReason, setSelectedKey) {
  const effectiveReason = resolveLoadedReason(loaded, reason);
  setReason(effectiveReason);
  setSelectedKey(initialSelectedKeyFor(loaded, effectiveReason));
}
const resolveInitialReason = (code) => code || 'weather_rain';

// The 403 a technician without "Can move visits" gets when the pick option is
// on: no time options, only the hand-off.
function RainOutSheet({ service, initialReason, stopName, onClose, onDone }) {
  const fieldPortalClass = useFieldPortalClass();
  const [options, setOptions] = useState(null);
  const [error, setError] = useState('');
  const [reason, setReason] = useState(() => resolveInitialReason(initialReason));
  const [selectedKey, setSelectedKey] = useState(null);
  const [scope, setScope] = useState('job');
  const [notify, setNotify] = useState(true);
  const [busy, setBusy] = useState(false);
  // The tech chose to pick a day themselves instead of handing it to the customer.
  const [pickSwapped, setPickSwapped] = useState(false);
  // A move that COMMITTED but needs follow-up (failed stop, customer not texted,
  // advisory overlap): the result stays here until dismissed, and the Move
  // button stays locked — a retry would re-move the already-moved visit and
  // text the customer again. Same rule as the dispatch Quick Move sheet.
  const [attention, setAttention] = useState(null);
  const committed = !!attention;

  // Keep rain-OK stops: the server drops all-rain-OK stops from the
  // "rest of route" count and badges for a RAIN move only, so the fetch says
  // when the picked reason is rain. Only that bucket change refetches (not
  // every reason pick); the refetch keeps the highlighted slot. Until the list
  // for the new bucket arrives the loaded route count and conflicts belong to the
  // OTHER bucket, so "rest of route" is locked (`routeStale`); a failed refetch
  // shows a Retry and keeps it locked. This stop alone never depends on it.
  const rainReason = reason === 'weather_rain';
  const optionsLoaded = useRef(false);
  const [optionsRain, setOptionsRain] = useState(null);
  const [routeLoadError, setRouteLoadError] = useState('');
  const [routeRetry, setRouteRetry] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setRouteLoadError('');
    (async () => {
      try {
        const token = getAdminAuthToken();
        const res = await fetch(`${API}/api/tech/services/${service.id}/rain-out-options${rainReason ? '?reasonCode=weather_rain' : ''}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const data = await res.json().catch(() => ({}));
        const loaded = readOptionsAnswer(res, data);
        if (!cancelled) {
          setOptions(loaded.options);
          if (!optionsLoaded.current) applyInitialReasonAndSlot(loaded, reason, setReason, setSelectedKey);
          optionsLoaded.current = true;
          setOptionsRain(rainReason);
          // A rain list can drop every remaining stop (all rain-OK): the scope
          // chips then hide, so a "rest of route" pick must not stay behind them.
          if (!(loaded.options?.remainingRouteCount > 0)) setScope('job');
        }
      } catch (err) {
        if (cancelled) return;
        if (optionsLoaded.current) setRouteLoadError(err.message || 'Failed to refresh the route');
        else setError(err.message || 'Failed to load options');
      }
    })();
    return () => { cancelled = true; };
  }, [service.id, rainReason, routeRetry]);
  const routeStale = !!options && optionsRain !== null && optionsRain !== rainReason;
  // A rest-of-route Move needs the route list for THIS reason.
  const routeBlocked = scope === 'route' && routeStale;

  const allOptions = options ? [...(options.sameDay || []), ...(options.days || [])] : [];
  const keyOf = (opt) => `${opt.kind}:${opt.date}:${opt.window.start}`;
  // "Running behind" can only push a same-day visit LATER — hide same-day
  // presets at/before the current window (server rejects target_not_later).
  const hhmmMin = hhmmToMin;
  const currentStartMin = hhmmMin(options?.service?.window?.start);
  const optionVisibleFor = (opt, reasonCode) => optionVisibleForReason(opt, reasonCode, currentStartMin);
  // The pick row stands in for the day rows (only the same-day rows stay)
  // unless the tech swapped back to choosing a day themselves.
  const pickShownFor = (code) => !!usablePick(options, code) && (!pickSwapped || !!options?.customerPickOnly);
  const optionsFor = (code) => (pickShownFor(code) ? (options?.sameDay || []) : allOptions)
    .filter((opt) => optionVisibleFor(opt, code));
  const visibleOptions = optionsFor(reason);
  const pick = usablePick(options, reason);
  const pickOnly = !!options?.customerPickOnly;
  const pickShown = pickShownFor(reason);
  const pickSelected = pickShown && selectedKey === PICK_KEY;
  const first = customerFirstName(options, service);
  const selected = visibleOptions.find((opt) => keyOf(opt) === selectedKey) || null;
  // One lock for the Move button: no slot picked, a move in flight, or a move
  // that already committed and is showing its result. A hand-off needs no slot.
  const moveLocked = pickSelected ? busy || committed : !selected || busy || committed || routeBlocked;

  // Overlap disclaimer (owner ask 2026-08-12): the same-day presets are
  // pure clock offsets, so they can land on another booked stop — the
  // options payload annotates each with `conflicts` (name + window) from
  // the same occupancy predicate the server enforces at commit. Warn-only:
  // Move stays enabled; commit's locked check rejects real overlaps.
  const fmtHHMM = (v) => {
    const m = hhmmMin(v);
    if (m == null) return v;
    const h = Math.floor(m / 60);
    const h12 = h % 12 || 12;
    return `${h12}:${String(m % 60).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
  };
  // A route-scope same-day push shifts the remaining route stops by the
  // same delta (commit moves tail-first), so an overlap with a stop
  // that's moving too is not a definite failure — drop flagged siblings
  // from the warning while scope=route (codex #3375 P2).
  // `conflicts` = what THIS stop's new window hits, minus the stops that
  // shift with a route push (they vacate before it lands).
  // `routeConflicts` = what those shifted stops would themselves land on —
  // only real while scope=route, and the reason a route Move can fail
  // halfway with the earlier stops already booked and already texted.
  const conflictsFor = (src) => [
    ...(src?.conflicts || []).filter((c) => !(scope === 'route' && c.isRouteSibling)),
    ...(scope === 'route' && !routeStale ? (src?.routeConflicts || []) : []),
  ];
  const selectedConflicts = conflictsFor(selected);
  // GATE_TECH_SHIFT_HOURS: the stops a rest-of-route move would land outside the shift (one
  // row for each stop). Real only while the scope is the route, as routeConflicts.
  const shiftRowsOf = (src) => (scope === 'route' && !routeStale ? (src?.routeShiftConflicts || []) : []);
  const conflictLabel = (c) => {
    // A self-collision is two of THIS route's own stops projected onto one
    // window — naming a customer would be wrong, the fix is a different time.
    const who = c.isRouteSelfCollision
      ? 'another stop on this route landing at the same time'
      : (c.customerName || (c.isHold ? 'an estimate-slot hold' : 'another appointment'));
    const when = c.windowStart
      ? `, ${fmtHHMM(c.windowStart)}${c.windowEnd ? `-${fmtHHMM(c.windowEnd)}` : ''}`
      : '';
    const what = c.serviceType ? ` (${c.serviceType.toLowerCase()})` : '';
    return `${who}${when}${what}`;
  };

  // Reason side effects: no-show is single-stop only (server rejects route
  // scope); running late may hide the highlighted same-day preset.
  const pickReason = (code) => {
    setReason(code);
    if (SINGLE_STOP_REASONS.has(code)) setScope('job');
    const keepPick = selectedKey === PICK_KEY && pickShownFor(code);
    if (selectedKey && !keepPick) {
      const next = optionsFor(code);
      if (!next.some((opt) => keyOf(opt) === selectedKey)) {
        setSelectedKey(next[0] ? keyOf(next[0]) : (pickShownFor(code) ? PICK_KEY : null));
      }
    }
  };

  // Swap between the pick row and the day rows. Moving to the day rows leaves
  // the pick row, so the first still-visible day row takes the selection.
  const swapPick = () => {
    const toDays = !pickSwapped;
    setPickSwapped(toDays);
    if (!toDays) { setSelectedKey(PICK_KEY); return; }
    if (selectedKey !== PICK_KEY) return;
    const next = allOptions.find((opt) => optionVisibleFor(opt, reason));
    setSelectedKey(next ? keyOf(next) : null);
  };

  // Hand the stop to the customer: they get a text with route-fit days to
  // pick from, and the server takes the stop off this route.
  const handlePick = async () => {
    if (busy || committed) return;
    setBusy(true);
    setError('');
    try {
      const token = getAdminAuthToken();
      const res = await fetch(`${API}/api/tech/services/${service.id}/customer-pick`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reasonCode: reason }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      const result = summarizeCustomerPickResult(data, { first, offRoute: true });
      if (result.needsAttention) {
        setAttention(result);
        setBusy(false);
      }
      const slot = options?.service?.window;
      onDone({
        ...result,
        handoff: {
          id: String(service.id),
          first,
          last: customerLastName(service),
          serviceName: options?.service?.serviceType || service.service_type || service.serviceType || '',
          was: slot?.start && slot?.end ? `Today, ${fmtHHMM(slot.start)}-${fmtHHMM(slot.end)}` : 'Today',
          pickByLabel: pick.pickByLabel,
        },
      });
    } catch (err) {
      setError(err.message || 'Could not text the customer');
      setBusy(false);
    }
  };

  const handleCommit = async () => {
    if (pickSelected) { handlePick(); return; }
    if (!selected || busy || committed || routeBlocked) return;
    setBusy(true);
    setError('');
    try {
      const token = getAdminAuthToken();
      // The server books THIS stop into exactly this window (what's
      // displayed); on a route-wide same-day push it shifts the other
      // stops by this stop's window delta to preserve running order.
      const target = { date: selected.date, window: selected.window };
      const res = await fetch(`${API}/api/tech/services/${service.id}/rain-out`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reasonCode: reason,
          scope,
          target,
          notifyCustomer: notify,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(EXTRA_REASON_ERROR_COPY[data.error] || data.error || `HTTP ${res.status}`);
      // Shared reading of the commit result (lib/quickMoveResult.js, the same
      // one the dispatch sheet uses): report what actually HAPPENED, not the
      // request flag, and name the stops that need follow-up.
      const result = summarizeQuickMoveResult(data, { notify, display: selected.display, stopName });
      if (result.needsAttention) {
        setAttention(result);
        setBusy(false);
      }
      onDone(result);
    } catch (err) {
      setError(err.message || 'Quick Move failed');
      setBusy(false);
    }
  };

  const chip = (active) => ({
    padding: '7px 12px', borderRadius: 4, fontSize: 14, fontWeight: 500,
    border: `1px solid ${active ? FIELD.ink : FIELD.border}`,
    background: active ? 'rgba(28, 25, 23, .06)' : 'transparent',
    color: active ? FIELD.ink : FIELD.text, cursor: 'pointer',
  });

  return createPortal(
    <div
      className={fieldPortalClass}
      role="dialog"
      aria-modal="true"
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.7)', zIndex: 1000,
        display: 'flex', alignItems: 'flex-end', justifyContent: 'center',
        boxSizing: 'border-box',
        paddingTop: 'calc(12px + env(safe-area-inset-top, 0px))',
        paddingLeft: 'env(safe-area-inset-left, 0px)',
        paddingRight: 'env(safe-area-inset-right, 0px)',
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: FIELD.card, borderRadius: '6px 6px 0 0', width: '100%',
          maxWidth: 560, boxSizing: 'border-box', maxHeight: 'min(85vh, 100%)', overflowY: 'auto', padding: 20, paddingBottom: 'calc(20px + env(safe-area-inset-bottom, 0px))',
          border: `1px solid ${FIELD.border}`, borderBottom: 'none',
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 4 }}>
          <div style={{ fontSize: 17, fontWeight: 500, color: FIELD.text }}>
            ⛈️ Quick Move Appointment
          </div>
          <button type="button" onClick={onClose} aria-label="Close" style={{
            background: 'transparent', border: 'none', color: FIELD.muted, fontSize: 24, cursor: 'pointer', padding: '0 6px',
          }}>×</button>
        </div>
        <div style={{ fontSize: 14, color: FIELD.muted, marginBottom: 14 }}>
          {customerNameOf(service) || 'Customer'}
          {options?.today?.rainChance != null && ` · today ${options.today.rainChance}% rain`}
        </div>

        {error && (
          <div style={{
            marginBottom: 12, fontSize: 14, padding: '8px 10px', borderRadius: 4,
            background: '#fcebeb', border: '1px solid #a32d2d', color: '#a32d2d',
          }}>
            {error}
          </div>
        )}

        {routeLoadError && (
          <div style={{
            marginBottom: 12, fontSize: 14, padding: '8px 10px', borderRadius: 4,
            background: '#fcebeb', border: '1px solid #a32d2d', color: '#a32d2d',
          }}>
            {`Could not refresh the rest of the route for this reason (${routeLoadError}). This stop alone still works.`}
            {' '}
            <button type="button" onClick={() => setRouteRetry((n) => n + 1)} style={{ font: 'inherit', fontWeight: 600, color: 'inherit', textDecoration: 'underline', background: 'none', border: 'none', padding: 0, cursor: 'pointer' }}>
              Retry
            </button>
          </div>
        )}

        {attention && (
          <div
            role="alert"
            data-testid="quick-move-result"
            style={{
              marginBottom: 12, fontSize: 14, padding: '8px 10px', borderRadius: 4,
              background: 'rgba(133, 77, 14, .1)', border: '1px solid #854d0e', color: '#854d0e',
            }}
          >
            <div>{attention.message}</div>
            <ul style={{ margin: 0, paddingLeft: 18 }}>
              {attention.followUps.map((stop) => (
                <li key={stop.id} style={{ marginTop: 8 }}>
                  <strong style={{ fontWeight: 500 }}>{stop.name}</strong>
                  {': '}
                  {stop.issues.join('; ')}
                </li>
              ))}
            </ul>
            <button
              type="button"
              onClick={onClose}
              style={{
                marginTop: 10, padding: '8px 14px', borderRadius: 4, fontSize: 14, fontWeight: 500,
                border: '1px solid #854d0e', background: 'transparent', color: '#854d0e', cursor: 'pointer',
              }}
            >
              Done
            </button>
          </div>
        )}

        {!options && !error && (
          <div style={{ color: FIELD.muted, fontSize: 14, padding: 20, textAlign: 'center' }}>Loading options…</div>
        )}

        {options && (
          <>
            <div style={{ fontSize: 14, fontWeight: 500, color: FIELD.muted, marginBottom: 6 }}>REASON</div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 16 }}>
              {(options.extraReasonsEnabled ? [...RAIN_REASONS, ...EXTRA_REASONS] : RAIN_REASONS).map((r) => (
                <button key={r.code} type="button" onClick={() => pickReason(r.code)} style={chip(reason === r.code)}>
                  {r.label}
                </button>
              ))}
            </div>

            <div style={{ fontSize: 14, fontWeight: 500, color: FIELD.muted, marginBottom: 6 }}>MOVE TO</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 16 }}>
              {visibleOptions.length === 0 && !pickShown && (
                <div style={{ fontSize: 14, color: FIELD.muted }}>No slots available — call dispatch.</div>
              )}
              {visibleOptions.map((opt) => {
                const key = keyOf(opt);
                const active = key === selectedKey;
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setSelectedKey(key)}
                    style={{
                      textAlign: 'left', padding: '11px 13px', borderRadius: 6, fontSize: 14,
                      border: `1px solid ${active ? FIELD.ink : FIELD.border}`,
                      background: active ? 'rgba(28, 25, 23, .06)' : 'transparent', color: FIELD.text,
                      cursor: 'pointer', display: 'flex', justifyContent: 'space-between', alignItems: 'center',
                    }}
                  >
                    <span>
                      {opt.kind === 'same_day' ? '⏱️ ' : '📅 '}{opt.display}
                      {opt.driveMinutes != null && (
                        <span style={{ color: FIELD.muted, fontSize: 14 }}>{` · +${opt.driveMinutes} min drive`}</span>
                      )}
                      {opt.kind === 'same_day' && !EXTRA_REASON_CODES.has(reason) && (
                        <span style={{ color: FIELD.muted, fontSize: 14 }}> — storm may pass</span>
                      )}
                    </span>
                    {(conflictsFor(opt).length > 0 || opt.rainChance != null) && (
                      <span style={{ display: 'flex', gap: 8, alignItems: 'center', flexShrink: 0 }}>
                        {conflictsFor(opt).length > 0 && (
                          <span style={{ fontSize: 14, fontWeight: 500, color: '#854d0e' }}>overlaps</span>
                        )}
                        {opt.rainChance != null && (
                          <span style={{
                            fontSize: 14, fontWeight: 500,
                            color: opt.rainChance >= 50 ? '#854d0e' : '#1c1917',
                          }}>
                            {opt.rainChance}% 🌧{opt.rainScope === 'day' ? ' day' : ''}
                          </span>
                        )}
                      </span>
                    )}
                  </button>
                );
              })}
              {pickShown && (
                <PickRow first={first} pick={pick} active={pickSelected} onClick={() => setSelectedKey(PICK_KEY)} />
              )}
            </div>

            {pickOnly && (
              <div style={{ fontSize: 14, color: FIELD.muted, marginBottom: 16 }}>Moving this visit to a set time needs the office.</div>
            )}
            {!!pick && !pickOnly && (
              <PickSwap label={pickSwapped ? `Let ${first} pick instead` : 'Pick a day myself instead'} onClick={swapPick} />
            )}

            {/* Overlap disclaimer — warn-only: Move stays enabled, the
                server's locked occupancy check rejects real overlaps. */}
            {selectedConflicts.length > 0 && (
              <div style={{
                fontSize: 14, padding: '8px 10px', borderRadius: 4, marginTop: -8, marginBottom: 16,
                background: 'rgba(133, 77, 14, .1)', border: '1px solid #854d0e', color: '#854d0e',
              }}>
                {`⚠️ This time overlaps ${conflictLabel(selectedConflicts[0])}`}
                {selectedConflicts.length > 1 && ` and ${selectedConflicts.length - 1} more`}
                {' — the schedule will block this move. Pick a different time.'}
              </div>
            )}

            <RouteShiftNotice
              own
              rows={shiftRowsOf(selected)}
              formatTime={fmtHHMM}
              style={{
                fontSize: 14, padding: '8px 10px', borderRadius: 4, marginTop: -8, marginBottom: 16,
                background: 'rgba(133, 77, 14, .1)', border: '1px solid #854d0e', color: '#854d0e',
              }}
            />

            {!pickSelected && options.remainingRouteCount > 0 && !SINGLE_STOP_REASONS.has(reason) && (
              <>
                <div style={{ fontSize: 14, fontWeight: 500, color: FIELD.muted, marginBottom: 6 }}>APPLY TO</div>
                <div style={{ display: 'flex', gap: 8, marginBottom: 16 }}>
                  <button type="button" onClick={() => setScope('job')} style={chip(scope === 'job')}>
                    This stop only
                  </button>
                  <button type="button" onClick={() => setScope('route')} style={chip(scope === 'route')}>
                    Rest of route ({routeStale ? '…' : `${options.remainingRouteCount + 1} stops`})
                  </button>
                </div>
              </>
            )}

            {pickSelected && <PickPreview first={first} pick={pick} reason={reason} />}

            {!pickSelected && (
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14, color: FIELD.text, marginBottom: 16, cursor: 'pointer' }}>
                <input type="checkbox" checked={notify} onChange={(e) => setNotify(e.target.checked)} />
                Text customer{scope === 'route' ? 's' : ''} (includes reschedule + local forecast links)
              </label>
            )}

            <button
              type="button"
              onClick={handleCommit}
              disabled={moveLocked}
              style={{
                width: '100%', padding: '13px 0', borderRadius: 6, border: 'none',
                background: FIELD.ink, color: '#fff', fontSize: 15, fontWeight: 500,
                cursor: busy ? 'wait' : 'pointer', opacity: moveLocked ? 0.6 : 1,
              }}
            >
              {pickSelected
                ? (busy ? 'Sending…' : committed ? 'Sent' : `Text ${first} to pick a day`)
                : (busy ? 'Moving…' : committed ? 'Moved' : `Move ${scope === 'route' ? `${options.remainingRouteCount + 1} stops` : 'this stop'}${notify ? ' & text' : ''}`)}
            </button>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}

