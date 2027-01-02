// admin-ui-standard: v1
// Pricing > Margins: what each service should keep beside what it made (PlannedMargins.jsx), the office bills of a month, and what the
// free visits cost. There "Yours" is the owner's own cost cards, "Buyer" is a hired technician. Read when it opens
// (server/services/planned-margins.js, real-margins.js). Changes nothing.
import { useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ActionFeedback, Button, Card, Select, cn } from "../../components/ui";
import { BarRows, ChartSlides, Exhibit } from "../../components/dashboard/exhibits";
import { BesideProductPhoto } from "../../components/ProductPhoto";
import PricingRow from "../../components/admin/PricingRow";
import { day, longMonth } from "../../components/dashboard/slide-parts";
import useKeptRead from "../../hooks/useKeptRead";
import { adminFetch } from "../../lib/adminFetch";
import MarginTrend from "./MarginTrend";
import PlannedMargins, { UnderPlan } from "./PlannedMargins";
import { afterOffice, money, plural, problem, shortProduct } from "./margin-heads";
import { requestReason } from "../../lib/requestReason";

const PERIODS = [[3, "3 months"], [12, "12 months"]];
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

function Costs({ service: { yours, buyer, products, other, fees, feesUnknown, visits, onJobMinutes, trips, trackedTrips } }) {
  const show = (basis, part) => basis && (basis[part] == null ? "No time" : money(basis[part]));
  const both = (part) => ({ yours: show(yours, part), buyer: show(buyer, part) });
  return (
    <div>
      <CostLine name="Labor" from={`${hours(onJobMinutes)} on the job`} {...both("labor")} />
      <CostLine name="Driving" from={`${trackedTrips} of ${plural(trips, "trip")} tracked`} {...both("drive")} />
      <CostLine name="Van" yours={yours && money(yours.van)} buyer="In labor" />
      <CostLine name="Products" yours={money(products)} buyer={money(products)} />
      {other !== 0 && <CostLine name="Other bills" yours={money(other)} buyer={money(other)} />}
      {Boolean(fees || feesUnknown) && <CostLine name="Payment fees" from={feesUnknown > 0 && `Not known on ${feesUnknown} of ${plural(visits, "visit")}`} yours={money(fees)} buyer={money(fees)} />}
      <CostLine name="Contribution profit" strong {...both("kept")} />
      <CostLine name="Contribution profit an hour" {...both("keptPerHour")} />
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
      <CostLine name="Measured" {...share((pct) => pct)} />
      <CostLine name="Estimated" {...share((pct) => 100 - pct)} />
      {noProducts > 0 && <CostLine name="Missing products" from={missing(noProducts)} />}
      {noTime > 0 && <CostLine name="Missing time" from={missing(noTime)} />}
    </div>
  );
}

