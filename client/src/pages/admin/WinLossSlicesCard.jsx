// admin-ui-standard: v1
import React, { useEffect, useState } from "react";
import { Button, Card } from "../../components/ui";
import { BarList, CHART_ALERT, CHART_PRIOR, CHART_SUCCESS, CHART_WARN, SplitBar } from "../../components/dashboard/chartPrimitives";
import { adminFetch } from "../../utils/admin-fetch";

// Verify-flag win/loss card (estimator accuracy loop). Answers: do
// estimates built on UNVERIFIED property facts (lookup fieldVerifyFlags)
// lose more often, and in which recurring price bands does verification
// matter most? Data from GET /admin/estimates/win-loss-slices —
// resolved-only (won = accepted, lost = declined/expired), same semantics
// as PipelineAnalytics above it. Self-fetching so the pipeline list
// payload stays slim (flags live in estimate_data, not the list API).

const DAY_OPTIONS = [30, 90, 365];

// Uses the shared adminFetch (base URL, auth header, 429/403 handling, retry)
// so this card behaves like every other admin request instead of a bespoke fetch.
function fetchSlices(days) {
  return adminFetch(`/admin/estimates/win-loss-slices?days=${days}`);
}

function pct(cell) {
  return cell?.winRatePct == null ? "—" : `${cell.winRatePct}%`;
}

// Win rates on one 0 to 100% scale, each with the number of quotes behind it.
function RateBars({ rows }) {
  return (
    <BarList
      max={100}
      rows={rows.map(({ key, label, cell }) => ({
        key, label, amount: cell?.winRatePct || 0, value: `${pct(cell)} (n=${cell?.total ?? 0})`,
      }))}
    />
  );
}

const rateRow = (row) => ({ key: row.key, label: row.label, cell: row });

