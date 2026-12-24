// admin-ui-standard: v1
import { showScheduleSaveNotice } from './ScheduleSaveNotice';
import React, { useEffect, useMemo, useRef } from "react";
import { BackgroundHoldStrip } from "../tech/SameDrivewayParts";
import { isActiveBackgroundHold, useDrivewaySheetBridge } from "../../pages/tech/sameDrivewayFlow";
import { wrapUpBilling } from "../../lib/fast-complete-wrap-up";
import { completionBillingFacts } from "../../lib/completion-billing-facts";
import { sortByWindow } from "./MobileDispatchList";
import { canMarkEnRoute } from "./visitActions";
import "../tech/tech-field.css";

function techKeyOf(svc) {
  return String(svc?.technicianId || svc?.technician_id || "").trim();
}

function premiseKeyOf(svc) {
  const propId = svc?.propertyId || svc?.property_id;
  if (propId) return `prop:${propId}`;
  const addr = String(svc?.address || "").trim().toLowerCase().replace(/\s+/g, " ");
  if (addr) return `addr:${addr}`;
  const cust = svc?.customerId || svc?.customer_id;
  return cust ? `cust:${cust}` : "";
}

export function parseCompleteServiceDeepLink(searchParams) {
  const id = searchParams.get("completeService");
  if (!id) return null;
  const rawDate = searchParams.get("date");
  const targetDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate || "") ? rawDate : null;
  return {
    id,
    targetDate,
    asComplete: searchParams.get("completeSheet") === "1",
    // From "Finish Dana P.?": the truck's minutes at the stop, filled in as the time on site.
    onSiteMinutes: /^\d{1,3}$/.test(searchParams.get("onSiteMinutes") || "") ? searchParams.get("onSiteMinutes") : undefined,
  };
}

function isSameAssignedTech(sTech, targetTech) {
  return !targetTech || !sTech || sTech === targetTech;
}

function isSamePremise(sPremise, targetPremise) {
  return Boolean(targetPremise && sPremise && targetPremise === sPremise);
}

function isOpenOnSiteCandidate(s, targetId) {
  // A closeout in its 60 seconds is finished: nothing to ask about.
  return Boolean(s && s.status === "on_site" && String(s.id ?? "") !== targetId && !isActiveBackgroundHold(s.activeStagedHold));
}

export function findOtherOpenOnSiteStop(servicesOrData, targetService) {
  const services = Array.isArray(servicesOrData) ? servicesOrData : servicesOrData?.services;
  if (!Array.isArray(services) || !targetService) return null;
  const targetId = String(targetService.id ?? "");
  const targetTech = techKeyOf(targetService);
  const targetPremise = premiseKeyOf(targetService);
  return (
    services.find(
      (s) =>
        isOpenOnSiteCandidate(s, targetId) &&
        isSameAssignedTech(techKeyOf(s), targetTech) &&
        !isSamePremise(premiseKeyOf(s), targetPremise),
    ) || null
  );
}

const customerOf = (svc, fallback) => String(svc.customerName || svc.customer_name || fallback).trim();
const dayOf = (svc) => String(svc.scheduledDate || svc.scheduled_date || "").slice(0, 10);

// The same technician's other stops that day, in the order the schedule shows them. A visit with no time has no place in that order. A closeout in its 60 seconds is finished.
function otherStopsOfDay(services, target) {
  const others = services.filter((s) => s && String(s.id) !== String(target.id) && dayOf(s) === dayOf(target)
    && techKeyOf(s) && techKeyOf(s) === techKeyOf(target)
    && !isSamePremise(premiseKeyOf(s), premiseKeyOf(target)) && !isActiveBackgroundHold(s.activeStagedHold));
  const ordered = sortByWindow([...others, target]);
  return { others, earlier: ordered.slice(0, ordered.indexOf(target)).filter((s) => s.windowStart && canMarkEnRoute(s)) };
}

function earlierStopsLine(earlier) {
  const first = customerOf(earlier[0], "the first one");
  if (earlier.length === 1) return `${first} comes first and is still open.`;
  return `${earlier.length} earlier stops are still open. ${first} is first.`;
}

// What to ask before a stop goes en route, or null when it is simply the next one (owner 2026-12-24): En route messages the
// customer at once, so a later stop, or one tapped while another is under way, asks first.
export function enRouteQuestion(servicesOrData, target) {
  const services = Array.isArray(servicesOrData) ? servicesOrData : servicesOrData?.services;
  if (!Array.isArray(services) || !target) return null;
  const { others, earlier } = otherStopsOfDay(services, target);
  const onSite = findOtherOpenOnSiteStop(services, target);
  const enRoute = others.find((s) => s.status === "en_route");
  let why = null;
  if (onSite) why = `${customerOf(onSite, "Previous stop")} (${String(onSite.serviceTypeDisplay || onSite.serviceType || onSite.service_type || "visit").trim()}) is still marked On site and not closed yet.`;
  else if (enRoute) why = `${customerOf(enRoute, "Another stop")} is still marked En route.`;
  else if (earlier.length) why = earlierStopsLine(earlier);
  if (!why) return null;
  const customer = customerOf(target, "the next stop");
  return { title: `Head to ${customer}?`, message: `${why}\n\nThis tells ${customerOf(target, "the customer")} now that their technician is on the way.` };
}

export async function confirmEnRoute(services, targetService, confirmFn) {
  const question = enRouteQuestion(services, targetService);
  return !question || confirmFn(question.message, { title: question.title, confirmLabel: "Mark en route" });
}

