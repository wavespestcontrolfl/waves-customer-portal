// client/src/components/admin/AcceptedUnscheduledBanner.jsx
// Standing record-based banner on Estimates showing accepted jobs with zero
// booked/completed visits (owner ruling 2026-12-07 "ok do your picks").

import React from "react";
import { Button } from "../ui";

function rowDollarValue(estimate) {
  const candidates = [
    estimate?.annualTotal,
    estimate?.onetimeTotal,
    Number(estimate?.monthlyTotal) > 0 ? Number(estimate.monthlyTotal) * 12 : 0,
  ];
  for (const val of candidates) {
    const n = Number(val);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 0;
}

export default function AcceptedUnscheduledBanner({ estimates, filter, onSelectFilter }) {
  const unscheduled = (estimates || []).filter(
    (e) => !e.archivedAt && e.status === "accepted" && e.needsScheduling === true,
  );
  if (unscheduled.length === 0) return null;

  const count = unscheduled.length;
  const totalDollars = unscheduled.reduce((sum, e) => sum + rowDollarValue(e), 0);
  const moneyText = totalDollars > 0
    ? ` · $${Math.round(totalDollars).toLocaleString("en-US")} waiting`
    : "";
  const viewing = filter === "needs_scheduling";

  return (
    <div
      role="status"
      data-testid="accepted-unscheduled-banner"
      className="mb-3 px-3 py-2 rounded-sm border-hairline border-zinc-300 bg-zinc-50 text-ui-body text-ink-primary flex flex-wrap items-center justify-between gap-2"
    >
      <span>
        <strong>{count}</strong> accepted {count === 1 ? "estimate needs" : "estimates need"} a visit scheduled{moneyText}.
      </span>
      <Button
        type="button"
        size="sm"
        variant={viewing ? "secondary" : "primary"}
        onClick={() => onSelectFilter(viewing ? "all" : "needs_scheduling")}
      >
        {viewing ? "Show all" : "View unscheduled"}
      </Button>
    </div>
  );
}
