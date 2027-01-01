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
import { PLENTY, money, monthProduct, plannedProduct, plural, problem } from "./margin-heads";
import { lacking, marginRows, underPlan, whyUnder } from "./margin-groups";

const COLUMNS = "grid grid-cols-[minmax(0,1fr)_62px_80px] items-baseline gap-x-3 pl-4 pr-12"; // the arrow's room stays free, so figures line up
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

/** The visits that Actual is of, and how many more have no target to hold them to. */
const Visits = ({ made, outside, why = "lawn size or plan" }) => made && (
  <>
    <Line name={made.visits < PLENTY ? "Visits, low volume" : "Visits"} made={made.visits.toLocaleString("en-US")} />
    {outside > 0 && <p className="u-nums m-0 px-4 pb-1 text-14 text-ink-secondary">{`${outside} more without a ${why}`}</p>}
  </>
);

const Heads = ({ children }) => <div className={cn(COLUMNS, "py-2 text-14 font-medium text-ink-secondary")}><span className="whitespace-nowrap">{children}</span><span className="text-right">Target</span><span className="text-right">Actual</span></div>;

function Costs({ should, made, trips }) {
  const both = (part, show) => ({ should: should && show(should[part]), made: made && show(made[part]) });
  return (
    <div>
      <Heads>Average visit</Heads>
      <Line name="Revenue" {...both("price", cents)} />
      <Count of={made} part="noGoal" what="without a lawn size or plan" />
      <Count of={made} part="unbilled" what="visits billed $0" alert={!(trips > 1)} />
      <Line name="Time on site" {...both("minutes", minutes)} />
      <Count of={made} part="estimatedTime" what="estimated" alert={false} />
      <Count of={made} part="noTime" what="without time" />
      <Line name="Labor" {...both("labor", cents)} />
      <Line name="Drive time" {...both("driveMinutes", minutes)} />
      <Line name="Driving" {...both("drive", cents)} />
      <Line name="Products" {...both("products", cents)} />
      <Count of={made} part="noProducts" what="without products" />
      {made?.other > 0 && <Line name="Other bills" made={cents(made.other)} />}
      {made?.returns > 0 && <Line name={plural(made.returns, "callback")} made={cents(made.returnsCost)} />}
      {Boolean(made?.fees || made?.feesUnknown) && <Line name="Payment fees" made={cents(made.fees)} />}
      <Count of={made} part="feesUnknown" what="with a fee not known" alert={false} />
      <Line name="Contribution profit" strong {...both("kept", cents)} />
    </div>
  );
}

const amountOf = ({ amount, unit }) => `${amount.toLocaleString("en-US", { maximumFractionDigits: 3 })} ${(unit || "").replace("_", " ")}${unit === "tube" && amount !== 1 ? "s" : ""}`;

// A plan's product, so its cost stands under Target: 140px is the Actual column, its gap and the arrow's room.
const Product = ({ product }) => (
  <div className="flex items-center gap-3 py-2 pl-4 pr-[140px] text-14 text-ink-primary">
    <div className="min-w-0 flex-1"><BesideProductPhoto productId={product.id}>
      <span className="block break-words font-medium">{plannedProduct(product.name)}</span>
      <span className="u-nums block text-ink-secondary">{amountOf(product)}</span>
    </BesideProductPhoto></div>
    <span className="u-nums shrink-0">{cents(product.cost)}</span>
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
      <Exhibit card={false} className="px-4 pt-3" headline={{ say: `${monthName(low.month)} has the lowest target, ${text(low)}`, sub: `Target margin by month, ${lawn.toLocaleString("en-US")} sq ft lawn` }}>
        <SmoothLine label="Target margin by month" points={points} />
      </Exhibit>
      <div>{months.map((month) => <Month key={month.month} month={month} target={target} />)}</div>
    </>
  );
}

const Made = ({ made, target }) => {
  if (!made?.visits) return <span className="text-14 font-normal text-ink-secondary">No visits</span>;
  const gap = lacking(made);
  return gap ? <span className="text-14 font-normal text-alert-fg">{gap}</span> : <Percent value={made.marginPct} target={target} />;
};

/** Plans nobody had leave the target to each of them. */
const Figure = ({ service: { should, made, idle, lines }, target }) => (
  <span className="grid shrink-0 grid-cols-[62px_80px] items-baseline gap-x-3 whitespace-nowrap text-right text-16 font-medium text-ink-primary">
    {should ? <Percent value={should.marginPct} target={target} /> : <span className="text-14 font-normal text-ink-secondary">{lines && !made ? "" : "No target"}</span>}{idle ? <span /> : <Made made={made} target={target} />}
  </span>
);

