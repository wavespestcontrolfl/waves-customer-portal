// admin-ui-standard: v1
import { cn, UiSurface, buttonStyles } from "../../../components/ui";
import {
  BarRow, CHART_ALERT, CHART_INK, CHART_PRIOR, CHART_SUCCESS, fmtMoney,
} from "../../../components/dashboard/chartPrimitives";
import { formatETDate } from "../../../lib/timezone";
import { RowLink } from "./RowLink";

// Company profit this month (/admin/dashboard/ebitda-bridge, services/ebitda-bridge.js). It sits beside the
// gross-margin tiles and never mixes with them: gross margin judges jobs, this judges the company after marketing
// and overhead. With no overhead entered the bridge stops at Contribution.
const minus = (amount) => `−${fmtMoney(Math.abs(amount))}`;

function barColor(row) {
  if (row.kind === "minus") return CHART_PRIOR;
  if (row.kind !== "result") return CHART_INK; // start and running totals
  return row.amount < 0 ? CHART_ALERT : CHART_SUCCESS;
}

function Amount({ row }) {
  const cost = row.kind === "minus";
  return (
    <>
      <span className={cn("font-medium", !cost && row.amount < 0 ? "text-alert-fg" : "text-zinc-900")}>
        {cost || row.amount < 0 ? minus(row.amount) : fmtMoney(row.amount)}
      </span>
      {row.marginPct != null && <span className="ml-2">{row.marginPct}%</span>}
    </>
  );
}

// Job-costing parts under the COGS row. They add up to it through the "Unsplit" line.
function CogsParts({ parts }) {
  if (!parts?.length) return null; // the server sends null until one part is above zero
  return (
    <ul className="m-0 mt-2 list-none space-y-1 border-0 border-l border-solid border-[var(--border-default)] p-0 pl-3 text-14 text-ink-secondary">
      {parts.map((part) => (
        <li key={part.key} className="flex items-baseline justify-between gap-3">
          <span className="min-w-0 truncate">{part.label}</span>
          <span className="u-nums whitespace-nowrap">{part.amount < 0 ? `+${fmtMoney(-part.amount)}` : minus(part.amount)}</span>
        </li>
      ))}
    </ul>
  );
}

// Costs count before the month's first revenue: that is a loss, not an empty report.
export const hasBridge = (bridge) => Boolean(bridge.rows?.some((row) => row.amount));

export default function EbitdaBridgeCard({ bridge }) {
  const longest = Math.max(bridge.revenue, ...bridge.rows.map((row) => Math.abs(row.amount)));
  const entered = bridge.overheadEntered && bridge.overheadBasis === "entered";
  return (
    <UiSurface>
      <ul className="m-0 list-none space-y-3 p-0">
        {bridge.rows.map((row) => (
          <BarRow
            as="li"
            key={row.key}
            label={row.label}
            value={<Amount row={row} />}
            share={(Math.abs(row.amount) / longest) * 100}
            color={barColor(row)}
          >
            {row.key === "cogs" && <CogsParts parts={bridge.cogsDetail} />}
          </BarRow>
        ))}
      </ul>
      {bridge.uncostedRevenue > bridge.revenue * 0.05 && (
        <p className="m-0 mt-3 text-14 text-warn-fg">{fmtMoney(bridge.uncostedRevenue)} of revenue has no job cost yet</p>
      )}
      {entered && bridge.overheadEnteredAt && (
        <div className="mt-3 text-14 text-ink-secondary">
          Operating costs entered {formatETDate(bridge.overheadEnteredAt, { month: "short", day: "numeric", year: "numeric" })}.
        </div>
      )}
      {!entered && (
        <RowLink href="/admin/settings?tab=operating-costs" className={buttonStyles({ density: "comfortable", className: "mt-3 w-full no-underline md:w-auto" })}>
          Enter operating costs
        </RowLink>
      )}
    </UiSurface>
  );
}
