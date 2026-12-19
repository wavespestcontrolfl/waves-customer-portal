import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { adminFetch } from "../../lib/adminFetch";

export default function GateCoverageBanner({ enabled = false, refreshKey = 0 }) {
  const [coverage, setCoverage] = useState(null);

  useEffect(() => {
    if (!enabled) {
      setCoverage(null);
      return undefined;
    }
    let active = true;
    adminFetch("/admin/community-gates/coverage?days=14")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => { if (active && data) setCoverage(data); })
      .catch(() => {});
    return () => { active = false; };
  }, [enabled, refreshKey]);

  if (!enabled || !coverage || !coverage.gatedVisits || !coverage.unverifiedCommunities?.length) return null;
  const topMissing = coverage.unverifiedCommunities.slice(0, 3).map((c) => `${c.name} (${c.visitCount})`).join(", ");

  return (
    <div
      data-testid="gate-coverage-banner"
      className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-solid border-zinc-200 bg-white px-4 py-2.5 text-14 text-zinc-900"
    >
      <div className="min-w-0 flex-1 u-nums">
        <span className="font-semibold">Gate entrances (14d):</span>{" "}
        {coverage.verifiedVisits} of {coverage.gatedVisits} gated stops verified
        <span className="text-ink-secondary"> · Needs review: {topMissing}</span>
      </div>
      <Link
        to="/admin/customers/gate-codes?view=gates"
        className="shrink-0 font-medium text-zinc-900 underline decoration-zinc-400 hover:decoration-zinc-900"
      >
        Review gates
      </Link>
    </div>
  );
}
