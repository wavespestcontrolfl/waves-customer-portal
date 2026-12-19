// client/src/components/dispatch/AreaCapacityLedgerPanel.jsx
// Admin-only read-only Dispatch panel: Matt's Area-Capacity View + 15-Min Promise Ledger.
// Monochrome V2 zinc styling, >=14px readable text, >=44px mobile touch targets, safe bottom clearance.
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { RefreshCw } from 'lucide-react';
import { adminFetch } from '../../lib/adminFetch';

const PRIORITY_BADGE = {
  fill_paid_first: {
    label: 'Fill paid first',
    className: 'bg-zinc-900 text-white border border-zinc-900',
  },
  open_for_assessments: {
    label: 'Open for assessments',
    className: 'bg-zinc-100 text-zinc-800 border border-zinc-300',
  },
  route_covered: {
    label: 'Route covered',
    className: 'bg-white text-zinc-600 border border-zinc-200',
  },
};

function MetricTile({ label, value, testId }) {
  return (
    <div className="rounded-lg border border-zinc-200 bg-zinc-50 p-3.5" data-testid={testId}>
      <div className="text-12 font-medium text-zinc-600">{label}</div>
      <div className="mt-1 text-20 font-semibold text-zinc-900 tabular-nums">{value}</div>
    </div>
  );
}

function PriorityTag({ priority }) {
  const cfg = PRIORITY_BADGE[priority] || PRIORITY_BADGE.route_covered;
  return (
    <span className={`inline-flex items-center rounded px-2 py-0.5 text-12 font-medium ${cfg.className}`}>
      {cfg.label}
    </span>
  );
}

function PromiseLedgerSection({ ledger }) {
  if (!ledger) return null;
  const pending = Number(ledger.pendingWithin15m || 0);
  const settledLeads = Math.max(0, Number(ledger.totalQualifiedLeads || 0) - pending);
  const pendingNote = pending > 0 ? ` · ${pending} pending` : '';
  const medianNote = ledger.medianMinutes != null ? ` · median ${ledger.medianMinutes}m` : '';
  let summary = 'No qualified inbound leads in window';
  if (ledger.promisePct != null) {
    summary = `${ledger.promisePct}% within 15 min (${ledger.promisedWithin15m}/${settledLeads})${pendingNote}${medianNote}`;
  } else if (pending > 0) {
    summary = `${pending} lead${pending === 1 ? '' : 's'} still inside 15-min window`;
  }
  return (
    <section className="rounded-lg border border-zinc-200 bg-white p-4 space-y-3" data-testid="promise-ledger-card">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-16 font-semibold text-zinc-900">
          {`15-Minute Promise Ledger (${ledger.fromDate} to ${ledger.toDate})`}
        </h3>
        <span className="text-14 font-medium text-zinc-700" data-testid="promise-ledger-rate">{summary}</span>
      </div>
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <MetricTile label="Booked ≤15m" value={ledger.bookedWithin15m} testId="ledger-booked-15m" />
        <MetricTile label="Quote sent ≤15m" value={ledger.quoteSentWithin15m} testId="ledger-quote-15m" />
        <MetricTile label="Offer SMS ≤15m" value={ledger.offerSmsWithin15m} testId="ledger-sms-15m" />
        <MetricTile label="Missed >15m" value={ledger.missedPromise} testId="ledger-missed-15m" />
      </div>
    </section>
  );
}

