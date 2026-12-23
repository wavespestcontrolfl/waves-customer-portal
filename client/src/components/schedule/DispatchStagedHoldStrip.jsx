// admin-ui-standard: v1
import { showScheduleSaveNotice } from './ScheduleSaveNotice';
import React, { useEffect, useMemo, useRef } from "react";
import { BackgroundHoldStrip } from "../tech/SameDrivewayParts";
import { useBackgroundStagedHolds } from "../../pages/tech/sameDrivewayFlow";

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
  return Boolean(s && s.status === "on_site" && String(s.id ?? "") !== targetId);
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

export async function confirmEnRouteWithOpenOnSiteStop(services, targetService, confirmFn) {
  const openStop = findOtherOpenOnSiteStop(services, targetService);
  if (!openStop) return true;
  const openCustomer = String(openStop.customerName || openStop.customer_name || "Previous stop").trim();
  const openSvc = String(openStop.serviceTypeDisplay || openStop.serviceType || openStop.service_type || "visit").trim();
  const nextCustomer = String(targetService.customerName || targetService.customer_name || "the next stop").trim();
  return confirmFn(
    `${openCustomer} (${openSvc}) is still marked On site and not closed yet. Head to ${nextCustomer} anyway?`,
    { confirmLabel: "Mark en route" },
  );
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

function wrapServicesAsStops(services) {
  if (!Array.isArray(services) || !services.length) return [];
  return services.some((s) => Array.isArray(s?.services)) ? services : [{ services }];
}

export default function DispatchStagedHoldStrip({
  services,
  operatorId,
  request,
  onOpenService,
  onCommitted,
}) {
  const stops = useMemo(() => wrapServicesAsStops(services), [services]);
  const { holds } = useBackgroundStagedHolds({
    request,
    onCommitted,
    stops,
    operatorId,
  });
  if (!holds?.length) return null;
  return <BackgroundHoldStrip holds={holds} onOpenService={onOpenService} />;
}
