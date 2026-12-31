// admin-ui-standard: v1
// Pricing > Margins: what to check this week, each finding with its dollars and the customers or bills behind it
// (server/services/margin-findings.js). Changes nothing and tells nobody.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ActionFeedback, Button, Card } from "../../components/ui";
import PricingRow from "../../components/admin/PricingRow";
import { day } from "../../components/dashboard/slide-parts";
import { adminFetch } from "../../lib/adminFetch";
import { money, plural } from "./margin-heads";
import { requestReason } from "../../lib/requestReason";

const SHOWN = 5;
const NOUNS = { prepaid: "customer", tax: "bill" };
const FROM = { prepaid: (row) => `Year from ${day(row.day)}` };
const fromOf = (key, row) => (FROM[key] ? FROM[key](row) : [day(row.day), row.service].filter(Boolean).join(", "));
const pageOf = ({ invoiceId, customerId }) => (invoiceId ? `/admin/invoices?invoice=${encodeURIComponent(invoiceId)}` : `/admin/customers?customerId=${encodeURIComponent(customerId)}`);

function Finding({ finding: { key, name, dollars, rows } }) {
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState(SHOWN);
  const figure = <span className="u-nums shrink-0 text-16 font-semibold text-ink-primary">{money(dollars)}</span>;
  return (
    <PricingRow name={name} facts={plural(rows.length, NOUNS[key] || "visit")} figure={figure} open={open} onToggle={() => setOpen(!open)}>
      <div className="pb-2 pr-8">
        {rows.slice(0, shown).map((row, i) => (
          <Link key={i} to={pageOf(row)} className="flex min-h-11 items-center justify-between gap-3 px-4 py-2 text-14 text-ink-primary no-underline hover:bg-[var(--surface-hover)] u-focus-ring">
            <span className="min-w-0"><span className="block font-medium">{row.name}</span><span className="block text-ink-secondary">{fromOf(key, row)}</span></span>
            <span className="u-nums shrink-0">{money(row.dollars)}</span>
          </Link>
        ))}
        {shown < rows.length && <div className="py-2 text-center"><Button variant="ghost" onClick={() => setShown(rows.length)}>Load</Button></div>}
      </div>
    </PricingRow>
  );
}

export default function MarginFindings({ lastPriceRequest }) {
  const [{ value, error }, setAnswer] = useState({});
  useEffect(() => {
    let current = true;
    lastPriceRequest.current // a price can still be on its way
      .then(() => adminFetch("/admin/job-costs/margins/findings"))
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(requestReason("", response.status)))))
      .then((next) => current && setAnswer({ value: next }))
      .catch(() => current && setAnswer({ error: true }));
    return () => { current = false; };
  }, [lastPriceRequest]);
  if (error) return <ActionFeedback error>The list to check did not load.</ActionFeedback>;
  if (!value?.findings.length) return null;
  return (
    <Card role="group" aria-label="To check" className="overflow-hidden">
      <p className="m-0 px-4 py-2 text-14 font-medium text-ink-secondary">To check</p>
      {value.findings.map((finding) => <Finding key={finding.key} finding={finding} />)}
    </Card>
  );
}
