import React, { Suspense, useCallback, useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { FileText, X } from 'lucide-react';
import useModalFocus from '../../hooks/useModalFocus';
import { lazyPanel } from '../LazyPanel';
import { ActionFeedback, Button } from '../ui';

const LazyServiceReportDocument = lazyPanel(() => import('../../pages/ServiceReportDocument'));

function formatPreviewAddress(visit, service) {
  const addr = visit?.address;
  if (addr && typeof addr === 'object') {
    return [addr.line1, addr.line2, addr.city, addr.state, addr.zip].filter(Boolean).join(', ');
  }
  return service?.address || '';
}

function mapPreviewPhotos(photos) {
  return (Array.isArray(photos) ? photos : []).map((p, idx) => ({
    id: p.id || `preview-${idx}`,
    url: p.url || p.data,
    caption: p.caption || '',
    photoType: p.photo_type || p.photoType || 'issue',
  }));
}

function normalizePreviewValues(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [key, val] of Object.entries(raw)) {
    if (Array.isArray(val)) {
      const joined = val.map((item) => String(item ?? '').trim()).filter(Boolean).join(', ');
      if (joined) out[key] = joined;
    } else if (val != null && String(val).trim() !== '') {
      out[key] = typeof val === 'number' ? val : String(val).trim();
    }
  }
  return out;
}

const pickFirst = (candidates, fallback = '') => candidates.find(Boolean) || fallback;
const strField = (obj, key, fallback = '') => (obj && obj[key]) || fallback;

export function buildRodentInspectionPreviewData(input) {
  const { service, visit, contact, form, photos, typedReport, serviceDate } = input || {};
  const summary = String(typedReport?.todaysResult?.body || '').trim();
  return {
    serviceRecordId: 'PREVIEW',
    serviceType: pickFirst([strField(visit, 'serviceType'), strField(service, 'serviceType')], 'Rodent Inspection Service'),
    serviceDisplayName: strField(typedReport, 'label', 'Rodent Inspection'),
    serviceDate: pickFirst([serviceDate, strField(visit, 'scheduledDate'), strField(service, 'scheduledDate')]),
    customerName: pickFirst([strField(visit, 'customerName'), strField(service, 'customerName')]),
    serviceAddress: formatPreviewAddress(visit, service),
    customerPhone: strField(contact, 'phone'),
    customerEmail: strField(contact, 'email'),
    technicianName: pickFirst([strField(service, 'technicianName'), strField(visit, 'technicianName')]),
    customerInteraction: strField(form, 'customerHome'),
    summary,
    typedReport,
    photos: mapPreviewPhotos(photos),
  };
}

function PdfPreviewBody({ loading, error, data, onRetry }) {
  if (loading) return <p style={{ textAlign: 'center', color: '#1c1917' }}>Loading exact customer PDF preview…</p>;
  if (error) {
    return (
      <div style={{ maxWidth: 460, margin: '24px auto', display: 'grid', gap: 12 }}>
        <ActionFeedback error>{error}</ActionFeedback>
        <Button type="button" variant="secondary" onClick={onRetry}>Retry</Button>
      </div>
    );
  }
  if (!data) return null;
  return (
    <Suspense fallback={<p style={{ textAlign: 'center', color: '#1c1917' }}>Loading preview…</p>}>
      <LazyServiceReportDocument data={data} />
    </Suspense>
  );
}

function PdfPreviewModal({ previewRequest, onClose }) {
  const dialogRef = useModalFocus(true, onClose);
  const [state, setState] = useState({ loading: true, error: '', data: null });
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);

  useEffect(() => {
    let cancelled = false;
    setState({ loading: true, error: '', data: null });
    (async () => {
      try {
        const answer = await previewRequest.request(`/admin/dispatch/${previewRequest.serviceId}/standard-wording`, {
          method: 'POST',
          body: JSON.stringify({
            values: normalizePreviewValues(previewRequest.values),
            technicianReportBody: previewRequest.draftText || '',
            includeSnapshot: true,
          }),
        });
        if (cancelled) return;
        if (!answer?.available || !answer?.typedReport) {
          setState({ loading: false, error: 'Exact PDF preview is unavailable for the current findings.', data: null });
          return;
        }
        const data = buildRodentInspectionPreviewData({
          ...previewRequest,
          typedReport: answer.typedReport,
          serviceDate: answer.serviceDate,
        });
        setState({ loading: false, error: '', data });
      } catch {
        if (!cancelled) setState({ loading: false, error: 'Couldn’t load exact PDF preview — try again.', data: null });
      }
    })();
    return () => { cancelled = true; };
  }, [previewRequest, attempt]);

  if (typeof document === 'undefined') return null;
  return createPortal(
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label="Exact PDF preview"
      onClick={(e) => { e.stopPropagation(); if (e.target === e.currentTarget) onClose(); }}
      style={{
        position: 'fixed', inset: 0, zIndex: 1150, background: 'rgba(17, 19, 21, 0.86)',
        display: 'flex', flexDirection: 'column',
      }}
    >
      <div
        style={{
          display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12,
          padding: 'calc(10px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) 10px calc(16px + env(safe-area-inset-left, 0px))',
          background: '#181b1f', borderBottom: '1px solid #2c313a', color: '#f4f5f6',
        }}
      >
        <strong style={{ fontSize: 15 }}>Exact customer PDF preview</strong>
        <Button aria-label="Close preview" type="button" variant="secondary" className="tech-visit-action" onClick={onClose}>
          <X size={20} aria-hidden />
        </Button>
      </div>
      <div style={{ flex: 1, overflowY: 'auto', padding: '16px 12px calc(32px + env(safe-area-inset-bottom, 0px))', background: '#e7e5e4' }}>
        <PdfPreviewBody loading={state.loading} error={state.error} data={state.data} onRetry={retry} />
      </div>
    </div>,
    document.body,
  );
}

export default function InspectionPdfPreviewButton({ show = true, previewRequest, locked = false }) {
  const [open, setOpen] = useState(false);
  if (!show || !previewRequest?.request || !previewRequest?.serviceId) return null;
  return (
    <>
      <Button
        type="button"
        variant="secondary"
        className="tech-visit-action tech-visit-wide"
        style={{ marginBottom: 12 }}
        disabled={locked}
        onClick={() => setOpen(true)}
      >
        <FileText size={16} aria-hidden="true" /> Preview
      </Button>
      {open && <PdfPreviewModal previewRequest={previewRequest} onClose={() => setOpen(false)} />}
    </>
  );
}
