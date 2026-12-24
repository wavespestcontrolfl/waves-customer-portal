import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import useVisiblePageRefresh from "../../../hooks/useVisiblePageRefresh";
import {
  clearAdminReadCache,
  deleteAdminCacheEntry,
  getAdminReadCacheContext,
  readAdminCache,
  writeAdminCache,
} from "../../../lib/adminReadCache";
import { adminFetch } from "../../../utils/admin-fetch";
import { isBuyerViewPayload } from "./buyer-view-shape";

// Operations go first. Four workers publish results individually, so a slow
// analytics endpoint cannot hold today's actions behind a Promise.all wave.
// The section column also keeps unopened mobile analytics off the network: "key" is the Key numbers screen, and
// "shared" feeds serve every report section. "all" is every report, so a feed only Key numbers reads stays out of it.
const REQUESTS = [
  ["alerts", "/admin/dashboard/alerts", ["today", "key"]],
  ["today", "/admin/dashboard/today-completion", ["today", "key"]],
  ["staleVisits", "/admin/command-center/stale-visits", ["today", "key"]],
  ["kpis", "/admin/dashboard/core-kpis", "shared", true],
  ["buyerView", "/admin/dashboard/buyer-view", ["today", "cash", "key"]],
  ["opsScoreboard", "/admin/dashboard/ops-scoreboard", "today"],
  ["paidCallbacks", "/admin/dashboard-ops/paid-callbacks", "today"],
  ["kpiTargets", "/admin/kpi-targets", "shared"],
  ["kpiHistory", "/admin/dashboard/kpi-history?days=90", "shared"],
  ["data", "/admin/dashboard", "growth"],
  ["compare", "/admin/dashboard/compare?period=this_month&against=last_month", ["growth", "today", "key"]],
  ["revenueByMonth", "/admin/dashboard/revenue-by-month", "key"],
  ["revenueByService", "/admin/dashboard/revenue-by-service", "key"],
  ["salesCapture", "/admin/dashboard/sales-capture", "growth", true],
  ["funnel", "/admin/dashboard/funnel", "growth", true],
  ["revenueByCity", "/admin/dashboard/revenue-by-city", "growth", true],
  ["capAlloc", "/admin/ads/capital-allocation?period=quarter", ["growth", "today", "key"]],
  ["callsBySource", "/admin/dashboard/calls-by-source", "growth", true],
  ["leadsBySource", "/admin/dashboard/leads-by-source", "growth", true],
  ["channelMix", "/admin/dashboard/channel-mix", "growth", true],
  ["callsThisMonth", "/admin/dashboard/calls-this-month", "growth"],
  ["callPipeline", "/admin/call-recordings/stats", "growth"],
  ["routeCalibration", "/ai/admin/calls/route-calibration?days=30", "growth"],
  ["leadFunnel", "/admin/dashboard/lead-funnel", "growth", true],
  ["serviceLines", "/admin/dashboard/service-lines", "growth", true],
  ["lostReasons", "/admin/leads/analytics/lost", "growth"],
  ["quotePaths", "/admin/leads/analytics/quote-paths", "growth"],
  ["consultations", "/admin/consultations/stats", "growth"],
  ["mix", "/admin/dashboard/service-mix", "profit", true],
  ["ebitda", "/admin/dashboard/ebitda-bridge", "profit"],
  ["officeCost", "/admin/dashboard/office-cost-per-stop?months=12", "profit"],
  ["crossSell", "/admin/dashboard/cross-sell?months=12", "profit"],
  ["opsMetrics", "/admin/dashboard/ops-buyer-metrics", ["profit", "today", "key"]],
  ["profitByZip", "/admin/dashboard/profit-by-zip", "profit"],
  ["revenueOverview", "/admin/revenue/overview?period=month", "profit"],
  ["mrrTrend", "/admin/dashboard/mrr-trend?months=12", "retention"],
  ["mrrBridge", "/admin/dashboard/mrr-bridge?months=6", "retention"],
  ["recurringPlansBridge", "/admin/dashboard/recurring-plans-bridge?months=12", ["retention", "today", "key"]],
  ["churnReasons", "/admin/dashboard/churn-reasons?months=12", "retention"],
  ["cohort", "/admin/dashboard/retention-cohort?months=12", "retention"],
  ["reviewTrend", "/admin/dashboard/review-trend", "retention"],
  ["reportEngagement", "/admin/dashboard/report-engagement", "retention"],
  ["aging", "/admin/dashboard/aging", ["cash", "key"]],
  ["billing", "/admin/billing-health", "cash"],
  ["cashForecast", "/admin/dashboard/cash-runway", ["cash", "key"]],
];
const OPERATIONAL_KEYS = new Set(["alerts", "today", "staleVisits"]);
// A feed may only show data, and above all an empty backlog or a zero, after
// a response with the container its card reads. A malformed 200 ({}) is
// unavailable (retry), never a false "No estimates sent".
const isRecord = (value) => !!value && typeof value === "object" && !Array.isArray(value);
const REQUIRED_SHAPE = {
  alerts: (value) => Array.isArray(value.alerts),
  kpiTargets: (value) => Array.isArray(value.targets),
  staleVisits: (value) => Array.isArray(value.visits),
  today: (value) => typeof value.total === "number",
  opsScoreboard: (value) => isRecord(value.window),
  paidCallbacks: (value) => Array.isArray(value.items),
  data: (value) => isRecord(value.kpis),
  funnel: (value) => isRecord(value.funnel),
  lostReasons: (value) => Array.isArray(value.reasons),
  quotePaths: (value) => Array.isArray(value.rows),
  callsThisMonth: (value) => Array.isArray(value.sources),
  callPipeline: (value) => value.processing != null,
  routeCalibration: (value) => Array.isArray(value.byAction),
  consultations: (value) => typeof value.booked === "number",
  officeCost: (value) => Array.isArray(value.months),
  crossSell: (value) => Array.isArray(value.series) && isRecord(value.now),
  opsMetrics: (value) => isRecord(value.errors),
  buyerView: isBuyerViewPayload,
  revenueByMonth: (value) => Array.isArray(value.months),
  revenueByService: (value) => Array.isArray(value.months),
  recurringPlansBridge: (value) => Array.isArray(value.months),
  reportEngagement: (value) => isRecord(value.total),
  profitByZip: (value) => Array.isArray(value.zips),
  aging: (value) => isRecord(value.aging),
  reviewTrend: (value) => Array.isArray(value.trend),
  cashForecast: (value) => isRecord(value.opening),
};
const DASHBOARD_REFRESH_MS = 60000;