export function shouldMarkCompletionStatusDone(response) {
  if (response?.status === "completed") return true;
  return response?.staged !== true;
}

const TERMINAL_COMPLETE_STATUSES = new Set(["completed", "cancelled", "skipped", "no_show"]);

function openResolvedCompleteService(svc, { asComplete, onSiteMinutes }, handleComplete, completedVisitOwesCompletion) {
  if (!svc) {
    showScheduleSaveNotice("That appointment isn't on this dispatch date — find it on the schedule to complete it.");
    return;
  }
  if (TERMINAL_COMPLETE_STATUSES.has(String(svc.status || "")) && !completedVisitOwesCompletion(svc)) {
    showScheduleSaveNotice(`That visit is already ${svc.status} — nothing to complete.`);
    return;
  }
  handleComplete(onSiteMinutes ? { ...svc, onSiteMinutes } : svc, { fullForm: !asComplete });
}

function isCompleteDeepLinkDataReady(parsed, loading, data) {
  if (loading || !data) return false;
  if (!parsed.targetDate || !data.date) return true;
  return String(data.date).split("T")[0] === parsed.targetDate;
}

export function useCompleteServiceDeepLink({
  searchParams, setSearchParams, date, viewMode, setViewMode, setDate, data, loading, handleComplete, completedVisitOwesCompletion,
}) {
  const cbRef = useRef({ setViewMode, setDate, handleComplete, completedVisitOwesCompletion });
  cbRef.current = { setViewMode, setDate, handleComplete, completedVisitOwesCompletion };
  useEffect(() => {
    const parsed = parseCompleteServiceDeepLink(searchParams);
    if (!parsed) return;
    if (parsed.targetDate && (date !== parsed.targetDate || viewMode !== "day")) {
      cbRef.current.setViewMode("day");
      cbRef.current.setDate(parsed.targetDate);
      return;
    }
    if (!isCompleteDeepLinkDataReady(parsed, loading, data)) return;
    const next = new URLSearchParams(searchParams);
    next.delete("completeService");
    next.delete("completeSheet");
    next.delete("onSiteMinutes");
    setSearchParams(next, { replace: true });
    const svc = (data.services || []).find((s) => String(s.id) === String(parsed.id));
    openResolvedCompleteService(svc, parsed, cbRef.current.handleComplete, cbRef.current.completedVisitOwesCompletion);
  }, [searchParams, setSearchParams, date, viewMode, data, loading]);
}

// Each row on its own: the Schedule never walks from one service to the next at the same home, as Today does.
const asStops = (services) => (Array.isArray(services) ? services : []).map((row) => ({ key: String(row.id), services: [row] }));

function finishedName(row) {
  const [first = "", ...rest] = String(row?.customerName || row?.customer_name || "").trim().split(/\s+/);
  const last = rest.length ? ` ${rest[rest.length - 1][0].toUpperCase()}.` : "";
  return `${first}${last}`;
}

// The day as its held closeouts stand now, which the last read of the day may not know yet: a finished stop is done, and
// one whose send failed or was taken back, here or on another phone, is open again.
function settledRow(row, hold, sent) {
  if (sent || isActiveBackgroundHold(hold)) return { ...row, status: "completed" };
  if (!row.activeStagedHold) return row;
  return { ...row, activeStagedHold: hold ? { ...row.activeStagedHold, status: hold.status } : null };
}

// The Schedule's closeouts in their 60 seconds: the green strip, what a complete sheet needs to hand its closeout over
// and close, and the day with them settled.
export function useScheduleHolds({ services, operatorId, request, onOpenService, closeSheets, onRefresh }) {
  const stops = useMemo(() => asStops(services), [services]);
  const bridge = useDrivewaySheetBridge({
    stops, operatorId, request, openServiceReport: onOpenService, clearActiveSheets: closeSheets, fetchSchedule: onRefresh,
  });
  const { holdsById, sentVisit } = bridge;
  // `sentVisit` is a row of the day it went out from, so it counts only until the day is read again.
  const day = useMemo(() => (services || []).map((row) => settledRow(row, holdsById[String(row.id)], row === sentVisit)), [services, holdsById, sentVisit]);

  const sheetFields = (row) => {
    const fields = bridge.fieldsFor(row);
    const { onOneTapStaged, ...driveway } = fields.driveway || {};
    // A visit that is collected at the door keeps its sheet open: the payment step opens there once it is sent.
    if (wrapUpBilling(completionBillingFacts(row)).willInvoice) return { ...fields, driveway };
    return { ...fields, driveway: { ...driveway, closeOnHold: true, onOneTapStaged: (staged) => { onOneTapStaged(staged); onRefresh(); } } };
  };
  return {
    sheetFields,
    day,
    strip: {
      holds: bridge.holds,
      onOpenService: bridge.reopenHeldService,
      onCancelHold: bridge.cancelHold,
      cancellingId: bridge.cancellingId,
      // Someone else's closeout is theirs to take back.
      canCancel: (hold) => techKeyOf(hold.serviceRow) === String(operatorId || ""),
    },
  };
}

export default function DispatchStagedHoldStrip(strip) {
  if (!strip.holds?.length) return null;
  return <div className="tech-field mb-3"><BackgroundHoldStrip {...strip} nameOf={(hold) => finishedName(hold.serviceRow)} /></div>;
}
