// admin-ui-standard: v1
import { tabTimingSummary } from "../../hooks/useMobileTabTiming";
/*
 * PortalUsageTab — Settings → Advanced → Portal Usage.
 * Reads the first-party page-view log written by AdminLayoutV2.
 */
import React, { useEffect, useMemo, useState } from "react";
import { adminFetch, isRateLimitError } from "../../utils/admin-fetch";
import { ADMIN_NAV_ITEMS } from "../../config/adminNavigation";
import { BarRows, Exhibit } from "../dashboard/exhibits";
import { usageHeadline } from "../../lib/teamHeadlines";
import {
  ActionFeedback,
  Button,
  Card,
  CardBody,
  Table,
  TBody,
  TD,
  TH,
  THead,
  TR,
  UiSurface,
  cn,
} from "../ui";

const WINDOWS = [
  { days: 7, label: "7 days" },
  { days: 30, label: "30 days" },
  { days: 90, label: "90 days" },
];

const SOURCE_LABELS = {
  sidebar: "Sidebar",
  tabbar: "Tab bar",
  more: "Menu",
  palette: "Palette",
  load: "App open",
  "in-app": "In-app link",
};

const EXTRA_LABELS = {
  dispatch: "Dispatch",
  schedule: "Schedule",
  more: "Menu",
  leads: "Leads",
  estimates: "Estimates",
};

function buildLabelMap() {
  const map = Object.assign(Object.create(null), EXTRA_LABELS);
  for (const item of Object.values(ADMIN_NAV_ITEMS)) {
    const segment = String(item.path || "")
      .split("?")[0]
      .split("/")
      .filter(Boolean)[1];
    if (segment) map[segment] = item.label;
  }
  return map;
}

function prettifySlug(slug) {
  return String(slug)
    .split("-")
    .map((word) => (word ? word[0].toUpperCase() + word.slice(1) : word))
    .join(" ");
}

// A tab is logged by its address key ("ppc-dashboard"). The table shows it in words ("PPC dashboard").
const TAB_UPPER = { sms: "SMS", ppc: "PPC", seo: "SEO", ai: "AI", kpi: "KPI", ar: "AR", coa: "COA", pnl: "P&L" };

function tabWords(key) {
  const text = String(key || "").split(/[-_]/).filter(Boolean).map((word) => TAB_UPPER[word] || word).join(" ");
  return text && text[0].toUpperCase() + text.slice(1);
}

