// admin-ui-standard: v1
// Pricing > Margins > Customers: what each customer keeps in a year, all services together, and who is under the target.
// Finished visits at what they cost a buyer, booked ones at plan (server/services/customer-margins.js). Changes nothing.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ActionFeedback, Button, Card, Select, cn } from "../../components/ui";
import PricingRow from "../../components/admin/PricingRow";
import { etDateString } from "../../lib/timezone";
import { adminFetch } from "../../lib/adminFetch";
import { money, plural } from "./margin-heads";
import { requestReason } from "../../lib/requestReason";

const SHOWN = 10;
const percent = ({ billed, marginPct }) => (billed > 0 ? `${Math.round(marginPct)}%` : "No bill");
const factsOf = ({ visits, billed }) => `${plural(visits, "visit")}, ${money(billed)} revenue`;

function Line({ name, from, value, strong }) {
  return (
    <div className={cn("flex items-baseline justify-between gap-3 px-4 py-1 text-14", strong && "font-semibold")}>
      <span className="min-w-0"><span className="text-ink-primary">{name}</span>{from && <span className="u-nums block font-normal text-ink-secondary">{from}</span>}</span>
      <span className="u-nums shrink-0">{value}</span>
    </div>
  );
}

function Customer({ customer, targetPct }) {
  const [open, setOpen] = useState(false);
  const { id, name, services, cost, kept, discounts, short, ahead } = customer;
  const figure = <span className="u-nums shrink-0 text-16 font-semibold text-ink-primary">{percent(customer)}</span>;
  return (
    <PricingRow name={name} facts={factsOf(customer)} figure={figure} open={open} onToggle={() => setOpen(!open)}>
      <div className="pb-3 pr-8">
        {services.map((service) => <Line key={service.key} name={service.name} from={factsOf(service)} value={percent(service)} />)}
        <Line name="Cost" from={ahead > 0 ? `${plural(ahead, "booked visit")} at plan` : undefined} value={money(cost)} />
        <Line name="Contribution profit" strong value={money(kept)} />
        {discounts > 0 && <Line name="Discounts given" value={money(discounts)} />}
        <Line name={`To reach ${targetPct}%`} from="Same costs, higher bill" value={`${money(short)} more`} />
        <Link className="ml-4 inline-flex min-h-11 items-center text-14 text-ink-primary underline u-focus-ring" to={`/admin/customers?customerId=${encodeURIComponent(id)}`}>Customer</Link>
      </div>
    </PricingRow>
  );
}

function Under({ value: { under, targetPct } }) {
  const [shown, setShown] = useState(SHOWN);
  if (!under.length) return <ActionFeedback>{`No customer is under ${targetPct}%.`}</ActionFeedback>;
  return (
    <Card role="group" aria-label={`Under ${targetPct}%`} className="overflow-hidden">
      <p className="m-0 px-4 py-2 text-14 font-medium text-ink-secondary">{`Under ${targetPct}%, most dollars short first`}</p>
      {under.slice(0, shown).map((customer) => <Customer key={customer.id} customer={customer} targetPct={targetPct} />)}
      {shown < under.length && <div className="py-2 text-center"><Button variant="ghost" onClick={() => setShown(shown + SHOWN)}>Load</Button></div>}
    </Card>
  );
}

function Year({ value, old }) {
  const { total, customers, under, unbilled, targetPct } = value;
  return (
    <div aria-busy={old} className={cn("space-y-5", old && "opacity-60")}>
      <Card role="group" aria-label="All customers" className="py-3">
        <p className="m-0 px-4 pb-2 text-18 font-medium text-ink-primary">{`${under.length} of ${plural(customers, "customer")} under ${targetPct}%`}</p>
        <div className="max-w-[720px]">
          <Line name="Revenue" from={plural(total.visits, "visit")} value={money(total.billed)} />
          <Line name="Cost" from={total.ahead > 0 ? `${plural(total.ahead, "booked visit")} at plan, no callbacks` : "Labor, driving, products"} value={money(total.cost)} />
          <Line name="Contribution profit" strong from="Before office overhead" value={money(total.kept)} />
          <Line name="Discounts given" value={money(total.discounts)} />
          {unbilled.customers > 0 && <Line name="Never billed" from={`${plural(unbilled.customers, "customer")}, in the cost above`} value={money(unbilled.cost)} />}
        </div>
      </Card>
      <Under key={value.year} value={value} />
    </div>
  );
}

export default function CustomerMargins({ lastPriceRequest }) {
  const [thisYear] = useState(() => Number(etDateString().slice(0, 4)));
  const [year, setYear] = useState(thisYear);
  const [attempt, setAttempt] = useState(0);
  const [{ value, error, read }, setAnswer] = useState({});
  const asked = `${year}:${attempt}`;
  useEffect(() => {
    let current = true;
    lastPriceRequest.current // a price can still be on its way
      .then(() => adminFetch(`/admin/job-costs/margins/customers?year=${year}`))
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(requestReason("", response.status)))))
      .then((next) => current && setAnswer({ value: next, read: asked }))
      .catch(() => current && setAnswer({ error: true, read: asked }));
    return () => { current = false; };
  }, [asked, year, lastPriceRequest]);
  return (
    <div className="space-y-5">
      <div className="w-[132px]"><Select data-swipe-free className="waves-ice-select" aria-label="Year" value={year} onChange={(event) => setYear(Number(event.target.value))}>{[thisYear, thisYear + 1].map((one) => <option key={one} value={one}>{one}</option>)}</Select></div>
      {error && read === asked && <div className="space-y-3"><ActionFeedback error>The customers did not load.</ActionFeedback><Button onClick={() => setAttempt(attempt + 1)}>Retry</Button></div>}
      {!value && !error && <ActionFeedback className="min-h-20">Loading customers…</ActionFeedback>}
      {value && <Year value={value} old={read !== asked} />}
    </div>
  );
}
