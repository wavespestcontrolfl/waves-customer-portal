import { CompactStatSummary, CompactStatItem } from "../../components/admin/CompactStatSummary";
import {
  Button,
  Field,
  Input,
  Badge,
  Card,
  UiSurface,
  ActionFeedback,
  Table,
  THead,
  TBody,
  TR,
  TH,
  TD,
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
} from "../../components/ui";
import { Fragment, useState, useEffect, useCallback, useRef } from "react";
import { useSearchParams } from "react-router-dom";
import {
  ArrowUpRight,
  ChevronDown,
  ChevronRight,
  Clock3,
  Download,
  Landmark,
  Zap,
} from "lucide-react";
import {
  BarChart,
  Bar,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  ResponsiveContainer,
  Legend,
} from "recharts";
import {
  addETDays,
  etDateString,
  formatETDate,
  formatETDateOnly,
  formatETDateTime,
} from "../../lib/timezone";
import {
  MoneyHeader,
  MoneySectionCard,
  MoneySectionNav,
  MoneySummaryGrid,
} from "../../components/admin/MoneyLayout";
import CashForecastTab, { useCashForecastAvailable } from "../../components/admin/CashForecastTab";
import { reportError } from "../../lib/reportError";
const API = import.meta.env.VITE_API_URL || "/api";
// V2 token pass: teal/purple fold to zinc-900. Semantic green/amber/red preserved.

function adminFetch(path, options = {}) {
  return fetch(`${API}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
    },
    ...options,
  }).then(async (r) => {
    if (!r.ok) {
      let detail = "";
      try {
        const body = await r.json();
        if (body?.error) detail = String(body.error);
      } catch {
        /* response body was not JSON — fall through to HTTP status */
      }
      // The status travels with the error: a payout has to tell "refused" from "no clear answer".
      throw Object.assign(new Error(detail || `HTTP ${r.status}`), { status: r.status });
    }
    return r.json();
  });
}
function adminFetchRaw(path) {
  return fetch(`${API}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
    },
  });
}
const fmtM = (n) => {
  if (n == null) return "$0.00";
  // Whole cents first, so the sign is the sign of what is printed: -$45.00, never $-45.00 or -$0.00.
  const cents = Math.round(Number(n) * 100);
  return (
    (cents < 0 ? "-$" : "$") +
    (Math.abs(cents) / 100).toLocaleString(undefined, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    })
  );
};
// Real instants (created_at_stripe, reconciled_at) render as their ET
// calendar day; bare new Date(d).toLocaleDateString() showed them (and the
// midnight-UTC Stripe arrival dates) one day early for an ET viewer.
const fmtD = (d) => (d ? formatETDate(d) : "--");
// Calendar-day values (Stripe arrival_date is midnight UTC "the day it
// arrives") keep their day via the noon-UTC anchor.
const fmtDay = (d) => (d ? formatETDateOnly(d) : "--");
// Money clawed back or a payout that never happened needs an alert badge.
const PAYOUT_ALERTS = new Set(["failed", "canceled", "reversed"]);
const INSTANT_PAYOUT_FEE_RATE = 0.015;
function newPayoutIdempotencyKey(method = "standard") {
  const prefix = method === "instant" ? "ipo" : "spo";
  return globalThis.crypto?.randomUUID
    ? `${prefix}_${globalThis.crypto.randomUUID()}`
    : `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2)}`;
}
// The only answers that prove a payout was NOT made: the request was turned down before Stripe made it.
// No answer, a server error, 409 (still being worked on, or check Stripe first) and 429 (cut off) prove nothing.
const PAYOUT_REFUSED = new Set([400, 401, 402, 403, 404]);
// The bank amount typed for a payout, in whole cents. 0 means it is not an amount to reconcile: blank, zero,
// a third decimal, or the wrong sign (a payout that took money out of the bank is negative, and so is its amount).
const depositCents = (text, expected) => {
  const cents = /^-?(\d+(\.\d{0,2})?|\.\d{1,2})$/.test(String(text ?? "").trim()) ? Math.round(Number(text) * 100) : 0;
  return (cents > 0) === (expected > 0) ? cents : 0;
};
function payoutLimitForMethod(method, available, instantAvailable) {
  const standardLimit = Math.max(0, Number(available || 0));
  if (method === "instant") {
    return Math.max(0, Number(instantAvailable || 0));
  }
  return standardLimit;
}
function payoutAmountInput(limit) {
  const normalized = Number(limit || 0);
  return normalized > 0 ? normalized.toFixed(2) : "";
}
// A payout try that never got a clear answer stays open, by method and cents, until it is confirmed.
// Its own payout may be what emptied the balance, so the balance never stops it being sent again.
const openPayoutTry = (attempts, method) =>
  [...attempts.keys()].reverse().find((id) => id.startsWith(`${method}:`));
const canStartPayout = (attempts, method, limit) => limit > 0 || !!openPayoutTry(attempts, method);
// The amount box opens on the open try, to finish it exactly as it was sent, or on all there is to send.
function payoutStartAmount(attempts, method, limit) {
  const open = openPayoutTry(attempts, method);
  return open ? (open.split(":")[1] / 100).toFixed(2) : payoutAmountInput(limit);
}
const BANKING_SECTIONS = [
  {
    key: "payouts",
    label: "Payouts",
  },
  {
    key: "cashflow",
    label: "Cashflow",
  },
  {
    key: "reconciliation",
    label: "Reconciliation",
  },
  {
    key: "exports",
    label: "Exports",
  },
];
// Cashflow periods come as "2026-12" (a month) or "2026-12-14" (the day a week starts on).
const periodLabel = (label, long) =>
  /^\d{4}-\d{2}$/.test(label)
    ? formatETDateOnly(`${label}-01`, { month: "short", year: "numeric" })
    : (long ? "Week of " : "") + (formatETDateOnly(label, { month: "short", day: "numeric" }) || label || "");
// "$850", "$1.5k", "$12k": a bar under $1,000 must not read "$0k" or "$1k".
const axisDollars = (v) => {
  const size = Math.abs(v);
  return (v < 0 ? "-$" : "$") + (size >= 1000 ? `${+(size / 1000).toFixed(1)}k` : Math.round(size));
};
// Export ranges are ET calendar days, built from the ET date itself: a phone set to another zone gets the same days.
const monthStart = (year, month) => `${year}-${String(month).padStart(2, "0")}-01`;
function exportRange(preset, today = etDateString()) {
  const [year, month] = today.split("-").map(Number);
  const thisMonth = monthStart(year, month);
  if (preset === "last_month") {
    const lastDay = etDateString(addETDays(new Date(`${thisMonth}T12:00:00Z`), -1));
    return [`${lastDay.slice(0, 8)}01`, lastDay];
  }
  if (preset === "this_quarter") return [monthStart(year, month - ((month - 1) % 3)), today];
  return [preset === "ytd" ? monthStart(year, 1) : thisMonth, today];
}
// The section row, with the owner-only Cash forecast tab when it is available
// (useCashForecastAvailable).
const BANKING_NAV = {
  plain: { sections: BANKING_SECTIONS, grid: "grid-cols-2 md:grid-cols-4" },
  forecast: {
    sections: [
      ...BANKING_SECTIONS,
      {
        key: "forecast",
        label: "Cash forecast",
      },
    ],
    grid: "grid-cols-2 md:grid-cols-5",
  },
};