function relativeTime(iso) {
  if (!iso) return "";
  const ms = Date.now() - new Date(iso).getTime();
  if (!Number.isFinite(ms) || ms < 0) return "";
  const min = Math.floor(ms / 60000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function topSource(sources) {
  const entries = Object.entries(sources || {});
  if (!entries.length) return null;
  entries.sort((a, b) => b[1] - a[1]);
  return entries[0][0];
}

function PhoneTabTimings() {
  const rows = tabTimingSummary();
  if (!rows.length) return null;
  return (
    <Card><CardBody>
      <h3 className="text-14 font-medium text-ink-primary">Phone tab speed</h3>
      <dl className="mt-3 divide-y divide-zinc-200 text-14 text-ink-primary">
        {rows.map(({ name, count, median, p95 }) => (
          <div key={name} className="flex flex-wrap justify-between gap-2 py-2">
            <dt>{name} <span className="text-ink-secondary">{count} {count === 1 ? "open" : "opens"}</span></dt>
            <dd className="font-medium tabular-nums">{median} ms{p95 != null && ` · 95% within ${p95} ms`}</dd>
          </div>
        ))}
      </dl>
    </CardBody></Card>
  );
}

export default function PortalUsageTab({ canAdmin }) {
  const [days, setDays] = useState(30);
  const [scope, setScope] = useState("me");
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [attempt, setAttempt] = useState(0); // bumped by Retry after a failed read

  const labelMap = useMemo(buildLabelMap, []);
  const labelFor = (pageKey) => labelMap[pageKey] || prettifySlug(pageKey);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    adminFetch(`/admin/usage/summary?days=${days}&scope=${scope}`)
      .then((next) => {
        if (cancelled) return;
        setData(next);
        setLoading(false);
      })
      .catch((nextError) => {
        if (cancelled) return;
        setError(nextError);
        setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [days, scope, attempt]);

  const pages = data?.pages || [];
  const insights = useMemo(() => {
    const opens = [...pages]
      .filter((page) => (page.sources?.load || 0) > 0)
      .sort((a, b) => (b.sources?.load || 0) - (a.sources?.load || 0))
      .slice(0, 3)
      .map((page) => labelFor(page.pageKey));
    const buried = pages
      .filter((page) => {
        const top = topSource(page.sources);
        return top === "more" || top === "in-app";
      })
      .slice(0, 3)
      .map((page) => labelFor(page.pageKey));
    return [
      ["App opens land on:", opens],
      ["Used often but not in the nav you tap:", buried],
    ].filter(([, names]) => names.length > 0);
  }, [pages]);

  // The server ranks pages by days used. The table below has the rest.
  const mostUsed = pages.slice(0, 8).map((page) => ({ key: page.pageKey, label: labelFor(page.pageKey), days: page.activeDays }));

  return (
    <UiSurface className="space-y-5">
      <h2 className="text-18 leading-[1.35] font-medium text-ink-primary">Portal usage</h2>

      <PhoneTabTimings />

      <div className="u-mobile-slider flex flex-wrap gap-2">
        {WINDOWS.map((window) => (
          <Button
            key={window.days}
            aria-pressed={days === window.days}
            onClick={() => setDays(window.days)}
          >
            {window.label}
          </Button>
        ))}
        {canAdmin && (
          <div className="flex flex-wrap gap-2 sm:ml-auto">
            <Button aria-pressed={scope === "me"} onClick={() => setScope("me")}>
              Just me
            </Button>
            <Button aria-pressed={scope === "all"} onClick={() => setScope("all")}>
              Everyone
            </Button>
          </div>
        )}
      </div>

      {loading && <ActionFeedback className="min-h-20">Loading usage…</ActionFeedback>}
      {!loading && error && (
        <ActionFeedback error onRetry={() => setAttempt((n) => n + 1)}>
          {isRateLimitError(error) ? "Too many requests. Wait a few seconds, then retry." : "Could not load usage data."}
        </ActionFeedback>
      )}
      {!loading && !error && !pages.length && (
        <p className="text-ui-body text-ink-secondary">No page views in the last {days} days.</p>
      )}

      {!loading && !error && pages.length > 0 && (
        <>
          <p className="text-ui-body text-ink-secondary u-nums">
            {data.totals.views} page views across {data.totals.activeDays} active{" "}
            {data.totals.activeDays === 1 ? "day" : "days"} in the last {data.windowDays} days
            {scope === "all" && data.users?.length
              ? ` · ${data.users.map((user) => `${user.name || "Unknown"} (${user.views})`).join(", ")}`
              : null}
          </p>

          <Exhibit headline={usageHeadline({ rows: mostUsed, days: data.windowDays, everyone: scope === "all" })}>
            <BarRows rows={mostUsed.map((row) => ({ key: row.key, label: row.label, amount: row.days, value: row.days === 1 ? "1 day" : `${row.days} days` }))} max={data.windowDays} />
          </Exhibit>

          {insights.length > 0 && (
            <Card>
              <CardBody className="space-y-2">
                {insights.map(([label, names]) => (
                  <p key={label}><span className="font-medium">{label}</span> {names.join(", ")}</p>
                ))}
              </CardBody>
            </Card>
          )}

          <Card>
            <CardBody className="p-0">
              <Table layout="records" aria-label="Portal usage">
                <THead>
                  <TR>
                    <TH>Page</TH>
                    <TH align="right">Views</TH>
                    <TH align="right">Days used</TH>
                    <TH>Top tab</TH>
                    <TH>Reached via</TH>
                    <TH>Last used</TH>
                  </TR>
                </THead>
                <TBody>
                  {pages.map((page) => {
                    const top = topSource(page.sources);
                    const topTab = tabWords(page.tabs?.[0]?.tab);
                    return (
                      <TR key={page.pageKey}>
                        <TD className="font-medium whitespace-nowrap">{labelFor(page.pageKey)}</TD>
                        <TD data-label="Views" align="right" nums>{page.views}</TD>
                        <TD data-label="Days used" align="right" nums className="whitespace-nowrap">{page.activeDays} of {data.windowDays}</TD>
                        <TD data-label={topTab ? "Top tab" : undefined} className={cn("whitespace-nowrap text-ink-secondary", !topTab && "max-[1100px]:!hidden")}>{topTab}</TD>
                        <TD data-label={top ? "Reached via" : undefined} className={cn("whitespace-nowrap text-ink-secondary", !top && "max-[1100px]:!hidden")}>{top && (SOURCE_LABELS[top] || top)}</TD>
                        <TD data-label="Last used" className="whitespace-nowrap text-ink-secondary">{relativeTime(page.lastUsed)}</TD>
                      </TR>
                    );
                  })}
                </TBody>
              </Table>
            </CardBody>
          </Card>
        </>
      )}
    </UiSurface>
  );
}
