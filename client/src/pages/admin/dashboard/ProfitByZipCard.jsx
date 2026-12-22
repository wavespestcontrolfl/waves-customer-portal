// admin-ui-standard: v1
import { UiSurface } from "../../../components/ui";
import { EmptyState, fmtInt, fmtMoney } from "../../../components/dashboard/chartPrimitives";

const money = (value) => (value < 0 ? `−${fmtMoney(-value)}` : fmtMoney(value));
const plural = (n, word) => `${fmtInt(n)} ${word}${n === 1 ? "" : "s"}`;

// Where the money, the cancels and the callbacks are, by ZIP (/admin/dashboard/profit-by-zip): one short row each.
export default function ProfitByZipCard({ data }) {
  const zips = data?.zips;
  if (!zips?.length) return <EmptyState>No completed visits</EmptyState>;
  return (
    <UiSurface as="ul" aria-label="By ZIP" className="m-0 list-none p-0">
      {zips.map((row) => (
        <li key={row.zip} className="flex items-center justify-between gap-3 border-0 border-t border-solid border-[var(--border-default)] py-3 first:border-t-0 first:pt-0">
          <span className="min-w-0">
            <span className="block text-16 font-medium text-[var(--text-primary)]">{row.zip}</span>
            <span className="block text-14 text-[var(--text-secondary)]">{plural(row.cancels, "cancel")} · {plural(row.callbacks, "callback")}</span>
          </span>
          <span className="shrink-0 text-right u-nums">
            <span className="block text-16 font-semibold text-[var(--waves-navy)]">{money(row.profit)} profit</span>
            <span className="block text-14 text-[var(--text-secondary)]">of {money(row.revenue)}</span>
          </span>
        </li>
      ))}
    </UiSurface>
  );
}
