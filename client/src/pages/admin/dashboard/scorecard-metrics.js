// Pure selectors for the dashboard scorecard: sample-size confidence tiers
// and the per-card "What happened? → What should I do?"
// verdict builders. No React, no fetches — every function takes the API payload
// its card already receives and returns plain data, so each is unit-testable
// and the formulas live in exactly one place (see also, server side:
// services/capital-allocation.js).

// Below this many observations a rate is noise, not signal. Mirrors the server
// MIN_CONFIDENT_CUSTOMERS in capital-allocation.js and KpiTile's fade.
export const MIN_CONFIDENT_N = 5;

// Sample-size tier for a count of observations. The label is meant to be
// RENDERED (a visible badge), never tucked into a tooltip.
export function confidenceTier(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return { tier: "none", label: "No data yet" };
  if (v < MIN_CONFIDENT_N) return { tier: "low", label: `Low sample · n=${v}` };
  return { tier: "ok", label: null };
}

const USD = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
});
const usd = (n) => USD.format(Math.round(Number(n) || 0));

// ─── Verdict builders ─────────────────────────────────────────────
//
// Each returns { happened, action, tone } (+ optional caveat) or null when the
// card has nothing to judge (the card then shows its own empty state). tone:
// 'good' | 'warn' | 'bad' | 'neutral' — the Verdict component maps it to the
// dashboard's documented traffic-light exception.

// Sales Capture — /admin/dashboard/sales-capture payload.
export function captureVerdict(sc) {
  if (!sc || sc.captureRate == null) return null;
  const n = (sc.wonCount || 0) + (sc.lostCount || 0);
  const { tier } = confidenceTier(n);
  const happened = `Won ${usd(sc.captured)} of ${usd((sc.captured || 0) + (sc.missed || 0))} estimated (${sc.captureRate}%) — ${sc.wonCount || 0} won, ${sc.lostCount || 0} lost.`;
  if (tier !== "ok") {
    return { happened, action: "Too few decided estimates this period to judge the close rate — keep following up the open ones.", tone: "neutral", sampleN: n };
  }
  if (sc.captureRate < 50) {
    return { happened, action: `${usd(sc.missed)} walked away — review lost estimates for price vs. follow-up speed.`, tone: "warn", sampleN: n };
  }
  return { happened, action: "Capture rate is strong — keep the follow-up cadence running.", tone: "good", sampleN: n };
}

const validPct = (v) => (v != null && v <= 100 ? v : null);
const cohortOrStage = (cohortVal, stageVal) => cohortVal ?? stageVal ?? 0;

// Estimate Funnel — /admin/dashboard/funnel payload ({ funnel, rates }).
export function funnelVerdict(data) {
  const f = data?.funnel;
  if (!f || !f.sent) return null;
  const { tier } = confidenceTier(f.sent);
  const viewRate = validPct(data.rates?.view_rate);
  const closeRate = validPct(data.rates?.close_rate);
  const viewed = cohortOrStage(data.cohort?.viewed, f.viewed);
  const accepted = cohortOrStage(data.cohort?.accepted, f.accepted);
  const happened = `${f.sent} sent → ${viewed} viewed → ${accepted} accepted${closeRate != null ? ` (${closeRate}% close)` : ""}.`;
  if (tier !== "ok") {
    return { happened, action: "Small batch — send more estimates before tuning the funnel.", tone: "neutral", sampleN: f.sent };
  }
  if (viewRate != null && viewRate < 50) {
    return { happened, action: "Most estimates aren't being opened — resend or text the link instead of email.", tone: "warn", sampleN: f.sent };
  }
  if (closeRate != null && closeRate < 30) {
    return { happened, action: "They're viewed but not accepted — the sticking point is the offer, not delivery. Review pricing on recent declines.", tone: "warn", sampleN: f.sent };
  }
  // Pending estimates are the live follow-up work — name them in the action.
  if (f.pending > 0) {
    return { happened, action: `Funnel is converting — ${f.pending} estimate${f.pending === 1 ? "" : "s"} still open; follow up before they expire.`, tone: "good", sampleN: f.sent };
  }
  return { happened, action: "Funnel is converting — keep estimates going out same-day.", tone: "good", sampleN: f.sent };
}

