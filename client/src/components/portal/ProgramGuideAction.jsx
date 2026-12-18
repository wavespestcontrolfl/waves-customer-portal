import React, { useEffect, useId, useState } from 'react';
import { createPortal } from 'react-dom';
import { CalendarDays, X } from 'lucide-react';
import { api } from '../../utils/api';
import useLockBodyScroll from '../../hooks/useLockBodyScroll';
import { useBiometricLock } from '../BiometricGate';
import { COLORS as B, FONTS } from '../../theme-brand';
import Icon from '../Icon';
import {
  OutlineSectionsList,
  SnapshotAside,
  findToday,
  programFor,
} from './OutlineSectionsView';

export const SUPPORTED_PROGRAM_GUIDE_LINES = new Set([
  'lawn_care',
  'pest_control',
  'tree_shrub',
  'mosquito',
]);

const SERVICE_MATCHERS = {
  lawn_care: (text) => text.includes('lawn') || text.includes('turf') || text.includes('fertiliz'),
  pest_control: (text) => text.includes('pest') || text.includes('general'),
  tree_shrub: (text) => text.includes('tree') || text.includes('shrub') || text.includes('palm'),
  mosquito: (text) => text.includes('mosquito'),
};

function rowMatchesGuideService(serviceId, visit = {}) {
  const family = String(visit.serviceFamily || '').toLowerCase();
  if (family) return family === serviceId;
  const matcher = SERVICE_MATCHERS[serviceId];
  if (!matcher) return false;
  const text = String(visit.serviceType || visit.service_type || visit.type || '').toLowerCase();
  return matcher(text);
}

function isCommercialContext({ serviceId, customer, nextService, upcomingServices }) {
  const propType = String(customer?.propertyType || customer?.property_type || '').trim().toLowerCase();
  if (propType === 'commercial') return true;
  const visits = [nextService, ...(Array.isArray(upcomingServices) ? upcomingServices : [])].filter(Boolean);
  return visits.some((visit) => visit.isCommercial === true && rowMatchesGuideService(serviceId, visit));
}

function ProgramGuideBody({ state, onRetry, onOpenDocuments, onClose, buttonStyle }) {
  if (state.status === 'loading') {
    return (
      <div style={{ borderRadius: 10, border: '1px solid #E7E2D7', background: '#fff', padding: 20, color: '#475569', fontSize: 15 }}>
        Loading your seasonal program guide...
      </div>
    );
  }
  if (state.status === 'error') {
    return (
      <div style={{ borderRadius: 10, border: '1px solid #E7E2D7', background: '#fff', padding: 20, color: '#475569', fontSize: 15 }}>
        <p style={{ margin: 0 }}>Could not load this seasonal program guide right now.</p>
        <button type="button" onClick={onRetry} style={{ ...buttonStyle, marginTop: 12, display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          Try again
        </button>
      </div>
    );
  }
  if (state.status !== 'ready' || !state.guide) {
    return (
      <div style={{ borderRadius: 10, border: '1px solid #E7E2D7', background: '#fff', padding: 20, color: '#475569', fontSize: 15 }}>
        A seasonal program guide is not available for this property yet.
      </div>
    );
  }

  const content = state.guide;
  const today = findToday(content.sections);
  return (
    <div className="space-y-4">
      <div className="rounded-md border border-zinc-200 bg-white p-4 space-y-4">
        {content.intro && <p className="text-base leading-6 text-slate-600">{content.intro}</p>}
        <SnapshotAside content={content} today={today} />
      </div>
      <OutlineSectionsList sections={content.sections || []} today={today} />
      {onOpenDocuments && (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, paddingTop: 4 }}>
          <button type="button" onClick={onOpenDocuments} style={{ ...buttonStyle, display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            <Icon name="flask" size={14} strokeWidth={2} />
            <span>View applied products &amp; labels</span>
          </button>
          <button type="button" onClick={onClose} style={{ ...buttonStyle, minHeight: 44 }}>
            Done
          </button>
        </div>
      )}
    </div>
  );
}

function ProgramGuideDialog({ serviceId, state, onRetry, onOpenDocuments, onClose, buttonStyle }) {
  const titleId = useId();
  const program = programFor(state.guide || { serviceLine: serviceId });
  const heading = state.guide?.title || 'Your Seasonal Program Guide';

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1200,
        background: 'rgba(13, 35, 64, 0.56)',
        overflowY: 'auto',
        padding: 'max(16px, env(safe-area-inset-top)) 12px max(24px, env(safe-area-inset-bottom))',
        fontFamily: FONTS.body,
      }}
    >
      <div
        style={{
          maxWidth: 760,
          margin: '0 auto',
          borderRadius: 14,
          background: '#FAF8F3',
          border: '1px solid #D8D0C0',
          boxShadow: '0 18px 50px rgba(13, 35, 64, 0.28)',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            padding: '14px 18px',
            background: '#fff',
            borderBottom: '1px solid #E7E2D7',
          }}
        >
          <div>
            <div style={{ fontSize: 14, fontWeight: 700, letterSpacing: '0.06em', textTransform: 'uppercase', color: B.glassNavy }}>
              {program.badge}
            </div>
            <h2 id={titleId} style={{ margin: '2px 0 0', fontSize: 20, fontWeight: 700, color: B.glassNavy, lineHeight: 1.25 }}>
              {heading}
            </h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close seasonal program guide"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              justifyContent: 'center',
              minWidth: 44,
              minHeight: 44,
              borderRadius: 10,
              border: '1px solid #D8D0C0',
              background: '#fff',
              color: B.glassNavy,
              cursor: 'pointer',
              flexShrink: 0,
            }}
          >
            <X size={20} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>
        <div style={{ padding: 16 }}>
          <ProgramGuideBody state={state} onRetry={onRetry} onOpenDocuments={onOpenDocuments} onClose={onClose} buttonStyle={buttonStyle} />
        </div>
      </div>
    </div>
  );
}

