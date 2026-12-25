import { useNavigate } from 'react-router-dom';
import useCallScreenPop from '../../hooks/useCallScreenPop';
import { confirmLeaveIfGuarded } from '../../lib/navigation-guard';
import { useTechNavigationLock } from '../tech/TechNavigationLock';

const CALLER_LABELS = { existing: 'Existing customer', multi_property: 'Multi-property customer', lead: 'Open lead', new: 'New caller' };
const VISIT_STATUS_LABELS = { pending: 'Pending', confirmed: 'Confirmed', en_route: 'En route', on_site: 'On site' };
const S = {
  card: { background: 'var(--surface-hover, #F4F4F5)', borderRadius: 4, padding: '10px 12px', fontSize: 14, color: 'var(--text-primary, #18181B)' },
  btnSec: { borderRadius: 4, border: '1px solid var(--border-strong, #D4D4D8)', background: 'var(--surface-primary, #FFFFFF)', color: 'var(--text-primary, #18181B)', fontSize: 14, fontWeight: 700, cursor: 'pointer', padding: '0 12px' },
  btnPri: { borderRadius: 4, border: 'none', background: '#065A8C', color: '#FFFFFF', fontSize: 14, fontWeight: 700, cursor: 'pointer', padding: '0 12px' },
  h3: { margin: 0, fontSize: 16, fontWeight: 700, color: 'var(--text-primary, #18181B)' },
  col: { display: 'flex', flexDirection: 'column', gap: 10 },
};

const formatElapsed = (sec) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;

function formatShortDate(iso) {
  if (!iso) return '';
  const dt = new Date(`${iso}T12:00:00`);
  return Number.isNaN(dt.getTime()) ? iso : dt.toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });
}

function formatHour(hhmm) {
  if (!hhmm) return '';
  const [hStr, mStr = '00'] = String(hhmm).split(':');
  const h = Number(hStr);
  if (!Number.isFinite(h)) return hhmm;
  const h12 = h % 12 || 12;
  return `${h12}${mStr === '00' ? '' : `:${mStr}`} ${h >= 12 ? 'PM' : 'AM'}`;
}

const formatWindow = (start, end) => (start && end ? `${formatHour(start)} - ${formatHour(end)}` : formatHour(start));
const barStatusText = (state, sec) => (state === 'ended' ? 'Call ended' : (state === 'ringing' ? 'Incoming call' : `Live call ${formatElapsed(sec)}`));

function buildSlotUrl(slot, customerId, propertyId = null) {
  const p = new URLSearchParams({ tab: 'schedule', book: '1' });
  if (customerId) p.set('customer', customerId);
  if (propertyId) p.set('propertyId', propertyId);
  if (slot.date) p.set('date', slot.date);
  if (slot.window_start) p.set('windowStart', slot.window_start);
  if (slot.technician_id) p.set('techId', slot.technician_id);
  return `/admin/dispatch?${p.toString()}`;
}
function buildMoveUrl(visit) {
  const p = new URLSearchParams({ tab: 'schedule' });
  if (visit.date) p.set('date', visit.date);
  if (visit.id) p.set('appointment', visit.id);
  return `/admin/dispatch?${p.toString()}`;
}