/** What the planned drive would cost for these visits, beside what they did, at the buyer's rate. */
function BesidePlan({ service: { trips, plan, buyer }, driveMinutes }) {
  if (!trips) return null;
  return (
    <div>
      <Heads columns={["Target", "Actual"]}>Against target</Heads>
      <CostLine name="Driving" from={`${driveMinutes} minutes a trip`} yours={money(plan.drive)} buyer={money(buyer.drive)} />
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
  return <VisitsRow name={service.name} visits={service}><Details service={service} driveMinutes={driveMinutes} /></VisitsRow>;
}

/** What the ad platforms charged. It stays off the services: a charge names none. */
function Ads({ ads, billed }) {
  const [open, setOpen] = useState(false);
  const spent = ads.reduce((sum, ad) => sum + ad.spend, 0);
  const share = billed > 0 && spent > 0 && (spent / billed) * 100;
  const figure = <span className="u-nums shrink-0 text-16 font-semibold text-ink-primary">{money(spent)}</span>;
  if (!spent) return null;
  return (
    <Card className="max-w-[720px] overflow-hidden">
      <PricingRow name="Ads" facts={share && `${share < 1 ? "Under 1" : Math.round(share)}% of revenue`} open={open} onToggle={() => setOpen(!open)} figure={figure}>
        <div className="pb-4 pl-4 pr-12">
          {ads.map(({ name, spend }) => <div key={name} className="flex justify-between gap-3 py-1 text-14 text-ink-primary"><span>{name}</span><span className="u-nums">{cents(spend)}</span></div>)}
        </div>
      </PricingRow>
    </Card>
  );
}

/** Paid hours with no work in them. They are in no service. Not known is said as it is, never as $0. */
function EmptyTime({ time: { reason, paidHours, emptyHours, cost } }) {
  return (
    <Card role="group" aria-label="Empty paid time" className="flex max-w-[720px] items-center justify-between gap-3 py-3 pl-4 pr-12">
      <span>
        <span className="block text-16 font-medium text-ink-primary">Empty paid time</span>
        <span className="u-nums mt-1 block text-14 text-ink-secondary">{reason || `${Math.round(emptyHours)} of ${plural(Math.round(paidHours), "paid hour")}`}</span>
      </span>
      {reason ? <span className="shrink-0 text-14 text-ink-secondary">Not known</span> : <span className="u-nums shrink-0 text-16 font-semibold text-ink-primary">{money(cost)}</span>}
    </Card>
  );
}

/** What the vans used beside the target on their cost cards. For information: the hour of every visit already carries it. */
function Van({ van: { since, miles, gas, upkeep, target }, buyerRate }) {
  const [open, setOpen] = useState(false);
  if (!miles && !gas && !upkeep) return null;
  const centsAMile = (dollars) => `${(dollars * 100).toFixed(1)}¢`;
  const line = (name, goal, spent) => <div key={name} className={cn(COLUMNS, "py-1 text-14 text-ink-primary")}><span>{name}</span><span className="u-nums text-right">{target ? centsAMile(goal) : "–"}</span><span className="u-nums text-right">{miles ? centsAMile(spent / miles) : "–"}</span></div>;
  const facts = `${since ? `Since ${day(since)}. ` : ""}Already in the $${buyerRate} hour`;
  return (
    <Card role="group" aria-label="Gas and van upkeep" className="max-w-[720px] overflow-hidden">
      <PricingRow name="Gas and van upkeep" facts={facts} open={open} onToggle={() => setOpen(!open)} figure={<span className="u-nums shrink-0 text-16 font-semibold text-ink-primary">{money(gas + upkeep)}</span>}>
        <div className="pb-4">
          <Heads columns={["Target", "Actual"]}>{miles ? `A mile, over ${plural(miles, "mile")}${since ? ` since ${day(since)}` : ""}` : "No miles logged"}</Heads>
          {line("Gas", target?.gas, gas)}
          {line("Upkeep", target?.upkeep, upkeep)}
          {line("Total", target?.gas + target?.upkeep, gas + upkeep)}
        </div>
      </PricingRow>
    </Card>
  );
}

function FreeVisits({ rows: all, driveMinutes }) {
  const rows = all.filter(({ visits }) => visits > 0);
  if (!rows.length) return null;
  return (
    <Card role="group" aria-label="Callbacks and assessments" className="max-w-[720px] overflow-hidden">
      <Heads>Callbacks and assessments</Heads>
      {rows.map((service) => <FreeRow key={service.key} service={service} driveMinutes={driveMinutes} />)}
    </Card>
  );
}

function Margins({ value, months, old }) {
  const office = value.office && afterOffice(value.office);
  const charts = [<UnderPlan key="under" services={value.planned} months={months} />, office && <Exhibit key="office" headline={office}><BarRows rows={office.rows} /></Exhibit>];
  return (
    <div aria-busy={old} className={cn("space-y-5", old && "opacity-60")}>
      {!value.reconciled && <ActionFeedback error>These services do not add up to the job costs.</ActionFeedback>}
      {value.leftOut > 0 && <p className="m-0 text-14 text-ink-secondary">{plural(value.leftOut, "finished visit")} without costs {value.leftOut === 1 ? "is" : "are"} not counted here.</p>}
      <ChartSlides label="Margins">
        <MarginTrend />
        {office?.bad ? charts.reverse() : charts}
      </ChartSlides>
      <PlannedMargins services={value.planned} target={value.targetPct} />
      {value.emptyTime && <EmptyTime time={value.emptyTime} />}
      {value.van && <Van van={value.van} buyerRate={value.buyerRate} />}
      <Ads ads={value.ads} billed={value.total.billed} />
      <FreeVisits rows={value.free} driveMinutes={value.plannedDriveMinutes} />
    </div>
  );
}

const readMargins = (months) => adminFetch(`/admin/job-costs/margins?months=${months}`)
  .then((response) => (response.ok ? response.json() : Promise.reject(Object.assign(new Error(requestReason("", response.status)), { status: response.status }))));

export default function RealMargins({ lastPriceRequest }) {
  const [months, setMonths] = useState(PERIODS[0][0]);
  // The last copy of each period shows first. A price can still be on its way, so the read waits for it.
  const { value: own, fresh, error, reread } = useKeptRead(`pricing:margins:${months}`, () => lastPriceRequest.current.then(() => readMargins(months)), { anyWidth: true });
  // A period with no copy yet: the figures on screen stay, under their own period's name, until its own are in.
  const shown = useRef(null);
  if (own) shown.current = { value: own, period: months };
  const { value, period } = (!error || own) && shown.current ? shown.current : { period: months };
  const [read, asked] = [`${period}:${fresh}`, `${months}:true`]; // unlike while newer figures are on their way
  return (
    <div className={cn("space-y-5", !value && !error && "min-h-[1600px]")}>
      <div className="w-[132px]"><Select data-swipe-free className="waves-ice-select" aria-label="Time" value={period} onChange={(event) => setMonths(Number(event.target.value))}>{PERIODS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}</Select></div>
      {error && <div className="space-y-3"><ActionFeedback error>The margins did not load.</ActionFeedback><Button onClick={reread}>Retry</Button></div>}
      {!value && !error && <ActionFeedback className="min-h-20">Loading margins…</ActionFeedback>}
      {value && <Margins value={value} months={Number(read.split(":")[0])} old={read !== asked} />}
    </div>
  );
}
