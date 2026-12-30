// admin-ui-standard: v1
// Pricing > Margins: what every service really makes, from its finished visits. "Yours" is the owner's own cost cards,
// "Buyer" is a hired technician. Read when it opens (server/services/real-margins.js). Changes nothing.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ActionFeedback, Button, Card, Select, cn } from "../../components/ui";
import { BarRows, ChartSlides, Exhibit } from "../../components/dashboard/exhibits";
import SmoothLine from "../../components/dashboard/SmoothLine";
import { BesideProductPhoto } from "../../components/ProductPhoto";
import PricingRow from "../../components/admin/PricingRow";
import { day, longMonth } from "../../components/dashboard/slide-parts";
import { adminFetch } from "../../lib/adminFetch";
import { afterOffice, money, perHour, byMonth, plural, problem, shortProduct, sure, tooFew } from "./margin-heads";
import { requestReason } from "../../lib/requestReason";

const PERIODS = [[3, "3 months"], [12, "12 months"]];
const SOPS = { lawn: "lawn", tree_shrub: "tree-shrub" };
const percent = (basis) => (basis?.marginPct == null ? "" : `${Math.round(basis.marginPct)}%`);
const hours = (minutes) => plural(Math.round(minutes / 60), "hour");
const cents = (n) => `$${n.toFixed(2)}`;

const COLUMNS = "grid grid-cols-[minmax(0,1fr)_54px_54px] items-baseline gap-x-1 pl-4 pr-12"; // the arrow's room stays free, so figures line up
const SHOWN = 5;

function Heads({ children, columns: [first, second] = ["Yours", "Buyer"] }) {
  return <div className={cn(COLUMNS, "py-2 text-14 font-medium text-ink-secondary")}><span>{children}</span><span className="text-right">{first}</span><span className="text-right">{second}</span></div>;
}

function CostLine({ name, from, yours, buyer, strong }) {
  return (
    <div className={cn(COLUMNS, "py-1 text-14", strong && "font-semibold")}>
      <span className="min-w-0"><span className="text-ink-primary">{name}</span>{from && <span className="block text-ink-secondary">{from}</span>}</span>
      <span className="u-nums text-right">{yours}</span>
      <span className="u-nums text-right">{buyer}</span>
    </div>
  );
}

function Costs({ service: { yours, buyer, billed, products, other, onJobMinutes, trips, trackedTrips } }) {
  const show = (basis, part) => basis && (basis[part] == null ? "No time" : money(basis[part]));
  const both = (part) => ({ yours: show(yours, part), buyer: show(buyer, part) });
  return (
    <div>
      {billed > 0 && <CostLine name="Billed" from="As booked in the job cost" yours={money(billed)} buyer={money(billed)} />}
      <CostLine name="Labor" from={`${hours(onJobMinutes)} on the job`} {...both("labor")} />
      <CostLine name="Driving" from={`${trackedTrips} of ${plural(trips, "trip")} tracked`} {...both("drive")} />
      <CostLine name="Van" from="Van cost card" yours={yours && money(yours.van)} buyer="In labor" />
      <CostLine name="Products" from="Amounts logged" yours={money(products)} buyer={money(products)} />
      {other !== 0 && <CostLine name="Other" from="Bills tied to the visit" yours={money(other)} buyer={money(other)} />}
      <CostLine name="Kept" strong {...both("kept")} />
      <CostLine name="Kept an hour" {...both("keptPerHour")} />
    </div>
  );
}

/** How much of the cost has a record behind it, and what has none at all. */
function Basis({ service: { visits, noProducts, noTime, yours, buyer } }) {
  const share = (of) => ({ yours: yours?.measuredPct == null ? "" : `${of(yours.measuredPct)}%`, buyer: buyer?.measuredPct == null ? "" : `${of(buyer.measuredPct)}%` });
  const missing = (count) => `${count} of ${plural(visits, "visit")}`;
  return (
    <div>
      <Heads>Where the costs come from</Heads>
      <CostLine name="Measured" from="Tracked drives, logged products, bills" {...share((pct) => pct)} />
      <CostLine name="Estimated" from="Standard minutes, untracked drives" {...share((pct) => 100 - pct)} />
      {noProducts > 0 && <CostLine name="Missing products" from={missing(noProducts)} />}
      {noTime > 0 && <CostLine name="Missing time" from={missing(noTime)} />}
    </div>
  );
}

