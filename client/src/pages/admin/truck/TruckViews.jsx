// admin-ui-standard: v1
// One truck, the same for its technician and for the office. Stock is never red.
import { Check, KeyRound, Wrench } from 'lucide-react';
import { Badge, Button, Card, buttonStyles, cn, useUiDensity } from '../../../components/ui';
import { Icon, ProductPicture, Section, gearPicture } from '../../../components/schedule/SlideParts';
import { Slide } from '../../../components/schedule/SlideRow';
import SegmentBar from '../../../components/schedule/SegmentBar';
import { OrderControl, segmentsLeft } from '../../../components/schedule/StockOrderRow';
import { useStockOrders } from '../../../components/schedule/StockOrders';
import CountControl from './CountControl';
import TankCard from './TankCard';
import StopSlide from './StopSlide';
import { CHARGED, amountText } from './truckDay';
import '../../../components/schedule/phoneSchedule.css';

const things = (n) => `${n} ${n === 1 ? 'thing' : 'things'}`;
// `open`: nothing is short, and not every check could answer, so it does not say Ready.
export function StateTag({ state, short, long = false }) {
  if (state === 'short') return <Badge tone="warn" className="shrink-0">{`Short ${long ? things(short) : short}`}</Badge>;
  if (state === 'checking') return <span className="shrink-0 text-ink-secondary">Checking</span>;
  if (state !== 'ready') return null;
  return <span className="flex shrink-0 items-center gap-1 text-zinc-700"><Check size={16} aria-hidden="true" />Ready</span>;
}

// The page says names, not sentences (owner 2026-12-24): an amount goes in parentheses after its name.
const withAmount = (product) => [product.name, amountText(product) && `(${amountText(product).replace(/ /g, '\u00a0')})`].filter(Boolean).join(' ');

// What the day's visits are low on: out, not enough for them, or not enough for the week's. Once each, and not again under Load.
function LowSlide({ item, name, isAdmin, stockOrders, count }) {
  const state = stockOrders.stateOf(item);
  return (
    <Slide picture={<ProductPicture productId={item.productId} />} name={name} error={state.error}
      url={isAdmin ? `/admin/inventory?tab=products&productId=${encodeURIComponent(item.productId)}` : null}
      bar={<SegmentBar filled={segmentsLeft(item.share)} />} note={state.order?.request ? null : state.order?.onList}>
      <OrderControl item={item} state={state} stockOrders={stockOrders} />
      {count}
    </Slide>
  );
}

// Something low that was never counted on this truck is under neither Load nor Stock, so its first Count is here.
function Low({ row, isAdmin, onCounted }) {
  const stockOrders = useStockOrders();
  const uses = new Map(row.products.map((product) => [product.productId, product]));
  const firstCount = (use) => use && row.onTruck?.every((item) => item.productId !== use.productId) && <CountControl item={{ productId: use.productId, name: use.name, unit: use.unit }} row={row} onSaved={onCounted} />;
  return <Section title="Low">{row.stock.map((item) => <LowSlide key={item.productId} item={item} name={withAmount(uses.get(item.productId) || { name: item.name })} isAdmin={isAdmin} stockOrders={stockOrders} count={firstCount(uses.get(item.productId))} />)}</Section>;
}

const customerText = (customer) => customer?.customerPhone
  && `/admin/communications?phone=${encodeURIComponent(customer.customerPhone)}${customer.customerId ? `&customerId=${encodeURIComponent(customer.customerId)}` : ''}&action=sms#tab=sms`;

function GateTile({ stop, isAdmin }) {
  const density = useUiDensity();
  const href = isAdmin && customerText(stop.customer);
  return (
    <Slide picture={<Icon of={KeyRound} />} name={`Gate code (${stop.customer.customerName || `stop ${stop.number}`})`}>
      {href && <a href={href} aria-label={`Text ${stop.customer.customerName || 'customer'}`} className={buttonStyles({ variant: 'primary', density, className: 'box-border justify-center no-underline' })}>Text</a>}
    </Slide>
  );
}