// ═══════════════════════════════════════════════════════════════
// PAYOUTS TAB
// ═══════════════════════════════════════════════════════════════
function PayoutsTab() {
  const [payouts, setPayouts] = useState([]);
  const [page, setPage] = useState(1);
  const [hasMore, setHasMore] = useState(true);
  const [expanded, setExpanded] = useState(null);
  const [txns, setTxns] = useState({});
  const [txnErrors, setTxnErrors] = useState({});
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(null);
  // reqId guard (same pattern as CashFlowTab): rapid Next/Previous clicks
  // must not let a slower OLDER request — success or failure — clobber the
  // newer page's rows or paint its error.
  const reqIdRef = useRef(0);
  const load = useCallback(async (p) => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    try {
      const d = await adminFetch(`/admin/banking/payouts?limit=20&page=${p}`);
      if (reqId !== reqIdRef.current) return;
      setPayouts(d.payouts || []);
      setLoadError(null);
      // The server counts the pages: a short first page must not switch Next off.
      setHasMore(p < d.pages);
    } catch (e) {
      if (reqId !== reqIdRef.current) return;
      // Distinguish "load failed" from "no payouts" — the old no-op catch
      // rendered a silently empty table.
      setPayouts([]);
      setLoadError(e.message || "Failed to load");
    }
    if (reqId === reqIdRef.current) setLoading(false);
  }, []);
  useEffect(() => {
    setExpanded(null);
    load(page);
  }, [page, load]);
  const loadTransactions = async (payoutId) => {
    setTxnErrors((prev) => ({
      ...prev,
      [payoutId]: null,
    }));
    try {
      const d = await adminFetch(`/admin/banking/payouts/${payoutId}`);
      setTxns((prev) => ({
        ...prev,
        [payoutId]: d.transactions || [],
      }));
    } catch (error) {
      setTxnErrors((prev) => ({
        ...prev,
        [payoutId]: error.message,
      }));
    }
  };
  const toggleExpand = (payoutId) => {
    if (expanded === payoutId) {
      setExpanded(null);
      return;
    }
    setExpanded(payoutId);
    if (!txns[payoutId]) loadTransactions(payoutId);
  };
  return (
    <div className="min-h-60">
      {loading && <ActionFeedback>Loading payouts…</ActionFeedback>}
      {!loading && !loadError && payouts.length === 0 && (
        <ActionFeedback>
          No payouts found. New Stripe payouts will appear here after syncing.
        </ActionFeedback>
      )}
      {!loading && loadError && (
        <div className="money-inline-error text-alert-fg flex-wrap" role="alert">
          <span>Couldn't load payouts ({loadError}).</span>
          <Button
            onClick={() => load(page)}
            type="button"
            className="min-w-11"
          >
            Retry
          </Button>
        </div>
      )}
      <MoneySectionCard title="Recent payouts">
      <Table
        layout="records"
        aria-label="Stripe payouts"
        containerClassName="banking-payouts-records border-t border-hairline"
        className="min-[1101px]:min-w-[860px]"
      >
        <THead>
          <TR>
            <TH>Date</TH>
            <TH align="right">Amount</TH>
            <TH>Status</TH>
            <TH align="right">Transactions</TH>
            <TH align="right">Fees</TH>
            <TH>Arrival</TH>
            <TH>Reconciled</TH>
          </TR>
        </THead>
        <TBody>
          {payouts.map((p) => (
            <Fragment key={p.id}>
              <TR
                className="banking-payout-row"
                data-expanded={expanded === p.id}
                onClick={() => toggleExpand(p.id)}
              >
                <TD
                  data-label="Date"
                  nums
                  className="banking-payout-date whitespace-nowrap font-medium text-ink-primary"
                >
                  <Button
                    variant="ghost"
                    className="justify-start gap-1 whitespace-nowrap px-0"
                    onClick={(event) => {
                      event.stopPropagation();
                      toggleExpand(p.id);
                    }}
                    aria-expanded={expanded === p.id}
                    aria-controls={
                      expanded === p.id ? `payout-detail-${p.id}` : undefined
                    }
                    aria-label={`Payout ${p.id}`}
                  >
                    {expanded === p.id ? <ChevronDown size={16} aria-hidden="true" /> : <ChevronRight size={16} aria-hidden="true" />}
                    {fmtD(
                      p.created_at_stripe ||
                        p.created_at ||
                        p.date ||
                        p.created,
                    )}
                  </Button>
                </TD>
                <TD
                  data-label="Amount"
                  align="right"
                  nums
                  className="banking-payout-amount whitespace-nowrap font-medium text-ink-primary"
                >
                  {fmtM(p.amount)}
                </TD>
                <TD data-label="Status" className="banking-payout-status">
                  <Badge
                    tone={PAYOUT_ALERTS.has(p.status) ? "alert" : "neutral"}
                  >
                    {p.status?.replaceAll("_", " ")}
                  </Badge>
                </TD>
                <TD
                  data-label="Transactions"
                  align="right"
                  nums
                  className="banking-payout-transactions whitespace-nowrap"
                >
                  {p.transaction_count ?? "--"}
                </TD>
                <TD
                  data-label="Fees"
                  align="right"
                  nums
                  className="banking-payout-fees whitespace-nowrap text-ink-secondary"
                >
                  {(p.fee_total ?? p.fees) == null ? "--" : fmtM(p.fee_total ?? p.fees)}
                </TD>
                <TD
                  data-label="Arrival"
                  nums
                  className="banking-payout-arrival whitespace-nowrap"
                >
                  {fmtDay(p.arrival_date)}
                </TD>
                <TD
                  data-label="Reconciled"
                  align="center"
                  className="banking-payout-reconciled"
                >
                  {p.reconciled ? (
                    <span
                      style={{
                        color: "var(--text-primary, #18181B)",
                        fontSize: 16,
                      }}
                    >
                      &#10003;
                    </span>
                  ) : (
                    <span className="text-ink-secondary">--</span>
                  )}
                </TD>
              </TR>
              {expanded === p.id && (
                <TR key={`${p.id}-detail`} id={`payout-detail-${p.id}`}>
                  <TD
                    colSpan={7}
                    style={{
                      background: "var(--surface-hover, #F4F4F5)",
                    }}
                  >
                    <div className="px-0 py-3 min-[1101px]:px-5">
                      {txnErrors[p.id] ? (
                        <ActionFeedback
                          error
                          onRetry={() => loadTransactions(p.id)}
                        >
                          Could not load payout transactions: {txnErrors[p.id]}
                        </ActionFeedback>
                      ) : !txns[p.id] ? (
                        <div className="text-ink-secondary">
                          Loading transactions...
                        </div>
                      ) : txns[p.id].length === 0 ? (
                        <div className="text-ink-secondary">
                          No transaction details available
                        </div>
                      ) : (
                        <Table
                          layout="records"
                          aria-label={`Transactions for payout ${p.id}`}
                          className="min-[1101px]:min-w-[680px]"
                        >
                          <THead>
                            <TR>
                              <TH>Customer / Type</TH>
                              <TH>Description</TH>
                              <TH align="right">Amount</TH>
                              <TH align="right">Fee</TH>
                              <TH align="right">Net</TH>
                            </TR>
                          </THead>
                          <TBody>
                            {txns[p.id].map((t, i) => {
                              const isFee =
                                t.type === "stripe_fee" || t.type === "fee";
                              return (
                                <TR key={i} className={isFee ? "text-ink-secondary" : undefined}>
                                  <TD
                                    data-label="Customer / Type"
                                    className="break-words"
                                  >
                                    {t.customer_name || t.type || "--"}
                                  </TD>
                                  <TD
                                    data-label="Description"
                                    className="break-words text-ink-secondary"
                                  >
                                    {t.description || "--"}
                                  </TD>
                                  <TD
                                    data-label="Amount"
                                    align="right"
                                    nums
                                    className="whitespace-nowrap"
                                  >
                                    {fmtM(t.amount)}
                                  </TD>
                                  <TD
                                    data-label="Fee"
                                    align="right"
                                    nums
                                    className="whitespace-nowrap text-ink-secondary"
                                  >
                                    {t.fee != null ? fmtM(t.fee) : "--"}
                                  </TD>
                                  <TD
                                    data-label="Net"
                                    align="right"
                                    nums
                                    className="whitespace-nowrap"
                                  >
                                    {t.net != null ? fmtM(t.net) : "--"}
                                  </TD>
                                </TR>
                              );
                            })}
                          </TBody>
                        </Table>
                      )}
                    </div>{" "}
                  </TD>
                </TR>
              )}
            </Fragment>
          ))}
        </TBody>
      </Table>
      </MoneySectionCard>
      <div className="flex justify-center gap-2">
        <Button
          disabled={page <= 1}
          onClick={() => setPage((p) => p - 1)}
          type="button"
          variant="ghost"
          className="min-w-11"
        >
          Previous
        </Button>{" "}
        <span className="u-nums self-center text-ink-secondary">
          Page {page}
        </span>{" "}
        <Button
          disabled={!hasMore}
          onClick={() => setPage((p) => p + 1)}
          type="button"
          variant="ghost"
          className="min-w-11"
        >
          Next
        </Button>{" "}
      </div>{" "}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
// CASH FLOW TAB
// ═══════════════════════════════════════════════════════════════
function CashFlowTab() {
  const [period, setPeriod] = useState("weekly");
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const reqIdRef = useRef(0);
  const today = new Date();
  const threeMonthsAgo = new Date(today);
  threeMonthsAgo.setMonth(threeMonthsAgo.getMonth() - 3);
  const [startDate, setStartDate] = useState(etDateString(threeMonthsAgo));
  const [endDate, setEndDate] = useState(etDateString(today));
  const load = useCallback(async () => {
    // reqId: a slower earlier range/period response must not overwrite the
    // newer selection (#2913 pattern, previously only on the balance hero).
    const reqId = ++reqIdRef.current;
    setLoading(true);
    try {
      const d = await adminFetch(
        `/admin/banking/cash-flow?start_date=${startDate}&end_date=${endDate}&period=${period}`,
      );
      if (reqId !== reqIdRef.current) return;
      setData(d);
      setLoadError(null);
    } catch (e) {
      if (reqId !== reqIdRef.current) return;
      // Clear stale data and surface the failure — the old no-op catch left
      // this tab rendering confident "$0.00" cards (or the PREVIOUS range's
      // numbers mislabeled as the new range) on a failed fetch.
      setData(null);
      setLoadError(e.message || "Failed to load cash flow");
    }
    if (reqId === reqIdRef.current) setLoading(false);
  }, [startDate, endDate, period]);
  useEffect(() => {
    load();
  }, [load]);
  const chartData = data?.periods || [];
  // The server sends total_in, total_out and net with every answer (summarizeCashFlowForUi).
  const summary = data?.summary || {};
  return (
    <div>
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <div className="flex gap-1">
          {["weekly", "monthly"].map((p) => (
            <Button
              key={p}
              onClick={() => setPeriod(p)}
              type="button"
              aria-pressed={period === p}
              className="min-w-11"
            >
              {p}
            </Button>
          ))}
        </div>
        <div className="grid w-full min-w-0 grid-cols-2 gap-2 sm:w-auto">
          <Field label="Start date" className="min-w-0">
            <Input
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="w-full min-w-0"
            />
          </Field>
          <Field label="End date" className="min-w-0">
            <Input
              type="date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="w-full min-w-0"
            />
          </Field>
        </div>
      </div>
      {loading && (
        <div
          style={{
            color: "var(--text-secondary)",
            fontSize: 14,
            padding: 16,
            textAlign: "center",
          }}
        >
          Loading cash flow data...
        </div>
      )}
      {!loading && chartData.length > 0 && (
        <Card
          style={{
            padding: 20,
            marginBottom: 20,
          }}
        >
          <ResponsiveContainer width="100%" height={320}>
            <BarChart
              data={chartData}
              margin={{
                top: 10,
                right: 10,
                left: 0,
                bottom: 0,
              }}
            >
              <CartesianGrid strokeDasharray="3 3" stroke="var(--border-default)" />{" "}
              <XAxis
                dataKey="label"
                tickFormatter={(label) => periodLabel(label)}
                tick={{
                  fill: "var(--text-secondary)",
                  fontSize: 14,
                }}
                axisLine={{
                  stroke: "var(--border-strong)",
                }}
              />{" "}
              <YAxis className="u-nums"
                tick={{
                  fill: "var(--text-secondary)",
                  fontSize: 14,
                }}
                axisLine={{
                  stroke: "var(--border-strong)",
                }}
                tickFormatter={axisDollars}
              />{" "}
              <Tooltip cursor={{ fill: "var(--surface-hover)" }} content={<CashFlowTooltip />} />{" "}
              <Legend
                wrapperStyle={{
                  fontSize: 14,
                  color: "var(--text-secondary)",
                }}
              />{" "}
              <Bar
                dataKey="money_in"
                name="Money In"
                fill="var(--waves-ocean)"
                radius={[4, 4, 0, 0]}
              />{" "}
              <Bar
                dataKey="money_out"
                name="Money Out"
                fill="var(--waves-ring-reports)"
                radius={[4, 4, 0, 0]}
              />{" "}
            </BarChart>{" "}
          </ResponsiveContainer>{" "}
        </Card>
      )}
      {!loading && data && chartData.length === 0 && (
        <ActionFeedback>No money came in or went out between these dates.</ActionFeedback>
      )}
      {!loading && loadError && (
        <div className="money-inline-error text-alert-fg flex-wrap" role="alert">
          <span>
            Couldn't load cash flow ({loadError}). Figures are unavailable — not
            zero.
          </span>
          <Button
            onClick={load}
            type="button"
            className="min-w-11"
          >
            Retry
          </Button>
        </div>
      )}
      {!loading && !loadError && (
        <CompactStatSummary columns={4}>
          <CompactStatItem
            label="Revenue In"
            value={data ? fmtM(summary.total_in) : "—"}
          />{" "}
          <CompactStatItem
            label="Expenses + Fees"
            value={data ? fmtM(summary.total_out) : "—"}
          />{" "}
          <CompactStatItem
            label="Operating Net"
            value={data ? fmtM(summary.net) : "—"}
            tone={summary.net < 0 ? "alert" : "neutral"}
          />{" "}
          <CompactStatItem
            label="Stripe Fees"
            value={data ? fmtM(summary.stripe_fees) : "—"}
            tone="muted"
          />{" "}
        </CompactStatSummary>
      )}
    </div>
  );
}
function CashFlowTooltip({ active, payload, label }) {
  if (!active || !payload?.length) return null;
  return (
    <Card
      style={{
        padding: "10px 14px",
        fontSize: 14,
      }}
    >
      <div
        style={{
          color: "var(--text-secondary)",
          marginBottom: 4,
        }}
      >
        {periodLabel(label, true)}
      </div>
      {payload.map((p, i) => (
        <div className="u-nums"
          key={i}
          style={{
            color: p.color,
          }}
        >
          {fmtM(p.value)} {p.name}
        </div>
      ))}
    </Card>
  );
}

// ═══════════════════════════════════════════════════════════════
// RECONCILIATION TAB
// ═══════════════════════════════════════════════════════════════
function ReconciliationTab() {
  const actionRef = useRef(false);
  const [pendingAction, setPendingAction] = useState("");
  const [actionError, setActionError] = useState("");
  const [items, setItems] = useState([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState(null);
  const [actuals, setActuals] = useState({});
  const [notes, setNotes] = useState({});
  const [reconciling, setReconciling] = useState(null);
  const load = useCallback(async () => {
    setLoading(true);
    try {
      const d = await adminFetch("/admin/banking/reconciliation");
      setItems(Array.isArray(d) ? d : d.payouts || []);
      setLoadError(null);
    } catch (e) {
      // A failed load must be distinguishable from "nothing outstanding" —
      // the old no-op catch rendered the reassuring "No payouts to
      // reconcile" empty state, hiding unreconciled payouts.
      setItems([]);
      setLoadError(e.message || "Failed to load");
    }
    setLoading(false);
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  const handleReconcile = async (payoutId, expected) => {
    if (actionRef.current) return;
    actionRef.current = true;
    setPendingAction("handleReconcile");
    setActionError("");
    try {
      const actual = actuals[payoutId];
      // A reconciled payout cannot be undone here, so an amount that cannot be right is never sent.
      if (!depositCents(actual, expected)) return;
      setReconciling(payoutId);
      try {
        await adminFetch(`/admin/banking/reconciliation/${payoutId}`, {
          method: "POST",
          body: JSON.stringify({
            actual_amount: parseFloat(actual),
            notes: notes[payoutId] || "",
          }),
        });
        await load();
      } catch (e) {
        reportError(e, "banking:reconcile");
        setActionError("Reconciliation failed: " + e.message);
      }
      setReconciling(null);
    } finally {
      actionRef.current = false;
      setPendingAction("");
    }
  };
  return (
    <div>
      {actionError && (
        <ActionFeedback error className="mb-4 whitespace-pre-wrap">
          {actionError}
        </ActionFeedback>
      )}
      {loading && (
        <div
          style={{
            color: "var(--text-secondary)",
            fontSize: 14,
            padding: 16,
            textAlign: "center",
          }}
        >
          Loading reconciliation data...
        </div>
      )}

      {!loading && loadError && (
        <div className="money-inline-error text-alert-fg flex-wrap" role="alert">
          <span>
            Couldn't load reconciliation ({loadError}) — outstanding payouts may
            be hidden.
          </span>
          <Button
            onClick={load}
            type="button"
            className="min-w-11"
            disabled={!!pendingAction}
          >
            Retry
          </Button>
        </div>
      )}

      {!loading && !loadError && items.length === 0 && (
        <div
          style={{
            color: "var(--text-secondary)",
            fontSize: 14,
            padding: 20,
            textAlign: "center",
          }}
        >
          No payouts to reconcile
        </div>
      )}

      {items.map((item) => {
        const expected = item.amount;
        const typedCents = depositCents(actuals[item.id], expected);
        const discrepancy = typedCents ? (typedCents - Math.round(expected * 100)) / 100 : 0;
        const amountError = actuals[item.id] && !typedCents
          && (expected < 0 ? "This payout took money out: type it with a minus sign" : "Dollars and cents above $0");
        return (
          <Card
            key={item.id}
            style={{
              padding: "14px 18px",
              marginBottom: 8,
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 12,
                flexWrap: "wrap",
              }}
            >
              <div
                style={{
                  flex: 1,
                  minWidth: 150,
                }}
              >
                <div
                  style={{
                    fontSize: 14,
                    fontWeight: 500,
                    color: "var(--text-primary, #09090B)",
                  }}
                >
                  {fmtDay(item.arrival_date)}
                </div>{" "}
                <div
                  style={{
                    fontSize: 14,
                    color: "var(--text-tertiary, #71717A)",
                    marginTop: 2,
                  }}
                >
                  Expected:{" "}
                  <span className="u-nums"
                    style={{
                      color: "var(--text-primary, #27272A)",
                    }}
                  >
                    {fmtM(expected)}
                  </span>
                </div>{" "}
              </div>
              {item.reconciled ? (
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                  }}
                >
                  <span
                    style={{
                      color: "var(--text-primary, #18181B)",
                      fontSize: 16,
                    }}
                  >
                    &#10003;
                  </span>{" "}
                  <div
                    style={{
                      fontSize: 14,
                      color: "var(--text-tertiary, #71717A)",
                    }}
                  >
                    <div>
                      Actual:{" "}
                      <span className="u-nums"
                        style={{
                          color: "var(--text-primary, #18181B)",
                        }}
                      >
                        {fmtM(item.actual_amount)}
                      </span>
                    </div>{" "}
                    <div>
                      {fmtD(item.reconciled_at)} by{" "}
                      {item.reconciled_by || "admin"}
                    </div>{" "}
                  </div>{" "}
                </div>
              ) : (
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    flexWrap: "wrap",
                  }}
                >
                  <div>
                    {" "}
                    <Field label="Actual Amount" className="min-w-0" error={amountError}>
                      <Input
                        type="number"
                        step="0.01"
                        placeholder={String(expected || "")}
                        value={actuals[item.id] || ""}
                        onChange={(e) =>
                          setActuals((prev) => ({
                            ...prev,
                            [item.id]: e.target.value,
                          }))
                        }
                        style={{
                          width: 120,
                        }}
                        disabled={!!pendingAction}
                      />
                    </Field>{" "}
                  </div>
                  {discrepancy !== 0 && (
                    <div className="u-nums"
                      style={{
                        fontSize: 14,
                        color:
                          discrepancy > 0 ? "var(--text-primary)" : "var(--waves-ring-alert)",
                        alignSelf: "flex-end",
                        padding: "8px 0",
                      }}
                    >
                      {discrepancy > 0 ? "+" : ""}
                      {fmtM(discrepancy)}
                    </div>
                  )}
                  <div>
                    {" "}
                    <Field label="Notes" className="min-w-0">
                      <Input
                        value={notes[item.id] || ""}
                        onChange={(e) =>
                          setNotes((prev) => ({
                            ...prev,
                            [item.id]: e.target.value,
                          }))
                        }
                        placeholder="Optional notes"
                        style={{
                          width: 160,
                        }}
                        disabled={!!pendingAction}
                      />
                    </Field>{" "}
                  </div>{" "}
                  <Button
                    onClick={() => handleReconcile(item.id, expected)}
                    disabled={
                      !!pendingAction ||
                      reconciling === item.id ||
                      !typedCents
                    }
                    style={{
                      alignSelf: "flex-end",
                    }}
                    type="button"
                    variant="primary"
                    loading={reconciling === item.id}
                    className="min-w-11"
                  >
                    {"Reconcile"}
                  </Button>{" "}
                </div>
              )}
            </div>{" "}
          </Card>
        );
      })}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
// EXPORTS TAB
// ═══════════════════════════════════════════════════════════════
function ExportsTab() {
  const actionRef = useRef(false);
  const [pendingAction, setPendingAction] = useState("");
  const [actionError, setActionError] = useState("");
  const [startDate, setStartDate] = useState(() => exportRange("this_month")[0]);
  const [endDate, setEndDate] = useState(() => etDateString());
  // The file needs both days, in order: a blank day would export every payout ever made.
  const rangeReady = !!startDate && !!endDate && startDate <= endDate;
  const [format, setFormat] = useState("csv");
  const [preview, setPreview] = useState([]);
  const [previewTotal, setPreviewTotal] = useState(0);
  const [previewError, setPreviewError] = useState("");
  const [previewLoading, setPreviewLoading] = useState(true);
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const [downloading, setDownloading] = useState(false);
  const applyPreset = (preset) => {
    const [start, end] = exportRange(preset);
    setStartDate(start);
    setEndDate(end);
  };
  useEffect(() => {
    let active = true;
    // The rows of the range before this one never sit under the new dates.
    setPreview([]);
    setPreviewError("");
    setPreviewLoading(rangeReady);
    if (!rangeReady) return undefined;
    // The file holds paid payouts only, so the preview asks for the same ones and their count.
    adminFetch(
      `/admin/banking/payouts?limit=5&page=1&status=paid&start_date=${startDate}&end_date=${endDate}`,
    )
      .then((d) => {
        if (!active) return;
        setPreview(d.payouts || []);
        setPreviewTotal(d.total ?? (d.payouts || []).length);
      })
      .catch((error) => {
        if (active) {
          setPreview([]);
          setPreviewError(error.message);
        }
      })
      .finally(() => {
        if (active) setPreviewLoading(false);
      });
    return () => {
      active = false;
    };
  }, [startDate, endDate, rangeReady, previewAttempt]);
  const handleDownload = async () => {
    if (actionRef.current) return;
    actionRef.current = true;
    setPendingAction("handleDownload");
    setActionError("");
    try {
      setDownloading(true);
      try {
        const resp = await adminFetchRaw(
          `/admin/banking/export?format=${format}&start_date=${startDate}&end_date=${endDate}`,
        );
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const blob = await resp.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = `waves-banking-${startDate}-to-${endDate}.${format}`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      } catch (e) {
        reportError(e, "banking:download");
        setActionError("Download failed: " + e.message);
      }
      setDownloading(false);
    } finally {
      actionRef.current = false;
      setPendingAction("");
    }
  };
  return (
    <div>
      {actionError && (
        <ActionFeedback error className="mb-4 whitespace-pre-wrap">
          {actionError}
        </ActionFeedback>
      )}
      <Card
        style={{
          padding: 20,
          marginBottom: 16,
        }}
      >
        <div
          style={{
            fontSize: 14,
            fontWeight: 500,
            color: "var(--text-primary, #09090B)",
            marginBottom: 14,
          }}
        >
          Export Settings
        </div>
        {/* Date range */}
        <div
          style={{
            display: "flex",
            gap: 10,
            marginBottom: 14,
            flexWrap: "wrap",
            alignItems: "center",
          }}
        >
          <div>
            {" "}
            <Field label="Start Date" className="min-w-0">
              <Input
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                style={{
                  width: 150,
                }}
                disabled={!!pendingAction}
              />
            </Field>{" "}
          </div>{" "}
          <div>
            {" "}
            <Field label="End Date" className="min-w-0">
              <Input
                type="date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                style={{
                  width: 150,
                }}
                disabled={!!pendingAction}
              />
            </Field>{" "}
          </div>{" "}
        </div>
        {/* Presets */}
        <div
          style={{
            display: "flex",
            gap: 6,
            marginBottom: 16,
            flexWrap: "wrap",
          }}
        >
          {[
            {
              key: "this_month",
              label: "This Month",
            },
            {
              key: "last_month",
              label: "Last Month",
            },
            {
              key: "this_quarter",
              label: "This Quarter",
            },
            {
              key: "ytd",
              label: "YTD",
            },
          ].map((p) => (
            <Button
              key={p.key}
              onClick={() => applyPreset(p.key)}
              type="button"
              variant="secondary"
              className="min-w-11"
              disabled={!!pendingAction}
            >
              {p.label}
            </Button>
          ))}
        </div>
        {/* Format */}
        <div
          style={{
            marginBottom: 16,
          }}
        >
          <div
            style={{
              fontSize: 14,
              color: "var(--text-secondary)",
              marginBottom: 6,
            }}
          >
            Format
          </div>{" "}
          <div
            style={{
              display: "flex",
              gap: 4,
            }}
          >
            {["csv", "ofx"].map((f) => (
              <Button
                key={f}
                onClick={() => setFormat(f)}
                type="button"
                aria-pressed={format === f}
                className="min-w-11"
                disabled={!!pendingAction}
              >
                {f}
              </Button>
            ))}
          </div>{" "}
        </div>{" "}
        <Button
          onClick={handleDownload}
          disabled={!!pendingAction || downloading || !rangeReady}
          type="button"
          variant="primary"
          loading={downloading}
          className="min-w-11"
        >
          {"Generate & Download"}
        </Button>{" "}
      </Card>
      {previewLoading && (
        <ActionFeedback>Loading export preview…</ActionFeedback>
      )}
      {previewError && (
        <ActionFeedback
          error
          onRetry={() => setPreviewAttempt((value) => value + 1)}
        >
          Could not load export preview: {previewError}
        </ActionFeedback>
      )}
      {!previewLoading && !previewError && preview.length === 0 && (
        <ActionFeedback>
          {rangeReady
            ? "No paid payouts in this date range. Choose another range."
            : "Pick a start date and an end date, start first."}
        </ActionFeedback>
      )}
      {/* Preview */}
      {preview.length > 0 && (
        <Card
          style={{
            padding: 20,
          }}
        >
          <div
            style={{
              fontSize: 14,
              fontWeight: 500,
              color: "var(--text-primary, #09090B)",
              marginBottom: 10,
            }}
          >
            {previewTotal > preview.length
              ? `Newest ${preview.length} of ${previewTotal} paid payouts in the file`
              : `All ${preview.length} paid payout${preview.length === 1 ? "" : "s"} in the file`}
          </div>{" "}
          <div
            style={{
              overflowX: "auto",
            }}
          >
            <Table>
              <THead>
                <TR>
                  <TH>Date</TH>
                  <TH
                    style={{
                      textAlign: "right",
                    }}
                  >
                    Amount
                  </TH>
                  <TH>Status</TH>
                  <TH>Arrival</TH>
                </TR>
              </THead>
              <TBody>
                {preview.map((p, i) => (
                  <TR key={i}>
                    <TD>
                      {fmtD(
                        p.created_at_stripe ||
                          p.created_at ||
                          p.date ||
                          p.created,
                      )}
                    </TD>
                    <TD
                      style={{
                        textAlign: "right",
                      }}
                    >
                      {fmtM(p.amount)}
                    </TD>
                    <TD>
                      <Badge
                        tone={PAYOUT_ALERTS.has(p.status) ? "alert" : "neutral"}
                      >
                        {p.status}
                      </Badge>
                    </TD>
                    <TD>{fmtDay(p.arrival_date)}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </div>
        </Card>
      )}
    </div>
  );
}

// ═══════════════════════════════════════════════════════════════
// PAYOUT MODAL
// ═══════════════════════════════════════════════════════════════
function PayoutModal({
  available,
  instantAvailable,
  initialMethod = "standard",
  attempts,
  onClose,
  onSuccess,
}) {
  const actionRef = useRef(false);
  const [pendingAction, setPendingAction] = useState("");
  const [actionError, setActionError] = useState("");
  const [method, setMethod] = useState(initialMethod);
  const [amount, setAmount] = useState(() =>
    payoutStartAmount(
      attempts,
      initialMethod,
      payoutLimitForMethod(initialMethod, available, instantAvailable),
    ),
  );
  const [submitting, setSubmitting] = useState(false);
  const parsedAmount = parseFloat(amount) || 0;
  const isInstant = method === "instant";
  const amountCents = Math.round(parsedAmount * 100);
  const fee = isInstant ? Math.round(amountCents * INSTANT_PAYOUT_FEE_RATE) / 100 : 0;
  // One request key per payout asked for (the method and the exact cents). A try that got no clear answer
  // leaves its key with the page until that payout is known to be made, so sending again, from this popup
  // or a reopened one, can only finish that same payout and never start a second one.
  const attemptId = `${method}:${amountCents}`;
  const unconfirmed = attempts.has(attemptId);
  const methodLimit = payoutLimitForMethod(method, available, instantAvailable);
  // The limit is for a new payout. The server answers an open try's key with that try's own payout.
  const isOverLimit = !unconfirmed && parsedAmount > methodLimit;
  const canSubmit = !submitting && parsedAmount > 0 && !isOverLimit;
  const submitLabel = `Confirm ${isInstant ? "Instant" : "Standard"}`;
  const selectMethod = (nextMethod) => {
    const nextLimit = payoutLimitForMethod(
      nextMethod,
      available,
      instantAvailable,
    );
    setMethod(nextMethod);
    setAmount((currentAmount) => {
      const current = parseFloat(currentAmount) || 0;
      if (current <= 0 || current > nextLimit)
        return payoutStartAmount(attempts, nextMethod, nextLimit);
      return currentAmount;
    });
  };
  const handleSubmit = async () => {
    if (actionRef.current) return;
    actionRef.current = true;
    setPendingAction("handleSubmit");
    setActionError("");
    try {
      if (!amount || parsedAmount <= 0) return;
      if (isOverLimit) {
        setActionError(
          isInstant
            ? `Payout amount exceeds instant-available balance ($${methodLimit.toFixed(2)}). Instant payouts draw from a smaller Stripe balance than standard payouts.`
            : "Payout amount exceeds available balance.",
        );
        return;
      }
      setSubmitting(true);
      const idempotencyKey = attempts.get(attemptId) || newPayoutIdempotencyKey(method);
      try {
        const endpoint =
          method === "instant"
            ? "/admin/banking/payouts/instant"
            : "/admin/banking/payouts/standard";
        await adminFetch(endpoint, {
          method: "POST",
          body: JSON.stringify({
            amount: parsedAmount,
            idempotency_key: idempotencyKey,
          }),
        });
        attempts.delete(attemptId);
        setSubmitting(false);
        onSuccess();
        return;
      } catch (e) {
        reportError(e, "banking:payout");
        // A refusal counts only on a request never left open before: after an unclear try, a later
        // refusal (a rate limit while looking the payout up, say) does not prove that try made nothing.
        if (PAYOUT_REFUSED.has(e.status) && !attempts.has(attemptId)) {
          setActionError("Payout failed: " + e.message);
        } else {
          attempts.set(attemptId, idempotencyKey);
          setActionError(`Payout not confirmed: ${String(e.message).replace(/\.$/, "")}. It may or may not have gone through. Confirm again to finish this same payout (same method and amount), or check Stripe payouts first.`);
        }
      }
      setSubmitting(false);
    } finally {
      actionRef.current = false;
      setPendingAction("");
    }
  };
  return (
    <Dialog open onClose={submitting ? undefined : onClose} size="md">
      <DialogHeader>
        <DialogTitle>Transfer Stripe Balance</DialogTitle>
      </DialogHeader>
      <DialogBody>
        <div
          style={{
            fontSize: 14,
            color: "var(--text-secondary)",
            marginBottom: 20,
          }}
        >
          Standard payout avoids the Instant Payout fee. Instant is available
          when speed matters.
        </div>
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "1fr 1fr",
            gap: 8,
            marginBottom: 18,
          }}
        >
          {[
            {
              key: "standard",
              label: "Standard",
              note: "No instant fee",
              Icon: Clock3,
            },
            {
              key: "instant",
              label: "Instant",
              note: "~1.5% fee",
              Icon: Zap,
            },
          ].map(({ key, label, note, Icon }) => {
            const selected = method === key;
            const disabled =
              key === "instant" &&
              !canStartPayout(attempts, key, payoutLimitForMethod(key, available, instantAvailable));
            return (
              <Button
                key={key}
                type="button"
                disabled={!!pendingAction || disabled}
                onClick={() => {
                  if (!disabled) selectMethod(key);
                }}
                style={{
                  textAlign: "left",
                }}
                aria-pressed={selected}
                className="min-w-11 flex-col !h-auto p-3"
              >
                <span
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    fontSize: 14,
                    fontWeight: 500,
                  }}
                >
                  <Icon size={16} strokeWidth={2} />
                  {label}
                </span>
                <span
                  style={{
                    display: "block",
                    marginTop: 4,
                    fontSize: 14,
                    color: selected ? "currentColor" : "var(--text-tertiary, #71717A)",
                    opacity: selected ? 0.85 : 1,
                  }}
                >
                  {disabled ? "Unavailable" : note}
                </span>
              </Button>
            );
          })}
        </div>
        <div
          style={{
            marginBottom: 16,
          }}
        >
          {" "}
          <Field label="Payout Amount" className="min-w-0">
            <Input
              type="number"
              step="0.01"
              min="0"
              max={unconfirmed ? undefined : methodLimit}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              style={{
                width: "100%",
              }}
              disabled={!!pendingAction}
            />
          </Field>{" "}
          <div
            style={{
              fontSize: 14,
              color: "var(--text-secondary)",
              marginTop: 4,
            }}
          >
            {isInstant ? "Instant available" : "Available"}:{" "}
            <span className="u-nums"
              style={{
                color: methodLimit > 0 ? "var(--text-primary, #18181B)" : "var(--status-red, #C8312F)",
              }}
            >
              {fmtM(methodLimit)}
            </span>
          </div>{" "}
        </div>
        <div
          style={{
            background: "var(--surface-hover, #F4F4F5)",
            borderRadius: 10,
            padding: 14,
            marginBottom: 20,
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              marginBottom: 6,
            }}
          >
            <span
              style={{
                fontSize: 14,
                color: "var(--text-tertiary, #71717A)",
              }}
            >
              {isInstant ? "Instant fee estimate, from your Stripe balance" : "Instant fee"}
            </span>{" "}
            <span className="u-nums"
              style={{
                fontSize: 14,
                color: isInstant ? "var(--text-secondary, #52525B)" : "var(--text-primary, #18181B)",
              }}
            >
              {fmtM(fee)}
            </span>{" "}
          </div>{" "}
          <div
            style={{
              borderTop: "1px solid var(--border-default, #E4E4E7)",
              paddingTop: 6,
              display: "flex",
              justifyContent: "space-between",
            }}
          >
            <span
              style={{
                fontSize: 14,
                fontWeight: 500,
                color: "var(--text-primary, #09090B)",
              }}
            >
              Arrives at your bank
            </span>{" "}
            <span className="u-nums"
              style={{
                fontSize: 15,
                fontWeight: 500,
                color: "var(--text-primary, #18181B)",
              }}
            >
              {fmtM(parsedAmount)}
            </span>{" "}
          </div>{" "}
        </div>
        {actionError ? (
          <ActionFeedback error className="mb-4 whitespace-pre-wrap">
            {actionError}
          </ActionFeedback>
        ) : unconfirmed && (
          <ActionFeedback error className="mb-4">
            Your last try at this amount was not confirmed. Confirming again finishes that same payout: it does not start a second one.
          </ActionFeedback>
        )}
      </DialogBody>
      <DialogFooter>
        <Button
          onClick={onClose}
          style={{
            flex: 1,
          }}
          type="button"
          variant="ghost"
          className="min-w-11"
          disabled={!!pendingAction}
        >
          Cancel
        </Button>{" "}
        <Button
          onClick={handleSubmit}
          disabled={!!pendingAction || !canSubmit}
          style={{
            flex: 1,
          }}
          type="button"
          variant="primary"
          className="min-w-11"
          loading={pendingAction === "handleSubmit"}
        >
          {submitLabel}
        </Button>{" "}
      </DialogFooter>
    </Dialog>
  );
}

