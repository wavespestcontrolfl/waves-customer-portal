// admin-ui-standard: v1
// Pricing > Margins: what every service really makes, from its finished visits. "Yours" is the owner's own cost cards,
// "Buyer" is a hired technician. Read when it opens (server/services/real-margins.js). Changes nothing.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ActionFeedback, Button, Card, Select, cn } from "../../components/ui";
import { BarRows, ChartSlides, Exhibit } from "../../components/dashboard/exhibits";
import { BesideProductPhoto } from "../../components/ProductPhoto";
import PricingRow from "../../components/admin/PricingRow";
import { day } from "../../components/dashboard/slide-parts";
import { adminFetch } from "../../lib/adminFetch";
import { afterOffice, money, perHour, plural, sure, warnings } from "./margin-heads";

const PERIODS = [[3, "3 months"], [12, "12 months"]];
const SOPS = { lawn: "lawn", tree_shrub: "tree-shrub" };
const percent = (basis) => (basis?.marginPct == null ? "" : `${Math.round(basis.marginPct)}%`);
const hours = (minutes) => plural(Math.round(minutes / 60), "hour");
const cents = (n) => `$${n.toFixed(2)}`;

const COLUMNS = "grid grid-cols-[minmax(0,1fr)_64px_64px] items-baseline gap-x-2 px-4";
const HEADS = "text-14 font-medium text-ink-secondary";

// Every figure lines up under the closed row's, which has an arrow after it.
function Heads({ children }) {
  return <div className={cn(COLUMNS, HEADS, "py-2 pr-12")}><span>{children}</span><span className="text-right">Yours</span><span className="text-right">Buyer</span></div>;
}

function CostLine({ name, from, yours, buyer, strong }) {
  return (
    <div className={cn(COLUMNS, "pr-12 min-h-11 border-t border-hairline border-zinc-200 py-2 text-14", strong && "font-semibold")}>
      <span className="min-w-0"><span className="text-ink-primary">{name}</span>{from && <span className="block font-normal text-ink-secondary">{from}</span>}</span>
      <span className="u-nums text-right">{yours}</span>
      <span className="u-nums text-right">{buyer}</span>
    </div>
  );
}

function Costs({ service: { yours, buyer, billed, products, other, onJobMinutes, driveMinutes, trips, trackedTrips } }) {
  const both = (part) => ({ yours: yours && money(yours[part]), buyer: buyer && money(buyer[part]) });
  return (
    <div>
      <Heads />
      {billed > 0 && <CostLine name="Billed" yours={money(billed)} buyer={money(billed)} />}
      <CostLine name="Labor" from={`${hours(onJobMinutes)} on the job`} {...both("labor")} />
      <CostLine name="Driving" from={`${hours(driveMinutes)} and miles, ${trackedTrips} of ${plural(trips, "trip")} tracked`} {...both("drive")} />
      <CostLine name="Van" from="Van cost card" yours={yours && money(yours.van)} buyer="In labor" />
      <CostLine name="Products" from="Amounts logged, price that day" yours={money(products)} buyer={money(products)} />
      {other !== 0 && <CostLine name="Other" from="Bills tied to the visit" yours={money(other)} buyer={money(other)} />}
      <CostLine name="Kept" strong {...both("kept")} />
      <CostLine name="Kept an hour" {...both("keptPerHour")} />
    </div>
  );
}

const monthName = (month) => day(`${month}-01`, { day: undefined, month: "long" });

function Product({ product }) {
  const { id, name, cost, amounts, uses, unpriced, price, pack, previousPrice, priceDate } = product;
  const now = price == null ? "No price" : `${cents(price)}${pack ? ` for ${pack}` : ""}${previousPrice == null ? "" : `, was ${cents(previousPrice)}`}${priceDate ? `, checked ${day(priceDate)}` : ""}`;
  return (
    <Link to={`/admin/inventory?tab=products&productId=${encodeURIComponent(id)}`} className="block border-t border-hairline border-zinc-200 px-4 py-2 text-14 text-ink-primary no-underline hover:bg-[var(--surface-hover)] u-focus-ring">
      <BesideProductPhoto as="span" productId={id}>
        <span className="flex items-baseline justify-between gap-3"><span className="min-w-0 break-words font-medium">{name}</span><span className="u-nums">{cents(cost)}</span></span>
        <span className="u-nums block text-ink-secondary">{amounts.map(({ unit, amount }) => `${amount.toLocaleString("en-US")} ${unit.replace("_", " ")}`).join(" + ")}</span>
        {unpriced > 0 && <span className="u-nums block text-alert-fg">{`${unpriced} of ${plural(uses, "use")} had no price`}</span>}
        <span className={cn("u-nums block", price == null ? "text-alert-fg" : "text-ink-secondary")}>{now}</span>
      </BesideProductPhoto>
    </Link>
  );
}

