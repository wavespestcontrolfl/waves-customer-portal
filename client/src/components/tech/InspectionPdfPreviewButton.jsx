import React, { Suspense, lazy, useState } from 'react';
import { createPortal } from 'react-dom';
import { FileText } from 'lucide-react';
import useModalFocus from '../../hooks/useModalFocus';
import { Button } from '../ui';

const LazyServiceReportDocument = lazy(() => import('../../pages/ServiceReportDocument'));

const HEADLINES = {
  Yes: 'Rodent activity was found during today’s inspection.',
  'Inconclusive / Historical': 'Historical or inconclusive rodent evidence was observed during today’s inspection.',
};

function formatPreviewValue(raw) {
  if (Array.isArray(raw)) return raw.map((item) => String(item ?? '').trim()).filter(Boolean).join(', ');
  return String(raw ?? '').trim();
}

function todayETDateString() {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function buildPreviewFindings(schema, record) {
  const fields = Array.isArray(schema?.fields) ? schema.fields : [];
  const values = record?.values || {};
  return fields
    .filter((f) => !f.internal && formatPreviewValue(values[f.key]) !== '')
    .map((f) => {
      const formatted = formatPreviewValue(values[f.key]);
      return {
        fieldKey: f.key,
        customerLabel: f.label,
        value: formatted,
        customerValueLabel: formatted,
      };
    });
}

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

function pickFirst(candidates, fallback = '') {
  return candidates.find(Boolean) || fallback;
}

function strField(obj, key, fallback = '') {
  return (obj && obj[key]) || fallback;
}

export function buildRodentInspectionPreviewData(input) {
  const { service, visit, contact, form, record, schema, draftText, photos } = input || {};
  const findings = buildPreviewFindings(schema, record);
  const summary = String(draftText || '').trim();
  const headline = HEADLINES[strField(record && record.values, 'activity_found')]
    || 'No current rodent activity was observed during today’s inspection.';
  return {
    serviceRecordId: 'PREVIEW',
    serviceType: pickFirst([strField(visit, 'serviceType'), strField(service, 'serviceType')], 'Rodent Inspection Service'),
    serviceDisplayName: 'Rodent Inspection',
    serviceDate: pickFirst([strField(visit, 'scheduledDate'), strField(service, 'scheduledDate')], todayETDateString()),
    customerName: pickFirst([strField(visit, 'customerName'), strField(service, 'customerName')]),
    serviceAddress: formatPreviewAddress(visit, service),
    customerPhone: strField(contact, 'phone'),
    customerEmail: strField(contact, 'email'),
    technicianName: pickFirst([strField(service, 'technicianName'), strField(visit, 'technicianName')]),
    customerInteraction: strField(form, 'customerHome'),
    summary,
    typedReport: {
      type: 'rodent_inspection',
      label: strField(schema, 'label', 'Rodent Inspection'),
      todaysResult: { headline, body: summary },
      findings,
    },
    photos: mapPreviewPhotos(photos),
  };
}

function PdfPreviewModal({ data, onClose }) {
  const dialogRef = useModalFocus(true, onClose);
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
        <Button type="button" variant="secondary" className="tech-visit-action" onClick={onClose}>
          Close preview
        </Button>
      </div>
      <div style={{ flex: 1, overflowY: 'auto', padding: '16px 12px calc(32px + env(safe-area-inset-bottom, 0px))', background: '#e7e5e4' }}>
        <Suspense fallback={<p style={{ textAlign: 'center', color: '#1c1917' }}>Loading preview…</p>}>
          <LazyServiceReportDocument data={data} />
        </Suspense>
      </div>
    </div>,
    document.body,
  );
}

export default function InspectionPdfPreviewButton({ show = true, previewData, locked = false }) {
  const [open, setOpen] = useState(false);
  if (!show || !previewData) return null;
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
        <FileText size={16} aria-hidden="true" /> Preview exact PDF
      </Button>
      {open && <PdfPreviewModal data={previewData} onClose={() => setOpen(false)} />}
    </>
  );
}
