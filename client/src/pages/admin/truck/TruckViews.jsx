// admin-ui-standard: v1
// One truck, the same for its technician and for the office. Stock is never red.
import ProductPhoto from '../../../components/ProductPhoto';
import { BatteryCharging, Check, Flashlight, Fuel, Hand, KeyRound, Package, SprayCan, Wrench } from 'lucide-react';
import { BrandLogo } from '../../../components/admin/BrandLogo';
import { Badge, Button, Card, CardBody, buttonStyles, cn, useUiDensity } from '../../../components/ui';
import SlideRow, { Slide } from '../../../components/schedule/SlideRow';
import SegmentBar from '../../../components/schedule/SegmentBar';
import { OrderControl, segmentsLeft } from '../../../components/schedule/StockOrderRow';
import { useStockOrders } from '../../../components/schedule/StockOrders';
import { useProductPhoto } from '../../../lib/productPhotos';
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

// Every block reads alike: its title, then one thing at a time.
const Section = ({ title, children }) => <Card><CardBody><SlideRow title={title}>{children}</SlideRow></CardBody></Card>;

// The page says names, not sentences (owner 2026-12-24): an amount goes in parentheses after its name.
const withAmount = (product) => [product.name, amountText(product) && `(${amountText(product).replace(/ /g, '\u00a0')})`].filter(Boolean).join(' ');

// What the day's visits are low on: out, not enough for them, or not enough for the week's. Once each, and not again under Load.
function LowSlide({ item, name, isAdmin, stockOrders }) {
  const state = stockOrders.stateOf(item);
  return (
    <Slide picture={<ProductPicture productId={item.productId} />} name={name} error={state.error}
      url={isAdmin ? `/admin/inventory?tab=products&productId=${encodeURIComponent(item.productId)}` : null}
      bar={<SegmentBar filled={segmentsLeft(item.share)} />} note={state.order?.request ? null : state.order?.onList}>
      <OrderControl item={item} state={state} stockOrders={stockOrders} />
    </Slide>
  );
}

function Low({ row, isAdmin }) {
  const stockOrders = useStockOrders();
  const uses = new Map(row.products.map((product) => [product.productId, product]));
  return <Section title="Low">{row.stock.map((item) => <LowSlide key={item.productId} item={item} name={withAmount(uses.get(item.productId) || { name: item.name })} isAdmin={isAdmin} stockOrders={stockOrders} />)}</Section>;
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

// What stands in for a picture we do not have yet.
const GEAR_ICONS = { flashlight: Flashlight, headlamp: Flashlight, gloves: Hand, milwaukee_batteries: BatteryCharging, backpack_sprayer: SprayCan, mist_blower: SprayCan, bg_sprayer: SprayCan, lawn_spray_gun: SprayCan };

const Icon = ({ of: Shape }) => <Shape size={44} aria-hidden="true" />;

function ProductPicture({ productId }) {
  const url = useProductPhoto(productId);
  return url ? <ProductPhoto url={url} size={96} /> : <Icon of={Package} />;
}

function ErrandTile({ errand }) {
  if (errand.key === 'gas') return <Slide picture={<Icon of={Fuel} />} name={`Get gas (${errand.gas}% left)`} />;
  return <Slide picture={<BrandLogo name={errand.store.name} website={errand.store.website} size="lg" />} name={`Stop at ${errand.store.name}`} />;
}

const gearPicture = ({ key, photo }) => {
  const url = photo || (key === 'flowzone_battery' ? '/brands/flowzone.jpg' : null);
  return url ? <ProductPhoto url={url} size={96} /> : <Icon of={GEAR_ICONS[key] || Wrench} />;
};
// The evening before, a battery is something to charge.
const gearName = ({ key, name }, later) => (later && CHARGED.has(key) ? `Charge the ${name}` : name);

// Gas when it is low and a store with an order waiting, then what the day is low on (owner 2026-12-24).
export function TruckFirst({ row, isAdmin }) {
  return (
    <>
      {row.errands.length > 0 && <Section title="Stops">{row.errands.map((errand) => <ErrandTile key={errand.key} errand={errand} />)}</Section>}
      {row.stock.length > 0 && <Low row={row} isAdmin={isAdmin} />}
    </>
  );
}

// Then what is missing, what to bring and what to load.
export function TruckNeeds({ row, isAdmin, later }) {
  const low = new Set(row.stock.map((item) => item.productId));
  const load = row.products.filter((product) => !low.has(product.productId));
  return (
    <>
      {!row.stops.length && <div className="text-ink-secondary">No stops.</div>}
      {row.tools.length + row.gates.length > 0 && (
        <Section title="Missing">
          {row.tools.map((tool) => <Slide key={tool} picture={<Icon of={Wrench} />} name={tool} />)}
          {row.gates.map((stop) => <GateTile key={stop.key} stop={stop} isAdmin={isAdmin} />)}
        </Section>
      )}
      {row.bring.length > 0 && <Section title="Bring">{row.bring.map((item) => <Slide key={item.key} picture={gearPicture(item)} name={gearName(item, later)} />)}</Section>}
      {load.length > 0 && <Section title="Load">{load.map((product) => <Slide key={product.productId} picture={<ProductPicture productId={product.productId} />} name={withAmount(product)} />)}</Section>}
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
