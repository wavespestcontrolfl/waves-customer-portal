// admin-ui-standard: v1
// Pricing > Margins, the services: what a visit should keep, from the goals alone, beside what the visits made
// (server/services/planned-margins.js, margin-rows.js). Changes nothing.
import { useState } from "react";
import { Card, cn } from "../../components/ui";
import { BarRows, Exhibit } from "../../components/dashboard/exhibits";
import SmoothLine from "../../components/dashboard/SmoothLine";
import { BesideProductPhoto, ProductPhotoById } from "../../components/ProductPhoto";
import PricingRow from "../../components/admin/PricingRow";
import { longMonth } from "../../components/dashboard/slide-parts";
import { PLENTY, money, monthProduct, plannedProduct, plural, problem, underPlan } from "./margin-heads";
import { keptOf, lacking, marginRows, shortOf, whyUnder } from "./margin-groups";

const COLUMNS = "grid grid-cols-[minmax(0,1fr)_64px_64px] items-baseline gap-x-1 pl-4 pr-12"; // the arrow's room stays free, so figures line up
const cents = (n) => `${n < 0 ? "-" : ""}$${Math.abs(n).toFixed(2)}`;
const minutes = (n) => `${Math.round(n)} min`;
const monthName = (month) => longMonth(`2026-${String(month).padStart(2, "0")}-01`);

const Line = ({ name, should, made, strong }) => (
  <div className={cn(COLUMNS, "py-1 text-14 text-ink-primary", strong && "font-semibold")}>
    <span>{name}</span><span className="u-nums text-right">{should}</span><span className="u-nums text-right">{made}</span>
  </div>
);

/** How many of the visits lack something the line above it needs. Red from a third of them, or as told: a second visit is in the price of the first. */
function Count({ of, part, what, alert }) {
  if (!of?.[part]) return null;
  return <p className={cn("u-nums m-0 px-4 pb-1 text-14", (alert ?? of[part] * 3 >= of.visits) ? "text-alert-fg" : "text-ink-secondary")}>{`${of[part]} of ${of.visits} ${what}`}</p>;
}

function Costs({ should, made, trips }) {
  const both = (part, show) => ({ should: should && show(should[part]), made: made && show(made[part]) });
  return (
    <div>
      <Line name={trips > 1 ? "Price a visit" : "Price"} {...both("price", cents)} />
      <Count of={made} part="noGoal" what="without a lawn size or plan, not in Should" />
      <Count of={made} part="unbilled" what="visits billed $0" alert={!(trips > 1)} />
      <Line name="Time on site" {...both("minutes", minutes)} />
      <Count of={made} part="estimatedTime" what="estimated" alert={false} />
      <Count of={made} part="noTime" what="without time" />
      <Line name="Labor cost" {...both("labor", cents)} />
      <Line name="Drive time" {...both("driveMinutes", minutes)} />
      <Line name="Drive cost" {...both("drive", cents)} />
      <Line name="Products" {...both("products", cents)} />
      <Count of={made} part="noProducts" what="without products" />
      {made?.other > 0 && <Line name="Other bills" made={cents(made.other)} />}
      {made?.returns > 0 && <Line name={plural(made.returns, "free return")} made={cents(made.returnsCost)} />}
      {Boolean(made?.fees || made?.feesUnknown) && <Line name="Payment fees" made={cents(made.fees)} />}
      <Count of={made} part="feesUnknown" what="with a fee not known" alert={false} />
      <Line name="Kept" strong {...both("kept", cents)} />
      {made && <Line name="Visits" made={made.visits.toLocaleString("en-US")} />}
    </div>
  );
}

const amountOf = ({ amount, unit }) => `${amount.toLocaleString("en-US", { maximumFractionDigits: 3 })} ${(unit || "").replace("_", " ")}${unit === "tube" && amount !== 1 ? "s" : ""}`;

// A plan's product, so its cost stands under Should.
const Product = ({ product }) => (
  <div className={cn(COLUMNS, "py-2 text-14 text-ink-primary")}>
    <BesideProductPhoto productId={product.id}>
      <span className="block break-words font-medium">{plannedProduct(product.name)}</span>
      <span className="u-nums block text-ink-secondary">{amountOf(product)}</span>
    </BesideProductPhoto>
    <span className="u-nums self-center text-right">{cents(product.cost)}</span>
  </div>
);

// Red goes by the figure shown: 44.6 reads as 45% and is no miss of a 45% target.
const Percent = ({ value, target }) => <span className={cn("u-nums", Math.round(value) < target && "text-alert-fg")}>{`${Math.round(value)}%`}</span>;

const Month = ({ month: { month, items, products, minutes: spent, marginPct }, target }) => (
  <div className="flex items-center gap-3 py-2 pl-4 pr-12 text-14 text-ink-primary">
    <span className="flex w-[92px] shrink-0 flex-wrap gap-1">{items.map(({ id }) => <ProductPhotoById key={id} productId={id} size={44} />)}</span>
    <span className="min-w-0 flex-1">
      <span className="block font-medium">{monthName(month)}</span>
      <span className="block text-ink-secondary">{items.map(({ name }) => monthProduct(name)).join(", ")}</span>
      <span className="u-nums block text-ink-secondary">{`${cents(products)}, ${minutes(spent)}`}</span>
    </span>
    <span className="text-16 font-semibold"><Percent value={marginPct} target={target} /></span>
  </div>
);

