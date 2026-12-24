// admin-ui-standard: v1
// What each truck needs for the day (owner 2026-12-23), as the Truck tab of Schedule: the way there first, then what is running low, what to bring
// and what to load. A technician sees their own truck; the office sees every one and opens one. With one truck out there is nothing to pick, so it is open.
import { useEffect } from 'react';
import { useOutletContext, useSearchParams } from 'react-router-dom';
import { useStaffChatRead } from '../../components/admin/StaffChat';
import OrderCart, { LowGroup } from '../../components/schedule/OrderCart';
import { StockOrdersProvider, useStockOrders } from '../../components/schedule/StockOrders';
import { ActionFeedback, Button, Card, CardBody, UiSurface, buttonStyles } from '../../components/ui';
import useIsMobile from '../../hooks/useIsMobile';
import { getAdminUser } from '../../lib/adminAuth';
import { OnTheWay, TechnicianLow, TruckList, TruckNeeds, truckName } from './truck/TruckViews';
import useTruckDay from './truck/useTruckDay';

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

function OfficeLow() {
  const stockOrders = useStockOrders();
  return <Card><CardBody><LowGroup alone slides stockOrders={stockOrders} /></CardBody></Card>;
}

// Whose truck, and the day when it is not today. `brief`: the list beside it says the day already.
function TruckTitle({ row, dayName, brief, messageHref, onBack }) {
  const name = truckName(row);
  const day = !brief && row.stops.length > 0 && dayName;
  if (!name && !day) return null;
  return (
    <div className="flex items-center gap-3">
      {onBack && <Button variant="ghost" onClick={onBack}>Back</Button>}
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
        {name && <h2 className="m-0 break-words text-18 font-medium text-zinc-900">{name}</h2>}
        {day && <span className="text-ink-secondary">{day}</span>}
      </div>
      {messageHref && <a href={messageHref} className={buttonStyles({ variant: 'primary', density: 'comfortable', className: 'no-underline' })} aria-label={`Message ${row.name}`}>Message</a>}
    </div>
  );
}

// The truck the office is looking at: the one opened, the only one, or on a wide screen the first.
const officeRow = (rows, openId, wide) => rows.find((row) => row.technicianId === openId) || (wide || rows.length === 1 ? rows[0] : null) || null;

function OfficeTrucks({ rows, openId, onOpen, wide, dayName }) {
  const messageLink = useMessageLink(true);
  const row = officeRow(rows, openId, wide);
  const list = rows.length ? <TruckList rows={rows} selectedId={row?.technicianId} onSelect={onOpen} dayName={dayName} /> : <div className="text-ink-secondary">No trucks out today.</div>;
  const title = row && <TruckTitle row={row} dayName={dayName} brief={wide} messageHref={messageLink(row.technicianId)} onBack={wide || rows.length === 1 ? null : () => onOpen(null)} />;
  const way = row && <OnTheWay row={row} />;
  const needs = row && <TruckNeeds row={row} isAdmin dayName={dayName} />;
  if (!wide) return <div className="space-y-4">{title}{way}<OfficeLow />{needs || list}</div>;
  return (
    <div className="grid grid-cols-2 items-start gap-6">
      <div className="space-y-4">{way}<OfficeLow />{list}</div>
      <div className="space-y-4">{title}{needs}</div>
    </div>
  );
}

function TechnicianTruck({ row, dayName }) {
  if (!row) return <div className="text-ink-secondary">No stops today.</div>;
  return (
    <div className="space-y-4">
      <TruckTitle row={{ ...row, name: null }} dayName={dayName} />
      <OnTheWay row={row} />
      <TechnicianLow row={row} />
      <TruckNeeds row={row} isAdmin={false} dayName={dayName} />
    </div>
  );
}

function LoadState({ rows, error, reload }) {
  if (error) return <ActionFeedback error onRetry={reload} className="mb-4">{rows ? 'Not up to date.' : error}</ActionFeedback>;
  return rows ? null : <ActionFeedback>Loading</ActionFeedback>;
}

export default function TruckPage({ renderHubHeader }) {
  const role = (useOutletContext()?.user || getAdminUser())?.role;
  const isAdmin = role === 'admin';
  const wide = !useIsMobile(1024);
  const [params, setParams] = useSearchParams();
  const { rows, dayName, error, reload, recheck } = useTruckDay();
  const change = (changes) => setParams((had) => withParams(had, changes), { replace: true });

  return (
    <UiSurface density="comfortable" className="min-h-full text-14 text-zinc-900 pb-36 md:pb-6">
      {renderHubHeader({})}
      <StockOrdersProvider isAdmin={isAdmin} onStale={recheck}>
        <LoadState rows={rows} error={error} reload={reload} />
        {rows && isAdmin && <OfficeTrucks rows={rows} openId={params.get('tech')} onOpen={(tech) => change({ tech })} wide={wide} dayName={dayName} />}
        {rows && !isAdmin && <TechnicianTruck row={rows[0]} dayName={dayName} />}
        <OrderCart />
      </StockOrdersProvider>
    </UiSurface>
  );
}
