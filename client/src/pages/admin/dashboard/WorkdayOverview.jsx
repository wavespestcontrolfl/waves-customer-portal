// admin-ui-standard: v1
import { ChevronRight } from "lucide-react";
import { Card, CardBody, buttonStyles } from "../../../components/ui";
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
    <Card as="section" aria-label="Workday overview" className="mb-4">
      <CardBody className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <RowLink href="/admin/dispatch?tab=schedule" className="u-focus-ring flex min-h-11 items-center gap-2 text-14 font-bold text-zinc-900 no-underline">
            <strong className="text-20 u-nums">{remaining}</strong> Visits left today <ChevronRight size={16} aria-hidden />
          </RowLink>
          <RowLink href="/admin/communications#tab=queue" className={buttonStyles({ variant: "primary", density: "comfortable" })}>
            Work queue
          </RowLink>
        </div>
        <div className="border-t border-hairline border-zinc-200 pt-3">
          <p className="m-0 text-14 text-ink-secondary">{periodLabel || "Selected period"}</p>
          <div className="mt-2 grid grid-cols-3 gap-2 text-14">
            <RowLink href="/admin/pipeline?tab=leads" className="u-focus-ring flex min-h-11 flex-col justify-center text-zinc-900 no-underline">
              <span className="inline-flex items-center gap-1 text-ink-secondary">Leads <ChevronRight size={14} aria-hidden /></span>
              <strong className="text-20 u-nums">{count(totals.leads)}</strong>
            </RowLink>
            <div className="flex flex-col justify-center">
              <span className="text-ink-secondary">Won</span>
              <strong className="block text-20 u-nums text-zinc-900">{count(totals.booked)}</strong>
            </div>
            <div className="flex flex-col justify-center">
              <span className="text-ink-secondary">Collected</span>
              <strong className="block text-20 u-nums text-zinc-900">{collected}</strong>
            </div>
          </div>
        </div>
      </CardBody>
    </Card>
  );
}
