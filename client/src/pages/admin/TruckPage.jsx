// admin-ui-standard: v1
// What each truck needs for a day (owner 2026-12-24), as the Truck tab of Schedule: stops for gas and orders, what is low, what to bring, what to load and what is on it.
// A technician sees their own truck; the office sees every one and opens one. With one truck out there is nothing to pick, so it is open.
import { useState } from 'react';
import { useOutletContext, useSearchParams } from 'react-router-dom';
import useStaffMessageLink from '../../components/admin/useStaffMessageLink';
import MobileDayStrip from '../../components/schedule/MobileDayStrip';
import OrderCart from '../../components/schedule/OrderCart';
import { StockOrdersProvider } from '../../components/schedule/StockOrders';
import { ActionFeedback, Button, UiSurface, buttonStyles } from '../../components/ui';
import useIsMobile from '../../hooks/useIsMobile';
import { getAdminUser } from '../../lib/adminAuth';
import { etDateString } from '../../lib/timezone';
import TruckCheck from './truck/TruckCheck';
import InsuranceCard from './truck/InsuranceCard';
import TruckPhotos from './truck/TruckPhotos';
import { TruckFirst, TruckList, TruckNeeds, truckName } from './truck/TruckViews';
import useTruckDay from './truck/useTruckDay';

function withParams(params, changes) {
  const kept = [...params].filter(([key]) => !(key in changes));
  return new URLSearchParams([...kept, ...Object.entries(changes).filter(([, value]) => value)]);
}

function TruckTitle({ row, messageHref, onBack }) {
  const name = truckName(row);
  if (!name) return null;
  return (
    <div className="flex items-center gap-3">
      {onBack && <Button variant="ghost" onClick={onBack}>Back</Button>}
      <h2 className="m-0 min-w-0 flex-1 break-words text-18 font-medium text-zinc-900">{name}</h2>
      {messageHref && <a href={messageHref} className={buttonStyles({ variant: 'primary', density: 'comfortable', className: 'no-underline' })} aria-label={`Message ${row.name}`}>Message</a>}
    </div>
  );
}

// The truck the office is looking at: the one opened, the only one, or on a wide screen the first.
const officeRow = (rows, openId, wide) => rows.find((row) => row.technicianId === openId) || (wide || rows.length === 1 ? rows[0] : null) || null;

function OfficeTrucks({ rows, openId, onOpen, wide, later, plan }) {
  const messageLink = useStaffMessageLink();
  const row = officeRow(rows, openId, wide);
  const only = rows.length === 1;
  if (!rows.length) return <div className="text-ink-secondary">No stops.</div>;
  const list = !only && <TruckList rows={rows} selectedId={row?.technicianId} onSelect={onOpen} />;
  if (!row) return list;
  const title = <TruckTitle row={row} messageHref={messageLink(row.technicianId)} onBack={wide || only ? null : () => onOpen(null)} />;
  const first = <TruckFirst row={row} isAdmin plan={plan} />;
  const needs = <TruckNeeds row={row} isAdmin later={later} onCounted={plan.onChange} />;
  if (!wide) return <div className="space-y-4">{title}{first}{needs}</div>;
  return (
    <div className="grid grid-cols-2 items-start gap-6">
      <div className="space-y-4">{list}{title}{first}</div>
      <div className="space-y-4">{needs}</div>
    </div>
  );
}

function TechnicianTruck({ row, later, plan }) {
  if (!row) return <div className="text-ink-secondary">No stops.</div>;
  return (
    <div className="space-y-4">
      <TruckTitle row={{ ...row, name: null }} />
      <TruckFirst row={row} plan={plan} />
      <TruckNeeds row={row} later={later} onCounted={plan.onChange} />
    </div>
  );
}

function LoadState({ rows, error, reload }) {
  if (error) return <ActionFeedback error onRetry={reload} className="mb-4">{rows ? 'Not up to date.' : error}</ActionFeedback>;
  return rows ? null : <ActionFeedback>Loading</ActionFeedback>;
}

export default function TruckPage({ renderHubHeader, onPickedUp }) {
  const role = (useOutletContext()?.user || getAdminUser())?.role;
  const isAdmin = role === 'admin';
  const wide = !useIsMobile(1024);
  const [params, setParams] = useSearchParams();
  const { rows, day, later, gasPrices, read, pickDay, error, reload, recheck } = useTruckDay();
  const plan = { date: day, gasPrices, read, onChange: reload, onPickedUp: () => Promise.all([reload(), onPickedUp?.()]) };
  const change = (changes) => setParams((had) => withParams(had, changes), { replace: true });
  const [saved, setSaved] = useState('');
  const openCheck = (check) => { setSaved(''); change({ check }); };
  const closeCheck = () => change({ check: null });
  const savedCheck = (words) => { setSaved(words); closeCheck(); reload(); };

  return (
    <UiSurface density="comfortable" className="min-h-full text-14 text-zinc-900 pb-36 md:pb-6">
      {renderHubHeader({ actions: [{ label: 'Check', onClick: () => openCheck('1') }, { label: 'Photos', onClick: () => openCheck('photos') }, { label: 'Insurance', onClick: () => openCheck('insurance') }] })}
      <StockOrdersProvider isAdmin={isAdmin} onStale={recheck}>
        {day && <MobileDayStrip date={day} min={etDateString()} onSelect={pickDay} />}
        {saved && <ActionFeedback className="mb-4">{saved}</ActionFeedback>}
        <LoadState rows={rows} error={error} reload={reload} />
        {rows && isAdmin && <OfficeTrucks rows={rows} openId={params.get('tech')} onOpen={(tech) => change({ tech })} wide={wide} later={later} plan={plan} />}
        {rows && !isAdmin && <TechnicianTruck row={rows[0]} later={later} plan={plan} />}
        <OrderCart />
      </StockOrdersProvider>
      {/* A link can open it too: the reminder that a check is due, and old links to its former page. */}
      {params.get('check') === '1' && <TruckCheck isAdmin={isAdmin} onClose={closeCheck} onSaved={() => savedCheck('Truck check saved.')} />}
      {params.get('check') === 'photos' && <TruckPhotos onClose={closeCheck} onSaved={() => savedCheck('Truck photos saved.')} />}
      {params.get('check') === 'insurance' && <InsuranceCard onClose={closeCheck} />}
    </UiSurface>
  );
}
