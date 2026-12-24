// admin-ui-standard: v1
// The two views of one truck, the same for its technician and for the office. Stock is never red.
import ProductPhoto, { ProductPhotoById } from '../../../components/ProductPhoto';
import { BatteryCharging, Check, Flashlight, Fuel, Hand, SprayCan, Wrench } from 'lucide-react';
import { BrandLogo } from '../../../components/admin/BrandLogo';
import { Badge, Button, Card, CardBody, buttonStyles, cn, useUiDensity } from '../../../components/ui';
import { ProductRow } from '../../../components/schedule/CartParts';
import SegmentBar, { SEGMENTS } from '../../../components/schedule/SegmentBar';
import { OrderControl, segmentsLeft } from '../../../components/schedule/StockOrderRow';
import { useStockOrders } from '../../../components/schedule/StockOrders';
import { CHARGED, amountText } from './truckDay';
import '../../../components/schedule/phoneSchedule.css';

const things = (n) => `${n} ${n === 1 ? 'thing' : 'things'}`;
const stopCount = (n) => `${n} ${n === 1 ? 'stop' : 'stops'}`;
// "5 stops, first 9:00 AM", with the day in front when it is not today's.
export const routeText = ({ stops }, dayName) => [dayName, stopCount(stops.length), clock(stops[0].windowStart) && `first ${clock(stops[0].windowStart)}`].filter(Boolean).join(', ');
const forStops = (stops) => `for ${stops.length === 1 ? 'stop' : 'stops'} ${stops.join(', ')}`;

export function clock(time) {
  const [hour, minute] = String(time || '').split(':').map(Number);
  if (!Number.isInteger(hour) || !Number.isInteger(minute)) return '';
  return `${hour % 12 || 12}:${String(minute).padStart(2, '0')} ${hour < 12 ? 'AM' : 'PM'}`;
}

// `open`: nothing is short, and not every check could answer, so it does not say Ready.
export function StateTag({ state, short, long = false }) {
  if (state === 'short') return <Badge tone="warn" className="shrink-0">{`Short ${long ? things(short) : short}`}</Badge>;
  if (state === 'checking') return <span className="shrink-0 text-ink-secondary">Checking</span>;
  if (state !== 'ready') return null;
  return <span className="flex shrink-0 items-center gap-1 text-zinc-700"><Check size={16} aria-hidden="true" />Ready</span>;
}

