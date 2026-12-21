// admin-ui-standard: v1
import { UiSurface, cn } from "../../../components/ui";
import {
  BarRow, CHART_ALERT, CHART_PRIOR, CHART_SUCCESS, CHART_WARN, EmptyState, fmtMoney,
} from "../../../components/dashboard/chartPrimitives";
import SampleBadge from "./SampleBadge";

// Job-costed gross margin per service line (/admin/revenue/overview byServiceLine). The mark on each bar is the
// company target. A line with fewer than 5 services stays neutral and says so: noise is not a verdict.
const FLOOR_PCT = 45;

function marginColor(line, targetPct) {
  if ((line.services || 0) < 5) return CHART_PRIOR;
  if (line.margin >= targetPct) return CHART_SUCCESS;
  return line.margin >= FLOOR_PCT ? CHART_WARN : CHART_ALERT;
}

export default function MarginByLineBars({ byServiceLine, targetPct = 55 }) {
  const lines = (byServiceLine || []).filter((l) => l.revenue > 0);
  if (!lines.length) return <EmptyState>No job-costed revenue this month</EmptyState>;
  const top = Math.max(...lines.map((l) => l.margin), targetPct, 1);
  return (
    <UiSurface>
      <ul className="m-0 list-none space-y-3 p-0">
        {lines.map((l) => (
          <BarRow
            as="li"
            key={l.serviceLine}
            label={l.serviceLine}
            value={(
              <>
                <span className={cn("font-medium", marginColor(l, targetPct) === CHART_ALERT ? "text-alert-fg" : "text-zinc-900")}>{l.margin}%</span>
                <span className="ml-2">{fmtMoney(l.revenue)} · {l.services} job{l.services === 1 ? "" : "s"}</span>
              </>
            )}
            share={(l.margin / top) * 100}
            color={marginColor(l, targetPct)}
            tick={(targetPct / top) * 100}
          >
            <SampleBadge n={l.services} className="mt-2" />
          </BarRow>
        ))}
      </ul>
    </UiSurface>
  );
}
