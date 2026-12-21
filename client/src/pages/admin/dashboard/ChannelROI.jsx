// admin-ui-standard: v1
import { EmptyState, fmtInt, fmtMoney } from "../../../components/dashboard/charts";
import { Table, TBody, TD, TH, THead, TR, UiSurface } from "../../../components/ui";
import SampleBadge from "./SampleBadge";

// Channel ROI (/admin/dashboard/channel-roi): money in against all-in money out per channel, biggest revenue first.
// Plain ink throughout: a poor ratio is context for a budget decision, and the ad-dollars card gives the verdict.
const LOW_N = 5; // mirrors capital-allocation's MIN_CONFIDENT_CUSTOMERS

const fmtX = (v) => (v == null ? "—" : `${v}x`);
const fmtTo1 = (v) => (v == null ? "—" : `${v}:1`);
// null = spend that has not bought a win yet, so never $0 (that would read as free).
const fmtCost = (v) => (v == null ? "—" : fmtMoney(v));
const plural = (n, word) => `${fmtInt(n || 0)} ${word}${n === 1 ? "" : "s"}`;

const COLUMNS = [
  { label: "Revenue", text: (s) => fmtMoney(s.revenue) },
  { label: "Gross profit", text: (s) => fmtMoney(s.grossProfit) },
  { label: "All-in spend", text: (s) => fmtMoney(s.allInSpend) },
  { label: "CAC", text: (s) => fmtCost(s.cac) },
  { label: "Cost / job", text: (s) => fmtCost(s.costPerJob) },
  { label: "ROAS", text: (s) => fmtX(s.roas) },
  { label: "LTV:CAC", text: (s) => fmtTo1(s.ltvCac) },
];

function ChannelRow({ s }) {
  return (
    <TR className="align-top">
      <TD>
        <div className="flex items-center gap-2 text-zinc-900">
          {s.source}
          {s.allInSpend > 0 && s.customers < LOW_N && <SampleBadge n={s.customers} />}
        </div>
        <div className="u-nums text-ink-secondary">{plural(s.customers, "customer")} · {plural(s.jobs, "job")}</div>
        {/* A retainer or reward inside the spend is named on the row. */}
        {s.fixedCost > 0 && <div className="u-nums text-ink-secondary">{fmtMoney(s.adSpend)} ad + {fmtMoney(s.fixedCost)} fixed</div>}
      </TD>
      {COLUMNS.map((c) => <TD key={c.label} data-label={c.label} align="right" nums className="whitespace-nowrap">{c.text(s)}</TD>)}
    </TR>
  );
}

export default function ChannelROI({ data }) {
  const sources = data?.sources || [];
  if (!sources.length) return <EmptyState>No channel spend or attributed revenue this period</EmptyState>;
  return (
    <UiSurface>
      <div className="u-nums text-22 font-medium text-zinc-900">{fmtMoney(data.totalRevenue || 0)}</div>
      <div className="mb-3 u-nums text-14 text-ink-secondary">
        revenue on {fmtMoney(data.totalAllInSpend || 0)} all-in spend · blended ROAS {fmtX(data.blendedROAS)} · LTV:CAC {fmtTo1(data.blendedLtvCac)}
      </div>
      <Table layout="records" aria-label="Channel ROI">
        <THead>
          <TR>
            <TH>Channel</TH>
            {COLUMNS.map((c) => <TH key={c.label} align="right" className="whitespace-nowrap">{c.label}</TH>)}
          </TR>
        </THead>
        <TBody>{sources.map((s) => <ChannelRow key={s.sourceKey} s={s} />)}</TBody>
      </Table>
    </UiSurface>
  );
}