// Churn Pareto — /admin/dashboard/churn-reasons payload. Actions map the top
// CLASSIFIED reason to its lever; a mostly-unclassified window says so
// instead of pretending to know.
const CHURN_ACTIONS = {
  price: "Price-led churn — check the win/loss pricing bands before defending rate on renewals.",
  moving: "Move-led churn — not winnable; ask for referrals to the new owners instead.",
  service_quality: "Service-quality churn — review missed/late visits and callbacks; this one is fixable in ops.",
  results: "Results-led churn — audit protocols on the affected properties; retreat guarantees may save the next ones.",
  competitor: "Competitor-led churn — find out who and what they offered; match or differentiate deliberately.",
  seasonal_pause: "Seasonal pauses — offer a hold/skip plan so snowbirds pause instead of cancel.",
  financial: "Hardship churn — a downgrade path (smaller plan) can keep some of these accounts.",
  no_longer_needed: "Problem-solved churn — a maintenance-tier pitch at cancellation could retain a slice.",
  other: "Mixed reasons — read the details on the churned accounts; no single lever.",
};

export function churnParetoVerdict(data) {
  const t = data?.totals;
  if (!t || !(t.customers > 0)) return null;
  const { tier } = confidenceTier(t.customers);
  const classified = (data.reasons || []).filter((r) => r.code !== "unclassified" && r.customers > 0);
  const top = classified[0] || null;
  const happened = top
    ? `${usd(t.mrr)} recurring lost across ${t.customers} account${t.customers === 1 ? "" : "s"} — ${top.label.toLowerCase()} leads at ${usd(top.mrr)} (${top.mrrShare}%).`
    : `${usd(t.mrr)} recurring lost across ${t.customers} account${t.customers === 1 ? "" : "s"} — no classified reasons yet.`;
  if (data.unclassifiedShare >= 50) {
    return {
      happened,
      action: `${data.unclassifiedShare}% of churned accounts have no classified reason — run the churn backfill (dry-run first) before drawing conclusions.`,
      tone: "neutral",
      sampleN: t.customers,
    };
  }
  if (tier !== "ok") {
    return { happened, action: "Too few churned accounts to rank reasons — watch the trend, don't reorganize around it.", tone: "neutral", sampleN: t.customers };
  }
  if (top) {
    return { happened, action: CHURN_ACTIONS[top.code] || CHURN_ACTIONS.other, tone: "warn", sampleN: t.customers };
  }
  return { happened, action: "Classify the recent churns to see what is driving the loss.", tone: "neutral", sampleN: t.customers };
}

// AR aging — /admin/dashboard/aging payload.
export function agingVerdict(data) {
  const a = data?.aging;
  if (!a) return null;
  const total = data.total_outstanding ?? Object.values(a).reduce((s, v) => s + (Number(v) || 0), 0);
  if (!total) return null;
  const severe = Number(a.over_90) || 0;
  const overdue = Number(data.total_overdue) || 0;
  const happened = `${usd(total)} outstanding${overdue ? `, ${usd(overdue)} of it overdue` : ""}${severe ? ` — ${usd(severe)} is over 90 days late` : ""}.`;
  if (severe > 0) {
    return { happened, action: `Chase the ${usd(severe)} over 90 days first — collectability drops fast from here.`, tone: "bad" };
  }
  if (overdue > 0) {
    return { happened, action: "Overdue but young — a reminder run should clear most of it.", tone: "warn" };
  }
  return { happened, action: "All receivables are current — no collections work needed.", tone: "good" };
}
