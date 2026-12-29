// admin-ui-standard: v1
import React, { Suspense, useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { adminFetch } from '../../utils/admin-fetch';
import { formatETDateOnly } from '../../lib/timezone';
import { lazyPanel } from '../LazyPanel';
import { Button } from '../ui';
import KeptRoom from '../KeptRoom';

const TechTreatmentZoneModal = lazyPanel(() => import('../tech/TechTreatmentZoneModal'), { dialog: 'Property outline' });

const FAMILY_META = {
  pest: { label: 'Pest perimeter', buttonLabel: 'Outline pest' },
  lawn: { label: 'Lawn turf', buttonLabel: 'Outline lawn' },
  mosquito: { label: 'Mosquito yard', buttonLabel: 'Outline yard' },
};

function formatShortDate(raw) {
  if (!raw) return '';
  return formatETDateOnly(raw, { month: 'short', day: 'numeric', year: 'numeric' }) || '';
}

function OutlineRow({ item, onOpenTracer }) {
  const meta = FAMILY_META[item.family] || { label: item.family, buttonLabel: 'Outline' };
  const { outline, targetVisit: target } = item;
  const statusText = outline
    ? ['Saved', outline.linearFt ? `${Math.round(outline.linearFt)} ft` : null, formatShortDate(outline.serviceDate || outline.updatedAt)].filter(Boolean).join(' · ')
    : 'No outline saved';
  return (
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 py-2 border-b border-hairline border-zinc-100 last:border-b-0">
      <div className="flex items-center gap-3 min-w-0">
        {outline?.snapshotUrl ? (
          <img
            src={outline.snapshotUrl}
            alt={`${meta.label} saved outline preview`}
            className="w-16 h-10 object-cover rounded border border-zinc-200 flex-shrink-0"
          />
        ) : null}
        <div className="min-w-0">
          <div className="text-14 font-medium text-ink-primary">{meta.label}</div>
          <div className="text-14 text-ink-secondary">{statusText}</div>
        </div>
      </div>
      {target ? (
        <Button variant="primary" className="w-full sm:w-auto" onClick={() => onOpenTracer(item)}>
          {outline ? 'Edit outline' : meta.buttonLabel}
        </Button>
      ) : (
        <span className="text-14 text-ink-secondary">No visit yet</span>
      )}
    </div>
  );
}

function OutlinesPanelBody({ err, data, onRetry, onOpenTracer }) {
  if (err) {
    return (
      <div className="flex flex-col sm:flex-row sm:items-center gap-3">
        <span className="text-14 text-alert-fg">{err}</span>
        <Button variant="primary" className="w-full sm:w-auto" onClick={onRetry}>Retry</Button>
      </div>
    );
  }
  if (!data) return null;
  if (!data.enabled) return <div className="text-14 text-ink-secondary">Treatment zone mapping is currently off.</div>;
  return (
    <div>
      <div>
        {(data.items || []).map((item) => (
          <OutlineRow key={item.family} item={item} onOpenTracer={onOpenTracer} />
        ))}
      </div>
    </div>
  );
}

function DefaultSectionTitle({ children, className = '' }) {
  return <h3 className={`text-16 font-semibold ${className}`}>{children}</h3>;
}

// Optional desktop outline viewer & tracer in Customer 360 (collapsed by
// default, right below Bait Stations). Reuses TechTreatmentZoneModal and
// existing /api/tech/services/:id/treatment-zone writes (0 DB migrations).
export default function Customer360OutlinesSection({ customerId, SectionTitle }) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [data, setData] = useState(null);
  const [err, setErr] = useState('');
  const [activeItem, setActiveItem] = useState(null);

  const loadOutlines = useCallback(async () => {
    if (!customerId) return;
    setAttempted(true);
    setLoading(true);
    setErr('');
    try {
      const payload = await adminFetch(`/admin/dispatch/customers/${encodeURIComponent(customerId)}/property-outlines`);
      setData(payload || null);
    } catch (e) {
      setErr(e?.message || 'Could not load property outlines');
    } finally {
      setLoading(false);
    }
  }, [customerId]);

  useEffect(() => {
    setOpen(false);
    setAttempted(false);
    setData(null);
    setErr('');
    setActiveItem(null);
  }, [customerId]);

  useEffect(() => {
    if (open && !attempted && !loading) loadOutlines();
  }, [open, attempted, loading, loadOutlines]);

  const TitleTag = SectionTitle || DefaultSectionTitle;
  const target = activeItem?.targetVisit || null;

  return (
    <div className="mb-4 pb-3 border-b border-hairline border-zinc-200" data-testid="c360-property-outlines">
      <div className="flex items-center justify-between gap-2">
        <TitleTag className="mb-0">Property Outlines (Optional)</TitleTag>
        <Button variant="ghost" className="shrink-0" onClick={() => setOpen((v) => !v)}>
          {open ? 'Hide' : 'Outline property'}
        </Button>
      </div>
      {open && (
        <div className="mt-3">
          <KeptRoom id={`customer-outlines|${customerId}`} waiting={!data && !err}>
            {!data && !err && <div className="text-14 text-ink-secondary">Loading saved outlines…</div>}
            <OutlinesPanelBody err={err} data={data} onRetry={loadOutlines} onOpenTracer={setActiveItem} />
          </KeptRoom>
        </div>
      )}
      {/* On body: on Customers the record is the page, and iOS paints a fixed overlay there under the phone's bars. */}
      {target && data && createPortal(
        <Suspense fallback={null}>
          <TechTreatmentZoneModal
            serviceId={target.id}
            customerName={data.customerName}
            address={data.address}
            lat={data.lat}
            lng={data.lng}
            expectedPropertyId={target.propertyId}
            openVisitOnly={false}
            lawnMode={target.lawnMode}
            yardMode={target.yardMode}
            onClose={() => setActiveItem(null)}
            onSaved={() => { setActiveItem(null); loadOutlines(); }}
          />
        </Suspense>,
        document.body,
      )}
    </div>
  );
}
