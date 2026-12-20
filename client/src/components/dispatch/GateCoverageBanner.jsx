import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { adminFetch } from "../../lib/adminFetch";

export default function GateCoverageBanner({ enabled = false, refreshKey = 0 }) {
  const [coverage, setCoverage] = useState(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!enabled) {
      setCoverage(null);
      return undefined;
    }
    let active = true;
    setFailed(false);
    adminFetch("/admin/community-gates/coverage?days=14")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!active) return;
        if (!Array.isArray(data?.unverifiedCommunities)) throw new Error("Missing gate coverage");
        setCoverage(data);
      })
      .catch(() => { if (active) setFailed(true); });
    return () => { active = false; };
  }, [enabled, refreshKey]);

  if (!enabled) return null;
  if (failed) return <p role="status">Could not load gate entrances.</p>;
  if (!coverage) return <p role="status">Loading gate entrances…</p>;
  if (!coverage.gatedVisits || !coverage.unverifiedCommunities.length) return <p>No gate entrances need review.</p>;
  const topMissing = coverage.unverifiedCommunities.slice(0, 3).map((c) => `${c.name} (${c.visitCount})`).join(", ");

  return (
    <div
      data-testid="gate-coverage-banner"
      className="mb-3 flex flex-wrap items-center justify-between gap-2 rounded-md border border-solid border-zinc-200 bg-white px-4 py-2.5 text-14 text-zinc-900"
    >
      <div className="min-w-0 flex-auto basis-60 u-nums [overflow-wrap:anywhere]">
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