export function GasLevel({ gas }) {
  return (
    <div className="flex items-center gap-2">
      <Fuel size={18} aria-hidden="true" className="shrink-0 text-[var(--waves-ocean)]" />
      <div className="min-w-0 flex-1"><SegmentBar filled={Math.max(1, Math.round((gas.percent / 100) * SEGMENTS))} /></div>
      <span className="u-nums text-ink-secondary">{`${gas.percent}%`}</span>
    </div>
  );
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

function PlainRow({ title, note, children }) {
  return (
    <li className="product-row">
      <div className="product-row-name">{title}</div>
      <div className="text-ink-secondary u-nums">{note}</div>
      <div className="product-row-action">{children}</div>
    </li>
  );
}

function LoadRow({ product, item, stockOrders }) {
  const photo = <ProductPhotoById productId={(item || product).productId} size={64} />;
  const note = product ? [amountText(product) || 'Needed', forStops(product.stops)].join(' ') : '';
  if (!item) return <ProductRow photo={photo} name={product.name} note={note} />;
  const state = stockOrders.stateOf(item);
  const { request, orderSize, onList } = state.order || {};
  const order = request ? `In the cart, ${orderSize.label}` : onList;
  return (
    <ProductRow photo={photo} name={item.name} error={state.error} bar={<SegmentBar filled={segmentsLeft(item.share)} />}
      note={<><span className={cn(item.status === 'hold' && 'text-warn-fg')}>{item.note}</span>{note && <><br />{note}</>}{order && <><br />{order}</>}</>}>
      <OrderControl item={item} state={state} stockOrders={stockOrders} />
    </ProductRow>
  );
}

const customerText = (customer) => customer?.customerPhone
  && `/admin/communications?phone=${encodeURIComponent(customer.customerPhone)}${customer.customerId ? `&customerId=${encodeURIComponent(customer.customerId)}` : ''}&action=sms#tab=sms`;

function GateRow({ stop, isAdmin }) {
  const density = useUiDensity();
  const href = isAdmin && customerText(stop.customer);
  return (
    <PlainRow title={`Gate code, stop ${stop.number}`} note={`None saved for ${stop.customer.customerName || 'this customer'}`}>
      {href && <a href={href} aria-label={`Text ${stop.customer.customerName || 'customer'}`} className={buttonStyles({ variant: 'primary', density, className: 'box-border justify-center no-underline' })}>Text</a>}
    </PlainRow>
  );
}

const noStops = (dayName) => (dayName ? `No stops ${dayName}.` : 'No stops left today.');

// "Rodent Trapping Service, 12:00 PM", or for several "4 stops, first 9:00 AM".
const firstNeed = (stops) => (stops.length > 1 ? routeText({ stops }) : [stops[0].services[0], clock(stops[0].windowStart)].filter(Boolean).join(', '));

// What stands in for a picture we do not have yet.
const GEAR_ICONS = { flashlight: Flashlight, headlamp: Flashlight, gloves: Hand, milwaukee_batteries: BatteryCharging, backpack_sprayer: SprayCan, mist_blower: SprayCan, bg_sprayer: SprayCan, lawn_spray_gun: SprayCan };

const IconTile = ({ icon: Icon }) => <span className="flex h-14 w-14 items-center justify-center rounded-sm bg-[var(--waves-ice)] text-[var(--waves-ocean)]"><Icon size={26} aria-hidden="true" /></span>;

// A picture, what it is, and when: the row of the reminder card the owner picked (2026-12-24). Nothing to tap.
function PictureRow({ picture, name, note }) {
  return (
    <li className="flex items-center gap-3 border-t border-hairline border-zinc-200 py-3 first:border-t-0 last:pb-0">
      <span className="flex h-14 w-14 shrink-0 items-center justify-center">{picture}</span>
      <span className="min-w-0 flex-1">
        <span className="block break-words text-16 font-semibold text-zinc-900">{name}</span>
        <span className="block text-ink-secondary u-nums">{note}</span>
      </span>
    </li>
  );
}

const beforeStop = (stop) => `before ${clock(stop.windowStart) || `stop ${stop.number}`}`;

function ErrandRow({ errand }) {
  if (errand.gas) return <PictureRow picture={<IconTile icon={Fuel} />} name="Get gas" note={`${errand.gas}% left, ${beforeStop(errand.before)}`} />;
  return <PictureRow picture={<BrandLogo name={errand.store.name} website={errand.store.website} size="lg" />} name={`Stop at ${errand.store.name}`} note={`${errand.products.join(', ')}, ${beforeStop(errand.before)}`} />;
}

const gearPicture = ({ key, photo }) => {
  const url = photo || (key === 'flowzone_battery' ? '/brands/flowzone.jpg' : null);
  return url ? <ProductPhoto url={url} size={56} /> : <IconTile icon={GEAR_ICONS[key] || Wrench} />;
};
// The evening before, a battery is something to charge.
const gearName = ({ key, name }, dayName) => (dayName && CHARGED.has(key) ? `Charge the ${name}` : name);

export function ReadyView({ row, isAdmin, dayName }) {
  const stockOrders = useStockOrders();
  const items = new Map(row.stock.map((item) => [item.productId, item]));
  const planned = new Set(row.products.map((product) => product.productId));
  const products = [...row.products].sort((a, b) => Number(items.has(b.productId)) - Number(items.has(a.productId)));
  const optional = row.stock.filter((item) => !planned.has(item.productId));
  const listed = products.length + optional.length > 0;
  const missing = row.tools.length + row.gates.length > 0;
  return (
    <div className="space-y-4">
      {!row.stops.length && <div className="text-ink-secondary">{noStops(dayName)}</div>}
      {row.errands.length > 0 && <Section title="On the way">{row.errands.map((errand) => <ErrandRow key={errand.key} errand={errand} />)}</Section>}
      {missing && (
        <Section title="Missing">
          {row.tools.map(({ tool, stops }) => <PlainRow key={tool} title={tool} note={`Not on the truck, ${forStops(stops)}`} />)}
          {row.gates.map((stop) => <GateRow key={stop.key} stop={stop} isAdmin={isAdmin} />)}
        </Section>
      )}
      {row.bring.length > 0 && <Section title="Bring">{row.bring.map((item) => <PictureRow key={item.key} picture={gearPicture(item)} name={gearName(item, dayName)} note={firstNeed(item.stops)} />)}</Section>}
      {listed && (
        <Section title="Load">
          {products.map((product) => <LoadRow key={product.productId} product={product} item={items.get(product.productId)} stockOrders={stockOrders} />)}
          {optional.map((item) => <LoadRow key={item.productId} item={item} stockOrders={stockOrders} />)}
        </Section>
      )}
    </div>
  );
}

function StopLine({ name, value, short, photo }) {
  return (
    <li className={cn('flex items-center justify-between gap-3 py-1', short && 'font-semibold text-warn-fg')}>
      {photo}
      <span className="min-w-0 flex-1 break-words">{name}</span>
      {value && <span className={cn('shrink-0 text-right u-nums', !short && 'text-ink-secondary')}>{value}</span>}
    </li>
  );
}

function StopCard({ stop }) {
  const held = new Set(stop.stock.filter((item) => item.status === 'hold').map((item) => item.productId));
  const lines = stop.products.length + stop.gear.length + stop.tools.length + Number(stop.gateCode) > 0;
  return (
    <Card data-testid={`truck-stop-${stop.number}`}>
      <div className="flex items-start gap-3 px-4 py-3">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-zinc-900 font-semibold text-white u-nums" aria-label={`Stop ${stop.number}`}>{stop.number}</span>
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="break-words font-semibold text-zinc-900">{stop.services.join(', ')}</div>
              <div className="text-ink-secondary">{[clock(stop.windowStart), stop.customer.customerName, stop.customer.city].filter(Boolean).join(', ')}</div>
            </div>
            <StateTag state={stop.state} short={stop.short} />
          </div>
          {lines && (
            <ul className="m-0 mt-2 list-none p-0">
              {stop.products.map((product) => {
                const short = held.has(product.productId);
                return <StopLine key={product.productId} name={product.name} short={short} photo={<span className="block w-10 shrink-0"><ProductPhotoById productId={product.productId} size={40} /></span>} value={[amountText(product), short && 'short'].filter(Boolean).join(', ')} />;
              })}
              {stop.gear.length > 0 && <li className="py-1"><span className="text-ink-secondary">Bring </span>{stop.gear.map((item) => item.name).join(', ')}</li>}
              {stop.tools.map((tool) => <StopLine key={tool} name={tool} value="Missing" short />)}
              {stop.gateCode && <StopLine name="Gate code" value="None saved" short />}
            </ul>
          )}
        </div>
      </div>
    </Card>
  );
}

export function StopsView({ row, dayName }) {
  if (!row.stops.length) return <div className="text-ink-secondary">{noStops(dayName)}</div>;
  return <div className="space-y-3">{row.stops.map((stop) => <StopCard key={stop.key} stop={stop} />)}</div>;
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
                  <span className="block text-ink-secondary">{row.stops.length ? routeText(row, dayName) : 'No stops left'}</span>
                </span>
                <StateTag state={row.state} short={row.short} long />
              </span>
              {row.gas && <GasLevel gas={row.gas} />}
            </Button>
          </li>
        ))}
      </ul>
    </Card>
  );
}

export const truckName = (row) => [row.name, row.truck?.name].filter(Boolean).join(', ');