export default function WinLossSlicesCard() {
  const [days, setDays] = useState(90);
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    fetchSlices(days)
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

  const topFields = (data?.byFlagField || []).slice(0, 6);
  const bands = data?.recurringBandsByFlag || [];
  // Estimator-audit slices (2026-08-29): why we lose, and win rate by
  // service line / lead source / WaveGuard tier, plus the sent-cohort
  // funnel. Older payloads without these keys render the original card.
  const dispositions = data?.byDisposition || [];
  // "Still deciding" (soft-exit signal): a side channel next to the
  // dispositions so the office can tell went-quiet-while-deciding from
  // never-engaged (GH codex r3 P2). Absent on older payloads.
  const stillDeciding =
    data?.stillDeciding && data.stillDeciding.signaled > 0
      ? data.stillDeciding
      : null;
  const serviceLines = (data?.byServiceLine || []).slice(0, 8);
  const leadSources = (data?.byLeadSource || []).slice(0, 8);
  const tiers = data?.byWaveguardTier || [];
  const cohorts = data?.sentCohorts;
  // The audit sections carry their own populations (archived outcomes, open
  // offers, shifted cohort windows) — they must render even when the active
  // resolved-rate denominator is zero (codex pre-push P1).
  // A cohort bucket can be populated purely by its SHIFTED window (sends
  // 30-60d back) while the recent window is empty — gate on the buckets,
  // not the recent-send total (GH codex P2).
  const hasCohorts = (cohorts?.cohorts || []).some((c) => c.sent > 0);
  const hasAuditData =
    dispositions.length > 0 ||
    !!stillDeciding ||
    serviceLines.length > 0 ||
    leadSources.length > 0 ||
    hasCohorts;
  // Headline counts REAL losses only — dead leads / converted-elsewhere
  // rows stay listed below with a null percentage (mirrors the server).
  const lossTotal = dispositions
    .filter((d) => d.group === "lost")
    .reduce((sum, d) => sum + d.count, 0);

  return (
    <Card className="mb-4 p-4">
      <div className="flex items-center justify-between mb-3">
        <div>
          <div className="text-14 font-medium text-zinc-900">
            Verify-flag win/loss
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
          Couldn&apos;t load win/loss slices ({error.message}).
        </div>
      )}
      {!loading && !error && data && data.resolved === 0 && !hasAuditData && (
        <div className="text-ui-body text-zinc-500">
          No resolved estimates in the last {days} days.
        </div>
      )}

      {!loading && !error && data && (data.resolved > 0 || hasAuditData) && (
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          {data.resolved > 0 && (
            <div>
              <div className="text-ui-body text-zinc-500 mb-1">
                Win rate by lookup state ({data.resolved} resolved,{" "}
                {data.winRatePct ?? 0}% overall
                {data.wonBookedOtherWay > 0
                  ? `, incl. ${data.wonBookedOtherWay} booked another way`
                  : ""}
                )
              </div>
              <RateBars
                rows={[
                  { label: "Clean lookup", cell: data.byFlagPresence?.clean },
                  { label: "Verify-flagged", cell: data.byFlagPresence?.flagged },
                  { label: "No lookup profile", cell: data.byFlagPresence?.noProfile },
                ]}
              />

              {topFields.length > 0 && (
                <>
                  <div className="text-ui-body text-zinc-500 mt-3 mb-1">
                    Most common verify flags
                  </div>
                  <RateBars rows={topFields.map((row) => ({ label: row.field, cell: row }))} />
                </>
              )}
            </div>
          )}

          {data.resolved > 0 && (
            <div>
              <div className="text-ui-body text-zinc-500 mb-1">
                Recurring price band × lookup state (win rate)
              </div>
              <RateBars
                rows={bands.flatMap((band) => [
                  { key: `${band.key}-clean`, label: `${band.label}, clean`, cell: band.clean },
                  { key: `${band.key}-flagged`, label: `${band.label}, flagged`, cell: band.flagged },
                ])}
              />
              <div className="text-ui-body text-zinc-500 mt-2">
                Bands are display buckets, not pricing config.
              </div>
            </div>
          )}

          {dispositions.length > 0 && (
            <div>
              <div className="text-ui-body text-zinc-500 mb-1">
                Why we lose ({lossTotal} losses
                {data.excludedFromRates > 0
                  ? `, ${data.excludedFromRates} never winnable and kept out of rates`
                  : ""}
                )
              </div>
              <BarList
                max={100}
                rows={dispositions.map((d) => ({
                  key: d.code,
                  label: d.label,
                  amount: d.pctOfLosses || 0,
                  value: d.pctOfLosses == null ? d.count : `${d.count} · ${d.pctOfLosses}%`,
                }))}
              />
            </div>
          )}

          {stillDeciding && (
            <div>
              <div className="text-ui-body text-zinc-500 mb-1">
                Said &ldquo;still deciding&rdquo; on the estimate
              </div>
              <BarList
                max={stillDeciding.signaled}
                rows={[
                  { label: "Signaled", amount: stillDeciding.signaled, value: stillDeciding.signaled },
                  {
                    label: "Accepted afterwards",
                    amount: stillDeciding.wonAfter,
                    value: stillDeciding.wonAfter,
                    color: CHART_SUCCESS,
                    note: stillDeciding.wonBookedAfter > 0 && `+${stillDeciding.wonBookedAfter} booked another way`,
                  },
                  { label: "Lost afterwards", amount: stillDeciding.lostAfter, value: stillDeciding.lostAfter, color: CHART_ALERT },
                  {
                    label: "Expired after opening (vs. went silent)",
                    amount: stillDeciding.expiredViewedAfter,
                    value: stillDeciding.expiredViewedAfter,
                    color: CHART_WARN,
                  },
                ]}
              />
            </div>
          )}

          {serviceLines.length > 0 && (
            <div>
              <div className="text-ui-body text-zinc-500 mb-1">
                Win rate by service line
              </div>
              <RateBars rows={serviceLines.map(rateRow)} />
            </div>
          )}

          {(leadSources.length > 0 || tiers.length > 0) && (
            <div>
              {leadSources.length > 0 && (
                <>
                  <div className="text-ui-body text-zinc-500 mb-1">
                    Win rate by lead source
                  </div>
                  <RateBars rows={leadSources.map(rateRow)} />
                </>
              )}
              {tiers.length > 0 && (
                <>
                  <div className="text-ui-body text-zinc-500 mt-3 mb-1">
                    Win rate by WaveGuard tier
                  </div>
                  <RateBars rows={tiers.map(rateRow)} />
                </>
              )}
            </div>
          )}

          {hasCohorts && (
            <div>
              <div className="text-ui-body text-zinc-500 mb-1">
                Sent cohorts — outcome as of N days after send
              </div>
              <div className="space-y-3">
                {cohorts.cohorts.filter((c) => c.sent > 0).map((c) => (
                  <div key={c.maturityDays}>
                    <div className="mb-1 text-ui-body text-zinc-900">{c.maturityDays}d (n={c.sent})</div>
                    <SplitBar
                      parts={[
                        { label: "Won", amount: c.winRatePct, value: `${c.winRatePct}%`, color: CHART_SUCCESS },
                        { label: "Lost", amount: c.lossRatePct, value: `${c.lossRatePct}%`, color: CHART_ALERT },
                        { label: "Open", amount: (c.open / c.sent) * 100, value: `${Math.round((c.open / c.sent) * 1000) / 10}%`, color: CHART_PRIOR },
                      ]}
                    />
                  </div>
                ))}
              </div>
              {cohorts.sentTotal > 0 && (
                <div className="text-ui-body text-zinc-500 mt-2">
                  Opened {cohorts.viewRatePct ?? 0}% of {cohorts.sentTotal} sent
                  {cohorts.medianHoursToFirstView != null
                    ? ` · median ${cohorts.medianHoursToFirstView} h to first view`
                    : ""}
                  {cohorts.medianDaysToDecision != null
                    ? ` · median ${cohorts.medianDaysToDecision} d to decision`
                    : ""}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