/** What is wrong with a row, in red: why it has no target, and a cost that a third of its visits lack. */
function notesOf({ made, waiting }) {
  const wrong = made && !lacking(made) && problem(made);
  const red = [waiting, wrong?.alert && wrong.text].filter(Boolean);
  return red.length > 0 && red.map((line) => <span key={line} className="block text-alert-fg">{line}</span>);
}

const Why = ({ why }) => why && <Exhibit card={false} className="px-4 pb-3 pt-3" headline={why}><BarRows rows={why.rows} /></Exhibit>;

/** The job a target is for, with the price of the whole job where it takes more than one visit: the table has the price of one. */
const Goal = ({ service: { should, size, trips = 1 } }) => should && size && <p className="u-nums m-0 px-4 pb-1 text-14 text-ink-secondary">{`Target: ${trips > 1 ? `${money(should.price * trips)}, ` : ""}${size}`}</p>;

function Service({ service, target }) {
  const { name, label, single, should, made, months, sampleLawn, items, trips = 1 } = service;
  const [open, setOpen] = useState(false);
  return (
    <PricingRow name={label || name} facts={notesOf(service)} open={open} onToggle={() => setOpen(!open)} figure={<Figure service={service} target={target} />}>
      <div className="space-y-3 pb-4">
        {single && <Why why={whyUnder(service)} />}
        <div><Goal service={service} /><Visits made={made} outside={service.outside} /></div>
        <Costs should={should} made={made} trips={trips} />
        {months && <Months months={months} lawn={sampleLawn} target={target} />}
        {items?.length > 0 && <div>{items.map((product) => <Product key={product.id} product={product} />)}</div>}
      </div>
    </PricingRow>
  );
}

/** With no target and no visit there is nothing to open. */
const Named = ({ service, target }) => (
  <div className="flex min-h-14 items-center gap-3 py-3 pl-4 pr-12"><span className="min-w-0 flex-1 text-16 font-medium text-ink-primary">{service.label || service.name}{service.waiting && <span className="mt-1 block text-14 font-normal text-alert-fg">{service.waiting}</span>}</span><Figure service={service} target={target} /></div>
);

function Row({ service, target }) {
  if (service.lines) return <Lines service={service} target={target} />;
  return service.should || service.made ? <Service service={service} target={target} /> : <Named service={service} target={target} />;
}

/** A service with several plans: where its shortfall comes from, then each of them. Visits left out that are all of one plan are said here and not again on it. */
function Lines({ service, target }) {
  const [open, setOpen] = useState(false);
  const { outside, lines } = service;
  const only = outside > 0 && lines.find((line) => line.outside === outside);
  return (
    <PricingRow name={service.label || service.name} facts={notesOf(service)} open={open} onToggle={() => setOpen(!open)} figure={<Figure service={service} target={target} />}>
      <div className="border-b border-[color:var(--border-default)] pb-4">
        <Why why={whyUnder(service)} />
        <Visits made={service.made} outside={outside} why={only ? undefined : "target"} />
        {lines.map((line) => <Row key={line.key} service={line === only ? { ...line, outside: 0 } : line} target={target} />)}
      </div>
    </PricingRow>
  );
}

/** A heading with the total of its rows, and the rows. It opens nothing. */
function Group({ group: { name, rows, total }, target }) {
  return (
    <section aria-label={name} className="border-t border-[color:var(--border-default)] pb-1 [&>div:last-child_.border-b]:border-b-0">
      <div className={cn(COLUMNS, "pt-3 text-14 font-semibold text-ink-secondary")}>
        <h3 className="m-0 text-14 font-semibold">{name}</h3>
        <span className="text-right">{total && <Percent value={total.should.marginPct} target={target} />}</span>
        <span className="text-right">{total && <Made made={total.made} target={target} />}</span>
      </div>
      {rows.map((service) => <Row key={service.key} service={service} target={target} />)}
    </section>
  );
}

/** The services nobody had in the time shown, in one row. */
function Idle({ services, target }) {
  const [open, setOpen] = useState(false);
  return (
    <PricingRow name="No visits" open={open} onToggle={() => setOpen(!open)}>
      {services.map((service) => <Row key={service.key} service={service} target={target} />)}
    </PricingRow>
  );
}

/** How many dollars the visits stay under their targets, largest first. Null when none does. */
export function UnderPlan({ services, months }) {
  const head = underPlan(marginRows(services).rows, months);
  return head && <Exhibit headline={head}><BarRows rows={head.rows} /></Exhibit>;
}

export default function PlannedMargins({ services, target }) {
  const { groups, idle } = marginRows(services);
  return (
    <Card role="group" aria-label="Contribution margin" className="max-w-[720px] overflow-hidden">
      <Heads>Contribution margin</Heads>
      {groups.map((group) => <Group key={group.name} group={group} target={target} />)}
      {idle.length > 0 && <div className="border-t border-[color:var(--border-default)]"><Idle services={idle} target={target} /></div>}
    </Card>
  );
}