/** What today's program and the 10-minute drive would cost for these visits, beside what they did, at the buyer's rate. */
function BesidePlan({ service: { visits, trips, plan, buyer }, driveMinutes }) {
  const { products } = plan;
  if (!trips && !products) return null;
  return (
    <div>
      <Heads columns={["Plan", "Real"]}>Against today&apos;s plan</Heads>
      {products && <>
        <PlanLine name={products.per1000 ? "Whole lawn" : "Planned products"} from={`${products.visits} of ${plural(visits, "visit")}${products.since ? `, since ${day(products.since)}` : ""}`} plan={products.planned == null ? "No price" : money(products.planned)} real={money(products.used.whole)} />
        {products.missing.length > 0 && <p className="m-0 px-4 text-14 text-alert-fg">{`No price: ${products.missing.map(shortProduct).join(", ")}`}</p>}
        {products.per1000 && <>
          <PlanLine name="Per 1,000 sq ft" plan={products.per1000.planned == null ? "" : cents(products.per1000.planned)} real={cents(products.per1000.whole)} />
          <PlanLine name="Only if found" from="Weeds, disease, insects" real={money(products.used.asNeeded)} />
        </>}
        {products.used.other > 0 && <PlanLine name="Not in the plan" real={money(products.used.other)} />}
        {products.per1000 && <PlanLine name="All per 1,000 sq ft" real={cents(products.per1000.all)} />}
      </>}
      {trips > 0 && <PlanLine name="Driving" from={`${driveMinutes} minutes a trip planned`} plan={money(plan.drive)} real={money(buyer.drive)} />}
    </div>
  );
}

const PlanLine = ({ name, from, plan, real }) => <CostLine name={name} from={from} yours={plan} buyer={real} />;

function priceNow({ price, pack, previousPrice, stale, priceDate }) {
  if (price == null) return "No price";
  const was = previousPrice == null ? "" : `, was ${cents(previousPrice)}`;
  return `${cents(price)}${pack ? ` for ${pack}` : ""}${was}${stale ? `, out of date${priceDate ? `, checked ${day(priceDate)}` : ""}` : ""}`;
}

function Product({ product }) {
  const { id, name, cost, amounts, uses, unpriced, price, stale } = product;
  return (
    <Link to={`/admin/inventory?tab=products&productId=${encodeURIComponent(id)}`} className="block px-4 py-2 text-14 text-ink-primary no-underline hover:bg-[var(--surface-hover)] u-focus-ring">
      <BesideProductPhoto as="span" productId={id}>
        <span className="flex items-baseline justify-between gap-3"><span className="min-w-0 break-words font-medium">{shortProduct(name)}</span><span className="u-nums">{cents(cost)}</span></span>
        <span className="u-nums block text-ink-secondary">{amounts.map(({ unit, amount }) => `${amount.toLocaleString("en-US", { maximumFractionDigits: amount < 1 ? 2 : 1 })} ${unit.replace("_", " ")}`).join(" + ")}</span>
        <span className={cn("u-nums block", price == null || stale ? "text-alert-fg" : "text-ink-secondary")}>{priceNow(product)}</span>
        {unpriced > 0 && <span className="u-nums block text-alert-fg">{`${unpriced} of ${plural(uses, "use")} cost $0`}</span>}
      </BesideProductPhoto>
    </Link>
  );
}

function Products({ lines }) {
  const [all, setAll] = useState(false);
  const shown = all ? lines : lines.slice(0, SHOWN);
  return (
    <div>
      {shown.map((product) => <Product key={product.id} product={product} />)}
      {shown.length < lines.length && <div className="py-2 text-center"><Button variant="ghost" onClick={() => setAll(true)}>Load</Button></div>}
    </div>
  );
}

const LINK = "inline-flex min-h-11 items-center text-ink-primary underline u-focus-ring";

function Details({ service, free, driveMinutes }) {
  const line = byMonth(service.months);
  return (
    <div className="space-y-4 pb-4">
      <div><Costs service={service} /><Basis service={service} /><BesidePlan service={service} driveMinutes={driveMinutes} /><Products lines={service.productLines} /></div>
      {line && <Exhibit card={false} className="px-4" headline={line}><SmoothLine label={line.sub} points={line.points} /></Exhibit>}
      <div>{service.months.map((month) => <VisitsRow key={month.month} name={longMonth(`${month.month}-01`)} visits={month} free={free}><Costs service={month} /><Basis service={month} /><BesidePlan service={month} driveMinutes={driveMinutes} /><Products lines={month.productLines} /></VisitsRow>)}</div>
      <div className="flex gap-6 px-4 text-14">
        <Link className={LINK} to={`/admin/dispatch?tab=protocols&view=${SOPS[service.key] || "pest"}`}>SOP</Link>
        <Link className={LINK} to="/admin/inventory?tab=price-match">Price match</Link>
      </div>
    </div>
  );
}

