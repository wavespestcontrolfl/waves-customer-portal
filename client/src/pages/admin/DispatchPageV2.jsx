import { useRecentDays, usePhoneListReturn, PhoneListPreview, PhoneListLoading } from "../../hooks/usePhoneListReturn";
import { useTabReady } from "../../hooks/useMobileTabTiming";
import { usePublishIntelligenceBarPageData } from '../../hooks/useIntelligenceBarPageData';
// client/src/pages/admin/DispatchPageV2.jsx
//
// Mobile-first orchestrator for /admin/dispatch under the dispatch-v2
// feature flag. Renders the day/week board, sidebars (RevenuePanelV2),
// and on mobile manages
// the action-sheet stack (MobileAppointmentDetailSheet,
// MobileCheckoutSheet, MobilePaymentSheet, MobileServicePickerSheet, and
// the four payment tender sheets). Reuses CompletionPanel /
// RescheduleModal / EditServiceModal / ProtocolPanel from SchedulePage so
// the V1 modal logic is shared rather than re-implemented.
//
// Endpoints:
//   GET  /admin/dispatch/services?date=…
//   PATCH /admin/services/:id              (status, notes, tech assignment)
//   POST /admin/services/:id/complete      (final products + observations)
//   POST /admin/services/:id/reschedule
//   POST /admin/services/:id/payment       (cash/check/card/manual-card)
//   POST /admin/services/:id/refund
//   GET  /admin/techs/availability
//
// Mobile-shell-v2 rule (CLAUDE.md): under 768px the page renders inside
// MobileAdminShell with a bottom tab bar and StickyActionBar.
//
// Audit focus:
// - Action-sheet stack management — opening one sheet from inside another
//   (e.g. checkout → payment → cash tender) needs careful focus / scroll
//   restoration so the user doesn't lose context on dismiss.
// - Day-grid drag-drop (TimeGridDay / TimeGridDays) — race conditions
//   between optimistic local move and the PATCH /admin/services/:id call.
// - Sidebar lazy loading — Suspense boundaries around RevenuePanelV2 etc.
//   should fail gracefully when the API for a panel times out.
// - Mobile vs desktop divergence — confirm the same appointment renders
//   the same details / action set on both, no orphaned mobile-only state
//   that desktop users can't reach.
import {
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useCallback,
  useMemo,
  Suspense,
} from "react";
import { lazyPanel } from "../../components/LazyPanel";
import { buildOnSiteMessageTarget } from "../../components/schedule/OnSiteContactRow";
import { createPortal } from "react-dom";
import { useOutletContext, useSearchParams } from "react-router-dom";
import {
  DispatchOfflineBanner,
  blockOfflineEnRoute,
  fetchScheduleWithOfflineFallback,
  resolveDispatchStaff,
  useDispatchOnlineReplay,
} from "./dispatchOfflineSupport";
import { Plus } from "lucide-react";
import { completionResumeOwed } from "../../lib/completionResumeOwed";
import { wdoFeeSeedFromVisit } from "../../lib/wdoFeeSeed";
import { withVisitProducts } from "../../components/schedule/VisitProductCatalog";
import { canOpenMoveLink, compactDayStop } from "../../components/schedule/visitActions";
import { withOfficeFields } from "../../components/schedule/useHydratedOfficeService";
import { buildScheduleMessageTarget } from "../../components/schedule/customerMessageHref";
import { buildScheduleQuickReplies } from "../../lib/scheduleQuickReplies";
import CustomerSmsPanel from "../../components/admin/customer360/CustomerSmsPanel";
import BatchRainOutSheet from "../../components/schedule/BatchRainOutSheet";
import {
  ViewModeSelectorV2,
  MonthViewV2,
} from "../../components/schedule/CalendarViewsV2";
import TimeGridDay from "../../components/schedule/TimeGridDay";
import RouteListDay, { DayLayoutToggle, useDayLayout } from "../../components/schedule/RouteListDay";
import TimeGridDays from "../../components/schedule/TimeGridDays";
import MobileWeekGrid from "../../components/schedule/MobileWeekGrid";
import PhoneScheduleDay from "../../components/schedule/PhoneScheduleDay";
import MobileDayStrip from "../../components/schedule/MobileDayStrip";
import MobileDispatchList, { formatWindow, sortByWindow } from "../../components/schedule/MobileDispatchList";
import RouteFocus, { PendingDayControls } from "../../components/schedule/RouteFocus";
import QuickActionMenu from "../../components/schedule/QuickActionMenu";
import useStopQuickLinks from "../../components/schedule/useStopQuickLinks";
import useDispatchReadiness from "../../components/schedule/useDispatchReadiness";
import ScheduleClientSearch from "../../components/schedule/ScheduleClientSearch";
import { onSiteTimeOf } from "../../lib/on-site-time";
import { completionBillingFacts, wrapUpSheetFields } from "../../lib/completion-billing-facts";
import { accessSheetFields } from "../../lib/schedule-access";
import RecurringAlertsBannerV2 from "../../components/schedule/RecurringAlertsBannerV2";
import HeldVisitsStrip, { heldVisitFormDefaults } from "./HeldVisitsStrip";
import OnHoldStrip from "./OnHoldStrip";
import CalendarRemindersStrip, { EditReminderModal, patchCalendarReminder } from "../../components/schedule/CalendarRemindersStrip";
import { computeDispatchInlineIds, mergeScheduleFeedReminders } from "../../components/schedule/inlineReminders";
import ScheduleBlockModal from "../../components/schedule/ScheduleBlockModal";
import ScheduleListView from "../../components/schedule/ScheduleListView";
import { getAdminUser } from "../../lib/adminAuth";
import { acquireVisitStepReloadHold } from "../../components/tech/TechNavigationLock";
import HorizontalScroll from "../../components/HorizontalScroll";
import useIsMobile from "../../hooks/useIsMobile";
import { ActionFeedback, Button, cn } from "../../components/ui";
import {
  etDateString,
  etStartOfWeek,
  formatETDate,
  isETToday as isETTodayStr,
} from "../../lib/timezone";
import { adminFetch, isRateLimitError } from "../../utils/admin-fetch";
import { useFeatureFlagReady } from "../../hooks/useFeatureFlag";
import { reportFlowFields, stationMapKnownOff, stationMapKnownOn } from "../../lib/pest-fast-complete";
import {
  mergePostPaymentService,
  fastCompleteSheetFor,
  invoicedSheetResponse,
  isProjectBackedCompletion,
  shouldReopenCompletionAfterPayment,
  TERMINAL_VISIT_STATUSES,
} from "../../lib/dispatchCompletionRouting";
import { shortAddress } from "../tech/visitBrief";
import { serviceWindowLabel } from "../tech/routeStops";
import { lawnSheetService } from "../tech/lawnSheetService";
import { requestDispatchSync } from "../../lib/dispatchSync";

// Tap-only sheets, modals, and secondary tabs stay out of the initial Schedule
// bundle so today's stops paint without parsing 2+ MB of dialogs first.
const BaseCompletionPanel = lazyPanel(
  () => import("./SchedulePage").then((m) => ({ default: m.CompletionPanel })),
  { dialog: "Visit completion" },
);
const BaseRescheduleModal = lazyPanel(
  () => import("./SchedulePage").then((m) => ({ default: m.RescheduleModal })),
  { dialog: "Reschedule appointment" },
);
const BaseEditServiceModal = lazyPanel(
  () => import("./SchedulePage").then((m) => ({ default: m.EditServiceModal })),
  { dialog: "Edit appointment" },
);
const ProtocolPanel = lazyPanel(
  () => import("./SchedulePage").then((m) => ({ default: m.ProtocolPanel })),
  { dialog: "Treatment protocol" },
);
const ProtocolReferenceTabV2 = lazyPanel(() => import("./ProtocolReferenceTabV2"));
const BaseMobileAppointmentDetailSheet = lazyPanel(
  () => import("../../components/schedule/MobileAppointmentDetailSheet"),
  { dialog: "Appointment details" },
);
const MobileCheckoutSheet = lazyPanel(
  () => import("../../components/schedule/MobileCheckoutSheet"),
  { dialog: "Checkout" },
);
const MobilePaymentSheet = lazyPanel(
  () => import("../../components/schedule/MobilePaymentSheet"),
  { dialog: "Collect payment" },
);
const MobileServiceEditModal = lazyPanel(
  () => import("../../components/schedule/MobileServiceEditModal"),
  { dialog: "Edit appointment" },
);
const MarkPrepaidModal = lazyPanel(
  () => import("../../components/schedule/MarkPrepaidModal"),
  { dialog: "Mark prepaid" },
);
const CreateAppointmentModal = lazyPanel(
  () => import("../../components/schedule/CreateAppointmentModal"),
  { dialog: "New appointment" },
);
const ScheduleCustomerSidebar = lazyPanel(
  () => import("../../components/schedule/ScheduleCustomerSidebar"),
  { dialog: "Customer details" },
);
const Customer360ProfileV2 = lazyPanel(
  () => import("../../components/admin/Customer360ProfileV2"),
  { dialog: "Customer profile" },
);
const CreateProjectModal = lazyPanel(
  () => import("../../components/tech/CreateProjectModal"),
  { dialog: "New project" },
);
const ProjectDetail = lazyPanel(
  () => import("./ProjectsPage").then((m) => ({ default: m.ProjectDetail })),
  { dialog: "Project details" },
);
const BaseVisitCloseoutSheet = lazyPanel(
  () => import("../../components/admin/VisitCloseoutSheet"),
  { dialog: "Visit closeout" },
);
const FastCompleteTreeShrubSheet = lazyPanel(
  () => import("../../components/tech/FastCompleteTreeShrubSheet"),
  { dialog: "Complete tree and shrub visit" },
);
const BaseFastCompleteLawnSheet = lazyPanel(
  () => import("../../components/tech/FastCompleteLawnSheet"),
  { dialog: "Complete lawn visit" },
);
const FastCompleteAssessmentSheet = lazyPanel(
  () => import("../../components/tech/FastCompleteAssessmentSheet"),
  { dialog: "Complete assessment" },
);
const FastCompleteLawnReserviceSheet = lazyPanel(
  () => import("../../components/tech/FastCompleteLawnReserviceSheet"),
  { dialog: "Complete lawn reservice" },
);
const FastCompleteSheet = lazyPanel(
  () => import("../../components/tech/FastCompleteSheet"),
  { dialog: "Complete visit" },
);

const RevenuePanel = lazyPanel(
  () => import("../../components/dispatch/RevenuePanelV2"),
);

// GATE_DAY_ONLY_PROMISE part E: these open on a row from ANY feed. The editors wait for the visit's office fields when the
// row lacks them (a moving save must not overwrite the stored "customer asked for this time"); the sheet shows at once.
const CompletionPanel = withVisitProducts(BaseCompletionPanel);
const VisitCloseoutSheet = withVisitProducts(BaseVisitCloseoutSheet);
const FastCompleteLawnSheet = withVisitProducts(BaseFastCompleteLawnSheet, "catalog");
const RescheduleModal = withOfficeFields(BaseRescheduleModal, { block: true });
const EditServiceModal = withOfficeFields(BaseEditServiceModal, { block: true });
const MobileAppointmentDetailSheet = withOfficeFields(BaseMobileAppointmentDetailSheet, { block: false });

const ACTIVE_MOBILE_COMPLETION_STATUSES = new Set(["en_route", "on_site"]);
const PRE_SERVICE_STATUSES = new Set(["pending", "confirmed", "rescheduled"]);

// A completed visit may reopen CompletionPanel ONLY when it still owes the
// completion itself: (a) the invoice-mint resume marker (503
// backfill_invoice_mint_failed), or (b) a status-only completion — the
// day payload says has_service_record === false (strict: a legacy payload
// without the flag stays closed). The server's /complete accepts
// completed→completed (evaluateTerminalTransition same-status) and mints
// the service record + invoice from the tech's completion data; Billing
// Recovery deep-links these rows here via ?completeService=.
export function completedVisitOwesCompletion(service) {
  if (String(service?.status || "").toLowerCase() !== "completed") return false;
  // The durable resume marker wins: it is only ever set by CompletionPanel's
  // own committed submit, so a committed side-effect chain owes its replay
  // regardless of how the project heuristics classify the row (a cut-over
  // typed visit with a leftover linked project and a failed profile lookup
  // would otherwise lose its resume — Codex #3799 r5).
  if (completionResumeMarked(service)) return true;
  if (service?.visitCloseoutPacket) return true;
  // A completed project-backed visit is closed by definition — handleComplete
  // refuses it (projectCompletionIsClosed) and CompletionPanel never owns
  // it, so a status-only reopen would be a dead end (Codex #3799 r1).
  if (projectCompletionIsClosed(service)) return false;
  return service?.has_service_record === false;
}

// The "Closeout owed" cue on the dispatch surfaces (mobile list, day grid,
// 5-day / week grid) keys on the resume marker ONLY: a completed visit whose
// committed closeout still owes a side effect on THIS device after a 503 —
// the #3783 scenario. Status-only completions (has_service_record === false,
// the Billing Recovery backlog) keep their existing tap-to-open path but are
// deliberately not badged here; that population needs its own lane.
export function completionResumeMarked(service) {
  if (String(service?.status || "").toLowerCase() !== "completed") return false;
  return completionResumeOwed(service?.id);
}


function shouldOpenMobileCompletion(service) {
  const status = String(service?.status || "").toLowerCase();
  return (
    ACTIVE_MOBILE_COMPLETION_STATUSES.has(status) ||
    PRE_SERVICE_STATUSES.has(status) ||
    completedVisitOwesCompletion(service)
  );
}

function openMobileRouteStop(service, handleComplete, setDetailService) {
  if (shouldOpenMobileCompletion(service)) handleComplete(service);
  else setDetailService(service);
}

function projectCompletionIsClosed(service) {
  return isProjectBackedCompletion(service)
    && (service?.linkedProject?.status === "closed" || service?.status === "completed");
}

// Visit statuses the dispatch status route treats as terminal — the
// appointment detail sheet hides Cancel/No-show for these, and the
// continue-snapshot sync below refuses to downgrade past them.
const API_BASE = import.meta.env.VITE_API_URL || "/api";


const formatDateISO = (d) => etDateString(d);

function dateAtNoonUTC(dateStr) {
  const [year, month, day] = dateStr.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day, 12, 0, 0));
}