function ThinCallBar({ isMobile, activeCall, callerName, openCount, elapsedSec, open, onToggle, onDismiss }) {
  return (
    <div
      role="region"
      aria-label="Active inbound call bar"
      data-testid="call-screen-pop-bar"
      style={{ position: 'fixed', top: isMobile ? 'calc(52px + env(safe-area-inset-top))' : 0, left: isMobile ? 0 : 240, right: 0, zIndex: 115, background: '#18181B', color: '#FFFFFF', padding: '6px 12px', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, minHeight: 48, boxSizing: 'border-box' }}
    >
      <div style={{ minWidth: 0, fontSize: 14, fontVariantNumeric: 'tabular-nums', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
        <strong>{barStatusText(activeCall.state, elapsedSec)}</strong> · {callerName}{openCount > 0 ? ` · ${openCount} open` : ''}
      </div>
      <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
        <button type="button" onClick={onToggle} style={{ ...S.btnPri, minHeight: 36, minWidth: 88 }}>{open ? 'Minimize' : 'Open'}</button>
        <button type="button" onClick={onDismiss} aria-label="Dismiss call screen-pop" style={{ minHeight: 36, minWidth: 88, padding: '0 12px', borderRadius: 4, border: '1px solid #52525B', background: '#18181B', color: '#FFFFFF', fontSize: 14, cursor: 'pointer' }}>Dismiss</button>
      </div>
    </div>
  );
}

function PriorityOneSection({ detail, isMobile, onNavigate }) {
  const visits = detail?.open_visits || [];
  const slots = detail?.best_slots || [];
  const customerId = detail?.customer?.id || null;
  const propertyId = detail?.selected_property_id || null;
  const minH = isMobile ? 48 : 44;

  return (
    <section aria-label="Open appointments for this customer" style={S.col}>
      <h3 style={S.h3}>1. Open appointments for this customer</h3>
      {visits.length > 0 ? visits.map((v) => (
        <div key={v.id} data-testid="screen-pop-open-visit" style={{ ...S.card, borderLeft: '4px solid var(--waves-ocean, #065A8C)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 16, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
              {formatShortDate(v.date)}{v.window_start ? `, ${formatWindow(v.window_start, v.window_end)}` : ''}
            </div>
            <div style={{ fontSize: 14, color: 'var(--text-secondary, #52525B)' }}>
              {[v.service_type, v.technician_name, VISIT_STATUS_LABELS[v.status] || v.status].filter(Boolean).join(' · ')}
            </div>
          </div>
          <button type="button" onClick={() => onNavigate(buildMoveUrl(v))} style={{ ...S.btnSec, minHeight: minH, flexShrink: 0 }}>Move</button>
        </div>
      )) : <div style={{ ...S.card, color: 'var(--text-secondary, #52525B)' }}>No upcoming appointments booked.</div>}

      <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 4, fontSize: 14 }}>
        <strong style={{ color: 'var(--text-primary, #18181B)' }}>Best 5 open slots to book</strong>
        <span style={{ color: 'var(--text-secondary, #52525B)' }}>Est. drive</span>
      </div>
      {slots.length > 0 ? (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          {slots.map((slot, i) => (
            <button
              key={`${slot.date}-${slot.window_start}-${slot.technician_id || i}`}
              type="button"
              data-testid="screen-pop-slot"
              onClick={() => onNavigate(buildSlotUrl(slot, customerId, propertyId))}
              style={{ width: '100%', textAlign: 'left', minHeight: minH, padding: '8px 12px', borderRadius: 4, border: slot.is_best ? '1px solid var(--border-strong, #D4D4D8)' : '1px solid transparent', borderLeft: slot.is_best ? '4px solid var(--waves-ocean, #065A8C)' : '4px solid transparent', background: slot.is_best ? 'var(--surface-primary, #FFFFFF)' : 'var(--surface-hover, #F4F4F5)', color: 'var(--text-primary, #18181B)', cursor: 'pointer', display: 'flex', flexDirection: 'column', gap: 2 }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontVariantNumeric: 'tabular-nums' }}>
                <span style={{ fontSize: 16, fontWeight: 700 }}>{formatShortDate(slot.date)} · {formatHour(slot.window_start)}</span>
                <span style={{ fontSize: 14, fontWeight: slot.is_best ? 700 : 400, color: slot.is_best ? 'var(--waves-ocean, #065A8C)' : 'var(--text-primary, #18181B)', whiteSpace: 'nowrap' }}>
                  {slot.is_best ? '#1 Best · ' : ''}{slot.detour_minutes != null ? `+${slot.detour_minutes}m` : 'Open'}
                </span>
              </div>
              <div style={{ fontSize: 14, color: 'var(--text-secondary, #52525B)' }}>
                {[slot.technician_name || 'Available tech', slot.soonest_pinned ? 'Soonest open' : null].filter(Boolean).join(' · ')}
              </div>
            </button>
          ))}
        </div>
      ) : (
        <button type="button" onClick={() => onNavigate(buildSlotUrl({}, customerId, propertyId))} style={{ ...S.btnSec, width: '100%', minHeight: minH, borderColor: 'var(--waves-ocean, #065A8C)', color: 'var(--waves-ocean, #065A8C)', textAlign: 'left' }}>
          Enter address to see 5 best slots
        </button>
      )}
    </section>
  );
}

function ContextCard({ ctx, customerId, onNavigate }) {
  const lines = [
    ctx.balance_due > 0 && <div key="bal" style={{ fontWeight: 700, color: 'var(--status-red, #C8312F)', fontVariantNumeric: 'tabular-nums' }}>Balance due: ${Number(ctx.balance_due).toFixed(2)}</div>,
    ...(ctx.open_estimates || []).map((est) => (
      <div key={est.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
        <span>Open quote: {[est.service, est.price_summary].filter(Boolean).join(' · ')}</span>
        <button type="button" onClick={() => onNavigate(`/admin/pipeline?tab=estimates&estimateId=${encodeURIComponent(est.id)}`)} style={{ ...S.btnSec, minHeight: 36, color: 'var(--waves-ocean, #065A8C)', padding: '0 10px' }}>Open</button>
      </div>
    )),
    ...(ctx.recent_calls || []).map((c) => <div key={c.id}><strong>Last call:</strong> {c.summary}</div>),
    ...(ctx.recent_texts || []).map((t, i) => <div key={`sms-${i}`}><strong>Last text:</strong> {t.text}</div>),
    ctx.last_visit && <div key="last"><strong>Last visit:</strong> {formatShortDate(ctx.last_visit.date)}{ctx.last_visit.service_type ? ` · ${ctx.last_visit.service_type}` : ''}</div>,
    ...(ctx.property_notes || []).map((n, i) => <div key={`note-${i}`} style={{ color: 'var(--text-secondary, #52525B)' }}>{n}</div>),
  ].filter(Boolean);

  if (!lines.length) return <div style={{ ...S.card, color: 'var(--text-secondary, #52525B)' }}>No prior calls, texts, or open quotes on file.</div>;
  return (
    <div style={{ ...S.card, display: 'flex', flexDirection: 'column', gap: 8 }}>
      {lines}
      {customerId && <div style={{ color: 'var(--text-secondary, #52525B)' }}>Access codes hidden on screen-pop.</div>}
    </div>
  );
}

function PriorityTwoSection({ detail, onNavigate }) {
  const questions = detail?.open_questions || [];
  return (
    <section aria-label="Previous context and open questions" style={S.col}>
      <h3 style={S.h3}>2. Previous context and open questions</h3>
      {questions.length > 0 && (
        <div data-testid="screen-pop-open-questions" style={{ ...S.card, borderLeft: '4px solid var(--status-red, #C8312F)', display: 'flex', flexDirection: 'column', gap: 8 }}>
          {questions.map((q, i) => (
            <div key={`${q.kind}-${i}`}>
              <div style={{ fontWeight: 700, color: 'var(--status-red, #C8312F)' }}>{q.label}</div>
              <div>{q.text}</div>
            </div>
          ))}
        </div>
      )}
      <ContextCard ctx={detail?.previous_context || {}} customerId={detail?.customer?.id || null} onNavigate={onNavigate} />
    </section>
  );
}

function PropertySwitcher({ properties, selectedId, onSelect }) {
  if (properties.length < 2) return null;
  return (
    <div role="group" aria-label="Select property" style={{ padding: '10px 16px', borderBottom: '1px solid var(--border-default, #E4E4E7)', display: 'flex', flexWrap: 'wrap', gap: 6, flexShrink: 0 }}>
      {properties.map((p) => {
        const active = String(p.id) === String(selectedId);
        return (
          <button key={p.id} type="button" aria-pressed={active} onClick={() => onSelect(p.id)} style={{ ...(active ? S.btnPri : S.btnSec), minHeight: 44, border: active ? '1px solid #065A8C' : '1px solid var(--border-strong, #D4D4D8)' }}>
            {p.label || p.address || 'Property'}
          </button>
        );
      })}
    </div>
  );
}

function FooterActions({ detail, isMobile, onNavigate }) {
  const minH = isMobile ? 48 : 44;
  const disabled = !detail;
  const cid = detail?.customer?.id || null;
  const pid = detail?.selected_property_id || null;
  const ct = detail?.caller_type || 'new';
  const primaryLabel = ct === 'lead' ? 'Book Lead Now' : (ct === 'new' ? 'Book by Address' : 'New Appointment');
  const p = new URLSearchParams({ tab: 'schedule', book: '1' });
  if (cid) p.set('customer', cid);
  if (pid) p.set('propertyId', pid);
  const primaryPath = `/admin/dispatch?${p.toString()}`;
  const secondaryPath = cid ? `/admin/customers?customerId=${encodeURIComponent(cid)}` : '/admin/pipeline?tab=new';
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10, padding: '12px 16px', borderTop: '1px solid var(--border-default, #E4E4E7)', background: 'var(--surface-primary, #FFFFFF)', flexShrink: 0 }}>
      <button type="button" disabled={disabled} onClick={() => onNavigate(primaryPath)} style={{ ...S.btnPri, minHeight: minH, opacity: disabled ? 0.5 : 1 }}>{primaryLabel}</button>
      <button type="button" disabled={disabled} onClick={() => onNavigate(secondaryPath)} style={{ ...S.btnSec, minHeight: minH, opacity: disabled ? 0.5 : 1 }}>{cid ? 'Open Customer' : 'Create Quote'}</button>
    </div>
  );
}

