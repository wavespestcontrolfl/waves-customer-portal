import { ChevronRight, Inbox } from "lucide-react";
import { fmtMoney } from "../../../components/dashboard/chartPrimitives";
import { isETToday } from "../../../lib/timezone";
import { RowLink } from "./RowLink";

const count = (n) => Number.isInteger(n) && n >= 0 ? n : "—";

export default function WorkdayOverview({ today, kpis, errors }) {
  const { sales, billing, periodLabel } = (!errors.kpis && kpis) || {};
  const totals = sales?.error ? {} : sales ?? {};
  const collected = billing?.collectionFailed === false && Number.isFinite(billing.collected)
    ? fmtMoney(billing.collected, { cents: true }) : "—";
  const remaining = !errors.today && isETToday(today?.date) ? count(today.remaining) : "—";
  return (
    <section aria-label="Workday overview" className="mb-4 overflow-hidden rounded-[14px] border border-solid border-[var(--waves-ice-border)] bg-white text-[var(--waves-navy)]">
      <div className="flex flex-wrap items-center justify-between gap-2 bg-[var(--waves-ice)] px-3 py-2">
        <RowLink href="/admin/dispatch?tab=schedule" className="u-focus-ring flex min-h-11 items-center gap-2 text-14 font-medium text-inherit no-underline">
          <strong className="text-xl tabular-nums">{remaining}</strong> Visits left today <ChevronRight size={16} aria-hidden />
        </RowLink>
        <RowLink href="/admin/communications#tab=queue" className="u-focus-ring flex min-h-11 items-center gap-2 rounded-[10px] bg-[var(--waves-gold)] px-3 text-14 font-semibold text-[var(--waves-gold-ink)] no-underline">
          <Inbox size={16} aria-hidden /> Work queue
        </RowLink>
      </div>
      <div className="px-3 py-2">
        <p className="m-0 text-14 text-ink-secondary">{periodLabel || "Selected period"}</p>
        <div className="mt-1 flex flex-wrap justify-between gap-2 text-14">
          <RowLink href="/admin/pipeline?tab=leads" className="u-focus-ring flex min-h-11 flex-col justify-center text-inherit no-underline">
            <span className="inline-flex items-center gap-1">Leads <ChevronRight size={14} aria-hidden /></span>
            <strong className="text-lg tabular-nums">{count(totals.leads)}</strong>
          </RowLink>
          <div>Won<strong className="block text-lg tabular-nums">{count(totals.booked)}</strong></div>
          <div>Collected<strong className="block text-lg tabular-nums">{collected}</strong></div>
        </div>
      </div>
    </section>
  );
}
