// admin-ui-standard: v1
// Pricing > Margins: what each service should keep beside what it made (PlannedMargins.jsx), the office bills of a month, and what the
// free visits cost. There "Yours" is the owner's own cost cards, "Buyer" is a hired technician. Read when it opens
// (server/services/planned-margins.js, real-margins.js). Changes nothing.
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ActionFeedback, Button, Card, Select, cn } from "../../components/ui";
import { BarRows, ChartSlides, Exhibit } from "../../components/dashboard/exhibits";
import { BesideProductPhoto } from "../../components/ProductPhoto";
import PricingRow from "../../components/admin/PricingRow";
import { day, longMonth } from "../../components/dashboard/slide-parts";
import { adminFetch } from "../../lib/adminFetch";
import PlannedMargins, { UnderPlan } from "./PlannedMargins";
import { afterOffice, money, plural, problem, shortProduct } from "./margin-heads";
import { requestReason } from "../../lib/requestReason";

const PERIODS = [[12, "12 months"], [3, "3 months"]];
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

function Costs({ service: { yours, buyer, products, other, onJobMinutes, trips, trackedTrips } }) {
  const show = (basis, part) => basis && (basis[part] == null ? "No time" : money(basis[part]));
  const both = (part) => ({ yours: show(yours, part), buyer: show(buyer, part) });
  return (
    <div>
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
      <CostLine name="Measured" from="Tracked time and drives, logged products, bills" {...share((pct) => pct)} />
      <CostLine name="Estimated" from="Standard minutes, untracked drives" {...share((pct) => 100 - pct)} />
      {noProducts > 0 && <CostLine name="Missing products" from={missing(noProducts)} />}
      {noTime > 0 && <CostLine name="Missing time" from={missing(noTime)} />}
    </div>
  );
}

/** What the 10-minute drive would cost for these visits, beside what they did, at the buyer's rate. */
function BesidePlan({ service: { trips, plan, buyer }, driveMinutes }) {
  if (!trips) return null;
  return (
    <div>
      <Heads columns={["Plan", "Real"]}>Against today&apos;s plan</Heads>
      <CostLine name="Driving" from={`${driveMinutes} minutes a trip planned`} yours={money(plan.drive)} buyer={money(buyer.drive)} />
    </div>
  );
}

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

function Details({ service, driveMinutes }) {
  return (
    <div className="space-y-4 pb-4">
      <div><Costs service={service} /><Basis service={service} /><BesidePlan service={service} driveMinutes={driveMinutes} /><Products lines={service.productLines} /></div>
      <div>{service.months.map((month) => <VisitsRow key={month.month} name={longMonth(`${month.month}-01`)} visits={month}><Costs service={month} /><Basis service={month} /><BesidePlan service={month} driveMinutes={driveMinutes} /><Products lines={month.productLines} /></VisitsRow>)}</div>
      <div className="flex gap-6 px-4 text-14">
        <Link className={LINK} to="/admin/dispatch?tab=protocols&view=pest">SOP</Link>
        <Link className={LINK} to="/admin/inventory?tab=price-match">Price match</Link>
      </div>
    </div>
  );
}

const Figure = ({ service: { yours, buyer } }) => (
  <span className="u-nums grid shrink-0 grid-cols-[54px_54px] gap-x-1 text-right text-16 font-semibold text-ink-primary"><span>{yours && money(yours.cost)}</span><span>{buyer && money(buyer.cost)}</span></span>
);

/** Some free visits as one row, a kind's or one month's of it: what is missing, and both costs. A tap opens them. */
function VisitsRow({ name, visits: some, children }) {
  const [open, setOpen] = useState(false);
  const wrong = problem(some);
  const facts = <>
    <span className="block whitespace-nowrap">{plural(some.visits, "visit")}</span>
    {wrong && <span className={cn("block", wrong.alert && "text-alert-fg")}>{wrong.text}</span>}
  </>;
  return <PricingRow name={name} facts={facts} open={open} onToggle={() => setOpen(!open)} figure={<Figure service={some} />}>{children}</PricingRow>;
}

function FreeRow({ service, driveMinutes }) {
  const { name, visits } = service;
  if (!visits) return <div className="px-4 py-3"><span className="block text-16 font-medium text-ink-primary">{name}</span><span className="mt-1 block text-14 text-ink-secondary">No costed visits</span></div>;
  return <VisitsRow name={name} visits={service}><Details service={service} driveMinutes={driveMinutes} /></VisitsRow>;
}