function addDaysISO(dateStr, days) {
  const d = dateAtNoonUTC(dateStr);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function addMonthsISO(dateStr, months) {
  const d = dateAtNoonUTC(dateStr);
  d.setUTCMonth(d.getUTCMonth() + months);
  return d.toISOString().slice(0, 10);
}

function formatDateDisplay(dateStr) {
  return formatETDate(dateAtNoonUTC(dateStr), {
    weekday: "long",
    month: "long",
    day: "numeric",
    year: "numeric",
  });
}

const isToday = (dateStr) => isETTodayStr(dateStr);

// "08:00", "09:30" → 90. Returns undefined for missing/malformed input so the
// modal can fall back to the chosen service's default duration.
function slotDurationMinutes(start, end) {
  if (!start || !end) return undefined;
  const sm = start.match(/^(\d{1,2}):(\d{2})/);
  const em = end.match(/^(\d{1,2}):(\d{2})/);
  if (!sm || !em) return undefined;
  const minutes =
    Number(em[1]) * 60 + Number(em[2]) - (Number(sm[1]) * 60 + Number(sm[2]));
  return minutes > 0 ? minutes : undefined;
}


const SCHEDULE_TABS = [
  { id: "board", label: "Schedule" },
  { id: "protocols", label: "Protocols" },
  // Scores ranks jobs by revenue: owner-only (owner 2026-11-04, D2 A).
  { id: "revenue", label: "Scores", desktopOnly: true, adminOnly: true },
];

// The signed-in user scopes the Fast Complete attempts this device saves, as
// Tech Home scopes them (staffIdForDevice), so either page finds them: the
// profile AdminLayout verified, the stored copy only as a fallback (a failed
// cache write can leave it missing; GitHub Codex P2 on #6001).
// What the lawn re-service sheet reads from the schedule row: its labels, and
// the visit the user opened, checked against the live context (the same fields
// TechHomePage routes the sheet with).
function onSiteAtOf(row) {
  return [row?.onSiteAt, row?.arrivedAt, row?.arrived_at, row?.actualStartTime, row?.actual_start_time, row?.checkInTime, row?.check_in_time].find(Boolean) || null;
}

function lawnReserviceSheetService(row) {
  return {
    // What the Wrap-up reads: billing facts, the customer, the check-in time.
    ...wrapUpSheetFields(row),
    // The stop's gate and access codes for the sheet header.
    ...accessSheetFields(row),
    id: row.id,
    customerName: row.customer_name || row.customerName,
    serviceType: row.service_type || row.serviceType,
    address: shortAddress(row.address) || row.address || "",
    timeLabel: serviceWindowLabel(row) || "",
    onSiteAt: onSiteAtOf(row),
    routedCustomerId: row.customerId || row.customer_id || null,
    routedScheduledDate: row.scheduledDate || row.scheduled_date || null,
    routedPropertyId: "propertyId" in row ? row.propertyId : undefined,
    routedAddress: typeof row.address === "string" ? row.address : null,
    // Already invoiced from the payment flow: the sheet posts the full form's
    // invoiceAlreadySent (lib/completion-invoice-fields.js).
    completionInvoiceAlreadySent: !!row.completionInvoiceAlreadySent,
    // GATE_RESERVICE_ASKS rides the same row: only an exact true shows "They told us" on the sheet.
    reserviceAsksEnabled: row.reserviceAsksEnabled === true,
  };
}

function fastCompleteOperatorOf(outlet) {
  const verified = outlet?.user;
  const user = verified?.id ? verified : getAdminUser();
  return String(user?.id || "");
}

// The customer shape CreateAppointmentModal's defaultCustomer takes, from a
// GET /admin/customers/:id record.
function modalCustomerFrom(record) {
  const c = record || {};
  const address = c.address || {};
  return {
    id: c.id,
    firstName: c.firstName || "",
    lastName: c.lastName || "",
    phone: c.phone || "",
    address: address.line1 || "",
    city: address.city || "",
    zip: address.zip || "",
    tier: c.tier || null,
  };
}

const BOOKING_LINK_QUERY_KEYS = ["customer", "book", "chooseTime", "windowStart", "propertyId", "techId"];

function parseBookingLinkQuery(searchParams) {
  const customerId = searchParams.get("customer")?.trim() || "";
  const bookFlag = searchParams.get("book") === "1";
  if (!customerId && !bookFlag) return null;
  const rawDate = searchParams.get("date");
  const rawWindow = searchParams.get("windowStart");
  return {
    customerId,
    bookFlag,
    chooseTime: searchParams.get("chooseTime") === "1",
    linkedDate: /^\d{4}-\d{2}-\d{2}$/.test(rawDate || "") ? rawDate : undefined,
    linkedWindow: /^([01]\d|2[0-3]):00$/.test(rawWindow || "") ? rawWindow : undefined,
    linkedPropertyId: searchParams.get("propertyId") || undefined,
    linkedTechId: searchParams.get("techId") || undefined,
  };
}

function buildBookingLinkDefaults(link, customer, openKey) {
  return {
    openKey,
    ...(link.linkedDate ? { date: link.linkedDate } : {}),
    ...(link.linkedWindow ? { windowStart: link.linkedWindow } : {}),
    ...(link.linkedPropertyId ? { propertyId: link.linkedPropertyId } : {}),
    ...(link.linkedTechId ? { techId: link.linkedTechId } : {}),
    ...(customer ? { customer } : {}),
    ...(customer && link.chooseTime && !link.linkedWindow ? { requireTimeChoice: true } : {}),
  };
}

function stripBookingLinkParams(searchParams) {
  const next = new URLSearchParams(searchParams);
  for (const key of BOOKING_LINK_QUERY_KEYS) next.delete(key);
  return next;
}

// Board header SPRAY word colors: a rain HOLD reads as an alert, a wind check as a caution.
const SPRAY_STATUS_TONE = { HOLD: "text-alert-fg", "CHECK WIND": "text-amber-700" };

// Hold automatic out-of-date tab reloads while any visit completion, closeout,
// checkout, or tender sheet is open on the Schedule page (P1-21).
function useDispatchVisitStepReloadHold(values) {
  const open = values.some(Boolean);
  useEffect(() => {
    if (!open) return undefined;
    return acquireVisitStepReloadHold();
  }, [open]);
}

// A menu can outlive a day refresh. Only move actions off the card when
// the live visit still belongs to this customer on the displayed day.
function phoneStopActions({ compactDay, services, date, stopMenuService, technicians, onProtocol, onEnRoute, onRefresh }) {
  if (!compactDay || !stopMenuService || stopMenuService.scheduledDate !== date) return null;
  const visit = services.find((row) => row.id === stopMenuService.id && row.customerId === stopMenuService.customerId);
  if (!compactDayStop(visit, date)) return null;
  return { visit, technicians, onProtocol, onEnRoute: isToday(date) ? null : onEnRoute, onRefresh };
}

function DispatchDateControls({ phoneDay, date, dateHeader, setDate, activeTab, setActiveTab, viewMode,
  setViewMode, isMobile, shiftDate, onAppointment, children }) {
  const changeView = (mode) => {
    setViewMode(mode);
    if (mode === "day") setActiveTab("board");
  };
  if (phoneDay) return (
    <PhoneScheduleDay date={date} onSelect={setDate} onShiftDay={shiftDate}
      onWeek={() => changeView("week")} onAppointment={onAppointment}>
      {children}
    </PhoneScheduleDay>
  );
  const arrow = "w-11 h-11 md:w-8 md:h-8 rounded-sm border-hairline border-solid border-zinc-300 bg-white text-zinc-700 text-14 u-focus-ring hover:bg-zinc-50 inline-flex items-center justify-center flex-shrink-0";
  return (
    <>
      <div className="flex justify-center items-center gap-1.5 mb-4 flex-wrap">
        <button type="button" onClick={() => shiftDate(-1)} className={arrow} title="Previous">Prev</button>
        <span className="u-nums text-14 font-medium text-zinc-900 text-center px-2 md:min-w-[220px]">{dateHeader}</span>
        <button type="button" onClick={() => shiftDate(1)} className={arrow} title="Next">Next</button>
        {!isToday(date) && (
          <Button size="sm" variant="secondary" onClick={() => setDate(formatDateISO(new Date()))}>Today</Button>
        )}
        {children}
      </div>
      {activeTab === "board" && (
        <div className="max-w-md mx-auto mb-4">
          <ScheduleClientSearch onSelect={onAppointment} />
        </div>
      )}
      {!isMobile && activeTab === "board" && (
        <div className="flex justify-center mb-4">
          <ViewModeSelectorV2 viewMode={viewMode} onViewModeChange={changeView} />
        </div>
      )}
      {isMobile && viewMode === "day" && <MobileDayStrip date={date} onSelect={setDate} />}
      {activeTab === "board" && (
        <div className="md:hidden mb-3 grid grid-cols-2 gap-1.5">
          {["day", "week"].map((mode) => (
            <button type="button" key={mode} onClick={() => changeView(mode)}
              className={cn(
                "inline-flex items-center justify-center text-14 font-medium px-2 h-11 rounded-sm border-hairline border-solid u-focus-ring transition-colors",
                viewMode === mode ? "bg-zinc-900 text-white border-zinc-900" : "bg-white text-ink-secondary border-zinc-300",
              )}>
              {mode === "day" ? "Day" : "Week"}
            </button>
          ))}
        </div>
      )}
    </>
  );
}

function ScheduleBlockButton({ verifiedRole, onClick }) {
  if (verifiedRole !== "admin") return null;
  return (
    <Button size="sm" variant="secondary" onClick={onClick}>
      Block Time
    </Button>
  );
}

function RainOutRouteButton({ verifiedRole, enabled, activeTab, viewMode, onClick }) {
  if (verifiedRole !== "admin" || enabled !== true || activeTab !== "board" || viewMode !== "day") return null;
  return (
    <Button size="sm" variant="secondary" onClick={onClick}>
      Rain-Out Route
    </Button>
  );
}

function RainOutRouteDialog({ open, initialDate, todayDate, technicians, onClose, onDone }) {
  if (!open) return null;
  return (
    <BatchRainOutSheet
      initialDate={initialDate}
      todayDate={todayDate}
      technicians={technicians}
      onClose={onClose}
      onDone={onDone}
    />
  );
}

export { buildScheduleMessageTarget };

function ScheduleMessageSheet({ target, isAdmin, onClose }) {
  const quickReplies = useMemo(
    () => (target && !target.onSiteVisitId ? buildScheduleQuickReplies(target.greetingFirstName) : null),
    [target],
  );
  if (!target) return null;
  return (
    <CustomerSmsPanel
      key={target.onSiteVisitId ? `onsite:${target.onSiteVisitId}:${target.customer.phone}` : (target.customer.id || target.customer.phone)}
      customer={target.customer}
      subtitle={target.subtitle}
      onSiteVisitId={target.onSiteVisitId || null}
      quickReplies={quickReplies}
      link={target.link}
      layout="sheet"
      isAdmin={isAdmin}
      markReadOnOpen={isAdmin}
      open
      onClose={onClose}
    />
  );
}

function buildDispatchReminderProps({ remindersState, safeData, date, isMobile, dayLayout, technicians, services, isAdminRole, verifiedRole, adminFetch, setScheduleRefreshKey, fetchSchedule, setEditingReminder, onReassignError }) {
  const active = mergeScheduleFeedReminders(remindersState.active, safeData.calendarReminders || []);
  const inlineReminderIds = computeDispatchInlineIds({ active, date, isMobile, dayLayout, technicians, services });
  const refreshAll = () => { setScheduleRefreshKey((k) => k + 1); fetchSchedule(date); };
  const onReminderStatusChange = remindersState.onStatusChange || (async (id, status) => {
    try { await patchCalendarReminder(adminFetch, id, { status }); refreshAll(); }
    catch (err) { onReassignError?.(err instanceof Error ? err : new Error(err?.message || "Could not update reminder.")); }
  });
  const onReassignReminder = verifiedRole === "admin" ? async (id, assignedToId) => {
    try { await patchCalendarReminder(adminFetch, id, { assignedToId }); refreshAll(); }
    catch (err) { onReassignError?.(err instanceof Error ? err : new Error(err?.message || "Could not reassign reminder.")); }
  } : undefined;
  return {
    inlineReminderIds,
    refreshAll,
    viewProps: {
      reminders: active,
      scheduleBlocks: safeData.scheduleBlocks || [],
      dayDriveMinutes: safeData.dayDriveMinutes ?? null,
      onReminderStatusChange,
      onEditReminder: setEditingReminder,
      onReassignReminder,
      reminderBusyId: remindersState.busyId,
    },
    modalProps: { isAdmin: isAdminRole, technicians, request: adminFetch, onSaved: refreshAll },
  };
}

function dayLabels(services = []) {
  return sortByWindow(services).slice(0, 6).map((visit) => ({
    id: visit.id, name: visit.customerName, detail: formatWindow(visit),
  }));
}

function PendingSchedule({ date, place, recent, outlet, day, onShiftDay, onToday }) {
  const phoneDay = outlet?.phoneLists && day;
  const preview = place?.options.date === date ? place : phoneDay ? recent : null;
  return (
    <>
      {phoneDay && <PendingDayControls date={date} onShiftDay={onShiftDay} onToday={onToday} />}
      <PhoneListPreview place={preview} fallbackName="Visit">
        <PhoneListLoading>Loading schedule…</PhoneListLoading>
      </PhoneListPreview>
    </>
  );
}

export default function DispatchPageV2({
  activeTab: controlledActiveTab,
  setOpenCreateHandler,
} = {}) {
  const isMobile = useIsMobile();
  const [searchParams, setSearchParams] = useSearchParams();
  const outlet = useOutletContext();
  const place = usePhoneListReturn(outlet, "schedule");
  const feedbackRetryEnabled = searchParams.get("feedback") === "1";
  // Controlled mode: when AdminDispatchPage drives the active sub-tab via
  // the top-level pill, the internal tab strip + mobile pills + More sheet
  // are hidden and `setActiveTab` becomes a no-op.
  const isControlled = controlledActiveTab !== undefined;
  const [internalActiveTab, setInternalActiveTab] = useState("board");
  const activeTab = isControlled ? controlledActiveTab : internalActiveTab;
  const setActiveTab = isControlled ? () => {} : setInternalActiveTab;

  // On mobile, desktopOnly tabs (Job Scores) are
  // hidden from both the top row and the More sheet. If a returning user's
  // persisted activeTab is one of those, snap back to 'board' so they don't
  // land on a panel they can't navigate away from. Skip in controlled mode —
  // the parent owns the active tab.
  useEffect(() => {
    if (isControlled || !isMobile) return;
    const current = SCHEDULE_TABS.find((t) => t.id === activeTab);
    if (current?.desktopOnly) setInternalActiveTab("board");
  }, [isControlled, isMobile, activeTab]);
  // Day view layout: Grid (time grid) or Route (stop list per technician).
  const [dayLayout, setDayLayout] = useDayLayout();
  const [remindersState, setRemindersState] = useState({ reminders: [], active: [], busyId: null, onStatusChange: null });
  const [editingReminder, setEditingReminder] = useState(null);
  // Default desktop to Week (multi-day grid); phones still open on Day,
  // which is what techs and Virginia want when triaging in the field.
  const [viewMode, setViewMode] = useState(() => {
    // In controlled mode with a non-board sub-tab (Protocols / Job
    // Scores), the panel only renders when
    // viewMode === 'day'. Initialize to 'day' so deep-linking to those
    // tabs (e.g. /admin/dispatch?tab=protocols) doesn't render the week
    // calendar instead of the requested panel.
    if (isControlled && controlledActiveTab !== "board") return "day";
    // A ?date= deep link (e.g. the dashboard's Stale Visits card) targets one
    // specific day — open Day view on it instead of the default week grid.
    if (/^\d{4}-\d{2}-\d{2}$/.test(searchParams.get("date") || "")) return "day";
    if (place) return place.options.viewMode;
    if (typeof window === "undefined") return "week";
    return window.matchMedia("(max-width: 767px)").matches ? "day" : "week";
  });

  // Same idea for *runtime* tab swaps from AdminDispatchPage's pill: if
  // the parent flips activeTab to a non-board sub-tab while we're sitting
  // on Week / 5-Day / Month, snap back to Day so the panel renders.
  useEffect(() => {
    if (!isControlled) return;
    if (controlledActiveTab !== "board" && viewMode !== "day") {
      setViewMode("day");
    }
  }, [isControlled, controlledActiveTab, viewMode]);
  // Initial-load only (like ?customer=): a valid ?date= deep link opens the
  // schedule on that day; navigating afterward doesn't rewrite the URL.
  const [date, setDate] = useState(() => {
    const linkedDate = searchParams.get("date");
    if (/^\d{4}-\d{2}-\d{2}$/.test(linkedDate || "")) return linkedDate;
    return place?.options.date ?? formatDateISO(new Date());
  });
  // Async refreshes may finish after the operator has moved to another day.
  // Keep the displayed date available to late modal callbacks and response
  // guards without tying fetchSchedule's identity to date changes.
  const pendingScheduleRequestRef = useRef(null);
  const scheduleLoadErrorRef = useRef(null);
  const displayedDateRef = useRef(date);
  displayedDateRef.current = date;
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [completingService, setCompletingService] = useState(null);
  // Tree & Shrub Fast Complete: the one-screen sheet
  // an eligible visit opens instead of CompletionPanel.
  const [treeShrubFastService, setTreeShrubFastService] = useState(null);
  const [lawnFastService, setLawnFastService] = useState(null);
  // The Waves Assessment's one-screen sheet (GATE_ASSESSMENT_FAST_COMPLETE).
  const [assessmentFastService, setAssessmentFastService] = useState(null);
  // The lawn re-service's own sheet (owner 2026-10-08), as the technician home opens it.
  const [lawnReserviceFastService, setLawnReserviceFastService] = useState(null);
  // Pest Fast Complete (GATE_FAST_COMPLETE_REPORT, owner 2026-10-05): the
  // one-screen report-flow sheet a regular pest visit opens here, as it does
  // on the technician home page.
  const [pestFastService, setPestFastService] = useState(null);
  // The station map: a station visit opens the sheet only once the server has
  // said the flag is off (isTypedReportEligible), as on the technician home.
  const stationMap = useFeatureFlagReady("station-map-v1");
  const stationMapOff = stationMapKnownOff(stationMap);
  // GATE_STATION_FAST_COMPLETE: with the map known ON, a termite or rodent bait
  // station visit also opens the sheet, which carries the station checks.
  const stationSheetOn = stationMapKnownOn(stationMap);
  const dispatchStaff = resolveDispatchStaff(outlet);
  const dispatchStaffRef = useRef(dispatchStaff);
  dispatchStaffRef.current = dispatchStaff;
  const [offlineSnapshotAt, setOfflineSnapshotAt] = useState(null);
  const fastCompleteOperatorId = fastCompleteOperatorOf(outlet);
  // The role AdminLayout verified; the stored copy only as a fallback (a failed
  // cache write can leave it missing or stale), as fastCompleteOperatorOf reads.
  const verifiedRole = (outlet?.user?.id ? outlet.user : getAdminUser())?.role || null;
  const isAdminRole = verifiedRole === "admin";
  const [messageTarget, setMessageTarget] = useState(null);
  const openCustomerMessages = useCallback(
    (svc) => {
      setMessageTarget((prev) => buildScheduleMessageTarget(svc, isAdminRole) || prev);
    },
    [isAdminRole],
  );
  const openOnSiteMessages = useCallback((svc, contact) => { const next = buildOnSiteMessageTarget(isAdminRole, svc, contact); if (next) setMessageTarget(next); }, [isAdminRole]);
  const closeCustomerMessages = useCallback(() => setMessageTarget(null), []);
  const scheduleTabs = SCHEDULE_TABS.filter((t) => !t.adminOnly || isAdminRole);
  const [closingVisitId, setClosingVisitId] = useState(null);
  const [projectService, setProjectService] = useState(null);
  // In-place project editor (owner ask 2026-07-13): a project-backed visit's
  // report opens right here in the schedule — the same interaction as the
  // pest CompletionPanel — instead of bouncing to the Jobs page.
  const [continueProjectId, setContinueProjectId] = useState(null);
  // The visit behind the open report — powers the appointment-details
  // handoff (cancel/no-show/reschedule/rain-out/price) from the report
  // surfaces, mirroring the pest CompletionPanel's Details pill. Set and
  // cleared together with continueProjectId.
  const [continueProjectService, setContinueProjectService] = useState(null);
  // Keep that snapshot pinned to the LIVE schedule row (Codex P1): closing
  // the report inside ProjectDetail also completes the visit and refreshes
  // the schedule via onChanged — a stale pre-close snapshot handed to the
  // detail sheet would offer Cancel/No-show against a completed compliance
  // visit. Re-pointing on every refresh keeps the sheet's status gating
  // truthful; a row that left the day view clears the handoff. Reads
  // data?.services (the state), not the post-early-return derived const —
  // this hook must run unconditionally. Settles in one pass: once the
  // snapshot IS the live row the effect stops writing.
  useEffect(() => {
    if (!continueProjectService) return;
    const fresh = (data?.services || []).find(
      (s) => String(s.id) === String(continueProjectService.id),
    );
    // A miss is NOT a clear (Codex r2): mobile Week mode rows come from the
    // /week payload and legitimately aren't in the selected day's response —
    // clearing on miss killed the Details pill for every week row. Week-row
    // staleness after an in-editor close is covered by the close signal
    // (onChanged {visitCompleted}) and the sheet's own terminal gating.
    if (fresh && fresh !== continueProjectService) {
      // Never downgrade a terminal snapshot with an older row (Codex r3 P1):
      // the close signal marks the snapshot completed while fetchSchedule is
      // still in flight, so this effect re-runs against the PRE-close day
      // payload first — accepting that stale active-looking row would
      // resurrect the Details pill and hand a live-looking visit to the
      // action sheet.
      if (
        TERMINAL_VISIT_STATUSES.has(String(continueProjectService.status))
        && !TERMINAL_VISIT_STATUSES.has(String(fresh.status))
      ) {
        return;
      }
      // Keep the created-project seed through the same window (Codex r6
      // P2): onCreated stamps linkedProject onto the snapshot before
      // fetchSchedule resolves — a stale day row without it would strip
      // the link and reopen the duplicate-create path from Details →
      // Complete project.
      if (
        continueProjectService.linkedProject?.id
        && !fresh.linkedProject?.id
      ) {
        return;
      }
      setContinueProjectService(fresh);
    }
  }, [data, continueProjectService]);
  // Bumped after payment detours (Details → checkout) so the mounted
  // ProjectDetail reloads its closeoutPreview (preserveEdits) — otherwise
  // the footer keeps the stale billing block and Close project stays
  // disabled (Codex r10 P2).
  const [projectReloadKey, setProjectReloadKey] = useState(0);
  // Mirrors ProjectDetail's dirty state (via onDirtyChange) so the overlay
  // backdrop can confirm before discarding unsaved report edits
  // (Codex r14 P2). Re-synced on every editor mount; stale values after
  // unmount are unreachable (the backdrop only exists while mounted).
  const [projectEditorDirty, setProjectEditorDirty] = useState(false);
  // ProjectDetail needs the types registry for form labels/fields; fetched
  // once on first open, then cached for the session.
  const [projectTypesRegistry, setProjectTypesRegistry] = useState(null);
  useEffect(() => {
    if (!continueProjectId || projectTypesRegistry) return;
    // This page's adminFetch (utils/admin-fetch) returns the PARSED body,
    // not a Response — calling .json() on it threw and permanently cached
    // an empty registry, which blanked every findings field in the
    // in-place editor (Codex round-2 P2).
    adminFetch("/admin/projects/types")
      .then((d) => {
        // Only cache a real registry (Codex r15 P2): caching {} on a
        // transient failure or empty payload satisfied the loaded-guard
        // above and permanently blanked every findings field in the
        // in-place editor. Left null, the next editor open retries.
        const types = d?.types;
        if (types && Object.keys(types).length) {
          setProjectTypesRegistry(types);
        }
      })
      .catch(() => {});
  }, [continueProjectId, projectTypesRegistry]);
  const [rescheduleService, setRescheduleService] = useState(null);
  const [editingService, setEditingService] = useState(null);
  const [detailService, setDetailService] = useState(null);
  // The phone stop menu (owner 2026-12-03): one at a time, held here so a list refresh cannot drop it mid-tap.
  const [stopMenuService, setStopMenuService] = useState(null);
  // A Quick link from the stop menu opens the message sheet with the link in the draft (useStopQuickLinks).
  const openLinkedMessage = useCallback((target) => {
    setStopMenuService(null);
    setMessageTarget(target);
  }, []);
  const { pending: linkPending, error: linkError, notice: linkNotice, mint: mintQuickLink, reset: resetQuickLinks } = useStopQuickLinks(openLinkedMessage);
  const closeStopMenu = useCallback(() => {
    resetQuickLinks();
    setStopMenuService(null);
  }, [resetQuickLinks]);
  // Its Cancel row opens Details on that row's cancel panel once; closing Details or opening another row drops it.
  const [cancelPanelFor, setCancelPanelFor] = useState(null);
  useEffect(() => {
    setCancelPanelFor((row) => (row === detailService ? row : null));
  }, [detailService]);
  // Edit appointment reads /admin/payers and saves through PUT /:id/update-details,
  // both office-only: a technician who opens a visit on the desktop grids,
  // the list or the sidebar gets its Details sheet instead.
  const openVisitEditor = (svc) => {
    if (isAdminRole) setEditingService(svc);
    else setDetailService(svc);
  };
  const [checkoutService, setCheckoutService] = useState(null);
  const [paymentData, setPaymentData] = useState(null);
  useDispatchVisitStepReloadHold([
    closingVisitId,
    completingService,
    treeShrubFastService,
    lawnFastService,
    assessmentFastService,
    lawnReserviceFastService,
    pestFastService,
    checkoutService,
    paymentData,
  ]);
  // Staged handoffs are PER SERVICE (Map serviceId → handoff): a singleton
  // let an earlier visit's slower response overwrite the handoff already
  // staged for the open panel, whose close then found nothing to drain and
  // a payment-due invoice went uncollected (codex P1 #3187 r20).
  const pendingPaymentAfterCompletionRef = useRef(new Map());
  // Mirrors WHICH visit's completion panel is mounted, for callbacks that
  // resolve AFTER the operator backed out (the onClose payment-ref drain
  // only runs at close — a later response must deliver its own handoff,
  // codex P1 #3187 r11). Tracking the service id, not a boolean: visit A's
  // late response while visit B's panel is open must deliver A immediately,
  // or B's own completion would overwrite A's entry in the singleton
  // pending ref and A's payment modal would never show (codex P1 r13).
  const completionPanelOpenServiceRef = useRef(null);
  useEffect(() => {
    completionPanelOpenServiceRef.current = completingService?.id || null;
  }, [completingService]);
  // A late handoff arriving while the tech is ACTIVELY collecting another
  // visit must queue, not replace: MobilePaymentSheet has no visit-specific
  // key, so swapping paymentData under an open tender would silently switch
  // the invoice being collected (codex P1 #3187 r15). Every sheet dismissal
  // pops the queue.
  const paymentSheetActiveRef = useRef(false);
  useEffect(() => {
    paymentSheetActiveRef.current = !!paymentData;
  }, [paymentData]);
  const latePaymentHandoffQueueRef = useRef([]);
  const releasePaymentSheet = useCallback(() => {
    const next = latePaymentHandoffQueueRef.current.shift() || null;
    // Synchronous ref update: a delivery landing before the paymentData
    // effect re-runs must already see the sheet as occupied/free.
    paymentSheetActiveRef.current = !!next;
    setPaymentData(next);
  }, []);
  // EVERY payment-handoff delivery routes through here — the late-response
  // path AND the panel-close drain (codex P1 #3187 r15 + r16): an active
  // sheet queues the handoff (MobilePaymentSheet has no visit key; a
  // paymentData swap under an open tender silently switches the invoice
  // being collected), a free sheet opens it.
  const deliverPaymentHandoff = useCallback((handoff) => {
    if (!handoff) return;
    if (paymentSheetActiveRef.current) {
      latePaymentHandoffQueueRef.current.push(handoff);
    } else {
      paymentSheetActiveRef.current = true;
      setPaymentData(handoff);
    }
  }, []);
  // Close-and-drain for the completion panel — EVERY dismissal path (Back/
  // Close AND the mobile Details swap) must clear the ownership ref
  // synchronously and drain this visit's staged handoff, or a response
  // landing in the effect-lag window stages an entry no drain ever reads
  // (codex P1 #3187 r18 + r21).
  const closeCompletionPanel = useCallback(() => {
    completionPanelOpenServiceRef.current = null;
    const closingServiceId = completingService?.id || null;
    setCompletingService(null);
    const staged = closingServiceId
      ? pendingPaymentAfterCompletionRef.current.get(closingServiceId)
      : null;
    if (staged) {
      pendingPaymentAfterCompletionRef.current.delete(closingServiceId);
      deliverPaymentHandoff(staged);
    }
  }, [completingService, deliverPaymentHandoff]);
  const [editingLineService, setEditingLineService] = useState(null);
  const [prepaidService, setPrepaidService] = useState(null);
  // When MarkPrepaidModal is opened from inside EditServiceModal we want to
  // return to the edit view (with fresh prepaid state) instead of punching
  // straight to CompletionPanel like the completion-flow entry does.
  const [prepaidEntryContext, setPrepaidEntryContext] = useState(null);
  const [protocolService, setProtocolService] = useState(null);
  // The Protocol panel opens on its Plan tab from the Plan entry points (Details sheet, time grid).
  const [protocolSection, setProtocolSection] = useState(null);
  const openTreatmentPlan = (svc) => {
    setProtocolSection("lawn_plan");
    setProtocolService(svc);
  };
  const [auditContext, setAuditContext] = useState(null);
  const [selectedScheduleService, setSelectedScheduleService] = useState(null);
  const ibSelectedService = detailService || selectedScheduleService || editingService || rescheduleService || completingService || treeShrubFastService || lawnReserviceFastService || lawnFastService || pestFastService || continueProjectService;
  usePublishIntelligenceBarPageData({
    viewed_date: date,
    appointment_id: ibSelectedService?.id,
    customer_id: ibSelectedService?.customer_id ?? ibSelectedService?.customerId,
  });
  const [showNewAppt, setShowNewAppt] = useState(false);
  const [showBatchRainOut, setShowBatchRainOut] = useState(false);
  const [showBlockModal, setShowBlockModal] = useState(false);
  const [newApptDefaults, setNewApptDefaults] = useState(null);
  const bookLinkSeqRef = useRef(0);
  const [bookingLinkFailed, setBookingLinkFailed] = useState(false);
  const [heldVisits, setHeldVisits] = useState([]);
  // Only the newest Book it click opens the form, and only while its day is still on
  // screen: a slower customer lookup from an earlier click, or from a day the operator
  // has left, must not open it.
  const bookHeldSeq = useRef(0);
  const [scheduleRefreshKey, setScheduleRefreshKey] = useState(0);
  // The visit the Edit / prepay modal last saved (fresh object per save):
  // the list view re-verifies that row on the refresh it triggers, unlike
  // the generic key bumps for creates, completions and payments.
  const [lastSavedVisit, setLastSavedVisit] = useState(null);
  const [syncing, setSyncing] = useState(false);
  const [syncMsg, setSyncMsg] = useState("");
  const [showMoreSheet, setShowMoreSheet] = useState(false);
  // Aggregated stats from TimeGridDays for the currently-visible range
  // (Day / 5-Day / Week). null until the grid mounts and emits the first
  // batch — at which point we use these for the centered stats row so the
  // numbers reflect the visible date range, not just `?date=…`.
  const [gridStats, setGridStats] = useState(null);
  const handleGridStatsChange = useCallback((stats) => {
    setGridStats(stats);
  }, []);

  const openCustomerSidebar = useCallback((svc) => {
    const customerId = svc?.customerId || svc?.customer_id;
    if (!customerId) return;
    setSelectedScheduleService({ ...svc, customerId });
  }, []);

  // Use the same date-scoped detail lookup as an appointment deep link.
  // The search result is a preview, not the record used for edits.
  const handleClientSearchSelect = useCallback((svc) => {
    if (!svc?.scheduledDate || !svc.id) return;
    const next = new URLSearchParams(searchParams);
    next.set("date", svc.scheduledDate);
    next.set("appointment", svc.id);
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  // Reset gridStats whenever the visible range changes (different date or
  // a different viewMode). Otherwise the centered stats row keeps showing
  // the prior range's totals until the new TimeGridDays fetch lands —
  // e.g. switching Week → Day still showed the 7-day count for a beat.
  // The cleared state falls back to the single-day `services` numbers
  // (already date-correct via fetchSchedule) until the grid emits fresh
  // stats.
  useEffect(() => {
    setGridStats(null);
  }, [date, viewMode]);

  // Expose "open create modal" to AdminDispatchPage so the lifted "+ Add
  // Appointment" pill in its header can trigger this page's modal.
  useEffect(() => {
    if (typeof setOpenCreateHandler !== "function") return;
    setOpenCreateHandler(() => {
      setNewApptDefaults(null);
      setShowNewAppt(true);
    });
    return () => setOpenCreateHandler(null);
  }, [setOpenCreateHandler]);

  const fetchSchedule = useCallback(async (
    d,
    { silent = false, updateState = true } = {},
  ) => {
    // silent: refresh data without tripping the page-level loading/error
    // gates — both render ABOVE the overlays, so a loud refresh (or a
    // transient refresh failure) unmounts the in-place project editor and
    // its unsaved edits in board/week modes (Codex r8 P2). Loud stays the
    // default for initial loads, date changes, and explicit retries.
    const updatesDisplayedDate = updateState && d === displayedDateRef.current;
    const request = {
      foreground: !silent || !!pendingScheduleRequestRef.current?.foreground,
    };
    if (updatesDisplayedDate) pendingScheduleRequestRef.current = request;
    const isCurrent = () => updatesDisplayedDate
      && d === displayedDateRef.current
      && pendingScheduleRequestRef.current === request;
    if (!silent && isCurrent()) {
      setLoading(true);
      setError(null);
    }
    try {
      const { scheduleData, offlineSnapshotAt: snapshotAt, sessionEnded } = await fetchScheduleWithOfflineFallback({
        date: d,
        staffId: dispatchStaffRef.current.staffId,
        role: dispatchStaffRef.current.role,
        loadLive: async (options) => [await adminFetch(`/admin/schedule?date=${d}`, options)],
      });
      if (sessionEnded) return null;
      if (isCurrent()) {
        setData(scheduleData);
        setOfflineSnapshotAt(snapshotAt);
        // Cached snapshots are single-day payloads; multi-day views fetch
        // /admin/schedule/week independently and would fail offline.
        if (snapshotAt) setViewMode("day");
        setError((current) => current === scheduleLoadErrorRef.current ? null : current);
        setLoading(false);
      }
      return scheduleData;
    } catch (e) {
      if (isCurrent() && request.foreground) {
        scheduleLoadErrorRef.current = e;
        setOfflineSnapshotAt(null);
        setError(e);
        setLoading(false);
      }
      return null;
    } finally {
      if (pendingScheduleRequestRef.current === request) pendingScheduleRequestRef.current = null;
    }
  }, []);

  useLayoutEffect(() => {
    fetchSchedule(date);
  }, [date, fetchSchedule]);

  const refreshScheduleSilently = useCallback(() => {
    void fetchSchedule(displayedDateRef.current, { silent: true });
  }, [fetchSchedule]);

  useDispatchOnlineReplay({
    staffId: dispatchStaff.staffId,
    date,
    onReplayed: refreshScheduleSilently,
  });

  // "From calls, not on the calendar" strip (GATE_CALL_HELD_VISIT). Fail-soft:
  // any error or an off gate leaves the list empty and the page unchanged.
  // A new date, view or tab drops any pending Book it lookup with the old rows
  // (a plain refresh of the same day does not).
  useEffect(() => { bookHeldSeq.current += 1; }, [date, viewMode, activeTab]);
  useEffect(() => {
    // The strip is office-only: a technician login would only get a 403.
    if (viewMode !== "day" || activeTab !== "board" || verifiedRole !== "admin") {
      setHeldVisits([]);
      return undefined;
    }
    let cancelled = false;
    // Rows belong to the date that produced them: drop the last list before the
    // new request, so a slow response never shows one day's rows under another.
    setHeldVisits([]);
    (async () => {
      try {
        const res = await adminFetch(`/admin/schedule/held-visits?date=${date}`);
        if (!cancelled) setHeldVisits(Array.isArray(res?.heldVisits) ? res.heldVisits : []);
      } catch {
        if (!cancelled) setHeldVisits([]);
      }
    })();
    return () => { cancelled = true; };
  }, [date, viewMode, activeTab, scheduleRefreshKey, verifiedRole]);

  const hasScheduleError = Boolean(error);
  // Auto-Dispatch audit links open the existing appointment detail sheet.
  // Inspecting a move must never enter the completion or new-booking flows.
  useEffect(() => {
    const id = searchParams.get("appointment");
    if (!id) return;
    const rawDate = searchParams.get("date");
    const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate || "") ? rawDate : null;
    if (targetDate && (date !== targetDate || viewMode !== "day")) {
      setViewMode("day");
      setDate(targetDate);
      return;
    }
    if (loading || !data || (targetDate && data.date && data.date !== targetDate)) return;
    const next = new URLSearchParams(searchParams);
    next.delete("appointment");
    next.delete("moveVisit");
    setSearchParams(next, { replace: true });
    const visit = (data.services || []).find((service) => String(service.id) === id);
    if (canOpenMoveLink(visit, {
      moveId: searchParams.get("moveVisit"), targetDate, dataDate: data.date, isAdminRole,
      offlineSnapshotAt, hasScheduleError, online: navigator.onLine,
    })) setRescheduleService(visit);
    else if (visit) setDetailService(visit);
    else setError(new Error("That appointment is no longer on this date. Find its current placement on the schedule."));
  }, [searchParams, setSearchParams, loading, data, date, viewMode, isAdminRole, hasScheduleError, offlineSnapshotAt]);

  // C4 (universal one-time services, ratified Q9): /tech deep-links typed
  // jobs here as ?completeService=<scheduledServiceId> instead of alert-
  // bouncing. The param is consumed once (deleted immediately, same shape
  // as ?customer below); the open itself happens after handleComplete is
  // defined, keyed off this ref. The link opens the full form (a Fast
  // Complete sheet's "Full form" escape). With &completeSheet=1 (the Today
  // page, for the sheet only this page has: the Waves Assessment) it opens
  // the visit as the Complete button does.
  const pendingCompleteIdRef = useRef(null);
  const pendingCompleteSheetRef = useRef(false);
  useEffect(() => {
    const id = searchParams.get("completeService");
    if (!id) return;
    pendingCompleteIdRef.current = id;
    pendingCompleteSheetRef.current = searchParams.get("completeSheet") === "1";
    const next = new URLSearchParams(searchParams);
    next.delete("completeService");
    next.delete("completeSheet");
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  useEffect(() => {
    const link = parseBookingLinkQuery(searchParams);
    if (!link) return;
    setBookingLinkFailed(false);
    if (link.chooseTime && showNewAppt) {
      setSearchParams(stripBookingLinkParams(searchParams), { replace: true });
      return;
    }
    let cancelled = false;
    (async () => {
      let customer = null;
      if (link.customerId) {
        try {
          const res = await adminFetch(`/admin/customers/${encodeURIComponent(link.customerId)}?view=booking`);
          if (cancelled) return;
          if (res?.customer && String(res.customer.id) === link.customerId) {
            customer = modalCustomerFrom(res.customer);
          }
        } catch (err) {
          console.error("Failed to preload schedule customer:", err);
        }
      }
      if (cancelled) return;
      if (!customer && (!link.bookFlag || link.chooseTime)) {
        setBookingLinkFailed(link.chooseTime);
        setSearchParams(stripBookingLinkParams(searchParams), { replace: true });
        return;
      }
      setNewApptDefaults(buildBookingLinkDefaults(link, customer, ++bookLinkSeqRef.current));
      setShowNewAppt(true);
      setSearchParams(stripBookingLinkParams(searchParams), { replace: true });
    })();
    return () => {
      cancelled = true;
    };
  }, [searchParams, setSearchParams, showNewAppt]);

  // Book it: open the New appointment modal on the held day and time. The
  // customer is preloaded only when the call is linked to one (the short
  // booking view, not the full profile); if that lookup fails the modal still
  // opens and the person picks the customer.
  const bookHeldVisit = useCallback(async (row) => {
    const seq = ++bookHeldSeq.current;
    let customer;
    if (row.customer_id) {
      try {
        const res = await adminFetch(`/admin/customers/${row.customer_id}?view=booking`);
        if (res?.customer?.id) customer = modalCustomerFrom(res.customer);
      } catch (err) {
        console.error("Failed to preload held-visit customer:", err);
      }
    }
    if (seq !== bookHeldSeq.current) return;
    // What the form opens on is decided by the row alone (heldVisitFormDefaults).
    setNewApptDefaults({ ...heldVisitFormDefaults(row), customer });
    setShowNewAppt(true);
  }, []);

  // Dismiss: the office will not book this held row. The server stamps the call
  // and closes its booking-miss bells; the row leaves the strip at once. A
  // failure throws to the strip, which says so on the row.
  const dismissHeldVisit = useCallback(async (row) => {
    await adminFetch(`/admin/schedule/held-visits/${encodeURIComponent(row.call_log_id)}/dismiss`, { method: "POST" });
    setHeldVisits((rows) => rows.filter((r) => r.call_log_id !== row.call_log_id));
  }, []);

  // Mobile only exposes Day + Week. Snap back if user loaded with 5day/month.
  useEffect(() => {
    if (isMobile && (viewMode === "5day" || viewMode === "month")) {
      setViewMode("week");
    }
  }, [isMobile, viewMode]);

  const syncDispatchAI = async () => {
    setSyncing(true);
    setSyncMsg("");
    try {
      const d = await requestDispatchSync({
        apiBase: API_BASE,
        date,
        token: localStorage.getItem("waves_admin_token"),
      });
      setSyncMsg(
        d.message || `Synced ${d.bridge?.synced || 0} jobs from schedule`,
      );
      setTimeout(() => setSyncMsg(""), 5000);
    } catch (error) {
      setSyncMsg(error?.message || "Sync failed");
    }
    setSyncing(false);
  };

  const handleStatusChange = useCallback((serviceId, newStatus) => {
    setData((prev) => {
      if (!prev) return prev;
      const nowIso = new Date().toISOString();
      const updatedServices = prev.services.map((s) =>
        s.id === serviceId
          ? {
              ...s,
              status: newStatus,
              statusLog: [
                ...(s.statusLog || []),
                { status: newStatus, at: nowIso },
              ],
            }
          : s,
      );
      const updatedTechSummary = prev.techSummary.map((tech) => ({
        ...tech,
        services: tech.services.map((s) =>
          s.id === serviceId
            ? {
                ...s,
                status: newStatus,
                statusLog: [
                  ...(s.statusLog || []),
                  { status: newStatus, at: nowIso },
                ],
              }
            : s,
        ),
        completedServices: tech.services.filter((s) =>
          s.id === serviceId
            ? newStatus === "completed"
            : s.status === "completed",
        ).length,
      }));
      return {
        ...prev,
        services: updatedServices,
        techSummary: updatedTechSummary,
      };
    });
  }, []);

  // `fullForm` skips the Tree & Shrub sheet: the ?completeService deep link is
  // where TechHomePage's own sheet sends its "Full form" escape, and the sheet
  // mounted here uses it for the same escape.
  // A Fast Complete sheet's own close: put the sheet away, and refresh the
  // schedule when the sheet says its row may be stale.
  // A fast sheet left mounted (suspended) behind the appointment details sheet
  // (owner 2026-10-09). Plain Close returns to it; any action that changes the
  // visit or leaves for another screen (move, cancel, billing, edit, checkout,
  // treatment plan, book next) closes it too, so it never completes a stale row.
  const fastSheetBehindDetails = !!(detailService && (pestFastService || treeShrubFastService
    || lawnReserviceFastService || lawnFastService || assessmentFastService));
  const closeFastSheetsBehindDetails = () => {
    setPestFastService(null);
    setTreeShrubFastService(null);
    setLawnReserviceFastService(null);
    setLawnFastService(null);
    setAssessmentFastService(null);
  };
  // Close the body-level details portal before opening the next panel.
  // Otherwise an inline panel such as checkout can open behind that portal.
  const leaveVisitDetails = (open) => (service) => {
    closeFastSheetsBehindDetails();
    setDetailService(null);
    open(service);
  };
  const closeFastSheet = (setSheetService) => (options) => {
    setSheetService(null);
    if (options?.refresh) {
      setScheduleRefreshKey((k) => k + 1);
      void fetchSchedule(date, { silent: true });
    }
  };
  // The props a Fast Complete sheet is opened with, for a schedule row: one builder per sheet
  // (the lawn sheet's, lawnSheetService, is shared with the Today page).
  // `a || b` over a row's snake_case and camelCase spellings, as the sheets were always given them.
  const pickOf = (row, ...keys) => keys.reduce((found, key) => found || row[key], undefined);
  const pestSheetService = (row) => ({
    // What the Wrap-up reads: billing facts, the customer, the check-in time.
    ...wrapUpSheetFields(row),
    // The stop's gate and access codes for the sheet header.
    ...accessSheetFields(row),
    id: row.id,
    customerName: pickOf(row, 'customer_name', 'customerName'),
    serviceType: pickOf(row, 'service_type', 'serviceType'),
    address: shortAddress(row.address) || row.address || "",
    timeLabel: serviceWindowLabel(row) || "", onSiteAt: onSiteAtOf(row),
    // The visit the user opened, checked against the live context
    // (same fields TechHomePage routes the sheet with).
    routedCustomerId: pickOf(row, 'customerId', 'customer_id') || null,
    routedScheduledDate: pickOf(row, 'scheduledDate', 'scheduled_date') || null,
    routedPropertyId: "propertyId" in row ? row.propertyId : undefined,
    routedAddress: typeof row.address === "string" ? row.address : null,
    routedServiceType: row.serviceTypeRaw ?? null,
    routedServiceKey: row.completionProfile?.serviceKey || null,
    completionInvoiceAlreadySent: !!row.completionInvoiceAlreadySent,
    // Only an exact true turns the customer recap on (see the sheet).
    recapEnabled: row.fastCompleteRecapEnabled === true,
    // The report flow, with what the sheet reads of it from the row
    // (a lane visit's lane, a typed visit's form, the trace step), as
    // TechHomePage passes it. Never forced on: a station visit whose
    // station map turns on or unread while the sheet is open drops
    // out of the report flow, and the sheet then blocks and points
    // to the full form (Codex P2 on #6140).
    ...reportFlowFields(row, { stationMapOff, stationSheetOn }),
    noteBoxPhotosEnabled: row.noteBoxPhotosEnabled === true,
    // GATE_RESERVICE_ASKS rides the same row: only an exact true shows "They told us" on the sheet.
    reserviceAsksEnabled: row.reserviceAsksEnabled === true,
    technicianName: pickOf(row, 'technicianName', 'technician_name') || null,
    lat: row.lat ?? null,
    lng: row.lng ?? null,
  });

  const handleComplete = useCallback((service, { fullForm = false } = {}) => {
    // A durable resume marker means CompletionPanel already committed this
    // closeout and owes a replay — it bypasses the project-backed guard (a
    // cut-over typed visit can still carry a leftover linked project, and
    // the guard would otherwise strand the committed side effects).
    if (completionResumeMarked(service)) {
      setCompletingService(service);
      return;
    }
    if (service.visitId && (data?.visitCloseout === true || service.visitCloseoutEnabled === true || service.visitCloseoutPacket)) {
      setClosingVisitId(service.visitId);
      return;
    }
    if (isProjectBackedCompletion(service)) {
      if (projectCompletionIsClosed(service)) return;
      if (service?.linkedProject?.id) {
        // Open the existing report in place — no Jobs-page bounce.
        setContinueProjectId(service.linkedProject.id);
        setContinueProjectService(service);
        return;
      }
      setProjectService(service);
      return;
    }
    // The one-screen sheet this visit opens, if any (fastCompleteSheetFor: a
    // lawn re-service, tree & shrub, lawn, then pest and the specialty visits,
    // owner 2026-10-05 and 2026-10-08). A sheet's "Full form" button comes
    // back here with fullForm: true.
    const openSheet = fullForm ? null : {
      lawn_reservice: setLawnReserviceFastService,
      tree_shrub: setTreeShrubFastService,
      lawn: setLawnFastService,
      assessment: setAssessmentFastService,
      pest: setPestFastService,
    }[fastCompleteSheetFor(service, { stationMapOff, stationSheetOn })];
    if (openSheet) {
      openSheet(service);
      return;
    }
    setCompletingService(service);
  }, [data?.visitCloseout, stationMapOff, stationSheetOn]);

  // Second half of the ?completeService deep-link: once the day's schedule
  // is loaded, open the completion for the pending id through
  // handleComplete (so project-backed routing still applies). An id not on
  // the loaded date alerts once instead of silently hanging.
  useEffect(() => {
    const id = pendingCompleteIdRef.current;
    if (!id || !data) return;
    pendingCompleteIdRef.current = null;
    const asComplete = pendingCompleteSheetRef.current;
    pendingCompleteSheetRef.current = false;
    const svc = (data.services || []).find((s) => String(s.id) === String(id));
    if (!svc) {
      alert("That appointment isn't on this dispatch date — find it on the schedule to complete it.");
    } else if (
      ["completed", "cancelled", "skipped", "no_show"].includes(String(svc.status || "")) &&
      !completedVisitOwesCompletion(svc)
    ) {
      // Defense in depth for the /tech deep-link (Codex P1): a stale or
      // re-tapped URL must never reopen completion on a terminal visit —
      // the endpoint would accept a duplicate submission. A completed visit
      // owing its invoice-mint resume is the one exception: the server's
      // idempotency machinery replays it instead of double-submitting.
      alert(`That visit is already ${svc.status} — nothing to complete.`);
    } else {
      handleComplete(svc, { fullForm: !asComplete });
    }
  }, [data, handleComplete]);

  const handleEnRoute = useCallback(
    async (service) => {
      if (blockOfflineEnRoute()) return false;
      try {
        await adminFetch(`/admin/schedule/${service.id}/status`, {
          method: "PUT",
          body: JSON.stringify({ status: "en_route" }),
        });
        handleStatusChange(service.id, "en_route");
        return true;
      } catch (e) {
        alert("En route failed: " + e.message);
        return false;
      }
    },
    [handleStatusChange],
  );

  // Post-response completion bookkeeping, shared by the POST path
  // (handleCompleteSubmit) and the panel's status-poll resolution
  // (onCompletionResult, codex P1 #3187 r11) — both must flip the status,
  // invalidate the mobile week cache, and stage the payment handoff.
  const applyCompletionResult = useCallback(
    // `fallbackService`: the visit a caller other than CompletionPanel
    // completed (the Tree & Shrub sheet), for a week-view row that is not in
    // the selected day's list.
    (serviceId, r, body, fallbackService = null) => {
      handleStatusChange(serviceId, "completed");
      // The mobile week list serves rows from its own cached /week payload —
      // completion was the one terminal transition that never invalidated
      // it, leaving the completed stop tappable for a duplicate /complete
      // submission (house review; same pattern as cancel/no-show/rain-out).
      setScheduleRefreshKey((k) => k + 1);
      const invoiceWasAlreadyBundled =
        ["service_complete_with_invoice", "service_report_v1_with_invoice"].includes(r?.completionSmsType) &&
        r?.completionSmsStatus === "sent";
      const invoiceWasAlreadyPaid = r?.invoiceStatus === "paid";
      // A Fast Complete sheet passes the visit it completed as fallbackService
      // (and no body): its invoice was already sent on the same terms.
      const invoiceWasAlreadySent =
        !!body?.invoiceAlreadySent ||
        !!completingService?.completionInvoiceAlreadySent ||
        !!fallbackService?.completionInvoiceAlreadySent;
      if (
        isMobile &&
        r?.invoiceId &&
        r?.invoiceToken &&
        Number(r?.invoiceTotal || 0) > 0 &&
        r?.invoicePaymentActionRequired !== false &&
        !invoiceWasAlreadyBundled &&
        !invoiceWasAlreadyPaid &&
        !invoiceWasAlreadySent
      ) {
        const completedService =
          (data?.services || []).find((s) => s.id === serviceId) ||
          fallbackService ||
          completingService;
        const handoff = {
          service: completedService,
          invoiceId: r.invoiceId,
          invoiceToken: r.invoiceToken,
          amount: Number(r.invoiceTotal),
        };
        if (completionPanelOpenServiceRef.current === serviceId) {
          // Own panel still open: stage under THIS service's key — its
          // onClose drains exactly this entry, and no other visit's
          // response can overwrite it (codex P1 #3187 r20).
          pendingPaymentAfterCompletionRef.current.set(serviceId, handoff);
        } else {
          // Panel closed or the operator moved on: deliver now through the
          // synchronized helper (queues behind an active sheet — codex P1
          // r11 + r13 + r15).
          deliverPaymentHandoff(handoff);
        }
      }
      return r;
    },
    [completingService, handleStatusChange, isMobile, data, deliverPaymentHandoff],
  );

  // What opening a visit on the desktop Day board does (grid block or route
  // line): a block wearing the "Closeout owed" chip must open the completion
  // panel (resume), not the appointment editor, same routing the mobile list uses.
  const editBoardVisit = (svc) => {
    if (completionResumeMarked(svc) || (svc.visitId && svc.visitCloseoutEnabled === true) || svc.visitCloseoutPacket) {
      handleComplete(svc);
    } else {
      openVisitEditor(svc);
    }
  };
  const reviewMobileStop = (svc) => openMobileRouteStop(svc, handleComplete, setDetailService);

  const handleCompleteSubmit = useCallback(
    async (serviceId, body) => {
      const r = await adminFetch(`/admin/dispatch/${serviceId}/complete`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      return applyCompletionResult(serviceId, r, body);
    },
    [applyCompletionResult],
  );

  const handleSidebarCancel = useCallback(
    (service) => {
      setSelectedScheduleService(null);
      setData((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          services: prev.services.filter((s) => s.id !== service.id),
          techSummary: prev.techSummary.map((tech) => ({
            ...tech,
            services: tech.services.filter((s) => s.id !== service.id),
            totalServices: tech.services.filter((s) => s.id !== service.id)
              .length,
          })),
        };
      });
      setScheduleRefreshKey((k) => k + 1);
      fetchSchedule(date);
    },
    [date, fetchSchedule],
  );

  function shiftDate(dir) {
    if (viewMode === "day") setDate((current) => addDaysISO(current, dir));
    else if (viewMode === "week" || viewMode === "5day") setDate(addDaysISO(date, dir * 7));
    else setDate(addMonthsISO(date, dir));
  }

  const isReferencePanel = activeTab !== "board" && viewMode === "day";
  const onDayBoard = activeTab === "board" && viewMode === "day";
  const phoneDay = isMobile && isAdminRole && onDayBoard;
  const dayReady = onDayBoard && data?.date === date && !loading && !error;
  useTabReady("schedule", dayReady, !offlineSnapshotAt);
  const readiness = useDispatchReadiness({ services: data?.services, date, active: dayReady });
  const dayServices = useMemo(() => (data?.services || []).map(service => ({
    ...service, readiness: readiness?.[service.id],
  })), [data?.services, readiness]);
  const recentDay = useRecentDays({ outlet, date, ready: dayReady, getRows: dayLabels, offlineSnapshotAt, services: dayServices });
  if (loading && !isReferencePanel)
    return (
      <PendingSchedule date={date} place={place} recent={recentDay} outlet={outlet} day={onDayBoard}
        onShiftDay={shiftDate} onToday={() => setDate(formatDateISO(new Date()))} />
    );
  if (error && !isReferencePanel) {
    if (isRateLimitError(error)) {
      return (
        <div className="py-16 text-center text-14 text-alert-fg">
          Too many requests. Wait a few seconds and{" "}
          <button onClick={() => fetchSchedule(date)} className="border-0 bg-transparent underline">
            retry
          </button>
          .
        </div>
      );
    }
    if (feedbackRetryEnabled) {
      return (
        <ActionFeedback
          error
          onRetry={() => fetchSchedule(date)}
          className="justify-center py-16 text-center"
        >
          Failed to load schedule: {error?.message || String(error)}
        </ActionFeedback>
      );
    }
    return (
      <div className="py-16 text-center text-14 text-alert-fg">
        Failed to load schedule: {error?.message || String(error)}
      </div>
    );
  }
  if (!data && !isReferencePanel) return null;

  const safeData = data || {};
  const services = dayServices;
  const compactDay = phoneDay && dayReady && !offlineSnapshotAt;
  const techSummary = safeData.techSummary || [];
  const technicians = safeData.technicians || [];
  const reminderCtx = buildDispatchReminderProps({ remindersState, safeData, date, isMobile, dayLayout, technicians, services, isAdminRole, verifiedRole, adminFetch, setScheduleRefreshKey, fetchSchedule, setEditingReminder, onReassignError: setError });
  const { inlineReminderIds } = reminderCtx;
  const zoneColors = safeData.zoneColors || {};
  const zoneLabels = safeData.zoneLabels || {};

  // Stats source by viewMode:
  //   - Day:           single-day `services` from /admin/schedule?date=X.
  //                    TimeGridDay (tech swimlanes) doesn't emit gridStats.
  //   - 5-Day / Week:  gridStats from TimeGridDays' /admin/schedule/week
  //                    aggregation. We never fall back to single-day data
  //                    here — that would show one day's numbers labeled
  //                    as "the week's totals". If the grid is still
  //                    loading or the fetch failed, the stats row hides
  //                    via `statsAvailable` instead.
  //   - Month:         row hidden entirely.
  const isDayView = viewMode === "day";
  const isMultiDayView = viewMode === "5day" || viewMode === "week";
  // Identity-check incoming gridStats against the currently-visible range
  // before trusting them. The reset-on-change useEffect runs after render,
  // so a Week→Week date hop (or Week→5-Day mode swap) would briefly render
  // the old range's totals labeled as the new range's. Comparing
  // gridStats.startDate / dayCount to what TimeGridDays *would* compute
  // for the current date+viewMode rejects the stale frame synchronously.
  const expectedDayCount =
    viewMode === "week" ? 7 : viewMode === "5day" ? 5 : 1;
  // Plain const — etStartOfWeek is cheap, and a hook here would sit
  // below the loading/error early-returns above, breaking hook order.
  const expectedStart = isMultiDayView ? etStartOfWeek(date) : null;
  const useGridStats =
    isMultiDayView &&
    !!gridStats &&
    gridStats.startDate === expectedStart &&
    gridStats.dayCount === expectedDayCount;
  const statsAvailable = isDayView || useGridStats;

  const totalCount = useGridStats ? gridStats.totalCount : services.length;
  const completedCount = useGridStats
    ? gridStats.completedCount
    : services.filter((s) => s.status === "completed").length;
  const skippedCount = useGridStats
    ? gridStats.skippedCount
    : services.filter((s) => s.status === "skipped").length;
  const remainingCount = useGridStats
    ? gridStats.remainingCount
    : totalCount - completedCount - skippedCount;

  // Totals reflect the actual planned figures on the visible services —
  // no per-service averages or fallbacks. A service without a price /
  // duration contributes 0 so 2 priced appts at $617 read as $617, not
  // $617 plus a placeholder for every unpriced row.
  const estTotalMin = useGridStats
    ? gridStats.totalMin || 0
    : services.reduce(
        (sum, s) =>
          sum +
          (typeof s.estimatedDuration === "number" ? s.estimatedDuration : 0),
        0,
      );
  const estTotalHrs = Math.floor(estTotalMin / 60);
  const estTotalMinRemainder = estTotalMin % 60;
  const estRemainingMin = useGridStats
    ? gridStats.remainingMin || 0
    : services.reduce((sum, s) => {
        if (s.status === "completed" || s.status === "skipped") return sum;
        return (
          sum +
          (typeof s.estimatedDuration === "number" ? s.estimatedDuration : 0)
        );
      }, 0);
  // ETA is "now + remaining time" — only meaningful when looking at a
  // single day; on multi-day views it's suppressed since the implied
  // finish time spans days. Hide it when no remaining time is known so
  // we don't render "ETA now".
  const estFinishTime =
    isDayView && estRemainingMin > 0
      ? (() => {
          const finish = new Date(Date.now() + estRemainingMin * 60000);
          return finish.toLocaleTimeString("en-US", {
            hour: "numeric",
            minute: "2-digit",
            hour12: true,
          });
        })()
      : null;
  const estRevenue = useGridStats
    ? gridStats.revenue
    : services.reduce(
        (sum, s) =>
          sum + (typeof s.estimatedPrice === "number" ? s.estimatedPrice : 0),
        0,
      );

  const weatherData = safeData.weather || {};
  const rainProbability =
    weatherData.rainProbability ?? weatherData.rain_probability ?? null;
  const windSpeed = weatherData.windSpeed ?? weatherData.wind_speed ?? null;
  const weatherTemp = weatherData.temp ?? weatherData.temperature ?? null;
  // Per-zone NWS rain chances for the zones on today's board (day payload
  // zoneRain: { zoneSlug: 0-100|null }). Exception-based: only zones at
  // ≥40% surface as chips on the weather bar — amber <50, alert-red ≥50
  // (same thresholds as the rain-alert / spray-hold lines below).
  const zoneRainAlerts = Object.entries(safeData.zoneRain || {})
    .filter(([, chance]) => chance != null && chance >= 40)
    .sort(([, a], [, b]) => b - a);
  // Rain over 50% keeps HOLD. Wind over 15 mph is a check, not a hold (owner 2026-10-31, D2;
  // ruling 2026-10-29: weather warns, it never holds); the tech judges the wind at the nozzle.
  // A missing reading compares false, so it falls through to UNKNOWN.
  const sprayStatus = rainProbability > 50 ? "HOLD"
    : windSpeed > 15 ? "CHECK WIND"
    : rainProbability == null || windSpeed == null ? "UNKNOWN" : "GO";

  const dateHeader =
    viewMode === "day"
      ? formatDateDisplay(date)
      : isMultiDayView
        ? (() => {
            // Match the grid’s Monday→Friday or Monday→Sunday span,
            // including when the selected date is not a Monday.
            const monday = etStartOfWeek(date);
            const lastDay = addDaysISO(monday, expectedDayCount - 1);
            return `${formatETDate(dateAtNoonUTC(monday), { month: "short", day: "numeric" })} – ${formatETDate(dateAtNoonUTC(lastDay), { month: "short", day: "numeric", year: "numeric" })}`;
          })()
        : formatETDate(dateAtNoonUTC(date), { month: "long", year: "numeric" });

  return (
    <div className="min-h-full bg-surface-page font-sans text-zinc-900 [&_button]:appearance-none">
      <DispatchOfflineBanner savedAt={offlineSnapshotAt} />
      <div role="alert" hidden={!bookingLinkFailed}>
        <div className="flex items-center gap-2 mb-3 text-14 text-alert-fg">
          Could not load this customer. Return to Messages and try Book visit again.
          <Button type="button" variant="secondary" className="min-h-11" onClick={() => setBookingLinkFailed(false)}>Dismiss</Button>
        </div>
      </div>
      {/* "↻ Sync AI Data" — right-aligned, only visible on non-board sub-tabs,
          and only to an admin (POST /dispatch/sync is owner-only).
          The Schedule h1 + "+ Add Appointment" pill that used to share this
          row are now lifted into AdminDispatchPage so they sit above the
          centered top-level tab pill. */}
      {isReferencePanel && isAdminRole && (
        <div className="hidden md:flex justify-end mb-4">
          {" "}
          <Button
            variant="secondary"
            onClick={syncDispatchAI}
            disabled={syncing}
          >
            {syncing ? "Syncing…" : "↻ Sync AI Data"}
          </Button>{" "}
        </div>
      )}

      {/* Mobile: Schedule + More pills. Hidden in controlled mode (top-level
          pill in AdminDispatchPage replaces them). */}
      {!isControlled && viewMode === "day" && (
        <div className="md:hidden mb-4 flex items-center gap-2">
          {" "}
          <button
            onClick={() => setActiveTab("board")}
            className={cn(
              "flex-1 inline-flex items-center justify-center text-14 font-medium px-3 h-11 rounded-sm border-hairline border-solid u-focus-ring transition-colors",
              activeTab === "board"
                ? "bg-zinc-900 text-white border-zinc-900"
                : "bg-white text-ink-secondary border-zinc-300",
            )}
          >
            Schedule
          </button>{" "}
          <button
            onClick={() => setShowMoreSheet(true)}
            className={cn(
              "flex-1 inline-flex items-center justify-center text-14 font-medium px-3 h-11 rounded-sm border-hairline border-solid u-focus-ring transition-colors",
              activeTab !== "board"
                ? "bg-zinc-900 text-white border-zinc-900"
                : "bg-white text-ink-secondary border-zinc-300",
            )}
          >
            {activeTab === "board"
              ? "More"
              : scheduleTabs.find((t) => t.id === activeTab)?.label || "More"}
          </button>{" "}
        </div>
      )}

      {/* Centered stats badges — schedule grid sub-tab on Day / 5-Day /
          Week (Month uses MonthViewV2 which has its own summary), desktop
          only. Day uses the single-day services fetch; multi-day views
          use TimeGridDays' aggregated stats. The row hides on multi-day
          while the week fetch is still loading or failed (statsAvailable
          guards), instead of falling back to single-day numbers that
          would mislabel the visible range. */}
      {statsAvailable && activeTab === "board" && (
        <div className="hidden md:flex justify-center mb-4">
          {" "}
          <div className="flex gap-3 items-center text-14 text-ink-secondary bg-white px-3 py-2 rounded-sm border-hairline border-zinc-200 flex-wrap">
            {" "}
            <span>
              <span className="u-nums font-medium text-zinc-900">
                {totalCount}
              </span>{" "}
              services
            </span>{" "}
            <span>
              <span className="u-nums font-medium text-zinc-900">
                {completedCount}
              </span>{" "}
              done
            </span>{" "}
            <span>
              <span
                className={cn(
                  "u-nums font-medium",
                  remainingCount > 0 ? "text-zinc-900" : "text-ink-secondary",
                )}
              >
                {remainingCount}
              </span>{" "}
              left
            </span>{" "}
            <span className="pl-3 border-l-hairline border-zinc-200">
              ~{estTotalHrs}h
              {estTotalMinRemainder > 0 ? ` ${estTotalMinRemainder}m` : ""}{" "}
              total
            </span>
            {estFinishTime && (
              <span>
                ETA{" "}
                <span className="u-nums font-medium text-zinc-900">
                  {estFinishTime}
                </span>
              </span>
            )}
            {isAdminRole && (
              <span className="pl-3 border-l-hairline border-zinc-200">
                <span className="u-nums font-medium text-zinc-900">
                  ${estRevenue.toLocaleString()}
                </span>{" "}
                revenue
              </span>
            )}{" "}
          </div>{" "}
        </div>
      )}

      <RouteFocus
        viewMode={viewMode} activeTab={activeTab} date={date} dataDate={safeData.date}
        loading={loading} error={error} offlineSnapshotAt={offlineSnapshotAt} verifiedRole={verifiedRole}
        isMobile={isMobile} services={services} onReviewVisit={reviewMobileStop} onShiftDay={shiftDate}
        onViewStop={editBoardVisit} onMessage={openCustomerMessages} onOpenStopMenu={setStopMenuService}
        unread={outlet?.unreadConversations} owesCompletion={completionResumeMarked}
      >
      <DispatchDateControls phoneDay={phoneDay} date={date} dateHeader={dateHeader} setDate={setDate}
        activeTab={activeTab} setActiveTab={setActiveTab} viewMode={viewMode} setViewMode={setViewMode}
        isMobile={isMobile} shiftDate={shiftDate} onAppointment={handleClientSearchSelect}>
        <RainOutRouteButton verifiedRole={verifiedRole} enabled={safeData.rainoutBatchMover}
          activeTab={activeTab} viewMode={viewMode} onClick={() => setShowBatchRainOut(true)} />
        <ScheduleBlockButton verifiedRole={verifiedRole} onClick={() => setShowBlockModal(true)} />
      </DispatchDateControls>
      {syncMsg && <div className="text-14 text-ink-secondary mb-2">{syncMsg}</div>}
      </RouteFocus>
      {showNewAppt && (
        <Suspense fallback={null}>
          <CreateAppointmentModal
            key={newApptDefaults?.openKey || "default"}
            defaultDate={newApptDefaults?.date || date}
            defaultWindowStart={newApptDefaults?.windowStart}
            defaultPropertyId={newApptDefaults?.propertyId}
            defaultDurationMinutes={newApptDefaults?.durationMinutes}
            defaultTechId={newApptDefaults?.techId}
            defaultCustomer={newApptDefaults?.customer || null}
            defaultInternalNotes={newApptDefaults?.internalNotes || ""}
            // GATE_CALL_PREPAY_CHOICE: Book it on a call where the caller chose annual prepay.
            defaultAnnualPrepay={newApptDefaults?.annualPrepay === true}
            // GATE_NEW_CALLER_BOOKING: Book saves a new caller's visit by address, no customer yet.
            newCallerBooking={safeData.newCallerBooking === true}
            requireTimeChoice={newApptDefaults?.requireTimeChoice === true}
            reminderConfig={{
              isAdmin: isAdminRole,
              currentUserId: fastCompleteOperatorId,
              request: adminFetch,
              onCreated: () => {
                setShowNewAppt(false);
                setNewApptDefaults(null);
                setScheduleRefreshKey((k) => k + 1);
              },
            }}
            onClose={() => {
              setShowNewAppt(false);
              setNewApptDefaults(null);
            }}
            onCreated={(appt, outcome = {}) => {
              if (!outcome.background) {
                setShowNewAppt(false);
                setNewApptDefaults(null);
              }
              // Always refresh the DISPLAYED day. Fetching the created
              // appointment's own date (default updateState) replaced the
              // board with another day's stops while the header still showed
              // `date`; a non-silent fetch of that other day would also trip
              // the page-level loading/error gates for data we discard.
              // Off-screen days are covered by the week-grid key bump below.
              fetchSchedule(displayedDateRef.current, {
                silent: !!outcome.background,
              });
              // TimeGridDays (week / 5-day) owns its own week-fetch — bump the
              // key so it refetches and the just-created appointment shows up.
              setScheduleRefreshKey((k) => k + 1);
            }}
          />
        </Suspense>
      )}
      <RainOutRouteDialog
        open={showBatchRainOut}
        initialDate={date}
        todayDate={formatDateISO(new Date())}
        technicians={technicians}
        onClose={() => setShowBatchRainOut(false)}
        onDone={() => {
          fetchSchedule(displayedDateRef.current, { silent: true });
          setScheduleRefreshKey((k) => k + 1);
        }}
      />
      <ScheduleBlockModal
        open={showBlockModal}
        onClose={() => setShowBlockModal(false)}
        defaultDate={date}
        technicians={technicians}
        apiUrl={API_BASE}
      />
      <EditReminderModal reminder={editingReminder} currentUserId={fastCompleteOperatorId} {...reminderCtx.modalProps} onClose={() => setEditingReminder(null)} />

      {/* Week / 5-Day = multi-day time grid (drag to reschedule). Month = summary grid. */}
      {viewMode === "week" && isMobile && (
        <MobileDispatchList
          mode="week" date={date} refreshKey={scheduleRefreshKey}
          outlet={outlet} place={place} onReschedule={setRescheduleService}
          technicians={technicians} canAssign={verifiedRole === "admin"} owesCompletion={completionResumeMarked}
          onReminderStatusChange={reminderCtx.viewProps.onReminderStatusChange} onEditReminder={reminderCtx.viewProps.onEditReminder} onReassignReminder={reminderCtx.viewProps.onReassignReminder} reminderBusyId={reminderCtx.viewProps.reminderBusyId}
          onRefresh={() => setScheduleRefreshKey((key) => key + 1)}
          onEdit={reviewMobileStop}
          onEnRoute={handleEnRoute}
          onMessage={openCustomerMessages}
          onOpenStopMenu={setStopMenuService}
          // The week list's Protocol button opens the panel (its Plan tab holds the lawn plan).
          onProtocol={(svc) => setProtocolService(svc)}
          // Open-hour rows book; POST /admin/schedule is admin-only.
          onCreateSlot={verifiedRole === "admin" ? ({ date: slotDate, windowStart, techId }) => {
            setNewApptDefaults({ date: slotDate, windowStart, techId });
            setShowNewAppt(true);
          } : undefined}
        />
      )}
      {viewMode === "week" && !isMobile && (
        <TimeGridDays
          date={date}
          dayCount={7}
          selectedDate={date}
          hideUnassignedRail={false}
          refreshKey={scheduleRefreshKey}
          owesCompletion={completionResumeMarked}
          onEdit={(svc) => {
            // A row wearing the "Closeout owed" chip resumes through the
            // completion panel, same as the day grid and the mobile list.
            if (completionResumeMarked(svc) || (svc.visitId && svc.visitCloseoutEnabled === true) || svc.visitCloseoutPacket) {
              handleComplete(svc);
            } else {
              openVisitEditor(svc);
            }
          }}
          onComplete={handleComplete} onTreatmentPlan={openTreatmentPlan}
          onViewCustomer={openCustomerSidebar}
          onChange={() => fetchSchedule(date, { silent: true })}
          onStatsChange={handleGridStatsChange}
          // POST /admin/schedule is office-only: a technician's grid has no
          // drag-to-create.
          onCreateSlot={isAdminRole ? ({ date: slotDate, windowStart, windowEnd }) => {
            setNewApptDefaults({
              date: slotDate,
              windowStart,
              durationMinutes: slotDurationMinutes(windowStart, windowEnd),
            });
            setShowNewAppt(true);
          } : undefined}
        />
      )}
      {viewMode === "5day" && (
        <TimeGridDays
          date={date}
          dayCount={5}
          selectedDate={date}
          hideUnassignedRail={isMobile}
          refreshKey={scheduleRefreshKey}
          owesCompletion={completionResumeMarked}
          onEdit={(svc) => {
            // A row wearing the "Closeout owed" chip resumes through the
            // completion panel, same as the day grid and the mobile list.
            if (completionResumeMarked(svc) || (svc.visitId && svc.visitCloseoutEnabled === true) || svc.visitCloseoutPacket) {
              handleComplete(svc);
            } else {
              openVisitEditor(svc);
            }
          }}
          onComplete={handleComplete} onTreatmentPlan={openTreatmentPlan}
          onViewCustomer={openCustomerSidebar}
          onChange={() => fetchSchedule(date, { silent: true })}
          onStatsChange={handleGridStatsChange}
          // POST /admin/schedule is office-only: a technician's grid has no
          // drag-to-create.
          onCreateSlot={isAdminRole ? ({ date: slotDate, windowStart, windowEnd }) => {
            setNewApptDefaults({
              date: slotDate,
              windowStart,
              durationMinutes: slotDurationMinutes(windowStart, windowEnd),
            });
            setShowNewAppt(true);
          } : undefined}
        />
      )}
      {viewMode === "month" && (
        <MonthViewV2
          date={date}
          onDateClick={(d) => {
            setDate(d);
            setViewMode("day");
          }}
          onViewCustomer={openCustomerSidebar}
          refreshKey={scheduleRefreshKey}
        />
      )}
      {viewMode === "list" && (
        <ScheduleListView
          technicians={data?.technicians || []}
          onEdit={(svc) => {
            if (isMobile) {
              setDetailService(svc);
            } else {
              openVisitEditor(svc);
            }
          }}
          onRefresh={() => fetchSchedule(date)}
          refreshKey={scheduleRefreshKey}
          lastSave={lastSavedVisit}
        />
      )}

      {/* Tabs bar — day view only, and only when this page owns its own
          activeTab state. In controlled mode AdminDispatchPage's top-level
          pill is the single source of truth so we don't render a duplicate
          strip here. */}
      {!isControlled && viewMode === "day" && (
        <>
          {/* Desktop: tab strip — same separate-pill style as ViewModeSelectorV2
              (Day / 5-Day / Week / Month) so the two rows of selectors read
              consistently. */}
          <div className="hidden md:block mb-5">
            {" "}
            <HorizontalScroll
              gap={6}
              edgeBleed={4}
              style={{ paddingBottom: 0 }}
            >
              {scheduleTabs.map((t) => (
                <button
                  key={t.id}
                  onClick={() => setActiveTab(t.id)}
                  className={cn(
                    "h-8 px-3 text-14 font-medium rounded-sm border-hairline border-solid whitespace-nowrap flex-shrink-0 u-focus-ring transition-colors",
                    activeTab === t.id
                      ? "bg-zinc-900 text-white border-zinc-900"
                      : "bg-white text-zinc-700 border-zinc-300 hover:bg-zinc-50",
                  )}
                >
                  {t.label}
                </button>
              ))}
            </HorizontalScroll>{" "}
          </div>{" "}
        </>
      )}

      {/* Mobile "More" bottom sheet */}
      {showMoreSheet && createPortal(
        <div
          className="fixed inset-0 z-[120] md:hidden"
          role="dialog"
          aria-modal="true"
        >
          {" "}
          <div
            className="absolute inset-0 bg-zinc-900/30"
            onClick={() => setShowMoreSheet(false)}
          />{" "}
          <div
            className="absolute inset-x-0 bottom-0 bg-white rounded-t-md border-t border-hairline border-zinc-200"
            style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
          >
            {" "}
            <div className="px-4 pt-3 pb-2 flex items-center justify-between border-b border-hairline border-zinc-200">
              {" "}
              <span className="text-14 font-medium text-ink-secondary">
                Switch tool
              </span>{" "}
              <button
                onClick={() => setShowMoreSheet(false)}
                className="inline-flex items-center justify-center h-11 w-11 -mr-3 border-0 bg-transparent text-ink-secondary u-focus-ring"
              >
                ×
              </button>{" "}
            </div>{" "}
            <div className="py-2">
              {scheduleTabs.filter((t) => !t.desktopOnly).map((t) => (
                <button
                  key={t.id}
                  onClick={() => {
                    setActiveTab(t.id);
                    setShowMoreSheet(false);
                  }}
                  className={cn(
                    "w-full flex items-center justify-between px-4 h-12 border-0 text-14 text-left u-focus-ring transition-colors",
                    activeTab === t.id
                      ? "bg-zinc-50 text-zinc-900 font-medium"
                      : "bg-white text-ink-primary hover:bg-zinc-50",
                  )}
                >
                  {" "}
                  <span>{t.label}</span>
                  {activeTab === t.id && (
                    <span className="text-14 font-medium text-ink-tertiary">
                      Active
                    </span>
                  )}
                </button>
              ))}
            </div>{" "}
          </div>{" "}
        </div>,
        document.body,
      )}

      {/* Recurring-series alerts are office-only on the server. */}
      {viewMode === "day" && verifiedRole === "admin" && <RecurringAlertsBannerV2 />}

      {/* Non-board tabs — V2 monochrome panels (Revenue/Protocols). */}
      {viewMode === "day" && activeTab === "protocols" && (
        <Suspense
          fallback={
            <div className="py-10 text-center text-14 text-ink-secondary">
              Loading…
            </div>
          }
        >
          <ProtocolReferenceTabV2 />
        </Suspense>
      )}
      {viewMode === "day" && activeTab === "revenue" && isAdminRole && (
        <Suspense
          fallback={
            <div className="py-10 text-center text-14 text-ink-secondary">
              Loading…
            </div>
          }
        >
          <RevenuePanel date={date} />
        </Suspense>
      )}

      {/* Board tab content */}
      {onDayBoard && (
        <>
          {/* Weather bar — full-bleed, single row */}
          {(() => {
            const rp = rainProbability ?? 0;
            const weatherIcon = rp > 40 ? "" : rp > 15 ? "" : "";
            return (
              <div className="-mx-4 md:-mx-6 mb-3 md:mb-4 bg-white border-y border-hairline border-zinc-200 px-4 md:px-6 py-2 flex items-center justify-center gap-2 text-14 font-medium text-zinc-700 overflow-x-auto whitespace-nowrap">
                {" "}
                <span className="text-16" aria-hidden="true">
                  {weatherIcon}
                </span>{" "}
                <span className="u-nums font-medium text-zinc-900">
                  {weatherTemp == null ? "Weather unavailable" : `${weatherTemp}°F`}
                </span>
                {windSpeed != null && (
                  <>
                    {" "}
                    <span className="text-zinc-300" aria-hidden="true">
                      ·
                    </span>{" "}
                    <span className="u-nums">{windSpeed} mph</span>{" "}
                  </>
                )}
                {rainProbability != null && (
                  <>
                    {" "}
                    <span className="text-zinc-300" aria-hidden="true">
                      ·
                    </span>{" "}
                    <span className="u-nums">{rainProbability}% rain</span>{" "}
                  </>
                )}
                <span className="text-zinc-300" aria-hidden="true">
                  ·
                </span>{" "}
                <span
                  className={cn(
                    "font-medium uppercase tracking-label",
                    SPRAY_STATUS_TONE[sprayStatus] || "text-zinc-900",
                  )}
                >
                  SPRAY: {sprayStatus}
                </span>
                {/* Per-zone rain chips — only zones at ≥40% render. */}
                {zoneRainAlerts.map(([zone, chance]) => (
                  <span key={zone} className="inline-flex items-center gap-2">
                    {" "}
                    <span className="text-zinc-300" aria-hidden="true">
                      ·
                    </span>{" "}
                    <span
                      className={cn(
                        "u-nums font-medium",
                        chance >= 50 ? "text-alert-fg" : "text-amber-700",
                      )}
                      title={`${zoneLabels?.[zone] || zone}: ${chance}% chance of rain`}
                    >
                      {zoneLabels?.[zone] || zone} {chance}%
                    </span>
                  </span>
                ))}{" "}
              </div>
            );
          })()}
          {/* GATE_VISIT_HOLD: the office list of held visits (they are off every day view). */}
          <OnHoldStrip enabled={verifiedRole === "admin" && safeData.visitHold === true} refreshKey={scheduleRefreshKey} onChanged={() => fetchSchedule(date, { silent: true })}
            // Reschedule opens the office's own reschedule modal; the move releases the hold.
            onReschedule={(row) => setRescheduleService({
              id: row.id, customerId: row.customerId, customerName: row.customerName, serviceType: row.serviceType,
              scheduledDate: row.scheduledDate, windowStart: row.windowStart, windowEnd: row.windowEnd,
              technicianId: row.technicianId, estimatedDuration: row.estimatedDuration, heldAt: row.heldAt,
            })} />
          <HeldVisitsStrip heldVisits={heldVisits} onBook={bookHeldVisit} onDismiss={dismissHeldVisit} />
          <CalendarRemindersStrip
            date={date} isAdmin={isAdminRole} currentUserId={fastCompleteOperatorId} request={adminFetch}
            refreshKey={scheduleRefreshKey} allowCreate={!isAdminRole} hideWhenEmpty={isAdminRole}
            inlineIds={inlineReminderIds} onRemindersChange={setRemindersState} onMutate={reminderCtx.refreshAll} onEdit={setEditingReminder}
          />
          {/* Day view keeps the per-technician swimlane layout (TimeGridDay)
              so dispatchers can drag jobs between tech lanes and create a
              slot pre-bound to a specific tech — the core same-day
              reassignment workflow. The 5-Day / Week / Month views use the
              date-column TimeGridDays since tech-by-tech granularity isn't
              meaningful across multiple days. Visual styling on TimeGridDay
              already mirrors TimeGridDays. */}
          {!isMobile ? (
          <div>
            {/* Grid (the time grid) or Route (a stop list per technician):
                the same day payload, the choice remembered in this browser. */}
            <div className="flex justify-end px-3 py-2">
              <DayLayoutToggle layout={dayLayout} onChange={setDayLayout} />
            </div>
            {dayLayout === "route" ? (
              <RouteListDay
                date={date} services={services} technicians={technicians} {...reminderCtx.viewProps}
                owesCompletion={completionResumeMarked} onEdit={editBoardVisit} onViewCustomer={openCustomerSidebar}
              />
            ) : (
            <TimeGridDay
              date={date} services={services} technicians={technicians} {...reminderCtx.viewProps}
              owesCompletion={completionResumeMarked}
              onEdit={editBoardVisit}
              onProtocol={(svc) => setProtocolService(svc)}
              onTreatmentPlan={openTreatmentPlan}
              onViewCustomer={openCustomerSidebar}
              onViewAudit={(svc) =>
                setAuditContext({
                  customerId: svc.customerId || svc.customer_id,
                  scheduledServiceId: svc.id,
                })
              }
              onChange={() => fetchSchedule(date)}
              onDateChange={setDate}
              showOpenHours={verifiedRole === "admin"}
              allowBulkActions={verifiedRole === "admin"}
              bookingHours={safeData.bookingHours || null}
              onCreateSlot={isAdminRole ? ({ date: slotDate, windowStart, techId }) => {
                setNewApptDefaults({ date: slotDate, windowStart, techId });
                setShowNewAppt(true);
              } : undefined}
            />
            )}{" "}
          </div>
          ) : (
          <div>
            <MobileDispatchList
              mode="day" date={date} compactDay={compactDay} bookingHours={safeData.bookingHours || null}
              outlet={outlet} place={place} dayReady={dayReady} offlineSnapshotAt={offlineSnapshotAt}
              onReschedule={setRescheduleService}
              canAssign={verifiedRole === "admin"}
              // Open-hour rows book; POST /admin/schedule is admin-only.
              onCreateSlot={verifiedRole === "admin" ? ({ date: slotDate, windowStart, techId }) => {
                setNewApptDefaults({ date: slotDate, windowStart, techId });
                setShowNewAppt(true);
              } : undefined}
              services={services} technicians={technicians} owesCompletion={completionResumeMarked} {...reminderCtx.viewProps}
              onRefresh={() => fetchSchedule(date)}
              onEdit={reviewMobileStop}
              onEnRoute={handleEnRoute}
              onMessage={openCustomerMessages}
              onOpenStopMenu={setStopMenuService}
              onProtocol={(svc) => setProtocolService(svc)}
              onViewAudit={(svc) =>
                setAuditContext({
                  customerId: svc.customerId || svc.customer_id,
                  scheduledServiceId: svc.id,
                })
              }
            />{" "}
          </div>
          )}
        </>
      )}

      {/* Modals — V1 components, unchanged */}
      <Suspense fallback={null}>
      {closingVisitId && <VisitCloseoutSheet
        key={closingVisitId} visitId={closingVisitId} operatorId={fastCompleteOperatorId}
        onClose={() => setClosingVisitId(null)}
        onSaved={() => {
          setScheduleRefreshKey((value) => value + 1);
          void fetchSchedule(date, { silent: true });
        }}
      />}
      {completingService && (
        <CompletionPanel
          service={completingService}
          onClose={closeCompletionPanel}
          onSubmit={handleCompleteSubmit}
          onCompletedElsewhere={(serviceId) => {
            // Cross-key completion: the visit finished under another
            // idempotency key, so handleCompleteSubmit never resolved —
            // run its non-payment bookkeeping (the invoice payload only
            // travels on the same-key response, so no payment handoff).
            handleStatusChange(serviceId, "completed");
            setScheduleRefreshKey((k) => k + 1);
          }}
          onCompletionResult={(serviceId, r) =>
            // Status-poll resolution: the stored same-key response is the
            // completion result — run the FULL bookkeeping, payment
            // handoff included (codex P1 #3187 r11).
            applyCompletionResult(serviceId, r, null)
          }
          onScheduleFollowup={async (suggestion) => {
            // Books the suggested follow-up as a PENDING appointment (the
            // normal pending → confirmed dispatch flow is the confirmation
            // step). Idempotent server-side per source visit.
            const serviceId = completingService?.id;
            if (!serviceId || !suggestion?.suggestedDate) return;
            try {
              // adminFetch returns the parsed JSON body (not a Response).
              const d = await adminFetch(`/admin/dispatch/${serviceId}/schedule-followup`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ date: suggestion.suggestedDate }),
              });
              alert(d.alreadyScheduled
                ? `Follow-up already on the books for ${d.appointment.scheduledDate}.`
                : `Follow-up booked (pending) for ${d.appointment.scheduledDate}.`);
              setScheduleRefreshKey((k) => k + 1);
            } catch (e) {
              alert(`Could not book the follow-up: ${e.message || 'unknown error'}`);
            }
          }}
          onViewDetails={
            isMobile
              ? (svc) => {
                  // Same close-and-drain as Back/Close (codex P1 r21).
                  closeCompletionPanel();
                  setDetailService(svc);
                }
              : undefined
          }
        />
      )}
      {treeShrubFastService && (
        <FastCompleteTreeShrubSheet
          key={treeShrubFastService.id}
          service={{
            id: treeShrubFastService.id,
            customerName: treeShrubFastService.customer_name || treeShrubFastService.customerName,
            serviceType: treeShrubFastService.service_type || treeShrubFastService.serviceType,
            address: shortAddress(treeShrubFastService.address) || treeShrubFastService.address || "",
            timeLabel: serviceWindowLabel(treeShrubFastService) || "",
            // The Wrap-up: the customer for the next visit, the Time on-site clock, and the billing keys.
            customerId: treeShrubFastService.customerId || treeShrubFastService.customer_id || null,
            onSiteAt: onSiteTimeOf(treeShrubFastService) || null,
            ...completionBillingFacts(treeShrubFastService),
            // The stop's gate and access codes for the sheet header.
            ...accessSheetFields(treeShrubFastService),
            // The visit the user opened, checked against the live context
            // (same fields TechHomePage routes the sheet with).
            routedCustomerId: treeShrubFastService.customerId || treeShrubFastService.customer_id || null,
            routedScheduledDate: treeShrubFastService.scheduledDate || treeShrubFastService.scheduled_date || null,
            routedPropertyId: "propertyId" in treeShrubFastService ? treeShrubFastService.propertyId : undefined,
            routedAddress: typeof treeShrubFastService.address === "string" ? treeShrubFastService.address : null,
            completionInvoiceAlreadySent: !!treeShrubFastService.completionInvoiceAlreadySent,
          }}
          request={adminFetch}
          operatorId={fastCompleteOperatorId}
          onClose={closeFastSheet(setTreeShrubFastService)}
          onCompleted={(response) => {
            // Same bookkeeping a CompletionPanel completion runs: flip the
            // row to completed, invalidate the mobile week cache, stage the
            // payment handoff for an unpaid invoice, refetch.
            const service = treeShrubFastService;
            setTreeShrubFastService(null);
            applyCompletionResult(service.id, response, null, service);
            void fetchSchedule(date, { silent: true });
          }}
          onFullForm={() => {
            const service = treeShrubFastService;
            setTreeShrubFastService(null);
            handleComplete(service, { fullForm: true });
          }}
          // Details opens the appointment details sheet over this visit; the fast
          // sheet stays mounted (suspended) so its entries survive, and comes back
          // when Details closes (owner 2026-10-09).
          onViewDetails={() => setDetailService(treeShrubFastService)}
          suspended={!!detailService}
        />
      )}
      {lawnReserviceFastService && (
        <FastCompleteLawnReserviceSheet
          key={lawnReserviceFastService.id}
          service={lawnReserviceSheetService(lawnReserviceFastService)}
          request={adminFetch}
          operatorId={fastCompleteOperatorId}
          voiceFillEnabled={lawnReserviceFastService.fastCompleteVoiceFillEnabled === true}
          onClose={closeFastSheet(setLawnReserviceFastService)}
          onCompleted={(response) => {
            // As the lawn sheet below: flip the row to completed, invalidate
            // the mobile week cache, stage the payment handoff for an unpaid
            // invoice, refetch.
            const service = lawnReserviceFastService;
            setLawnReserviceFastService(null);
            applyCompletionResult(service.id, invoicedSheetResponse(service, response), null, service);
            void fetchSchedule(date, { silent: true });
          }}
          // The sheet's "Full form" button: the long form for this visit.
          onFullForm={() => {
            const service = lawnReserviceFastService;
            setLawnReserviceFastService(null);
            handleComplete(service, { fullForm: true });
          }}
          // Details opens the appointment details sheet over this visit; the fast
          // sheet stays mounted (suspended) so its entries survive, and comes back
          // when Details closes (owner 2026-10-09).
          onViewDetails={() => setDetailService(lawnReserviceFastService)}
          suspended={!!detailService}
        />
      )}
      {lawnFastService && (
        <FastCompleteLawnSheet
          key={lawnFastService.id}
          service={lawnSheetService(lawnFastService)}
          request={adminFetch}
          operatorId={fastCompleteOperatorId}
          onClose={closeFastSheet(setLawnFastService)}
          onCompleted={(response) => {
            // Same bookkeeping a CompletionPanel completion runs: flip the
            // row to completed, invalidate the mobile week cache, stage the
            // payment handoff for an unpaid invoice, refetch.
            const service = lawnFastService;
            setLawnFastService(null);
            applyCompletionResult(service.id, response, null, service);
            void fetchSchedule(date, { silent: true });
          }}
          onFullForm={() => {
            const service = lawnFastService;
            setLawnFastService(null);
            handleComplete(service, { fullForm: true });
          }}
          // Details opens the appointment details sheet over this visit; the fast
          // sheet stays mounted (suspended) so its entries survive, and comes back
          // when Details closes (owner 2026-10-09).
          onViewDetails={() => setDetailService(lawnFastService)}
          suspended={!!detailService}
        />
      )}
      {assessmentFastService && (
        <FastCompleteAssessmentSheet
          key={assessmentFastService.id}
          service={{
            id: assessmentFastService.id,
            customerName: assessmentFastService.customer_name || assessmentFastService.customerName,
            serviceType: assessmentFastService.service_type || assessmentFastService.serviceType,
            address: shortAddress(assessmentFastService.address) || assessmentFastService.address || "",
            // The whole address, for the "Create estimate" prefill (the line above is display only).
            fullAddress: assessmentFastService.address || "",
            // The stop's gate and access codes for the sheet header.
            ...accessSheetFields(assessmentFastService),
            timeLabel: serviceWindowLabel(assessmentFastService) || "",
            // The visit the user opened. The sheet sends it with the completion
            // for the server to check against the live visit.
            routedCustomerId: assessmentFastService.customerId || assessmentFastService.customer_id || null,
            routedScheduledDate: assessmentFastService.scheduledDate || assessmentFastService.scheduled_date || null,
            routedPropertyId: "propertyId" in assessmentFastService ? assessmentFastService.propertyId : undefined,
            routedServiceType: assessmentFastService.serviceTypeRaw || null,
            // What decides whether the sheet shows the inspection credit.
            completionProfile: assessmentFastService.completionProfile || null,
            inspectionCreditAvailable: assessmentFastService.inspectionCreditAvailable === true,
          }}
          request={adminFetch}
          operatorId={fastCompleteOperatorId}
          onClose={closeFastSheet(setAssessmentFastService)}
          onCompleted={(response) => {
            // Same bookkeeping a CompletionPanel completion runs: flip the
            // row to completed, invalidate the mobile week cache, refetch.
            const service = assessmentFastService;
            setAssessmentFastService(null);
            applyCompletionResult(service.id, response, null, service);
            void fetchSchedule(date, { silent: true });
          }}
          onFullForm={() => {
            const service = assessmentFastService;
            setAssessmentFastService(null);
            handleComplete(service, { fullForm: true });
          }}
          // Details opens the appointment details sheet over this visit; the fast
          // sheet stays mounted (suspended) so its entries survive, and comes back
          // when Details closes (owner 2026-10-09).
          onViewDetails={() => setDetailService(assessmentFastService)}
          suspended={!!detailService}
        />
      )}
      {pestFastService && (
        <FastCompleteSheet
          key={pestFastService.id}
          service={pestSheetService(pestFastService)}
          request={adminFetch}
          operatorId={fastCompleteOperatorId}
          voiceFillEnabled={pestFastService.fastCompleteVoiceFillEnabled === true}
          onClose={closeFastSheet(setPestFastService)}
          onCompleted={(response) => {
            // Same bookkeeping a CompletionPanel completion runs: flip the row
            // to completed, invalidate the mobile week cache, stage the payment
            // handoff for an unpaid invoice (the lane and typed flows too),
            // refetch.
            const service = pestFastService;
            setPestFastService(null);
            applyCompletionResult(service.id, invoicedSheetResponse(service, response), null, service);
            void fetchSchedule(date, { silent: true });
          }}
          // The sheet's "Full form" button: the long form for this visit.
          onFullForm={() => {
            const service = pestFastService;
            setPestFastService(null);
            handleComplete(service, { fullForm: true });
          }}
          // Details opens the appointment details sheet over this visit; the fast
          // sheet stays mounted (suspended) so its entries survive, and comes back
          // when Details closes (owner 2026-10-09).
          onViewDetails={() => setDetailService(pestFastService)}
          suspended={!!detailService}
        />
      )}
      {projectService && (
        <CreateProjectModal
          theme="light"
          presentation="sheet"
          defaultCustomerId={projectService.customerId}
          defaultCustomerLabel={projectService.customerName}
          defaultScheduledServiceId={projectService.id}
          defaultProjectDate={
            String(projectService.scheduledDate || date || "").split("T")[0]
          }
          defaultInspectionFee={
            /* The WDO line's own net price (never the pre-discount base,
               never a multi-service group total) — see wdoFeeSeedFromVisit. */
            wdoFeeSeedFromVisit(projectService)
          }
          defaultProjectType={projectService.completionProfile?.projectType || ""}
          allowedProjectTypes={
            projectService.completionProfile?.projectType
              ? [projectService.completionProfile.projectType]
              : null
          }
          allowInvoiceCompletion={verifiedRole === "admin"}
          onViewDetails={
            isMobile
              ? (createdProject) => {
                  // Pest-completion parity: swap the report sheet for the
                  // appointment detail sheet (cancel / no-show / reschedule /
                  // rain-out / price edit).
                  const svc = createdProject?.id
                    ? { ...projectService, linkedProject: createdProject }
                    : projectService;
                  setProjectService(null);
                  setDetailService(svc);
                }
              : undefined
          }
          onClose={() => setProjectService(null)}
          onCreated={(p, outcome = {}) => {
            const svc = projectService;
            setProjectService(null);
            // Silent: this chains straight into the continue editor below,
            // and the loud loading/error gates render ABOVE the overlays —
            // a loud refresh withheld the just-created report's editor in
            // board/week modes, and a failed one stranded the tech on the
            // no-retry error screen with the local draft already deleted
            // (house review). The conditional-silence idiom can't cover
            // this call: continueProjectId isn't seated yet.
            fetchSchedule(date, { silent: true });
            // The mobile week list serves rows from its own cached /week
            // payload — without a refetch that row still shows no
            // linkedProject, and tapping it again would open a second
            // create sheet (and a second POST) for the same visit
            // (Codex r3 P2).
            setScheduleRefreshKey((k) => k + 1);
            // A completed WDO already sent its invoice, armed the customer-side
            // report hold, and closed the linked visit inside the same sheet.
            // Do not detour into the legacy Project editor afterward.
            if (p?.id && !outcome.completed) {
              setContinueProjectId(p.id);
              // Seed the snapshot with the created project (Codex r5 P2):
              // week rows (and day rows before the refetch lands) carry no
              // linkedProject yet, so Details → Complete project would
              // treat the visit as unlinked and mint a duplicate report.
              setContinueProjectService(
                svc ? { ...svc, linkedProject: p } : svc,
              );
            }
          }}
        />
      )}
      {continueProjectId && createPortal(
        <div
          // Stays at z-[100]: this editor's Details action opens
          // MobileAppointmentDetailSheet (z-[100], base of the schedule sheet
          // ladder 100/105/110/115). It participates in that ladder — raising
          // it to the z-[120] modal contract would bury its own child sheets.
          className="fixed inset-0 z-[100] bg-black/40 overflow-y-auto"
          onClick={() => {
            // A stray scrim tap must not silently discard unsaved report
            // edits — the editor keeps them only in component state
            // (Codex r14 P2).
            if (
              projectEditorDirty
              && !confirm("Discard unsaved report edits?")
            ) {
              return;
            }
            setContinueProjectId(null);
            setContinueProjectService(null);
            fetchSchedule(date);
          }}
        >
          <div
            className="max-w-4xl mx-auto min-h-full sm:min-h-0 bg-white sm:bg-transparent my-0 sm:my-6 px-0 sm:px-4 box-border pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]"
            onClick={(e) => e.stopPropagation()}
          >
            {/* cancelled/no_show retirements aren't "closed" to
                projectCompletionIsClosed (it only knows completed/closed) —
                gate the handoff on the terminal visit set too, or the pill
                reopens appointment actions for a dead visit (Codex r7 P2). */}
            {isMobile && continueProjectService
              && !projectCompletionIsClosed(continueProjectService)
              && !TERMINAL_VISIT_STATUSES.has(
                String(continueProjectService.status),
              ) && (
              <div className="flex justify-end mb-2">
                <button
                  type="button"
                  className="h-9 rounded-full bg-white border border-hairline border-solid border-zinc-200 text-14 font-medium text-ink-primary px-4"
                  onClick={() => {
                    // Pest-completion parity: appointment actions (cancel /
                    // no-show / reschedule / rain-out / price edit) for the
                    // visit behind this report. Hidden once the visit/report
                    // is terminal (Codex P1) — the sheet also gates its own
                    // terminal actions as the last line of defense.
                    // The editor stays MOUNTED underneath (Codex r3 P2):
                    // clearing continueProjectId here unmounted ProjectDetail
                    // and silently discarded unsaved findings edits. The
                    // detail sheet portals to document.body at z-100, fully
                    // covering this z-50 overlay; closing it drops the
                    // operator back into the editor, edits intact.
                    setDetailService(continueProjectService);
                  }}
                >
                  Details
                </button>
              </div>
            )}
            <ProjectDetail
              projectId={continueProjectId}
              reloadKey={projectReloadKey}
              onDirtyChange={setProjectEditorDirty}
              typesRegistry={projectTypesRegistry}
              onClose={() => {
                // Same dirty guard as the backdrop (Codex r15 P2): the
                // header × inside ProjectDetail routes through this prop
                // and must not silently discard unsaved edits either.
                if (
                  projectEditorDirty
                  && !confirm("Discard unsaved report edits?")
                ) {
                  return;
                }
                setContinueProjectId(null);
                setContinueProjectService(null);
                fetchSchedule(date);
              }}
              onChanged={(info) => {
                // Silent: this fires while the editor is mounted — a loud
                // refresh would unmount it through the loading gate.
                fetchSchedule(date, { silent: true });
                // Close-from-editor also completes the visit. The day
                // refresh re-points day rows, but a Week-mode row never
                // appears in the day payload — mark the snapshot terminal
                // directly off the close signal so the Details pill hides
                // for those too (Codex P1/r2).
                if (info?.visitCompleted) {
                  setContinueProjectService(
                    (s) => (s ? { ...s, status: "completed" } : s),
                  );
                  // The week list's cached /week payload still holds the
                  // pre-close active row — tappable again once this overlay
                  // closes, reseeding a stale active snapshot (Codex r3 P1).
                  // Bump the shared key so it refetches, as rain-out does.
                  setScheduleRefreshKey((k) => k + 1);
                }
              }}
              canAdminActions={verifiedRole === "admin"}
            />
          </div>
        </div>,
        document.body,
      )}
      {rescheduleService && (
        <RescheduleModal
          service={rescheduleService}
          onClose={() => setRescheduleService(null)}
          onRescheduled={() => {
            setRescheduleService(null);
            fetchSchedule(date);
            // Week/5-Day and Month fetch their own payloads — bump the key
            // so a sidebar-launched reschedule can't leave them showing the
            // appointment at its old date.
            setScheduleRefreshKey((k) => k + 1);
          }}
        />
      )}
      {editingService && (
        <EditServiceModal
          service={editingService}
          technicians={technicians}
          onComplete={(svc) => { setEditingService(null); handleComplete(svc); }} onClose={() => setEditingService(null)}
          onSaved={async () => {
            const editedId = editingService?.id;
            // Captured pre-refetch: was the edited visit a DAY row? A
            // successful refresh miss then means it MOVED (retire the
            // snapshot); week-origin rows are never in the day payload,
            // so their miss means nothing (keep) — Codex r14 P2.
            const wasDayRow = (data?.services || []).some(
              (r) => String(r.id) === String(editedId),
            );
            setEditingService(null);
            setLastSavedVisit({ id: editedId });
            // Week rows cache their own /week payload — invalidate it so a
            // saved date/price/tech change can't be re-served pre-edit from
            // a week row into checkout/details (Codex r11 P1).
            setScheduleRefreshKey((k) => k + 1);
            // Silent only while the project editor is mounted underneath
            // (the Details → Edit path) — desktop grid edits keep the loud
            // gate so a failed refresh stays visible instead of silently
            // leaving the board stale (Codex r9 P2).
            const fresh = await fetchSchedule(date, {
              silent: !!continueProjectId,
            });
            // An edit can change the visit's price/service — refresh the
            // mounted editor's closeoutPreview too, or a billing-required
            // Close stays disabled after the tech lowers the visit to
            // $0/covered and the decision-time re-fetch never runs off the
            // disabled button (Codex r12 P2). Harmless when no editor is
            // mounted: the consumed-key ref ignores pre-mount bumps.
            setProjectReloadKey((k) => k + 1);
            // Mirror the rain-out re-seat/retire (Codex r9 P2): an edit can
            // change the visit's date/price/tech, and a day-miss would
            // otherwise leave the Details pill serving the pre-edit
            // appointment.
            setContinueProjectService((s) => {
              if (!s || String(s.id) !== String(editedId)) return s;
              // A failed refresh keeps the snapshot (house review). On a
              // successful refresh: a found row re-points; a miss retires
              // only DAY-origin visits (the edit moved them off this day)
              // and keeps week-origin ones, which are never in the day
              // payload to begin with (house review + Codex r14 P2).
              if (!fresh) return s;
              const row = (fresh.services || []).find(
                (r) => String(r.id) === String(s.id),
              );
              if (row) return row;
              return wasDayRow ? null : s;
            });
          }}
          onMarkPrepaid={(svc) => {
            setPrepaidEntryContext('edit');
            setPrepaidService(svc);
          }}
        />
      )}
      {protocolService && (
        <ProtocolPanel
          service={protocolService}
          initialSection={protocolSection}
          onClose={() => {
            setProtocolService(null);
            setProtocolSection(null);
          }}
        />
      )}
      {detailService && (
        <MobileAppointmentDetailSheet
          service={detailService}
          // A technician login (the tech portal's Edit / Book next hand-off
          // lands here too) sees no office-only controls the server refuses.
          adminActions={verifiedRole === "admin"}
          openCancelPanel={cancelPanelFor === detailService}
          onClose={() => setDetailService(null)}
          onMessage={(svc) => { closeFastSheetsBehindDetails(); openCustomerMessages(svc); }}
          onMessageOnSite={(svc, contact) => { closeFastSheetsBehindDetails(); openOnSiteMessages(svc, contact); }}
          onOpenVisit={leaveVisitDetails(handleClientSearchSelect)} onReschedule={leaveVisitDetails(setRescheduleService)}
          onEdit={leaveVisitDetails(setEditingService)}
          onTreatmentPlan={leaveVisitDetails(openTreatmentPlan)}
          onReviewCheckout={leaveVisitDetails(setCheckoutService)}
          onCompleteService={(svc) => {
            // Complete from Details over an open fast sheet: back to that sheet,
            // its entries intact, rather than opening a second completion.
            if (fastSheetBehindDetails) {
              setDetailService(null);
              return;
            }
            setDetailService(null);
            if (shouldReopenCompletionAfterPayment(svc)) {
              handleComplete(svc);
            }
          }}
          onBookNext={(svc) => {
            closeFastSheetsBehindDetails();
            setDetailService(null);
            setNewApptDefaults({
              customer: {
                id: svc.customerId,
                firstName: (svc.customerName || "").split(" ")[0] || "",
                lastName: (svc.customerName || "")
                  .split(" ")
                  .slice(1)
                  .join(" "),
                phone: svc.customerPhone || "",
                address: svc.address || "",
                city: svc.city || "",
                tier: svc.waveguardTier || null,
              },
            });
            setShowNewAppt(true);
          }}
          // GATE_NEW_CALLER_BOOKING: Link customer on a visit booked by address.
          newCallerBooking={safeData.newCallerBooking === true}
          // GATE_VISIT_HOLD: the hold action (and Release hold for the office); a hold or release refetches the day.
          visitHold={safeData.visitHold === true}
          onHoldChanged={() => { closeFastSheetsBehindDetails(); fetchSchedule(date, { silent: true }); setScheduleRefreshKey((k) => k + 1); }}
          // A gate code was reported or added from
          // Details. Refetch the day (the list row shows it too) and hand the
          // sheet's Access section this visit's fresh row; the sheet keeps its
          // own snapshot. A visit the refetch misses (moved, week row) = null.
          onAccessChanged={async () => {
            const visitId = detailService?.id;
            const fresh = await fetchSchedule(date, { silent: true });
            return (fresh?.services || []).find((r) => String(r.id) === String(visitId)) || null;
          }}
          onCustomerLinked={() => {
            closeFastSheetsBehindDetails();
            // The visit now has a customer, a property and armed reminders:
            // close the stale sheet and refetch, like the billing switch below.
            setDetailService(null);
            fetchSchedule(date, { silent: true });
            setScheduleRefreshKey((k) => k + 1);
          }}
          onBillingChanged={() => {
            closeFastSheetsBehindDetails();
            // The annual-prepay switch rewrote this visit's money state (lane,
            // attached invoice — possibly under a NEW invoice id after an
            // abort's restore). The open sheet still holds the pre-switch
            // snapshot, and checkout could reopen against the voided row
            // (Codex P1 r18) — close it and refetch; the operator reopens to
            // a fresh row. Same pairing the terminal actions below use.
            setDetailService(null);
            fetchSchedule(date, { silent: true });
            setScheduleRefreshKey((k) => k + 1);
          }}
          onCancelled={() => {
            closeFastSheetsBehindDetails();
            // Silent only while the project editor is mounted underneath —
            // ordinary day-row sheets keep the loud gate so a failed
            // refresh can't quietly leave the pre-mutation row active
            // (Codex r11 P2).
            fetchSchedule(date, { silent: !!continueProjectId });
            // Week rows come from MobileDispatchList's cached /week payload —
            // without a bump the terminalized visit stays tappable as an
            // active project-backed row and can mint a project against a
            // cancelled visit (Codex r4 P2). Same pattern as onRescheduled.
            setScheduleRefreshKey((k) => k + 1);
            // A week-origin continue snapshot never re-points off the day
            // payload, so retire it directly — otherwise the editor's
            // Details pill reopens the sheet with stale active status
            // (Codex r5 P2). Same move as the project-close path.
            setContinueProjectService((s) =>
              s && detailService && String(s.id) === String(detailService.id)
                ? { ...s, status: "cancelled" }
                : s,
            );
          }}
          onRescheduled={async () => {
            closeFastSheetsBehindDetails();
            // The mobile week list owns its own cached weekData; bump the
            // shared refresh key so it refetches and drops the moved stop.
            setScheduleRefreshKey((k) => k + 1);
            // Same conditional silence as onCancelled (Codex r11 P2).
            const fresh = await fetchSchedule(date, {
              silent: !!continueProjectId,
            });
            // Re-seat (or retire) the continue snapshot off the refreshed
            // day payload (Codex r7 P2): a rain-out/reschedule moves the
            // visit, and a day-miss would otherwise keep serving the old
            // date/status through the Details pill.
            setContinueProjectService((s) => {
              if (
                !s
                || !detailService
                || String(s.id) !== String(detailService.id)
              ) {
                return s;
              }
              // A failed refresh is not a move — keep the snapshot (house
              // review). The retire below is only for a visit that a
              // successful refetch shows really left the selected day.
              if (!fresh) return s;
              const row = (fresh.services || []).find(
                (r) => String(r.id) === String(s.id),
              );
              return row || null;
            });
          }}
        />
      )}
      {checkoutService && (
        <MobileCheckoutSheet
          key={checkoutService.id}
          service={checkoutService}
          isAdmin={verifiedRole === "admin"}
          desktopVisible
          onClose={() => setCheckoutService(null)}
          onChargeSuccess={({
            service: svc,
            invoiceId,
            invoiceToken,
            amount,
          }) => {
            if (Number(amount || 0) <= 0) {
              setCheckoutService(null);
              setDetailService(null);
              // Route through handleComplete, not straight to the generic
              // CompletionPanel: project-backed visits (WDO/cert) must land
              // in their project lanes — /complete rejects them (Codex r7
              // P1). Pest visits take the same setCompletingService path
              // as before.
              handleComplete({
                ...svc,
                checkoutInvoiceId: invoiceId,
                checkoutInvoiceToken: invoiceToken,
              });
              setProjectReloadKey((k) => k + 1);
              fetchSchedule(date, { silent: true });
              return;
            }
            // Through the synchronized delivery helper (codex P1 #3187
            // r19): a direct setPaymentData leaves paymentSheetActiveRef
            // false until the passive effect runs, and a late completion
            // handoff landing in that window would overwrite this checkout
            // sheet instead of queueing behind it.
            deliverPaymentHandoff({ service: svc, invoiceId, invoiceToken, amount });
          }}
          onEditServiceLine={(svc) => setEditingLineService(svc)}
        />
      )}
      {editingLineService && (
        <MobileServiceEditModal
          desktopVisible
          service={editingLineService}
          technicians={technicians}
          onClose={() => setEditingLineService(null)}
          onSaved={async () => {
            const svcId = editingLineService.id;
            setEditingLineService(null);
            const fresh = await fetchSchedule(date, { silent: true });
            // Invalidate the cached week rows too (Codex r10 P1): a
            // week-origin visit never lands in the day payload, and
            // reopening checkout from a stale week row would hand the
            // pre-edit totals right back.
            setScheduleRefreshKey((k) => k + 1);
            // Re-seat the checkout sheet on the updated service record so
            // the new totals render immediately without the tech having
            // to close + reopen the sheet.
            const updated = fresh?.services?.find((s) => s.id === svcId);
            if (updated) {
              setCheckoutService(updated);
              return;
            }
            // The line edit saved, but the refresh failed or the visit
            // isn't in the selected day's payload — never re-present
            // checkout on pre-edit totals (Codex r9 P1). Close it;
            // reopening re-derives fresh state.
            setCheckoutService(null);
            alert(
              "Line saved, but the schedule refresh didn't return this visit — reopen checkout to continue with updated totals.",
            );
          }}
        />
      )}
      {paymentData && (
        <MobilePaymentSheet
          // Invoice-keyed remount: advancing the queue must never reuse the
          // previous invoice's local tender state (a launched Tap to Pay
          // left `charging` stuck for the next customer — codex P2 #3187
          // r18).
          key={paymentData.invoiceId}
          service={paymentData.service}
          invoiceId={paymentData.invoiceId}
          invoiceToken={paymentData.invoiceToken}
          amount={paymentData.amount}
          desktopVisible
          onClose={releasePaymentSheet}
          onInvoiceSent={async () => {
            // Invoice SMS+email was just sent — the bill is now in the
            // customer's hands. Mirror the cash/check tender flow and
            // punch straight to the completion sheet so the tech can
            // wrap the visit without a second step.
            const svc = {
              ...paymentData.service,
              completionInvoiceAlreadySent: true,
            };
            // Unlike the card/cash/check tenders, MobilePaymentSheet does
            // NOT chain onClose after onInvoiceSent — this path releases
            // itself or the sheet stays mounted and the queue stalls
            // (codex P1 #3187 r18).
            releasePaymentSheet();
            setCheckoutService(null);
            setDetailService(null);
            const serviceDate = String(svc.scheduledDate || date).split("T")[0];
            const fresh = await fetchSchedule(serviceDate, {
              silent: true,
              updateState: serviceDate === String(date).split("T")[0],
            });
            const updated = fresh?.services?.find((s) => s.id === svc.id);
            // Same project-backed routing as the primary Complete action
            // (Codex r7 P1).
            const completionService = mergePostPaymentService(updated, svc);
            if (shouldReopenCompletionAfterPayment(completionService)) {
              handleComplete(completionService);
            }
            setScheduleRefreshKey((k) => k + 1);
            setProjectReloadKey((k) => k + 1);
          }}
          onChargeSuccess={async () => {
            // Card paths reopen completion like the invoice/cash/check
            // paths do — otherwise a billing-409 detour that pays by card
            // drops the tech back to the schedule with the visit still
            // incomplete and the typed draft stranded.
            const svc = {
              ...paymentData.service,
              checkoutInvoiceId: paymentData.invoiceId,
              checkoutInvoiceStatus: "paid",
            };
            // No release here: MobilePaymentSheet always invokes onClose right
            // after this callback, and releasing twice would shift TWO queue
            // entries and lose one (codex P1 #3187 r17) — onClose is the
            // sheet's single release point.
            setCheckoutService(null);
            setDetailService(null);
            const serviceDate = String(svc.scheduledDate || date).split("T")[0];
            const fresh = await fetchSchedule(serviceDate, {
              silent: true,
              updateState: serviceDate === String(date).split("T")[0],
            });
            const updated = fresh?.services?.find((s) => s.id === svc.id);
            // Same project-backed routing as the primary Complete action
            // (Codex r7 P1).
            const completionService = mergePostPaymentService(updated, svc);
            if (shouldReopenCompletionAfterPayment(completionService)) {
              handleComplete(completionService);
            }
            setScheduleRefreshKey((k) => k + 1);
            setProjectReloadKey((k) => k + 1);
          }}
          onPrepaidRecorded={async ({ invoice } = {}) => {
            // Cash / Check tender marked the pre-minted invoice paid server-side;
            // punch straight to completion with fresh enough payment state for
            // the completion SMS to use the paid branch.
            const svc = {
              ...paymentData.service,
              checkoutInvoiceId: invoice?.id || paymentData.invoiceId,
              checkoutInvoiceStatus: invoice?.status || "paid",
            };
            // No release here: MobilePaymentSheet always invokes onClose right
            // after this callback, and releasing twice would shift TWO queue
            // entries and lose one (codex P1 #3187 r17) — onClose is the
            // sheet's single release point.
            setCheckoutService(null);
            setDetailService(null);
            const serviceDate = String(svc.scheduledDate || date).split("T")[0];
            const fresh = await fetchSchedule(serviceDate, {
              silent: true,
              updateState: serviceDate === String(date).split("T")[0],
            });
            const updated = fresh?.services?.find((s) => s.id === svc.id);
            // Same project-backed routing as the primary Complete action
            // (Codex r7 P1).
            const completionService = mergePostPaymentService(updated, svc);
            if (shouldReopenCompletionAfterPayment(completionService)) {
              handleComplete(completionService);
            }
            setScheduleRefreshKey((k) => k + 1);
            setProjectReloadKey((k) => k + 1);
          }}
        />
      )}
      {prepaidService && (
        <MarkPrepaidModal
          service={prepaidService}
          onClose={() => {
            setPrepaidService(null);
            setPrepaidEntryContext(null);
          }}
          onSaved={async () => {
            const svc = prepaidService;
            const entry = prepaidEntryContext;
            setPrepaidService(null);
            setPrepaidEntryContext(null);
            setLastSavedVisit({ id: svc?.id });
            // Week rows cache their own /week payload — without a bump a
            // week-origin visit keeps showing unpaid and can reopen
            // checkout/prepay off stale totals (Codex r12 P2).
            setScheduleRefreshKey((k) => k + 1);
            const fresh = await fetchSchedule(date, { silent: true });
            if (entry === 'edit') {
              // Re-seat the editing service with the post-save row so the
              // EditServiceModal banner reflects the new prepaid state
              // without forcing the operator to close + reopen.
              const updated = fresh?.services?.find((s) => s.id === svc.id);
              if (updated) {
                setEditingService(updated);
              } else {
                // Refresh failed or the visit isn't in the day payload —
                // never leave the edit modal claiming the visit is still
                // unpaid; the stale banner invited a second collection
                // (house review; mirrors the r9 line-edit alert).
                setEditingService(null);
                alert(
                  "Prepayment recorded, but the schedule refresh didn't return this visit — reopen it to see the updated state.",
                );
              }
              // Prepaid resolves project closeout billing — refresh the
              // mounted editor's closeoutPreview too, or Close project
              // stays disabled until reopen (Codex r11 P2).
              setProjectReloadKey((k) => k + 1);
            } else {
              // Same project-backed routing as the primary Complete action
              // (Codex r7 P1).
              handleComplete(svc);
              setProjectReloadKey((k) => k + 1);
            }
          }}
        />
      )}
      {auditContext?.customerId && (
        <Customer360ProfileV2
          customerId={auditContext.customerId}
          initialTab="services"
          initialScheduledServiceId={auditContext.scheduledServiceId}
          onClose={() => setAuditContext(null)}
        />
      )}
      {selectedScheduleService && (
        <ScheduleCustomerSidebar service={selectedScheduleService} onClose={() => setSelectedScheduleService(null)} onMessageOnSite={openOnSiteMessages}
          onEdit={(svc) => {
            setSelectedScheduleService(null);
            openVisitEditor(svc);
          }}
          onReschedule={(svc) => {
            setSelectedScheduleService(null);
            setRescheduleService(svc);
          }}
          onSavedNote={(svc, notes) => {
            setSelectedScheduleService((prev) =>
              prev && prev.id === svc.id ? { ...prev, notes } : prev,
            );
            fetchSchedule(date);
          }}
          onCancel={handleSidebarCancel}
          onBookNext={(svc) => {
            setSelectedScheduleService(null);
            setNewApptDefaults({
              customer: {
                id: svc.customerId,
                firstName: (svc.customerName || "").split(" ")[0] || "",
                lastName: (svc.customerName || "")
                  .split(" ")
                  .slice(1)
                  .join(" "),
                phone: svc.customerPhone || "",
                address: svc.address || "",
                city: svc.city || "",
                tier: svc.waveguardTier || svc.tier || null,
              },
            });
            setShowNewAppt(true);
          }}
        />
      )}
      </Suspense>
      <ScheduleMessageSheet
        target={messageTarget}
        isAdmin={isAdminRole}
        onClose={closeCustomerMessages}
      />
      <QuickActionMenu
        service={stopMenuService}
        dayActions={phoneStopActions({ compactDay, services, date, stopMenuService, technicians,
          onProtocol: setProtocolService, onEnRoute: handleEnRoute, onRefresh: () => fetchSchedule(date) })}
        office={isAdminRole}
        onMessage={openCustomerMessages}
        onQuickLink={(svc, kind, channel) => mintQuickLink(buildScheduleMessageTarget(svc, isAdminRole), svc.id, kind, channel)}
        linkPending={linkPending}
        linkError={linkError}
        linkNotice={linkNotice}
        onReschedule={setRescheduleService}
        onCancel={(svc) => {
          setCancelPanelFor(svc);
          setDetailService(svc);
        }}
        onClose={closeStopMenu}
      />
    </div>
  );
}