function AreaRows({ areas }) {
  if (!areas.length) {
    return (
      <p className="text-14 text-zinc-600 py-4 text-center">
        No served-area route stops or open leads in this window.
      </p>
    );
  }
  return (
    <>
      <div className="hidden sm:block overflow-x-auto">
        <table className="w-full text-left border-collapse text-14">
          <thead>
            <tr className="border-b border-zinc-200 text-12 uppercase tracking-wide text-zinc-600">
              <th className="py-2 pr-3 font-medium">Town / Area</th>
              <th className="py-2 px-3 font-medium text-right">Unbooked Paid</th>
              <th className="py-2 px-3 font-medium text-right">Unbooked Assess.</th>
              <th className="py-2 px-3 font-medium text-right">Booked Paid</th>
              <th className="py-2 px-3 font-medium text-right">Booked Assess.</th>
              <th className="py-2 pl-3 font-medium">Focus</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-zinc-100">
            {areas.map((a) => (
              <tr key={a.town}>
                <td className="py-2.5 pr-3 font-medium text-zinc-900">{a.town}</td>
                <td className="py-2.5 px-3 text-right font-semibold tabular-nums">{a.paidLeads}</td>
                <td className="py-2.5 px-3 text-right tabular-nums text-zinc-700">{a.assessmentLeads}</td>
                <td className="py-2.5 px-3 text-right tabular-nums text-zinc-700">{a.bookedPaid}</td>
                <td className="py-2.5 px-3 text-right tabular-nums text-zinc-700">{a.bookedAssessments}</td>
                <td className="py-2.5 pl-3"><PriorityTag priority={a.priority} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="sm:hidden space-y-2.5" data-testid="area-capacity-mobile-list">
        {areas.map((a) => (
          <div key={a.town} className="rounded-md border border-zinc-200 p-3 space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-zinc-900">{a.town}</span>
              <PriorityTag priority={a.priority} />
            </div>
            <div className="text-14 text-zinc-700 tabular-nums">
              {`Unbooked: ${a.paidLeads} paid · ${a.assessmentLeads} assessment`}
            </div>
            <div className="text-12 text-zinc-600 tabular-nums">
              {`On calendar: ${a.bookedPaid} paid · ${a.bookedAssessments} assessment`}
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

function AreaCapacitySection({ capacity, days }) {
  if (!capacity) return null;
  const techs = Array.isArray(capacity.technicians) ? capacity.technicians : [];
  const areas = Array.isArray(capacity.areas) ? capacity.areas : [];
  return (
    <section className="rounded-lg border border-zinc-200 bg-white p-4 space-y-4" data-testid="area-capacity-card">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="text-16 font-semibold text-zinc-900">
          {`Route Capacity vs Unbooked Leads (Next ${days} Days)`}
        </h3>
        <span className="text-14 text-zinc-700 tabular-nums" data-testid="capacity-summary-totals">
          {`${capacity.totalOpenStops} open stops · ${capacity.totalPaidStops} paid booked · ${capacity.totalAssessmentStops} assessments`}
        </span>
      </div>
      {techs.length > 0 && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3" data-testid="tech-capacity-grid">
          {techs.map((t) => (
            <div key={t.id} className="rounded-md border border-zinc-200 bg-zinc-50 p-3">
              <div className="flex items-center justify-between gap-2">
                <span className="font-semibold text-zinc-900">{t.name}</span>
                <span className="text-12 font-medium text-zinc-700 tabular-nums">{`${t.openStops} open / ${t.plannedStops} cap`}</span>
              </div>
              <div className="mt-1 text-12 text-zinc-600 tabular-nums">
                {`${t.bookedPaidStops} paid · ${t.bookedAssessmentStops} assessment${t.rampExtraMinutes > 0 ? ` · +${t.rampExtraMinutes}m ramp` : ''}`}
              </div>
            </div>
          ))}
        </div>
      )}
      <AreaRows areas={areas} />
    </section>
  );
}

export default function AreaCapacityLedgerPanel() {
  const [days, setDays] = useState(7);
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const reqSeqRef = useRef(0);
  const abortRef = useRef(null);

  const load = useCallback(async (windowDays) => {
    const reqId = ++reqSeqRef.current;
    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setError(null);
    try {
      const res = await adminFetch(`/admin/call-capacity-ledger?days=${windowDays}`, { signal: controller.signal });
      if (!res.ok) throw new Error('Could not load capacity and promise ledger.');
      const json = await res.json();
      if (reqSeqRef.current === reqId) setData(json);
    } catch (err) {
      if (err?.name === 'AbortError') return;
      if (reqSeqRef.current === reqId) setError(err?.message || 'Could not load capacity and promise ledger.');
    } finally {
      if (reqSeqRef.current === reqId) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(days);
    return () => { if (abortRef.current) abortRef.current.abort(); };
  }, [days, load]);

  const displayedDays = data?.days || days;

  return (
    <div className="space-y-5 pb-36 sm:pb-8 text-14 text-zinc-900" data-testid="area-capacity-ledger-panel">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-18 font-semibold text-zinc-900">Area Capacity &amp; 15-Min Promise Ledger</h2>
          <p className="text-14 text-zinc-600">Prioritize paid visits over free assessments as technician capacity opens.</p>
        </div>
        <div className="flex items-center gap-2">
          {[7, 14].map((opt) => (
            <button
              key={opt}
              type="button"
              onClick={() => setDays(opt)}
              aria-pressed={days === opt}
              className={`min-h-[44px] px-3.5 rounded-md border text-14 font-medium transition-colors ${
                days === opt ? 'bg-zinc-900 text-white border-zinc-900' : 'bg-white text-zinc-800 border-zinc-300 hover:bg-zinc-50'
              }`}
            >
              {`${opt} days`}
            </button>
          ))}
          <button
            type="button"
            onClick={() => load(days)}
            disabled={loading}
            aria-label="Refresh capacity ledger"
            className="min-h-[44px] min-w-[44px] inline-flex items-center justify-center rounded-md border border-zinc-300 bg-white px-3 text-14 font-medium text-zinc-800 hover:bg-zinc-50 disabled:opacity-50"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 p-3.5 text-14 text-red-900">{error}</div>
      )}

      {loading && !data ? (
        <div role="status" className="rounded-lg border border-zinc-200 bg-white p-8 text-center text-14 text-zinc-600">
          Loading capacity and promise ledger…
        </div>
      ) : (
        <>
          <PromiseLedgerSection ledger={data?.promiseLedger} />
          <AreaCapacitySection capacity={data?.areaCapacity} days={displayedDays} />
        </>
      )}
    </div>
  );
}
