// admin-ui-standard: v1
import KeptRoom from "../../../components/KeptRoom";
import { ActionFeedback } from "../../../components/ui";
import { EmptyState } from "../../../components/dashboard/chartPrimitives";
import { NumberBoxes, Swipe, boxOf, cardOf, isLone } from "./BusinessChart";

// Signed display for net-momentum tiles: explicit + on gains, a true minus
// glyph on losses, bare 0 at flat. Magnitude is formatted by `fmt`.
export function signed(n, fmt) {
  if (n == null) return "—";
  const v = Number(n);
  if (v === 0) return fmt(0);
  return `${v > 0 ? "+" : "−"}${fmt(Math.abs(v))}`;
}

// Shared loading/error/empty shell for the per-section KPI strips. Callers must
// short-circuit tile JSX on `kpis &&` themselves — children are evaluated
// eagerly, so this component can't guard property access for them.
export function KpiStrip({ loading, section, ...strip }) {
  return <KeptRoom id={`dashboard|kpis|${section}`} waiting={!strip.ready}>{loading ? <EmptyState>Loading KPIs…</EmptyState> : <KpiTiles {...strip} />}</KeptRoom>;
}

function KpiTiles({ error, ready, children }) {
  if (error) return <EmptyState>Failed to load KPIs for this period</EmptyState>;
  if (!ready) return <EmptyState>No KPI data for this period</EmptyState>;
  return children;
}

// A section's tiles as chart cards, then the figures that stay figures in one group.
export function TileCharts({ groups, figures }) {
  return (
    <div className="grid min-w-0 grid-cols-1 gap-3">
      {groups.map(({ label, slides }) => <Swipe key={label} label={label} cards={slides.filter((slide) => !isLone(slide)).map(cardOf)} />)}
      <NumberBoxes items={[...figures, ...groups.flatMap(({ slides }) => slides.filter(isLone).map(boxOf))]} />
    </div>
  );
}

// One red line for every dash in a section, so no tile says it again. `failed` is never true while a feed still loads.
export function NumbersFailed({ failed, what, onRetry }) {
  if (!failed) return null;
  return <ActionFeedback error onRetry={onRetry} className="min-w-0">Some {what} numbers could not be loaded.</ActionFeedback>;
}