function Details({ service }) {
  return (
    <div className="space-y-4 pb-4">
      <Costs service={service} />
      {service.billed > 0 && <div>
        <Heads>By month</Heads>
        {service.months.map((m) => <CostLine key={m.month} name={monthName(m.month)} from={`${plural(m.visits, "visit")}, ${money(m.billed)} billed`} yours={percent(m.yours)} buyer={percent(m.buyer)} />)}
      </div>}
      {service.productLines.length > 0 && <div>
        <div className={cn(HEADS, "px-4 py-2")}>Products</div>
        {service.productLines.map((product) => <Product key={product.id} product={product} />)}
      </div>}
      <div className="flex gap-6 px-4 text-14">
        <Link className="inline-flex min-h-11 items-center text-ink-primary underline u-focus-ring" to={`/admin/dispatch?tab=protocols&view=${SOPS[service.key] || "pest"}`}>SOP</Link>
        <Link className="inline-flex min-h-11 items-center text-ink-primary underline u-focus-ring" to="/admin/inventory?tab=price-match">Price match</Link>
      </div>
    </div>
  );
}

function ServiceRow({ service, free }) {
  const [open, setOpen] = useState(false);
  const { name, visits, billed, yours, buyer } = service;
  const show = (basis) => (free ? basis && money(basis.cost) : percent(basis));
  const facts = <>
    {visits > 0 && <span className="block">{plural(visits, "visit")}{billed > 0 && `, ${money(billed)} billed`}</span>}
    {warnings(service).map(({ text, alert }) => <span key={text} className={cn("block", alert && "text-alert-fg")}>{text}</span>)}
  </>;
  if (!visits) return <div className="px-4 py-3"><span className="block text-16 font-medium text-ink-primary">{name}</span><span className="mt-1 block text-14 text-ink-secondary">{facts}</span></div>;
  return (
    <PricingRow name={name} facts={facts} open={open} onToggle={() => setOpen(!open)}
      figure={<span className="u-nums grid shrink-0 grid-cols-[64px_64px] gap-x-2 text-right text-16 font-semibold text-ink-primary"><span>{show(yours)}</span><span>{show(buyer)}</span></span>}>
      <Details service={service} />
    </PricingRow>
  );
}

function Rows({ label, rows, free }) {
  return (
    <Card role="group" aria-label={label} className="divide-y divide-hairline divide-zinc-200 overflow-hidden">
      <Heads>{label}</Heads>
      {rows.map((service) => <ServiceRow key={service.key} service={service} free={free} />)}
    </Card>
  );
}

// Most kept an hour first, as in the chart. One that cannot be judged comes after the others.
const byKept = (a, b) => sure(b) - sure(a) || (b.buyer?.keptPerHour ?? -Infinity) - (a.buyer?.keptPerHour ?? -Infinity);

function Margins({ value, old }) {
  const hourly = perHour(value.services, value.buyerRate);
  const office = value.office && afterOffice(value.office);
  return (
    <div aria-busy={old} className={cn("space-y-5", old && "opacity-60")}>
      {!value.reconciled && <ActionFeedback error>These services do not add up to the job costs.</ActionFeedback>}
      <ChartSlides label="Margins">
        {hourly && <Exhibit headline={hourly}><BarRows rows={hourly.rows} /></Exhibit>}
        {office && <Exhibit headline={office}><BarRows rows={office.rows} /></Exhibit>}
      </ChartSlides>
      <Rows label="Margin before office" rows={[...value.services].sort(byKept)} />
      <Rows label="Cost of free visits" rows={value.free} free />
    </div>
  );
}

export default function RealMargins() {
  const [months, setMonths] = useState(PERIODS[0][0]);
  const [attempt, setAttempt] = useState(0);
  const [{ value, error, read }, setAnswer] = useState({});
  const asked = `${months}:${attempt}`;
  useEffect(() => {
    let current = true;
    adminFetch(`/admin/job-costs/margins?months=${months}`)
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`HTTP ${response.status}`))))
      .then((next) => current && setAnswer({ value: next, read: asked }))
      .catch(() => current && setAnswer({ error: true, read: asked }));
    return () => { current = false; };
  }, [asked, months]);
  return (
    <div className="space-y-5">
      <div className="w-[132px]"><Select data-swipe-free className="waves-ice-select" aria-label="Time" value={months} onChange={(event) => setMonths(Number(event.target.value))}>{PERIODS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</Select></div>
      {error && read === asked && <div className="space-y-3"><ActionFeedback error>The margins did not load.</ActionFeedback><Button onClick={() => setAttempt(attempt + 1)}>Retry</Button></div>}
      {!value && !error && <ActionFeedback className="min-h-20">Loading margins…</ActionFeedback>}
      {value && <Margins value={value} old={read !== asked} />}
    </div>
  );
}