// ═══════════════════════════════════════════════════════════════
// MAIN PAGE
// ═══════════════════════════════════════════════════════════════
// ── Cash today (owner only) ─────────────────────────
// Reads the checking balances from the bank feed. Any failure (not the
// owner, server or network error) renders nothing, so everyone
// else sees the page exactly as before. The Stripe numbers come from the
// page's own balance read (props), not a second Stripe call.
const fmtAsOf = (iso) =>
  iso
    ? `as of ${formatETDateTime(iso, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })} ET`
    : "as of the last bank update";
const cashOf = (a) => (a.available != null ? a.available : a.current);
const isUsdEntry = (e) => String(e.currency || "USD").toUpperCase() === "USD";

// The Stripe part comes from the page's own balance read; if that failed the
// total says so instead of passing off a partial number as the whole.
function cashTodayFigures(data, balance, balanceError) {
  const stripeOk = !!balance && !balanceError;
  const stripePart = stripeOk
    ? (balance.total_available || 0) + (balance.total_pending || 0)
    : 0;
  const transitFailed = !!data.in_transit?.error;
  const transitTotal = transitFailed ? 0 : data.in_transit?.total || 0;
  let totalLabel = "Total";
  if (!stripeOk) totalLabel = "Total without Stripe";
  else if (transitFailed) totalLabel = "Total without payouts on the way";
  return {
    stripeOk,
    stripePart,
    transitFailed,
    transitTotal,
    total: data.totals.bank_usd + stripePart + transitTotal,
    totalLabel,
  };
}

