// admin-ui-standard: v1
import { useState } from "react";
import { Button, UiSurface } from "../../../components/ui";
import { EmptyState } from "../../../components/dashboard/chartPrimitives";
import { formatETDate, formatETDateOnly } from "../../../lib/timezone";

// Weekly Monday BI Briefing summary card — surfaces the latest report stored in
// weekly_bi_reports (/api/admin/dashboard-ops/bi/reports?limit=1).
function formatReportDate(report) {
  const format = { month: "short", day: "numeric", year: "numeric" };
  if (report.week_of) return `Week of ${formatETDateOnly(report.week_of, format)}`;
  return report.created_at ? formatETDate(report.created_at, format) : null;
}

function parseActionLines(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map((item) => String(item).trim()).filter(Boolean);
  return String(raw)
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim())
    .filter(Boolean);
}

export default function WeeklyBiCard({ data }) {
  const [expanded, setExpanded] = useState(false);
  const report = Array.isArray(data?.reports) ? data.reports[0] : null;
  if (!report) return <EmptyState>No weekly BI briefing generated yet</EmptyState>;

  const actions = parseActionLines(report.action_items);
  const anomalies = String(report.anomalies_section || "").trim();

  return (
    <UiSurface>
      <div className="text-14 font-medium text-ink-secondary">{formatReportDate(report)}</div>
      <p className="m-0 mt-2 whitespace-pre-line text-ui-body text-zinc-900">
        {String(report.summary || "Summary unavailable.").trim()}
      </p>
      {expanded && actions.length > 0 && (
        <ul className="mb-0 mt-3 list-disc space-y-1 pl-5 text-14 text-zinc-900">
          {actions.map((item, idx) => <li key={`${idx}-${item.slice(0, 24)}`}>{item}</li>)}
        </ul>
      )}
      {expanded && anomalies && (
        <p className="m-0 mt-3 whitespace-pre-line text-14 text-ink-secondary">
          <span className="font-medium text-zinc-900">Anomalies:</span> {anomalies}
        </p>
      )}
      {(actions.length > 0 || anomalies) && (
        <Button variant="ghost" aria-expanded={expanded} className="mt-2 max-md:w-full" onClick={() => setExpanded(!expanded)}>
          {expanded ? "Hide action items" : `Show ${actions.length || 1} action item${actions.length === 1 ? "" : "s"}`}
        </Button>
      )}
    </UiSurface>
  );
}
