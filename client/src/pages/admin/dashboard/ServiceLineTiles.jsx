// admin-ui-standard: v1
import { EmptyState, fmtInt, fmtMoney } from "../../../components/dashboard/chartPrimitives";
import { Table, TBody, TD, TH, THead, TR, UiSurface } from "../../../components/ui";
import DashboardFeed from "./DashboardFeed";
import SampleBadge from "./SampleBadge";

// "By service line" (/admin/dashboard/service-lines): close rate, open estimates over 7 days, first-90-day
// retention and ad cost per new customer. "—" means the server could not compute it (or had nothing to divide
// by), never zero. Counts sit on the row, never in a tooltip.
const dash = "—";
const fmtPct = (v) => (v == null ? dash : `${v}%`);

function Cell({ label, value, notes = [], n }) {
  const lines = notes.filter(Boolean);
  return (
    <TD data-label={label} align="right" nums className={value === dash && !lines.length ? "max-[1100px]:!hidden" : undefined}>
      <div>
        <div className="font-medium text-zinc-900">{value}</div>
        {lines.map((note) => <div key={note} className="text-ink-secondary">{note}</div>)}
        {n > 0 && <SampleBadge n={n} />}
      </div>
    </TD>
  );
}

function LineRow({ line }) {
  const { ret90, cac } = line;
  const decided = line.accepted != null;
  const cohort = ret90?.cohort || 0;
  return (
    <TR className="align-top">
      <TD>
        <div className="font-medium text-zinc-900">{line.label || line.key}</div>
        {line.sent != null && <div className="u-nums text-ink-secondary">{fmtInt(line.sent)} sent</div>}
      </TD>
      <Cell
        label="Close rate"
        value={fmtPct(line.close_rate)}
        notes={[
          decided && `${fmtInt(line.accepted)}/${fmtInt(line.resolved)} resolved`,
          // Wins that came in another way (an expired offer the customer booked later).
          line.booked_other_way > 0 && `incl. ${fmtInt(line.booked_other_way)} booked another way`,
        ]}
        n={decided ? line.resolved : 0}
      />
      <Cell label="Open over 7 days" value={line.aging7 == null ? dash : fmtInt(line.aging7)} />
      <Cell
        label="90-day retention"
        value={fmtPct(ret90?.rate)}
        notes={[cohort > 0 && `${fmtInt(ret90.retained)}/${fmtInt(cohort)} kept`]}
        n={cohort}
      />
      <Cell label="Cost per new customer" value={cac?.value != null ? fmtMoney(cac.value) : dash} notes={[spendNote(cac)]} />
    </TR>
  );
}

function spendNote(cac) {
  if (cac?.converted > 0) return `${fmtMoney(cac.spend)} / ${fmtInt(cac.converted)} won`;
  return cac?.spend > 0 && `${fmtMoney(cac.spend)} spend, none won`;
}

function Lines({ data }) {
  const lines = data?.lines || [];
  if (!lines.length) return <EmptyState>No service-line activity this period.</EmptyState>;
  return (
    <UiSurface>
      <Table layout="records" aria-label="By service line">
        <THead>
          <TR>
            <TH>Line</TH>
            {["Close rate", "Open over 7 days", "90-day retention", "Cost per new customer"].map((label) => <TH key={label} align="right">{label}</TH>)}
          </TR>
        </THead>
        <TBody>{lines.map((line) => <LineRow key={line.key} line={line} />)}</TBody>
      </Table>
      {(data.caveats || []).map((c) => <p key={c} className="m-0 mt-3 text-14 text-ink-secondary">{c}</p>)}
    </UiSurface>
  );
}

export default function ServiceLineTiles({ data, pending, onRetry }) {
  return (
    <DashboardFeed value={data} pending={pending} label="service line numbers" onRetry={onRetry}>
      <Lines data={data} />
    </DashboardFeed>
  );
}
