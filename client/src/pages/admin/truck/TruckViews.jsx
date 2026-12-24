// admin-ui-standard: v1
// One truck, the same for its technician and for the office. Stock is never red.
import ProductPhoto, { ProductPhotoById } from '../../../components/ProductPhoto';
import { BatteryCharging, Check, Flashlight, Fuel, Hand, SprayCan, Wrench } from 'lucide-react';
import { BrandLogo } from '../../../components/admin/BrandLogo';
import { Badge, Button, Card, CardBody, buttonStyles, cn, useUiDensity } from '../../../components/ui';
import { ProductRow } from '../../../components/schedule/CartParts';
import SegmentBar from '../../../components/schedule/SegmentBar';
import { OrderControl, segmentsLeft } from '../../../components/schedule/StockOrderRow';
import { useStockOrders } from '../../../components/schedule/StockOrders';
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

// Every block reads alike: its question as the title, then rows with one action each.
function Section({ title, children }) {
  return (
    <Card>
      <CardBody>
        <h3 className="order-cart-title">{title}</h3>
        <ul className="m-0 list-none p-0">{children}</ul>
      </CardBody>
    </Card>
  );
}

// A name, and its action if there is one.
function PlainRow({ title, children }) {
  return (
    <li className="product-row">
      <div className="product-row-name">{title}</div>
      <div className="product-row-action">{children}</div>
    </li>
  );
}

// The page says names, not sentences (owner 2026-12-24): an amount goes in parentheses after its name.
const withAmount = (product) => [product.name, amountText(product) && `(${amountText(product)})`].filter(Boolean).join(' ');

// What a technician's own visits are low on, with its order button. The office has the whole list instead (OrderCart's LowGroup).
function LowRow({ item, stockOrders }) {
  const state = stockOrders.stateOf(item);
  return (
    <ProductRow photo={<ProductPhotoById productId={item.productId} size={64} />} name={item.name} error={state.error}
      bar={<SegmentBar filled={segmentsLeft(item.share)} />} note={state.order?.request ? null : state.order?.onList}>
      <OrderControl item={item} state={state} stockOrders={stockOrders} />
    </ProductRow>
  );
}

export function TechnicianLow({ row }) {
  const stockOrders = useStockOrders();
  if (!row.stock.length) return null;
  return <Section title="Running low">{row.stock.map((item) => <LowRow key={item.productId} item={item} stockOrders={stockOrders} />)}</Section>;
}

const customerText = (customer) => customer?.customerPhone
  && `/admin/communications?phone=${encodeURIComponent(customer.customerPhone)}${customer.customerId ? `&customerId=${encodeURIComponent(customer.customerId)}` : ''}&action=sms#tab=sms`;

function GateRow({ stop, isAdmin }) {
  const density = useUiDensity();
  const href = isAdmin && customerText(stop.customer);
  return (
    <PlainRow title={`Gate code (${stop.customer.customerName || `stop ${stop.number}`})`}>
      {href && <a href={href} aria-label={`Text ${stop.customer.customerName || 'customer'}`} className={buttonStyles({ variant: 'primary', density, className: 'box-border justify-center no-underline' })}>Text</a>}
    </PlainRow>
  );
}

const noStops = (dayName) => (dayName ? `No stops ${dayName}.` : 'No stops left today.');

// What stands in for a picture we do not have yet.
const GEAR_ICONS = { flashlight: Flashlight, headlamp: Flashlight, gloves: Hand, milwaukee_batteries: BatteryCharging, backpack_sprayer: SprayCan, mist_blower: SprayCan, bg_sprayer: SprayCan, lawn_spray_gun: SprayCan };

const IconTile = ({ icon: Icon }) => <span className="flex h-14 w-14 items-center justify-center rounded-sm bg-[var(--waves-ice)] text-[var(--waves-ocean)]"><Icon size={26} aria-hidden="true" /></span>;

// A picture and what it is: the row of the reminder card the owner picked (2026-12-24). Nothing to tap.
function PictureRow({ picture, name, short = false }) {
  return (
    <li className="flex items-center gap-3 border-t border-hairline border-zinc-200 py-3 first:border-t-0 last:pb-0">
      <span className="flex h-14 w-14 shrink-0 items-center justify-center">{picture}</span>
      <span className={cn('min-w-0 flex-1 break-words text-16 font-semibold', short ? 'text-warn-fg' : 'text-zinc-900')}>{name}</span>
    </li>
  );
}

function ErrandRow({ errand }) {
  if (errand.gas) return <PictureRow picture={<IconTile icon={Fuel} />} name={`Get gas (${errand.gas}% left)`} />;
  return <PictureRow picture={<BrandLogo name={errand.store.name} website={errand.store.website} size="lg" />} name={`Stop at ${errand.store.name}`} />;
}

const gearPicture = ({ key, photo }) => {
  const url = photo || (key === 'flowzone_battery' ? '/brands/flowzone.jpg' : null);
  return url ? <ProductPhoto url={url} size={56} /> : <IconTile icon={GEAR_ICONS[key] || Wrench} />;
};
// The evening before, a battery is something to charge.
const gearName = ({ key, name }, dayName) => (dayName && CHARGED.has(key) ? `Charge the ${name}` : name);

// One truck on one page (owner 2026-12-24): what is running low is above this, then the way there, what to bring and what to load.
export function TruckNeeds({ row, isAdmin, dayName }) {
  const short = new Set(row.stock.filter((item) => item.status === 'hold').map((item) => item.productId));
  return (
    <div className="space-y-4">
      {!row.stops.length && <div className="text-ink-secondary">{noStops(dayName)}</div>}
      {row.errands.length > 0 && <Section title="On the way">{row.errands.map((errand) => <ErrandRow key={errand.key} errand={errand} />)}</Section>}
      {row.tools.length + row.gates.length > 0 && (
        <Section title="Missing">
          {row.tools.map((tool) => <PlainRow key={tool} title={tool} />)}
          {row.gates.map((stop) => <GateRow key={stop.key} stop={stop} isAdmin={isAdmin} />)}
        </Section>
      )}
      {row.bring.length > 0 && <Section title="Bring">{row.bring.map((item) => <PictureRow key={item.key} picture={gearPicture(item)} name={gearName(item, dayName)} />)}</Section>}
      {row.products.length > 0 && (
        <Section title="Load">
          {row.products.map((product) => <PictureRow key={product.productId} picture={<ProductPhotoById productId={product.productId} size={56} />} name={withAmount(product)} short={short.has(product.productId)} />)}
        </Section>
      )}
    </div>
  );
}

export function TruckList({ rows, selectedId, onSelect, dayName }) {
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
                  {(dayName || !row.stops.length) && <span className="block text-ink-secondary">{row.stops.length ? dayName : 'No stops left'}</span>}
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