/** What the ad platforms charged. It stays off the services: a charge names none. */
function Ads({ ads, billed }) {
  const [open, setOpen] = useState(false);
  const spent = ads.reduce((sum, ad) => sum + ad.spend, 0);
  const share = billed > 0 && spent > 0 && (spent / billed) * 100;
  const figure = <span className="u-nums shrink-0 text-16 font-semibold text-ink-primary">{money(spent)}</span>;
  if (!spent) return <Card className="flex max-w-[720px] items-center justify-between py-3 pl-4 pr-12"><span className="text-16 font-medium text-ink-primary">Ads</span>{figure}</Card>;
  return (
    <Card className="max-w-[720px] overflow-hidden">
      <PricingRow name="Ads" facts={share && `${share < 1 ? "Under 1" : Math.round(share)}% of sales`} open={open} onToggle={() => setOpen(!open)} figure={figure}>
        <div className="pb-4 pl-4 pr-12">
          {ads.map(({ name, spend }) => <div key={name} className="flex justify-between gap-3 py-1 text-14 text-ink-primary"><span>{name}</span><span className="u-nums">{cents(spend)}</span></div>)}
        </div>
      </PricingRow>
    </Card>
  );
}

/** How many stops a month had, and what its GPS does not show. */
function stopFacts({ stops, untimed, noGps }) {
  if (stops == null) return "No GPS";
  return [plural(stops, "stop"), untimed > 0 && `${untimed} without a time`, noGps > 0 && `${plural(noGps, "work day")} without GPS`].filter(Boolean).join(", ");
}

/** The van's trips to SiteOne. They stay off the services. */
function StoreRuns({ siteOne }) {
  const [open, setOpen] = useState(false);
  const { stops, months, minutes, miles, yours, buyer, known } = siteOne;
  if (!months.length) return null;
  const blind = months.filter((month) => month.stops == null).length;
  const both = (from, part = "cost") => ({ yours: from.yours && money(from.yours[part]), buyer: from.buyer && money(from.buyer[part]) });
  const facts = known ? <><span className="block">{plural(stops, "stop")}</span>{blind > 0 && <span className="block">{plural(blind, "month")} without GPS</span>}</> : "No GPS";
  return (
    <Card role="group" aria-label="Store runs" className="max-w-[720px] overflow-hidden">
      <Heads>Store runs</Heads>
      <PricingRow name="SiteOne" facts={facts} open={open} onToggle={() => setOpen(!open)} figure={<Figure service={known ? siteOne : {}} />}>
        <div className="space-y-4 pb-4">
          {known && <div>
            <CostLine name="Labor" from={`${hours(minutes)} at the store`} {...both(siteOne, "labor")} />
            <CostLine name="Driving" from={plural(miles, "mile")} {...both(siteOne, "drive")} />
            <CostLine name="Van" from="Van cost card" yours={yours && money(yours.van)} buyer={buyer && "In labor"} />
          </div>}
          <div>{months.map((month) => <CostLine key={month.month} name={longMonth(`${month.month}-01`)} from={stopFacts(month)} {...both(month)} />)}</div>
        </div>
      </PricingRow>
    </Card>
  );
}

function FreeVisits({ rows, driveMinutes }) {
  return (
    <Card role="group" aria-label="Cost of free visits" className="max-w-[720px] overflow-hidden">
      <Heads>Cost of free visits</Heads>
      {rows.map((service) => <FreeRow key={service.key} service={service} driveMinutes={driveMinutes} />)}
    </Card>
  );
}

function Margins({ value, old }) {
  const office = value.office && afterOffice(value.office);
  return (
    <div aria-busy={old} className={cn("space-y-5", old && "opacity-60")}>
      {!value.reconciled && <ActionFeedback error>These services do not add up to the job costs.</ActionFeedback>}
      {value.leftOut > 0 && <p className="m-0 text-14 text-ink-secondary">{plural(value.leftOut, "finished visit")} without costs {value.leftOut === 1 ? "is" : "are"} not counted here.</p>}
      <ChartSlides label="Margins">
        <UnderPlan services={value.planned} />
        {office && <Exhibit headline={office}><BarRows rows={office.rows} /></Exhibit>}
      </ChartSlides>
      <PlannedMargins services={value.planned} target={value.targetPct} />
      <Ads ads={value.ads} billed={value.total.billed} />
      <StoreRuns siteOne={value.siteOne} />
      <FreeVisits rows={value.free} driveMinutes={value.plannedDriveMinutes} />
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