function Figure({ service, free }) {
  if (!free && tooFew(service)) return <span className="shrink-0 text-14 text-ink-secondary">Too few visits</span>;
  const show = (basis) => (free ? basis && money(basis.cost) : percent(basis));
  return <span className="u-nums grid shrink-0 grid-cols-[54px_54px] gap-x-1 text-right text-16 font-semibold text-ink-primary"><span>{show(service.yours)}</span><span>{show(service.buyer)}</span></span>;
}

/** Some visits as one row, a service's or one month's of it: what they billed, what is missing, both margins. A tap opens their costs. */
function VisitsRow({ name, visits: some, free, children }) {
  const [open, setOpen] = useState(false);
  const { visits, billed } = some;
  const wrong = problem(some);
  const facts = <>
    <span className="block whitespace-nowrap">{plural(visits, "visit")}{billed > 0 && `, ${money(billed)} billed`}</span>
    {wrong && <span className={cn("block", wrong.alert && "text-alert-fg")}>{wrong.text}</span>}
  </>;
  return <PricingRow name={name} facts={facts} open={open} onToggle={() => setOpen(!open)} figure={<Figure service={some} free={free} />}>{children}</PricingRow>;
}

function ServiceRow({ service, free, driveMinutes }) {
  const { name, visits } = service;
  if (!visits) return <div className="px-4 py-3"><span className="block text-16 font-medium text-ink-primary">{name}</span><span className="mt-1 block text-14 text-ink-secondary">No costed visits</span></div>;
  return <VisitsRow name={name} visits={service} free={free}><Details service={service} free={free} driveMinutes={driveMinutes} /></VisitsRow>;
}

function Rows({ label, rows, free, driveMinutes }) {
  return (
    <Card role="group" aria-label={label} className="overflow-hidden">
      <Heads>{label}</Heads>
      {rows.map((service) => <ServiceRow key={service.key} service={service} free={free} driveMinutes={driveMinutes} />)}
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
      {value.leftOut > 0 && <p className="m-0 text-14 text-ink-secondary">{plural(value.leftOut, "finished visit")} without costs {value.leftOut === 1 ? "is" : "are"} not counted here.</p>}
      <ChartSlides label="Margins">
        {hourly && <Exhibit headline={hourly}><BarRows rows={hourly.rows} /></Exhibit>}
        {office && <Exhibit headline={office}><BarRows rows={office.rows} /></Exhibit>}
      </ChartSlides>
      <Rows label="Margin before office" rows={[...value.services].sort(byKept)} driveMinutes={value.plannedDriveMinutes} />
      <Rows label="Cost of free visits" rows={value.free} free driveMinutes={value.plannedDriveMinutes} />
    </div>
  );
}

export default function RealMargins({ lastPriceRequest }) {
  const [months, setMonths] = useState(PERIODS[0][0]);
  const [attempt, setAttempt] = useState(0);
  const [{ value, error, read }, setAnswer] = useState({});
  const asked = `${months}:${attempt}`;
  useEffect(() => {
    let current = true;
    lastPriceRequest.current // a price can still be on its way
      .then(() => adminFetch(`/admin/job-costs/margins?months=${months}`))
      .then((response) => (response.ok ? response.json() : Promise.reject(new Error(requestReason("", response.status)))))
      .then((next) => current && setAnswer({ value: next, read: asked }))
      .catch(() => current && setAnswer({ error: true, read: asked }));
    return () => { current = false; };
  }, [asked, months, lastPriceRequest]);
  return (
    <div className="space-y-5">
      <div className="w-[132px]"><Select data-swipe-free className="waves-ice-select" aria-label="Time" value={months} onChange={(event) => setMonths(Number(event.target.value))}>{PERIODS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</Select></div>
      {error && read === asked && <div className="space-y-3"><ActionFeedback error>The margins did not load.</ActionFeedback><Button onClick={() => setAttempt(attempt + 1)}>Retry</Button></div>}
      {!value && !error && <ActionFeedback className="min-h-20">Loading margins…</ActionFeedback>}
      {value && <Margins value={value} old={read !== asked} />}
    </div>
  );
}