function cashUnavailableText(u) {
  const who = u.institution_name || "A bank";
  if (u.reason === "login_required") return `${who} needs a new sign-in: Tax page → Live bank feeds`;
  if (u.reason === "needs_confirmation") {
    return `${who} reported a new or changed account: confirm it on Tax page → Live bank feeds`;
  }
  if (u.reason === "not_shared") {
    return `${who} no longer shares ${u.mask ? `••${u.mask}` : "an account"}: Tax page → Live bank feeds → Add accounts (not counted)`;
  }
  return `${who} balance is unavailable right now`;
}

function CashTodayCard({ balance, balanceError, refreshKey }) {
  const [data, setData] = useState(null);
  useEffect(() => {
    let cancelled = false;
    adminFetch("/admin/banking/cash-today")
      .then((d) => {
        if (!cancelled) setData(d);
      })
      .catch(() => {
        if (!cancelled) setData(null);
      });
    return () => {
      cancelled = true;
    };
    // refreshKey changes after a payout, so the new payout joins "on the way"
    // when the Stripe balance it left is read again.
  }, [refreshKey]);
  if (!data || !data.totals) return null;

  const { stripeOk, stripePart, transitFailed, transitTotal, total, totalLabel } =
    cashTodayFigures(data, balance, balanceError);
  const nextArrival = transitFailed ? null : data.in_transit?.payouts?.[0]?.arrival_day;
  const money = (e, value) =>
    isUsdEntry(e) ? fmtM(value) : `${fmtM(value)} ${e.currency}`;

  return (
    <MoneySectionCard title="Cash today">
      {data.accounts.map((a) => (
        <div key={`${a.account_label}-${a.mask}`} className="money-row">
          <div className="money-row-main">
            <div className="money-row-label">
              {a.name || a.account_label}
              {a.mask ? ` ••${a.mask}` : ""}
            </div>
            <div className="money-subline">{fmtAsOf(a.balance_as_of)}</div>
          </div>
          <strong className="money-row-value">
            {cashOf(a) == null ? "—" : money(a, cashOf(a))}
          </strong>
        </div>
      ))}
      {stripeOk && (
        <div className="money-row">
          <span className="money-row-main">Stripe: available and pending</span>
          <strong className="money-row-value">{fmtM(stripePart)}</strong>
        </div>
      )}
      <div className="money-row">
        <div className="money-row-main">
          <div>Stripe payouts on the way</div>
          {nextArrival && (
            <div className="money-subline">next arrives {fmtDay(nextArrival)}</div>
          )}
        </div>
        <strong className="money-row-value">
          {transitFailed ? "—" : fmtM(transitTotal)}
        </strong>
      </div>
      <div className="money-row money-row-total">
        <span className="money-row-label">{totalLabel}</span>
        <strong className="money-row-value">{fmtM(total)}</strong>
      </div>
      {(transitFailed || data.cards.length > 0 || data.unavailable.length > 0) && (
        <div className="money-card-section-pad space-y-1">
          {transitFailed && (
            <div className="money-subline">
              Stripe payouts on the way are unavailable right now.
            </div>
          )}
          {data.cards.map((c) => (
            <div key={`${c.account_label}-${c.mask}`} className="money-subline">
              {c.current == null
                ? `Owed on card ••${c.mask}: balance unavailable (not counted)`
                : `Owed on card ••${c.mask}: ${money(c, c.current)} (not counted)`}
            </div>
          ))}
          {data.unavailable.map((u, i) => (
            <div key={`${u.institution_name}-${i}`} className="money-subline">
              {cashUnavailableText(u)}
            </div>
          ))}
        </div>
      )}
    </MoneySectionCard>
  );
}

