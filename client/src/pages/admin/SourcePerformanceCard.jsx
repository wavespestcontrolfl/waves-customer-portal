// admin-ui-standard: v1
import React, { useEffect, useState } from "react";
import { Button, Card } from "../../components/ui";
import { BarList } from "../../components/dashboard/chartPrimitives";
import { adminFetch } from "../../utils/admin-fetch";

// Estimate performance by source (learning loop). Answers: do AI-drafted
// estimates close at the same rate as manual ones, how fast do drafts reach
// the customer, and how often does an AI draft go out untouched? Data from
// GET /admin/estimates/source-performance — win/loss uses the same
// resolved-only semantics as the win/loss card above it; edit stats come
// from the estimate_learning_events ledger (AI sources only). Self-fetching
// so the pipeline list payload stays slim.

const DAY_OPTIONS = [30, 90, 365];

const SOURCE_LABELS = {
  manual: "Manual",
  estimator_engine: "Estimator engine",
  ai_agent: "IB quoting agent",
  quote_wizard: "Quote wizard",
  email_inquiry: "Email inquiry",
  lead_webhook: "Lead form",
  sms_intake: "SMS intake",
  lead_agent: "Lead agent",
  booking_assessment: "Assessment booking",
  service_report_cta: "Report card tap",
  other: "Other",
};

function fetchReport(days) {
  return adminFetch(`/admin/estimates/source-performance?days=${days}`);
}

function pct(value) {
  return value == null ? "—" : `${value}%`;
}

function num(value) {
  return value == null ? "—" : value;
}

export default function SourcePerformanceCard() {
  const [days, setDays] = useState(90);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    fetchReport(days)
      .then((payload) => {
        if (alive) setData(payload);
      })
      .catch((err) => {
        if (alive) setError(err);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [days]);

  const sources = data?.sources || [];
  const aiSources = sources.filter((s) => s.edits?.events > 0);

  return (
    <Card className="mb-4 p-4">
      <div className="flex items-center justify-between mb-3">
        <div>
          <div className="text-14 font-medium text-zinc-900">
            Estimate performance by source
          </div>
        </div>
        <div className="flex gap-1">
          {DAY_OPTIONS.map((option) => (
            <Button
              key={option}
              type="button"
              onClick={() => setDays(option)}
              aria-pressed={option === days}
              size="sm"
            >
              {option}d
            </Button>
          ))}
        </div>
      </div>

      {loading && <div className="text-ui-body text-zinc-500">Loading…</div>}
      {error && (
        <div className="text-ui-body text-zinc-500">
          Couldn&apos;t load source performance ({error.message}).
        </div>
      )}
      {!loading && !error && data && sources.length === 0 && (
        <div className="text-ui-body text-zinc-500">
          No estimates in the last {days} days.
        </div>
      )}

      {!loading && !error && sources.length > 0 && (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div>
            <div className="text-ui-body text-zinc-500 mb-1">
              Funnel and close rate ({data.drafted} drafted, {data.resolved}{" "}
              resolved)
            </div>
            <BarList
              max={100}
              rows={sources.map((row) => ({
                key: row.source,
                label: SOURCE_LABELS[row.source] || row.source,
                amount: row.winRatePct || 0,
                value: `${pct(row.winRatePct)} won (n=${row.resolved})`,
                note: `${row.drafted} drafted · ${row.sent} sent · ${num(row.sendLatencyHoursMedian)} hrs to send`,
              }))}
            />
          </div>

          <div>
            <div className="text-ui-body text-zinc-500 mb-1">
              AI drafts — how much editing before send?
            </div>
            {aiSources.length === 0 && (
              <div className="text-ui-body text-zinc-500">
                No AI-drafted estimates sent in this window yet.
              </div>
            )}
            {aiSources.length > 0 && (
              <BarList
                max={100}
                rows={aiSources.map((row) => ({
                  key: row.source,
                  label: SOURCE_LABELS[row.source] || row.source,
                  amount: row.edits.sentUneditedPct || 0,
                  value: `${pct(row.edits.sentUneditedPct)} sent as-is (n=${row.edits.events})`,
                  note: `${num(row.edits.avgReviseCount)} avg revises · ${row.edits.totalsChanged} totals changed · ${row.edits.servicesChanged} services changed`,
                }))}
              />
            )}
            <div className="text-ui-body text-zinc-500 mt-2">
              Edit stats start accumulating from first send after this ships —
              older sends have no baseline.
            </div>
          </div>
        </div>
      )}
    </Card>
  );
}