function readSeededDashboardRecord(key, path) {
  const cacheContext = getAdminReadCacheContext();
  const hit = readAdminCache(path, { maxAgeMs: DASHBOARD_REFRESH_MS });
  if (!hit || !hit.value || hit.value.error || (REQUIRED_SHAPE[key] && !REQUIRED_SHAPE[key](hit.value))) {
    return null;
  }
  return { path, value: hit.value, pending: true, error: null, updatedAt: hit.cachedAt, cacheVersion: cacheContext.version };
}

function readSeededDashboardRecords(requests) {
  const seeded = {};
  for (const [key, path] of requests) {
    const record = readSeededDashboardRecord(key, path);
    if (record) seeded[key] = record;
  }
  return seeded;
}

function seedPendingCycleRecords(previous, cycleRequests) {
  const next = { ...previous };
  for (const [key, path] of cycleRequests) {
    const retained = previous[key]?.path === path
      ? previous[key]
      : (readSeededDashboardRecord(key, path) || {});
    next[key] = { ...retained, path, pending: true };
  }
  return next;
}

function clearCachedDashboardOnAuthError(key, path, error) {
  if (error?.status === 401 || (error?.status === 403 && key !== "cashForecast")) {
    clearAdminReadCache();
  } else if (error?.status === 403) {
    deleteAdminCacheEntry(path);
  }
}

async function fetchValidatedDashboardFeed(key, path, signal, cache) {
  const cacheContext = getAdminReadCacheContext();
  const value = await fetchDashboard(path, signal, cache);
  // An error-shaped or malformed payload is unavailable (REQUIRED_SHAPE).
  if (!value || value.error || (REQUIRED_SHAPE[key] && !REQUIRED_SHAPE[key](value))) {
    deleteAdminCacheEntry(path);
    throw new Error("Dashboard data is unavailable.");
  }
  const now = Date.now();
  if (!signal.aborted) {
    writeAdminCache(path, value, {
      expectedVersion: cacheContext.version,
      expectedScope: cacheContext.scope,
      now,
    });
  }
  return { value, now, cacheVersion: cacheContext.version };
}

