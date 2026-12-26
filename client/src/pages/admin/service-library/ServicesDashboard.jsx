// admin-ui-standard: v1
// The Dashboard tab in Services: the charts, how the second service came in, and who has pest control alone.
import ChartsTab from "../../../components/dashboard/ChartsTab";
import { fmtInt } from "../../../components/dashboard/chartPrimitives";
import FoldCard from "../dashboard/FoldCard";
import { RowLink } from "../dashboard/RowLink";
import { serviceSlides } from "../service-slides";

// How the added service came in (multi_service_sources buckets), in plain words.
const SOURCE_LABELS = {
  app: "Bought in the Waves app",
  service_report_card: "From the service report card",
  website_quote: "Website quote",
  estimate: "Estimate sent by the office",
  phone_call: "Phone call",
  imported: "Imported before the portal",
  office: "Added by the office",
};

function SourceList({ sources }) {
  const rows = Object.entries(sources).filter(([, count]) => count > 0).sort((a, b) => b[1] - a[1]);
  if (!rows.length) return null;
  return (
    <FoldCard folded title="How the second service came in">
      <ul className="m-0 list-none space-y-2 p-0 text-14">
        {rows.map(([key, count]) => (
          <li key={key} className="flex items-baseline justify-between gap-3">
            <span>{SOURCE_LABELS[key] || key}</span>
            <span className="u-nums text-ink-secondary">{fmtInt(count)}</span>
          </li>
        ))}
      </ul>
    </FoldCard>
  );
}

// Each name opens the customer, so a second service can be offered from there.
function PestOnlyList({ rows, total }) {
  if (!rows.length) return null;
  return (
    <FoldCard folded title={`Pest-only customers (${fmtInt(total)})`} sub={total > rows.length ? `The first ${fmtInt(rows.length)} by last name` : undefined}>
      <ul className="m-0 list-none p-0 text-14">
        {rows.map((r) => (
          <li key={r.id} className="border-0 border-b border-solid border-[var(--border-default)] last:border-b-0">
            <RowLink href={`/admin/customers?customerId=${r.id}`} className="flex min-h-11 items-center justify-between gap-3 text-zinc-900 no-underline u-focus-ring">
              <span>{[r.firstName, r.lastName].filter(Boolean).join(" ") || "Unnamed"}</span>
              <span className="text-ink-secondary">{r.city || ""}</span>
            </RowLink>
          </li>
        ))}
      </ul>
    </FoldCard>
  );
}

const secondServices = ({ more }) => (
  <div>
    <SourceList sources={more.sources} />
    <PestOnlyList rows={more.pestOnly} total={more.pestOnlyTotal} />
  </div>
);

export default function ServicesDashboard() {
  return <ChartsTab path="/admin/services/charts" usual="6m" slides={serviceSlides} after={secondServices} />;
}
