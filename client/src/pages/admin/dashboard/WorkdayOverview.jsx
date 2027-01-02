// admin-ui-standard: v1
import { ChevronRight } from "lucide-react";
import { CHART_BAR, CHART_BAR_SOFT, fmtMoney } from "../../../components/dashboard/chartPrimitives";
import { row } from "../../../components/dashboard/slide-parts";
import { isETToday } from "../../../lib/timezone";
import { NumberBoxes } from "./BusinessChart";
import { RowLink } from "./RowLink";
import { workdayHead } from "./section-headlines";

const count = (n) => Number.isInteger(n) && n >= 0 ? n : "—";

/** The month's leads and how many booked, for the row of cards with the jobs. A dash where they could not be read. */
export function leadsCard(kpis, failed) {
  const { sales, periodLabel } = (!failed && kpis) || {};
  const totals = sales?.error ? {} : sales ?? {};
  const link = (
    <RowLink href="/admin/pipeline?tab=leads" className="u-focus-ring -my-3 inline-flex min-h-11 items-center gap-1 text-zinc-900 no-underline">
      Leads <ChevronRight size={14} aria-hidden />
    </RowLink>
  );
  return {
    name: "Leads booked", urgent: totals.leads == null, ...workdayHead(totals, periodLabel),
    rows: [
      row("leads", link, totals.leads || 0, CHART_BAR_SOFT, count(totals.leads)),
      row("booked", "Booked", totals.booked || 0, CHART_BAR, count(totals.booked)),
    ],
  };
}

export default function WorkdayOverview({ today, kpis, errors }) {
  const { billing, periodLabel } = (!errors.kpis && kpis) || {};
  const collected = billing?.collectionFailed === false && Number.isFinite(billing.collected)
    ? fmtMoney(billing.collected, { cents: true }) : "—";
  const remaining = !errors.today && isETToday(today?.date) ? count(today.remaining) : "—";
  const visits = (
    <RowLink href="/admin/dispatch?tab=schedule" className="u-focus-ring inline-flex items-center gap-1 text-inherit no-underline after:absolute after:inset-0">
      Visits left today <ChevronRight size={14} aria-hidden />
    </RowLink>
  );
  return (
    <section aria-label="Workday overview">
      <NumberBoxes items={[{ key: "visits", label: visits, value: remaining }, { label: "Collected", value: collected, sub: periodLabel || "Selected period" }]} />
    </section>
  );
}
