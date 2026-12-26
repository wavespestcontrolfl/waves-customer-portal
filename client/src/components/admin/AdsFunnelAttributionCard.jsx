// admin-ui-standard: v1
import { useCallback, useRef, useState } from "react";
import { ActionFeedback, Button, Card } from "../ui";
import { SourceLabel } from "./brandMarks";
import { BarList } from "../dashboard/chartPrimitives";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

const authHeaders = () => ({
  Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
  "Content-Type": "application/json",
});

function readJson(res) {
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const fmt = (n) => (n == null ? "--" : Number(n).toLocaleString());
const fmtMoney = (n) => (n == null ? "--" : `$${Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`);

function FunnelSection({ funnelData }) {
  const entries = Object.entries(funnelData?.funnel || {}).filter(([, v]) => Number(v) > 0);
  if (!funnelData || (entries.length === 0 && !funnelData.totalLeads)) {
    return <div className="text-ui-body text-ink-secondary">No leads from ads in the last 30 days.</div>;
  }
  const maxVal = Number(funnelData.totalLeads) || Math.max(1, ...entries.map(([, v]) => Number(v) || 0));
  const roasTone = funnelData.roas == null || Number(funnelData.roas) >= 2 ? "text-ink-primary" : "text-amber-700";
  return (
    <div className="flex flex-col gap-3">
      <div className="text-ui-body font-medium text-ink-primary">Acquisition funnel</div>
      <div className="flex flex-col gap-2">
        {entries.map(([stage, count]) => {
          const pct = Math.min(100, Math.round((Number(count) / maxVal) * 100));
          const lost = stage === "lost";
          return (
            <div key={stage} className="flex flex-col gap-1 text-ui-body">
              <div className="flex items-baseline justify-between gap-2">
                <span className="text-ink-secondary">{(stage.charAt(0).toUpperCase() + stage.slice(1)).replace(/_/g, " ")}</span>
                <span className={`font-medium u-nums ${lost ? "text-alert-fg" : "text-ink-primary"}`}>{fmt(count)}</span>
              </div>
              <div className="h-2 w-full overflow-hidden rounded-full bg-zinc-200">
                <div className={`h-full ${lost ? "waves-tint-alert border-0" : "waves-progress-fill"}`} style={{ width: `${Math.max(pct, 2)}%` }} />
              </div>
            </div>
          );
        })}
      </div>
      <div className="grid grid-cols-3 gap-2 pt-3 border-t border-zinc-200 text-center u-nums">
        <div>
          <div className="text-18 font-medium text-ink-primary">{fmt(funnelData.totalLeads)}</div>
          <div className="text-ui-body text-ink-secondary">Leads from ads</div>
        </div>
        <div>
          <div data-metric="revenue" className="text-18 font-medium text-ink-primary">{fmtMoney(funnelData.totalRevenue)}</div>
          <div className="text-ui-body text-ink-secondary">Revenue</div>
        </div>
        <div>
          <div data-metric="roas" className={`text-18 font-medium ${roasTone}`}>{funnelData.roas != null ? `${funnelData.roas}x` : "--"}</div>
          <div className="text-ui-body text-ink-secondary">ROAS</div>
        </div>
      </div>
    </div>
  );
}

// The `website` bucket is "Unattributed (web)": no form matched, so it gets no logo.
const logoKey = (sourceKey) => (sourceKey === "website" ? null : sourceKey);

function SourcesSection({ revenueData }) {
  const sources = revenueData?.sources || [];
  if (sources.length === 0) {
    return <div className="text-ui-body text-ink-secondary">No revenue by source in the last 30 days.</div>;
  }
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-ui-body font-medium text-ink-primary">Revenue by source</span>
        <span data-metric="revenue" className="text-ui-body font-medium text-ink-primary u-nums">
          Total {fmtMoney(revenueData.totalRevenue)}
        </span>
      </div>
      <BarList rows={sources.map((s) => ({
        key: s.source,
        label: <SourceLabel kind={logoKey(s.sourceKey)}>{s.source}</SourceLabel>,
        amount: s.revenue,
        value: (
          <>
            <span data-metric="revenue" className="font-medium text-ink-primary">{fmtMoney(s.revenue)}</span>
            {s.roas != null && <> · <span data-metric="roas">{s.roas}x ROAS</span></>}
          </>
        ),
      }))} />
    </div>
  );
}

export default function AdsFunnelAttributionCard() {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [funnelData, setFunnelData] = useState(null);
  const [revenueData, setRevenueData] = useState(null);
  const [errors, setErrors] = useState([]);
  const reqRef = useRef(0);

  const load = useCallback(async () => {
    const id = ++reqRef.current;
    setLoading(true);
    setErrors([]);
    const failed = [];
    const [funnel, revenue] = await Promise.all([
      fetch(`${API_BASE}/admin/ads/funnel?period=30d`, { headers: authHeaders() })
        .then(readJson)
        .catch(() => { failed.push("funnel"); return null; }),
      fetch(`${API_BASE}/admin/ads/revenue-attribution?period=month`, { headers: authHeaders() })
        .then(readJson)
        .catch(() => { failed.push("revenue attribution"); return null; }),
    ]);
    if (reqRef.current !== id) return;
    setFunnelData(funnel);
    setRevenueData(revenue);
    setErrors(failed);
    setLoaded(true);
    setLoading(false);
  }, []);

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (next && !loaded && !loading) load();
  };

  return (
    <Card className="p-4 flex flex-col gap-3" data-qa="ads-funnel-attribution-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="m-0 text-18 font-medium text-ink-primary">Funnel &amp; sources (30 days)</h2>
        <Button variant="ghost" aria-expanded={open} aria-label={open ? "Hide funnel & sources" : "Show funnel & sources"} onClick={toggle}>
          {open ? "Hide" : "Show"}
        </Button>
      </div>
      {open && (
        loading ? (
          <div className="text-ui-body text-ink-secondary">Loading funnel and sources...</div>
        ) : (
          <div className="flex flex-col gap-4">
            {errors.length > 0 && (
              <ActionFeedback error onRetry={load}>
                Couldn&apos;t load {errors.join(" and ")}.
              </ActionFeedback>
            )}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              {!errors.includes("funnel") && <FunnelSection funnelData={funnelData} />}
              {!errors.includes("revenue attribution") && <SourcesSection revenueData={revenueData} />}
            </div>
          </div>
        )
      )}
    </Card>
  );
}