function ScreenPopDrawer({ isMobile, activeCall, detail, loadingDetail, callerName, callerType, address, onClose, onSelectProperty, onNavigate }) {
  const drawerStyle = isMobile
    ? { position: 'fixed', inset: 0, zIndex: 130, background: 'var(--surface-primary, #FFFFFF)', color: 'var(--text-primary, #18181B)', display: 'flex', flexDirection: 'column', paddingTop: 'env(safe-area-inset-top)', paddingBottom: 'env(safe-area-inset-bottom)' }
    : { position: 'fixed', top: 48, right: 0, bottom: 0, width: 420, maxWidth: '100vw', zIndex: 120, background: 'var(--surface-primary, #FFFFFF)', color: 'var(--text-primary, #18181B)', borderLeft: '1px solid var(--border-strong, #D4D4D8)', display: 'flex', flexDirection: 'column' };
  const isEnded = activeCall.state === 'ended';

  return (
    <aside role="dialog" aria-label="Inbound call screen-pop" data-testid="call-screen-pop-drawer" style={drawerStyle}>
      <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--border-default, #E4E4E7)', display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 10, flexShrink: 0 }}>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 14, fontWeight: 700, color: isEnded ? 'var(--text-secondary, #52525B)' : 'var(--waves-ocean, #065A8C)' }}>
            {CALLER_LABELS[callerType] || 'Caller'}{isEnded ? ' · Call ended, finish booking' : ''}
          </div>
          <h2 style={{ margin: '2px 0 0', fontSize: 20, fontWeight: 700, color: 'var(--text-primary, #18181B)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{callerName}</h2>
          {address && <div style={{ fontSize: 14, color: 'var(--text-secondary, #52525B)', marginTop: 2 }}>{address}</div>}
          <div style={{ maxHeight: 96, overflowY: 'auto' }}>{(detail?.home_people || []).map((p) => (
            <div key={`${p.name}-${p.role}`} data-testid="screen-pop-home-person" style={{ fontSize: 14, color: 'var(--text-secondary)', marginTop: 2 }}>
              {p.is_home ? `${p.role}: ${p.name}` : `${p.role} at the home of ${p.name}`}
            </div>
          ))}</div>
        </div>
        <button type="button" aria-label="Minimize call screen-pop" onClick={onClose} style={{ ...S.btnSec, width: 44, height: 44, fontSize: 20, fontWeight: 400, padding: 0, flexShrink: 0 }}>×</button>
      </div>
      <PropertySwitcher properties={detail?.properties || []} selectedId={detail?.selected_property_id} onSelect={onSelectProperty} />
      <div style={{ flex: 1, overflowY: 'auto', padding: 16, display: 'flex', flexDirection: 'column', gap: 18 }}>
        {!detail ? <div style={{ fontSize: 14, color: 'var(--text-secondary, #52525B)' }}>{loadingDetail ? 'Loading caller context...' : 'Caller context unavailable.'}</div> : (<>
          <PriorityOneSection detail={detail} isMobile={isMobile} onNavigate={onNavigate} />
          <PriorityTwoSection detail={detail} onNavigate={onNavigate} />
        </>)}
      </div>
      <FooterActions detail={detail} isMobile={isMobile} onNavigate={onNavigate} />
    </aside>
  );
}

function deriveCallView(activeCall, detail) {
  return {
    callerName: detail?.caller_name || activeCall.caller_name || 'Incoming Caller',
    callerType: detail?.caller_type || activeCall.caller_type || 'new',
    address: detail?.customer?.address || detail?.lead?.address || activeCall.address || null,
    openCount: (detail?.open_visits?.length || 0) + (detail?.open_questions?.length || 0),
  };
}

export default function CallScreenPop({ isMobile = false }) {
  const navigate = useNavigate();
  const fieldLock = useTechNavigationLock();
  const { activeCall, detail, loadingDetail, open, setOpen, elapsedSec, dismiss, selectProperty } = useCallScreenPop(true);
  if (!activeCall) return null;

  const { callerName, callerType, address, openCount } = deriveCallView(activeCall, detail);
  const onNavigate = (path) => {
    if (fieldLock?.navigationBusy || !confirmLeaveIfGuarded()) return;
    setOpen(false);
    navigate(path);
  };

  return (
    <div style={{ fontFamily: 'Roboto, sans-serif' }} data-testid="call-screen-pop-root">
      <ThinCallBar isMobile={isMobile} activeCall={activeCall} callerName={callerName} openCount={openCount} elapsedSec={elapsedSec} open={open} onToggle={() => setOpen((v) => !v)} onDismiss={dismiss} />
      {open && <ScreenPopDrawer isMobile={isMobile} activeCall={activeCall} detail={detail} loadingDetail={loadingDetail} callerName={callerName} callerType={callerType} address={address} onClose={() => setOpen(false)} onSelectProperty={selectProperty} onNavigate={onNavigate} />}
    </div>
  );
}
