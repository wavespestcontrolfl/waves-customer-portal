// admin-ui-standard: v1
import { Link } from "react-router-dom";
import { UiSurface, buttonStyles } from "../../../components/ui";
import { EmptyState, fmtInt } from "../../../components/dashboard/charts";
import { formatETDateOnly } from "../../../lib/timezone";

// Search Console and website traffic: the last 30 days against the 30 before.
function DeltaTag({ delta }) {
  if (delta == null || !Number.isFinite(Number(delta))) return null;
  const n = Number(delta);
  return (
    <span className={`text-14 font-medium u-nums ${n < -15 ? "text-alert-fg" : "text-ink-secondary"}`}>
      {n > 0 ? "+" : ""}{n}% vs prior 30d
    </span>
  );
}

function TrafficTile({ title, latestDate, value, delta, facts }) {
  return (
    <div className="waves-surface-tile p-4 text-14 text-ink-secondary">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <span className="font-medium">{title}</span>
        {latestDate && <span className="u-nums">to {formatETDateOnly(latestDate, { month: "short", day: "numeric" })}</span>}
      </div>
      <div className="mt-2 flex flex-wrap items-baseline gap-x-2">
        <span className="u-nums text-22 font-medium text-zinc-900">{value}</span>
        <DeltaTag delta={delta} />
      </div>
      <div className="mt-1 u-nums">{facts.filter(Boolean).join(" · ")}</div>
    </div>
  );
}

function GscBlock({ gsc }) {
  if (!gsc || gsc.error) return <EmptyState>Search Console data unavailable</EmptyState>;
  if (gsc.empty) return <EmptyState>No Search Console data synced yet</EmptyState>;
  return (
    <TrafficTile
      title="Google Search Console"
      latestDate={gsc.latestDate}
      value={`${fmtInt(gsc.clicks)} clicks`}
      delta={gsc.clicksDeltaPct}
      facts={[
        `${fmtInt(gsc.impressions)} impressions`,
        `avg pos ${gsc.avgPosition ?? "—"}`,
        gsc.nonbrandClicks > 0 && `${fmtInt(gsc.nonbrandClicks)} non-brand`,
      ]}
    />
  );
}

function Ga4Block({ ga4 }) {
  if (!ga4 || ga4.error) return <EmptyState>GA4 website traffic unavailable</EmptyState>;
  if (ga4.empty) return <EmptyState>No GA4 traffic synced yet</EmptyState>;
  return (
    <TrafficTile
      title="Website traffic (GA4)"
      latestDate={ga4.latestDate}
      value={`${fmtInt(ga4.sessions)} sessions`}
      delta={ga4.sessionsDeltaPct}
      facts={[`${fmtInt(ga4.users)} user-days`, `${fmtInt(ga4.conversions)} conversions`, `${fmtInt(ga4.pageviews)} views`]}
    />
  );
}

export default function OrganicTrafficCard({ data }) {
  if (!data) return <EmptyState>No organic search data available</EmptyState>;
  return (
    <UiSurface>
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
        <GscBlock gsc={data.gsc} />
        <Ga4Block ga4={data.ga4} />
      </div>
      <Link to="/admin/seo" className={buttonStyles({ density: "comfortable", className: "mt-3 w-full no-underline md:w-auto" })}>
        Open SEO
      </Link>
    </UiSurface>
  );
}