async function fetchDashboard(path, signal, cache) {
  const controller = new AbortController();
  let timeout;
  let cancel;
  const deadline = new Promise((_, reject) => {
    cancel = () => {
      controller.abort();
      reject(new DOMException("Dashboard request cancelled", "AbortError"));
    };
    signal.addEventListener("abort", cancel, { once: true });
    timeout = setTimeout(() => {
      controller.abort();
      reject(new Error("This dashboard request timed out. Please try again."));
    }, 15000);
  });
  try {
    return await Promise.race([adminFetch(path, { signal: controller.signal, cache }), deadline]);
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener("abort", cancel);
  }
}

export default function useDashboardData(section, periodQS) {
  const requests = useMemo(() => REQUESTS
    .filter(([, , group]) => (section === "all" && group !== "key") || (group === "shared" && section !== "key") || (Array.isArray(group) ? group.includes(section) : group === section))
    .map(([key, path, , periodDriven]) => [key, periodDriven ? `${path}?${periodQS}` : path, !!periodDriven]),
  [section, periodQS]);
  const [records, setRecords] = useState(() => readSeededDashboardRecords(requests));
  // Each new object starts a cycle. "Try again" reads past the server's one-minute answer cache: it can hold the part that failed.
  const [revision, setRevision] = useState({ cache: "default" });
  const refresh = useCallback(() => setRevision({ cache: "reload" }), []);
  const running = useRef(false);
  const recordsRef = useRef(records);
  const previousCycle = useRef(null);
  recordsRef.current = records;

  useEffect(() => {
    const prior = previousCycle.current;
    const periodOnly = prior && prior.section === section && prior.revision === revision
      && prior.periodQS !== periodQS;
    const sectionOnly = prior && prior.section !== section && prior.revision === revision
      && prior.periodQS === periodQS;
    const cache = prior?.revision === revision ? "default" : revision.cache; // one fresh read per press
    previousCycle.current = { section, periodQS, revision };
    const sectionCacheCutoff = Date.now() - DASHBOARD_REFRESH_MS;
    const currentCacheVersion = getAdminReadCacheContext().version;
    const unfinishedFixed = periodOnly ? requests.filter(([key, path, periodDriven]) => !periodDriven
      && (recordsRef.current[key]?.path !== path || recordsRef.current[key]?.pending)) : [];
    const cycleRequests = periodOnly ? [
      ...unfinishedFixed.filter(([key]) => OPERATIONAL_KEYS.has(key)),
      ...requests.filter(([, , periodDriven]) => periodDriven),
      ...unfinishedFixed.filter(([key]) => !OPERATIONAL_KEYS.has(key)),
    ] : sectionOnly ? requests.filter(([key, path]) => {
      const record = recordsRef.current[key];
      return record?.path !== path || record.pending || record.error || record.updatedAt == null
        || record.updatedAt <= sectionCacheCutoff || record.cacheVersion !== currentCacheVersion;
    }) : requests;
    const controller = new AbortController();
    const { signal } = controller;
    running.current = true;
    setRecords((previous) => seedPendingCycleRecords(previous, cycleRequests));
    let nextIndex = 0;
    async function worker() {
      while (!signal.aborted && nextIndex < cycleRequests.length) {
        const [key, path] = cycleRequests[nextIndex++];
        try {
          const { value, now, cacheVersion } = await fetchValidatedDashboardFeed(key, path, signal, cache);
          if (signal.aborted) return;
          setRecords((previous) => ({ ...previous,
            [key]: { path, value, pending: false, error: null, updatedAt: now, cacheVersion },
          }));
        } catch (error) {
          if (signal.aborted) return;
          clearCachedDashboardOnAuthError(key, path, error);
          setRecords((previous) => ({ ...previous,
            [key]: { ...previous[key], pending: false, error },
          }));
        }
      }
    }
    void Promise.all(Array.from({ length: Math.min(4, cycleRequests.length) }, worker))
      .finally(() => { if (!signal.aborted) running.current = false; });
    return () => { controller.abort(); running.current = false; };
  }, [requests, revision, section, periodQS]);

  useVisiblePageRefresh(() => {
    if (!running.current) setRevision({ cache: "default" });
  }, { intervalMs: DASHBOARD_REFRESH_MS });

  const values = {};
  const errors = {};
  const pending = {};
  const updated = [];
  for (const [key, path] of requests) {
    const record = records[key]?.path === path ? records[key] : null;
    values[key] = record?.value ?? null;
    errors[key] = record?.error ?? null;
    pending[key] = record?.pending ?? true;
    updated.push(record?.updatedAt ?? null);
  }
  return { values, errors, pending, refresh,
    refreshing: Object.values(pending).some(Boolean),
    lastUpdated: updated.every((time) => time !== null) ? Math.min(...updated) : null,
  };
}