export default function BankingPage() {
  // The address names the open section (?tab=cashflow), so a link, a reload and the low-week bell
  // (?tab=forecast) land on it; with no section named, Payouts opens. The forecast reads its own data,
  // so a login that may not see it gets the forecast's own refusal.
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedTab = searchParams.get("tab");
  const tab = BANKING_NAV.forecast.sections.some((s) => s.key === requestedTab) ? requestedTab : "payouts";
  const nav = BANKING_NAV[useCashForecastAvailable() ? "forecast" : "plain"];
  const [balance, setBalance] = useState(null);
  const [stats, setStats] = useState(null);
  const [balanceError, setBalanceError] = useState(false);
  const [statsError, setStatsError] = useState(false);
  const balanceReqIdRef = useRef(0);
  const statsReqIdRef = useRef(0);
  const [payoutModalMethod, setPayoutModalMethod] = useState(null);
  const payoutAttempts = useRef(new Map());
  const loadBalance = useCallback(async () => {
    // Sequence guard: only the latest request's outcome applies, so a slow
    // older request that fails after a newer one succeeded can't clobber the
    // fresh balance or flip balanceError back on.
    const reqId = ++balanceReqIdRef.current;
    try {
      const d = await adminFetch("/admin/banking/balance");
      if (reqId !== balanceReqIdRef.current) return;
      setBalance(d);
      setBalanceError(false);
    } catch {
      if (reqId !== balanceReqIdRef.current) return;
      // Drop any stale balance AND flag the error: a failed refresh must not
      // leave old numbers (or a coalesced $0.00) driving any balance-derived
      // field or payout action. Every such field also checks balanceError.
      setBalance(null);
      setBalanceError(true);
    }
  }, []);
  const loadStats = useCallback(async () => {
    const reqId = ++statsReqIdRef.current;
    try {
      const d = await adminFetch("/admin/banking/stats");
      if (reqId !== statsReqIdRef.current) return;
      setStats(d);
      setStatsError(false);
    } catch {
      if (reqId !== statsReqIdRef.current) return;
      setStatsError(true);
    }
  }, []);
  useEffect(() => {
    loadBalance();
    loadStats();
  }, [loadBalance, loadStats]);

  // Server-side cron syncs Stripe at 8 AM and 8 PM ET (see scheduler.js).
  // Webhooks handle real-time payout updates. No manual sync button needed.

  const balanceUnavailable = !balance || balanceError;
  const available = balance?.total_available ?? 0;
  const pending = balance?.total_pending ?? 0;
  const instantAvailable = balance?.total_instant_available ?? null;
  const instantPayoutAvailable = instantAvailable > 0;
  // Counts payouts and tries that were never confirmed: Cash today reads again, and the payout list
  // starts over from its first page.
  const [cashRefresh, setCashRefresh] = useState(0);
  const handlePayoutSuccess = () => {
    setPayoutModalMethod(null);
    loadBalance();
    loadStats();
    setCashRefresh((n) => n + 1);
  };
  const handleSectionChange = (nextTab) => {
    if (nextTab === tab) return;
    const next = new URLSearchParams(searchParams);
    next.set("tab", nextTab);
    setSearchParams(next, { replace: true });
    document.getElementById("admin-main")?.scrollTo({ top: 0, behavior: "instant" });
  };
  return (
    <UiSurface
      density="comfortable"
      className="money-page ui-workspace mx-auto max-w-[1300px] text-ui-body"
    >
      <MoneyHeader
        title="Banking"
        icon={Landmark}
        right={
          tab === "payouts" && <a
            href="https://dashboard.stripe.com/payouts"
            target="_blank"
            rel="noopener noreferrer"
            className="money-link-action u-focus-ring"
          >
            Stripe payouts
            <ArrowUpRight size={16} strokeWidth={1.9} aria-hidden="true" />
          </a>
        }
      />
      <MoneySectionNav
        label="Banking section"
        sections={nav.sections}
        activeKey={tab}
        onChange={handleSectionChange}
      />
      {/* Keep Cash today mounted across tab changes to avoid repeating bank reads. */}
      <div hidden={tab !== "payouts"}>
        <MoneySummaryGrid
          items={[
            {
              key: "available",
              label: "Available",
              value: balanceUnavailable ? "—" : fmtM(available),
              // What the Instant payout button can send: on a phone its tooltip is never seen.
              sub: balanceError ? "Unavailable" : balance && `Instant: ${fmtM(instantAvailable)}`,
            },
            {
              key: "pending",
              label: "Pending",
              value: balanceUnavailable ? "—" : fmtM(pending),
              sub: "Processing",
            },
            {
              key: "next",
              label: "Next payout",
              value: balanceUnavailable || !balance.next_payout ? "—" : fmtM(balance.next_payout.amount),
              sub: balanceError
                ? "Unavailable"
                : balance && (balance.next_payout?.arrival_date ? fmtDay(balance.next_payout.arrival_date) : "No payout scheduled"),
            },
            {
              key: "mtd",
              label: "Deposited",
              value: !stats || statsError ? "—" : fmtM(stats?.mtd_deposited),
              sub: statsError
                ? "Unavailable"
                : stats && `${stats.payout_count ?? 0} payout${(stats.payout_count ?? 0) !== 1 ? "s" : ""} this month`,
            },
          ]}
        />
        {balanceError && (
          <div className="money-inline-error text-alert-fg" role="alert">
            <span>Couldn&apos;t load balance.</span>
            <Button
              type="button"
              onClick={loadBalance}
              className="min-w-11"
            >
              Retry
            </Button>
          </div>
        )}
        {statsError && (
          <ActionFeedback error onRetry={loadStats} className="mb-4">
            Could not load deposit totals.
          </ActionFeedback>
        )}
        <div className="money-payout-actions">
          <Button
            onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true });
              setPayoutModalMethod("standard");
            }}
            disabled={!canStartPayout(payoutAttempts.current, "standard", balanceError ? 0 : available)}
            type="button"
            variant="primary"
            className="min-w-11"
          >
            Standard Payout
          </Button>
          <Button
            onClick={(event) => {
              event.currentTarget.focus({ preventScroll: true });
              setPayoutModalMethod("instant");
            }}
            disabled={!canStartPayout(payoutAttempts.current, "instant", instantAvailable)}
            title={
              instantPayoutAvailable
                ? "Create an instant payout"
                : "No instant-available Stripe balance"
            }
            type="button"
            className="min-w-11"
          >
            Instant Payout
          </Button>
        </div>
        <CashTodayCard balance={balance} balanceError={balanceError} refreshKey={cashRefresh} />
      </div>
      {tab === "payouts" && <PayoutsTab key={cashRefresh} />}
      {tab === "cashflow" && <CashFlowTab />}
      {tab === "reconciliation" && <ReconciliationTab />}
      {tab === "exports" && <ExportsTab />}
      {tab === "forecast" && <CashForecastTab />}
      {payoutModalMethod && (
        <PayoutModal
          available={available}
          instantAvailable={instantAvailable}
          initialMethod={payoutModalMethod}
          attempts={payoutAttempts.current}
          // A try that was never confirmed may still have paid out: show what Stripe and the records say now.
          onClose={() => (payoutAttempts.current.size ? handlePayoutSuccess() : setPayoutModalMethod(null))}
          onSuccess={handlePayoutSuccess}
        />
      )}
    </UiSurface>
  );
}
