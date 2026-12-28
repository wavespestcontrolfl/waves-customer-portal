import { Card } from "../ui";

const BREAKDOWN_LABELS = {
  baseStop: "Base stop",
  footprint: "Footprint",
  lot: "Lot",
  poolCage: "Pool cage",
  pool: "Pool deck",
  shrubs: "Shrubs",
  complexity: "Landscape",
  nearWater: "Near water",
  attachedGarage: "Attached garage",
  outbuildings: "Outbuildings",
};

const REASON_LABELS = {
  stories_estimated: "Stories estimated",
  pool_cage_size_inferred: "Pool cage size inferred",
  large_lot: "Large lot",
  very_large_lot: "Very large lot",
  large_pool_cage: "Large pool cage",
  oversized_pool_cage: "Oversized pool cage",
  complex_heavy_vegetation: "Complex heavy vegetation",
  multiple_outbuildings: "Multiple outbuildings",
  estimated_service_time_45_plus: "Estimated service time 45+ min",
  estimated_service_time_60_plus: "Estimated service time 60+ min",
  missing_home_sqft: "Missing home square footage",
  missing_lot_size: "Missing lot size",
};

function titleize(value) {
  return String(value || "")
    .replace(/_/g, " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/\b\w/g, (char) => char.toUpperCase());
}

function formatReason(reason) {
  return REASON_LABELS[reason] || titleize(reason);
}

function formatBreakdownValue(value) {
  const numeric = Number(value) || 0;
  const prefix = numeric > 0 ? "+" : "";
  return `${prefix}${numeric} min`;
}

// Only a confidence that needs a second look is worth a line.
const CONFIDENCE_CHECK = {
  low: { label: "Review required", tone: "text-alert-fg" },
  medium: { label: "Review recommended", tone: "text-[var(--waves-tint-warn-ink)]" },
};

function poolCageText({ poolCageSize = "none", poolCageSizeInferred, poolCageSizeSource }, reasons) {
  if (!poolCageSize || poolCageSize === "none") return null;
  const inferred = poolCageSizeInferred || reasons.includes("pool_cage_size_inferred");
  return `${titleize(poolCageSize)} (${poolCageSizeSource || (inferred ? "inferred" : "explicit")})`;
}

function Row({ label, tone = "text-ink-primary", children }) {
  return (
    <div className="flex justify-between gap-3 py-1 text-14">
      <span className="text-ink-secondary">{label}</span>
      <span className={`text-right font-medium u-nums ${tone}`}>{children}</span>
    </div>
  );
}

export default function PestProductionDiagnosticsPanel({ diagnostics }) {
  if (!diagnostics) return null;
  const confidence = CONFIDENCE_CHECK[
    String(diagnostics.pricingConfidence || diagnostics.confidence || "high").toLowerCase()
  ];
  const reasons = [...new Set(diagnostics.reviewReasons || diagnostics.manualReviewReasons || [])];
  const breakdown = Object.entries(diagnostics.breakdown || {}).filter(([, value]) => Number(value) !== 0);
  const poolCage = poolCageText(diagnostics, reasons);

  return (
    <Card className="mb-6 p-4">
      <h3 className="m-0 mb-2 text-16 font-semibold text-ink-primary">Pest visit time (not in the price)</h3>
      <Row label="Estimated">{diagnostics.estimatedMinutes || 0} min</Row>
      {breakdown.map(([key, value]) => (
        <Row key={key} label={BREAKDOWN_LABELS[key] || titleize(key)}>{formatBreakdownValue(value)}</Row>
      ))}
      {poolCage && <Row label="Pool cage size">{poolCage}</Row>}
      {confidence && <Row label="Confidence" tone={confidence.tone}>{confidence.label}</Row>}
      {reasons.length > 0 && <Row label="Why">{reasons.map(formatReason).join(", ")}</Row>}
    </Card>
  );
}
