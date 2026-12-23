// admin-ui-standard: v1
// What each truck needs for the day (owner 2026-12-23). A technician sees their own truck; the office sees every one, and
// opens a truck to the same two views.
import { useEffect } from 'react';
import { useOutletContext, useSearchParams } from 'react-router-dom';
import { Truck } from 'lucide-react';
import AdminCommandHeader from '../../components/admin/AdminCommandHeader';
import { useStaffChatRead } from '../../components/admin/StaffChat';
import OrderCart, { LowGroup } from '../../components/schedule/OrderCart';
import { StockOrdersProvider, useStockOrders } from '../../components/schedule/StockOrders';
import { ActionFeedback, Button, Card, CardBody, UiSurface, buttonStyles } from '../../components/ui';
import useIsMobile from '../../hooks/useIsMobile';
import { getAdminUser } from '../../lib/adminAuth';
import { ReadyView, StopsView, TruckList, truckName } from './truck/TruckViews';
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

function OfficeLow() {
  const stockOrders = useStockOrders();
  return <Card><CardBody><LowGroup alone stockOrders={stockOrders} /></CardBody></Card>;
}

function TruckTitle({ row, messageHref, onBack }) {
  return (
    <div className="flex items-center gap-3">
      {onBack && <Button variant="ghost" onClick={onBack}>Back</Button>}
      <h2 className="m-0 min-w-0 flex-1 break-words text-18 font-medium text-zinc-900">{truckName(row)}</h2>
      {messageHref && <a href={messageHref} className={buttonStyles({ variant: 'primary', density: 'comfortable', className: 'no-underline' })} aria-label={`Message ${row.name}`}>Message</a>}
    </div>
  );
}

function OneTruck({ row, isAdmin, view, wide }) {
  if (!wide) return view === 'stops' ? <StopsView row={row} /> : <ReadyView row={row} isAdmin={isAdmin} />;
  return (
    <div className="grid grid-cols-2 items-start gap-6">
      <ReadyView row={row} isAdmin={isAdmin} />
      <StopsView row={row} />
    </div>
  );
}

function OfficeTrucks({ rows, openId, onOpen, view, wide }) {
  const messageLink = useMessageLink(true);
  const picked = rows.find((row) => row.technicianId === openId);
  const row = picked || (wide ? rows[0] : null);
  const list = (
    <div className="space-y-4">
      {rows.length ? <TruckList rows={rows} selectedId={row?.technicianId} onSelect={onOpen} /> : <div className="text-ink-secondary">No trucks out today.</div>}
      <OfficeLow />
    </div>
  );
  if (!row) return list;
  const truck = (
    <div className="space-y-4">
      <TruckTitle row={row} messageHref={messageLink(row.technicianId)} onBack={wide ? null : () => onOpen(null)} />
      <OneTruck row={row} isAdmin view={view} wide={wide} />
    </div>
  );
  return wide ? <div className="grid grid-cols-[minmax(280px,340px)_1fr] items-start gap-6">{list}{truck}</div> : truck;
}

function TechnicianTruck({ row, view, wide }) {
  if (!row) return <div className="text-ink-secondary">No stops today.</div>;
  return (
    <div className="space-y-4">
      {row.truck && <TruckTitle row={{ ...row, name: null }} />}
      <OneTruck row={row} isAdmin={false} view={view} wide={wide} />
    </div>
  );
}

function LoadState({ rows, error, reload }) {
  if (error) return <ActionFeedback error onRetry={reload} className="mb-4">{rows ? 'Not up to date.' : error}</ActionFeedback>;
  return rows ? null : <ActionFeedback>Loading</ActionFeedback>;
}

// On a phone the two views are tabs, once there is one truck to show: the technician's own, or the one the office opened.
const hasTabs = ({ rows, isAdmin, openId, wide }) => !wide && Boolean(isAdmin ? rows?.some((row) => row.technicianId === openId) : rows?.length);

export default function TruckPage() {
  const role = (useOutletContext()?.user || getAdminUser())?.role;
  const isAdmin = role === 'admin';
  const wide = !useIsMobile(1024);
  const [params, setParams] = useSearchParams();
  const { rows, error, reload, recheck } = useTruckDay();
  const change = (changes) => setParams((had) => withParams(had, changes), { replace: true });

  const view = params.get('tab') === 'stops' ? 'stops' : 'ready';
  const openId = params.get('tech');
  return (
    <UiSurface density="comfortable" className="mx-auto min-h-full max-w-[1400px] text-14 text-zinc-900 pb-36 md:pb-6">
      <AdminCommandHeader title="Truck" icon={Truck} sections={hasTabs({ rows, isAdmin, openId, wide }) ? SECTIONS : []} activeKey={view} onSectionChange={(tab) => change({ tab: tab === 'ready' ? null : tab })} />
      <StockOrdersProvider isAdmin={isAdmin} onStale={recheck}>
        <LoadState rows={rows} error={error} reload={reload} />
        {rows && isAdmin && <OfficeTrucks rows={rows} openId={openId} onOpen={(tech) => change({ tech, tab: null })} view={view} wide={wide} />}
        {rows && !isAdmin && <TechnicianTruck row={rows[0]} view={view} wide={wide} />}
        <OrderCart />
      </StockOrdersProvider>
    </UiSurface>
  );
}