function Months({ months, lawn, target }) {
  const low = months.reduce((least, month) => (month.marginPct < least.marginPct ? month : least));
  const text = ({ marginPct }) => `${Math.round(marginPct)}%`;
  const points = months.map((month) => ({ key: String(month.month), name: monthName(month.month), label: monthName(month.month).slice(0, 3), value: month.marginPct, text: text(month) }));
  return (
    <>
      <Exhibit card={false} className="px-4 pt-3" headline={{ say: `${monthName(low.month)} should keep the least, ${text(low)}`, sub: `Planned margin by month, ${lawn.toLocaleString("en-US")} sq ft lawn` }}>
        <SmoothLine label="Planned margin by month" points={points} />
      </Exhibit>
      <div>{months.map((month) => <Month key={month.month} month={month} target={target} />)}</div>
    </>
  );
}

const Made = ({ made, target }) => {
  if (!made?.visits) return <span className="text-14 font-normal text-ink-secondary">No visits</span>;
  const gap = lacking(made);
  return (
    <span>
      {gap ? <span className="text-14 font-normal text-alert-fg">{gap}</span> : <Percent value={made.marginPct} target={target} />}
      {made.visits < PLENTY && <span className="block text-14 font-normal text-ink-secondary">Few visits</span>}
    </span>
  );
};

const Figure = ({ service: { should, made, idle }, target }) => (
  <span className="grid shrink-0 grid-cols-[64px_64px] items-baseline gap-x-1 text-right text-16 font-semibold text-ink-primary">
    {should ? <Percent value={should.marginPct} target={target} /> : <span className="text-14 font-normal text-ink-secondary">No goal</span>}{idle ? <span /> : <Made made={made} target={target} />}
  </span>
);

/** The visits of a row and what they fell short, or what they kept where there is no goal. A plan has the goal price first. Red: why it has no goal, and a cost that a third of its visits lack. */
function Facts({ service, price }) {
  const { should, made, waiting } = service;
  const short = shortOf(service);
  const wrong = made && !lacking(made) && problem(made);
  const sum = (short && `${money(short)} short`) || (made && !should && !lacking(made) && `${money(keptOf(service))} kept`);
  return (
    <>
      {[price && should && money(should.price), made && plural(made.visits, "visit")].filter(Boolean).join(", ")}
      {sum && <>, <span className="whitespace-nowrap">{sum}</span></>}
      {waiting && <span className="block text-alert-fg">{waiting}</span>}
      {wrong?.alert && <span className="block text-alert-fg">{wrong.text}</span>}
    </>
  );
}

const Why = ({ why }) => why && <Exhibit card={false} className="px-4 pb-3 pt-3" headline={why}><BarRows rows={why.rows} /></Exhibit>;

/** The job a goal is for. The price is for the whole job, as it is sold. */
const Goal = ({ service: { should, size, trips = 1 } }) => should && size && <p className="u-nums m-0 px-4 pb-1 text-14 text-ink-secondary">{`Goal: ${money(should.price * trips)}, ${size}`}</p>;

function Service({ service, target }) {
  const { name, single, should, made, months, sampleLawn, items, trips = 1 } = service;
  const [open, setOpen] = useState(false);
  return (
    <PricingRow name={name} facts={<Facts service={service} price={!single} />} open={open} onToggle={() => setOpen(!open)} figure={<Figure service={service} target={target} />}>
      <div className="space-y-3 pb-4">
        {single && <Why why={whyUnder(service)} />}
        <Goal service={service} />
        <Costs should={should} made={made} trips={trips} />
        {months && <Months months={months} lawn={sampleLawn} target={target} />}
        {items?.length > 0 && <div>{items.map((product) => <Product key={product.id} product={product} />)}</div>}
      </div>
    </PricingRow>
  );
}

/** With no goal and no visit there is nothing to open. */
const Named = ({ service: { name, waiting } }) => (
  <div className="flex min-h-14 items-center gap-3 py-3 pl-4 pr-12 text-16 font-medium text-ink-primary"><span className="min-w-0 flex-1">{name}{waiting && <span className="mt-1 block text-14 font-normal text-alert-fg">{waiting}</span>}</span><span className="text-14 font-normal text-ink-secondary">No goal</span></div>
);

function Row({ service, target }) {
  if (service.lines) return <Lines service={service} target={target} />;
  return service.should || service.made ? <Service service={service} target={target} /> : <Named service={service} />;
}

/** A service with several plans: where its shortfall comes from, then each of them. */
function Lines({ service, target }) {
  const [open, setOpen] = useState(false);
  return (
    <PricingRow name={service.name} facts={<Facts service={service} />} open={open} onToggle={() => setOpen(!open)} figure={<Figure service={service} target={target} />}>
      <div className="border-b border-zinc-200 pb-4">
        <Why why={whyUnder(service)} />
        {service.lines.map((line) => <Row key={line.key} service={line} target={target} />)}
      </div>
    </PricingRow>
  );
}

/** The services nobody had in the time shown, in one row. */
function Idle({ services, target }) {
  const [open, setOpen] = useState(false);
  return (
    <PricingRow name="No visits" facts={plural(services.length, "service")} open={open} onToggle={() => setOpen(!open)}>
      {services.map((service) => <Row key={service.key} service={service} target={target} />)}
    </PricingRow>
  );
}

/** How far the visits stay under the goals, largest first. Null when none does. */
export function UnderPlan({ services }) {
  const head = underPlan(marginRows(services).rows);
  return head && <Exhibit headline={head}><BarRows rows={head.rows} /></Exhibit>;
}

export default function PlannedMargins({ services, target }) {
  const { rows, idle } = marginRows(services);
  return (
    <Card role="group" aria-label="Margin before office" className="max-w-[720px] overflow-hidden">
      <div className={cn(COLUMNS, "py-2 text-14 font-medium text-ink-secondary")}><span>Margin before office</span><span className="text-right">Should</span><span className="text-right">Made</span></div>
      {rows.map((service) => <Row key={service.key} service={service} target={target} />)}
      {idle.length > 0 && <Idle services={idle} target={target} />}
    </Card>
  );
}
