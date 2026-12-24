// admin-ui-standard: v1
// What each truck needs for the day (owner 2026-12-23), as the Truck tab of Schedule. A technician sees their own truck; the office sees every one, and
// opens a truck to the same two views. With one truck out there is nothing to pick, so it is open already, with what to buy under it.
import { useEffect } from 'react';
import { useOutletContext, useSearchParams } from 'react-router-dom';
import { useStaffChatRead } from '../../components/admin/StaffChat';
import OrderCart, { LowGroup } from '../../components/schedule/OrderCart';
import { StockOrdersProvider, useStockOrders } from '../../components/schedule/StockOrders';
import { ActionFeedback, Button, Card, CardBody, UiSurface, buttonStyles } from '../../components/ui';
import useIsMobile from '../../hooks/useIsMobile';
import { getAdminUser } from '../../lib/adminAuth';
import { GasLevel, ReadyView, StopsView, TruckList, routeText, truckName } from './truck/TruckViews';
import useTruckDay from './truck/useTruckDay';

const SECTIONS = [{ key: 'ready', label: 'Ready' }, { key: 'stops', label: 'Stops' }];

function withParams(params, changes) {
  const kept = [...params].filter(([key]) => !(key in changes));
  return new URLSearchParams([...kept, ...Object.entries(changes).filter(([, value]) => value)]);
}

// The owner's thread with a technician, where Message office is on for this login.
function useMessageLink(enabled) {
  const { data, load } = useStaffChatRead(enabled ? '/admin/staff-chat/threads' : null);
  useEffect(() => { void load(); }, [load]);
  const ids = new Set((data?.threads || []).map((thread) => thread.technicianId));
  return (technicianId) => (ids.has(technicianId) ? `/admin/communications#tab=sms&staff=${encodeURIComponent(technicianId)}` : null);
}

function OfficeLow({ row }) {
  const stockOrders = useStockOrders();
  return <Card><CardBody><LowGroup alone stockOrders={stockOrders} shown={row?.stock.map((item) => item.productId)} /></CardBody></Card>;
}

// Whose truck, the route and the gas. `brief`: the list beside it says the route and gas already.
function TruckTitle({ row, dayName, brief, messageHref, onBack }) {
  return (
    <Card><CardBody className="space-y-2">
      <div className="flex items-center gap-3">
        {onBack && <Button variant="ghost" onClick={onBack}>Back</Button>}
        <div className="min-w-0 flex-1">
          {truckName(row) && <h2 className="m-0 break-words text-18 font-medium text-zinc-900">{truckName(row)}</h2>}
          {!brief && row.stops.length > 0 && <div className="text-ink-secondary">{routeText(row, dayName)}</div>}
        </div>
        {messageHref && <a href={messageHref} className={buttonStyles({ variant: 'primary', density: 'comfortable', className: 'no-underline' })} aria-label={`Message ${row.name}`}>Message</a>}
      </div>
      {!brief && row.gas && <GasLevel gas={row.gas} />}
      {row.stops.length > 0 && !row.truck?.toolsListed && <div className="text-ink-secondary">{row.truck ? 'No tool list for this truck.' : 'No truck assigned.'}</div>}
    </CardBody></Card>
  );
}

function OneTruck({ row, isAdmin, view, wide, dayName }) {
  if (!wide) return view === 'stops' ? <StopsView row={row} dayName={dayName} /> : <ReadyView row={row} isAdmin={isAdmin} dayName={dayName} />;
  return (
    <div className="grid grid-cols-2 items-start gap-6">
      <ReadyView row={row} isAdmin={isAdmin} dayName={dayName} />
      <StopsView row={row} dayName={dayName} />
    </div>
  );
}

// The truck the office is looking at: the one opened, the only one, or on a wide screen the first.
const officeRow = (rows, openId, wide) => rows?.find((row) => row.technicianId === openId) || (wide || rows?.length === 1 ? rows?.[0] : null) || null;

function OfficeTrucks({ rows, openId, onOpen, view, wide, dayName }) {
  const messageLink = useMessageLink(true);
  const row = officeRow(rows, openId, wide);
  const only = rows.length === 1;
  const list = (
    <div className="space-y-4">
      {rows.length ? <TruckList rows={rows} selectedId={row?.technicianId} onSelect={onOpen} dayName={dayName} /> : <div className="text-ink-secondary">No trucks out today.</div>}
      <OfficeLow row={row} />
    </div>
  );
  if (!row) return list;
  const truck = (
    <div className="space-y-4">
      <TruckTitle row={row} dayName={dayName} brief={wide} messageHref={messageLink(row.technicianId)} onBack={wide || only ? null : () => onOpen(null)} />
      <OneTruck row={row} isAdmin view={view} wide={wide} dayName={dayName} />
      {!wide && only && view === 'ready' && <OfficeLow row={row} />}
    </div>
  );
  return wide ? <div className="grid grid-cols-[minmax(280px,340px)_1fr] items-start gap-6">{list}{truck}</div> : truck;
}

function TechnicianTruck({ row, view, wide, dayName }) {
  if (!row) return <div className="text-ink-secondary">No stops today.</div>;
  return (
    <div className="space-y-4">
      {(row.stops.length > 0 || row.truck || row.gas) && <TruckTitle row={{ ...row, name: null }} dayName={dayName} />}
      <OneTruck row={row} isAdmin={false} view={view} wide={wide} dayName={dayName} />
    </div>
  );
}

function LoadState({ rows, error, reload }) {
  if (error) return <ActionFeedback error onRetry={reload} className="mb-4">{rows ? 'Not up to date.' : error}</ActionFeedback>;
  return rows ? null : <ActionFeedback>Loading</ActionFeedback>;
}

// On a phone the two views are a second row of tabs, once there is one truck to show: the technician's own, or the one the office opened.
const hasTabs = ({ rows, isAdmin, openId, wide }) => !wide && Boolean(isAdmin ? officeRow(rows, openId, wide) : rows?.length);

export default function TruckPage({ renderHubHeader }) {
  const role = (useOutletContext()?.user || getAdminUser())?.role;
  const isAdmin = role === 'admin';
  const wide = !useIsMobile(1024);
  const [params, setParams] = useSearchParams();
  const { rows, dayName, error, reload, recheck } = useTruckDay();
  const change = (changes) => setParams((had) => withParams(had, changes), { replace: true });

  const view = params.get('view') === 'stops' ? 'stops' : 'ready';
  const openId = params.get('tech');
  return (
    <UiSurface density="comfortable" className="min-h-full text-14 text-zinc-900 pb-36 md:pb-6">
      {renderHubHeader({
        secondarySections: hasTabs({ rows, isAdmin, openId, wide }) ? SECTIONS : [],
        secondaryActiveKey: view,
        onSecondaryChange: (next) => change({ view: next === 'ready' ? null : next }),
        secondaryAriaLabel: 'Truck view',
      })}
      <StockOrdersProvider isAdmin={isAdmin} onStale={recheck}>
        <LoadState rows={rows} error={error} reload={reload} />
        {rows && isAdmin && <OfficeTrucks rows={rows} openId={openId} onOpen={(tech) => change({ tech, view: null })} view={view} wide={wide} dayName={dayName} />}
        {rows && !isAdmin && <TechnicianTruck row={rows[0]} view={view} wide={wide} dayName={dayName} />}
        <OrderCart />
      </StockOrdersProvider>
    </UiSurface>
  );
}