const isGuideDialogVisible = (open, locked, supported, commercial) => open && !locked && supported && !commercial;

export default function ProgramGuideAction({
  serviceId,
  selectedProperty = null,
  customer = null,
  nextService = null,
  upcomingServices = [],
  onSwitchTab = null,
  buttonStyle = {},
}) {
  const [open, setOpen] = useState(false);
  const [state, setState] = useState({ status: 'idle', key: null, guide: null });
  const [reloadNonce, setReloadNonce] = useState(0);
  const biometricLocked = useBiometricLock();

  const supported = SUPPORTED_PROGRAM_GUIDE_LINES.has(serviceId);
  const commercial = isCommercialContext({ serviceId, customer, nextService, upcomingServices });
  const showDialog = isGuideDialogVisible(open, biometricLocked, supported, commercial);
  useLockBodyScroll(showDialog);
  const propertyId = selectedProperty?.propertyId || null;
  const cacheKey = `${serviceId}:${propertyId || 'default'}`;

  useEffect(() => {
    if (!open || !supported || commercial) return undefined;
    if (state.status === 'ready' && state.key === cacheKey && reloadNonce === 0) return undefined;

    let cancelled = false;
    setState({ status: 'loading', key: cacheKey, guide: null });
    api.getProgramGuide(serviceId, { propertyId })
      .then((data) => {
        if (cancelled) return;
        const next = data?.available && data?.content
          ? { status: 'ready', key: cacheKey, guide: data.content }
          : { status: 'unavailable', key: cacheKey, guide: null };
        setState(next);
      })
      .catch(() => {
        if (!cancelled) setState({ status: 'error', key: cacheKey, guide: null });
      });
    return () => { cancelled = true; };
  }, [open, supported, commercial, serviceId, propertyId, cacheKey, reloadNonce]);

  useEffect(() => {
    if (!showDialog) return undefined;
    const onKeyDown = (event) => { if (event.key === 'Escape') setOpen(false); };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showDialog]);

  if (!supported || commercial) return null;

  const openDocuments = typeof onSwitchTab === 'function'
    ? () => { setOpen(false); onSwitchTab('documents'); }
    : null;

  const dialog = showDialog ? (
    <ProgramGuideDialog
      serviceId={serviceId}
      state={state}
      onRetry={() => setReloadNonce((n) => n + 1)}
      onOpenDocuments={openDocuments}
      onClose={() => setOpen(false)}
      buttonStyle={buttonStyle}
    />
  ) : null;

  return (
    <>
      <button
        type="button"
        onClick={() => { setReloadNonce(0); setOpen(true); }}
        data-glass-accent=""
        style={{ ...buttonStyle, display: 'inline-flex', alignItems: 'center', gap: 8 }}
      >
        <CalendarDays size={15} strokeWidth={2} aria-hidden="true" />
        <span>Seasonal program guide</span>
      </button>

      {dialog && typeof document !== 'undefined' ? createPortal(dialog, document.body) : dialog}
    </>
  );
}
