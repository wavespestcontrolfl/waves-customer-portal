// Sample-size tiers for the dashboard. Pure: no React, no fetches.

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