// The evening before, a battery is something to charge. A sprayer says the water to fill.
function gearName({ key, name, gallons }, later) {
  if (later && CHARGED.has(key)) return `Charge the ${name}`;
  return gallons ? `${name} (${gallons}\u00a0gal of water)` : name;
}
const notMeasured = ({ lawnsNotMeasured: n }) => (n ? `${n} ${n === 1 ? 'lawn' : 'lawns'} not measured` : null);

// Gas when it is low and a store with an order waiting, then what the day is low on (owner 2026-12-24).
export function TruckFirst({ row, isAdmin, plan }) {
  return (
    <>
      {row.errands.length > 0 && <Section title="Stops">{row.errands.map((errand) => <StopSlide key={errand.key} errand={errand} technicianId={row.technicianId} plan={plan} />)}</Section>}
      {row.stock.length > 0 && <Low row={row} isAdmin={isAdmin} onCounted={plan.onChange} />}
    </>
  );
}

// `onTruck` is null when a count has no truck, or no day, to belong to.
function ProductSection({ title, items, row, onCounted }) {
  if (!items?.length) return null;
  const known = new Map((row.onTruck || []).map((item) => [item.productId, item]));
  return (
    <Section title={title}>
      {items.map((item) => (
        <Slide key={item.productId} picture={<ProductPicture productId={item.productId} />} name={withAmount(item)}>
          {row.onTruck && <CountControl item={known.get(item.productId) || { productId: item.productId, name: item.name, unit: item.unit }} row={row} onSaved={onCounted} />}
        </Slide>
      ))}
    </Section>
  );
}

// What a truck began with when the second one started is the whole company's list, so those wait for a visit that uses one.
const stockShown = (row) => row.onTruck?.filter((item) => !item.fromStart || row.products.some(({ productId }) => productId === item.productId));

// Then what is missing, what to bring, what to load and what is on the truck already.
export function TruckNeeds({ row, isAdmin, later, onCounted }) {
  return (
    <>
      {!row.stops.length && !row.errands.length && <div className="text-ink-secondary">No stops.</div>}
      {row.tools.length + row.gates.length > 0 && (
        <Section title="Missing">
          {row.tools.map((tool) => <Slide key={tool} picture={<Icon of={Wrench} />} name={tool} />)}
          {row.gates.map((stop) => <GateTile key={stop.key} stop={stop} isAdmin={isAdmin} />)}
        </Section>
      )}
      {row.tanks?.map((tank, index) => <TankCard key={`${row.technicianId} ${tank.key}`} title={row.tanks.length > 1 ? `Tank ${index + 1}` : 'Tank'} tank={tank} later={later} note={index ? null : notMeasured(row)} />)}
      {row.bring.length > 0 && <Section title="Bring">{row.bring.map((item) => <Slide key={item.key} picture={gearPicture(item)} name={gearName(item, later)} note={notMeasured(item) || item.note || item.flow} />)}</Section>}
      <ProductSection title="Load" items={row.load} row={row} onCounted={onCounted} />
      <ProductSection title="Stock" items={stockShown(row)?.map((item) => ({ ...item, need: item.amount }))} row={row} onCounted={onCounted} />
    </>
  );
}

export function TruckList({ rows, selectedId, onSelect }) {
  return (
    <Card className="overflow-hidden">
      <ul className="m-0 list-none p-0" aria-label="Trucks">
        {rows.map((row) => (
          <li key={row.technicianId} className="border-t border-hairline border-zinc-200 first:border-t-0">
            <Button variant="ghost" aria-current={row.technicianId === selectedId ? 'true' : undefined} onClick={() => onSelect(row.technicianId)}
              className={cn('!block !h-auto w-full !rounded-none !border-0 !px-4 !py-3 !text-left !font-normal', row.technicianId === selectedId && '!bg-[var(--waves-ice)]')}>
              <span className="flex items-start justify-between gap-3">
                <span className="min-w-0">
                  <span className="block break-words font-semibold text-zinc-900">{truckName(row)}</span>
                  {!row.stops.length && <span className="block text-ink-secondary">No stops</span>}
                </span>
                <StateTag state={row.state} short={row.short} long />
              </span>
            </Button>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export const truckName = (row) => [row.name, row.truck?.name].filter(Boolean).join(', ');
