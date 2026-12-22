// admin-ui-standard: v1
import { Card, CardBody, CardHeader, CardTitle, UiSurface, cn } from "../../../components/ui";
import { fmtInt, fmtMoney } from "../../../components/dashboard/chartPrimitives";
import DashboardFeed from "./DashboardFeed";

const ROWS = [["revenue", "Revenue", fmtMoney], ["servicesCompleted", "Visits done", fmtInt], ["newCustomers", "New customers", fmtInt]];

function change(delta) {
  if (delta == null) return null;
  if (delta === 0) return { text: "level", tone: "text-[var(--text-secondary)]" };
  return delta > 0
    ? { text: `↑ ${delta}%`, tone: "text-[var(--waves-ring-quality)]" }
    : { text: `↓ ${-delta}%`, tone: "text-[var(--waves-ring-alert)]" };
}

// This month so far against the same days last month (/admin/dashboard/compare, the Growth revenue card's feed).
export default function PaceCard({ data, pending, onRetry }) {
  const { period, against, deltas = {} } = data || {};
  const ready = period?.totals && against?.totals;
  return (
    <UiSurface as={Card} density="comfortable" className="mb-4">
      <CardHeader><CardTitle>This month vs same days last month</CardTitle></CardHeader>
      <CardBody>
        <DashboardFeed value={ready ? data : null} pending={pending} label="this month's pace" onRetry={onRetry}>
          <ul aria-label="This month's pace" className="m-0 grid list-none gap-3 p-0 sm:grid-cols-3">
            {ready && ROWS.map(([key, label, format]) => {
              const move = change(deltas[key]);
              return (
                <li key={key} className="flex items-center justify-between gap-3 sm:block">
                  <span className="text-14 text-[var(--text-secondary)]">
                    {label}<span className="block">{format(against.totals[key])} last month</span>
                  </span>
                  <span className="flex items-baseline gap-2">
                    <strong className="u-nums text-20 text-[var(--waves-navy)]">{format(period.totals[key])}</strong>
                    {move && <span className={cn("text-14 font-semibold", move.tone)}>{move.text}</span>}
                  </span>
                </li>
              );
            })}
          </ul>
        </DashboardFeed>
      </CardBody>
    </UiSurface>
  );
}
