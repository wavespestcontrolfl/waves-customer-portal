import { useState } from 'react';
import { useFieldPortalClass } from './fieldPortal';
import { createPortal } from 'react-dom';
import useModalFocus from '../../hooks/useModalFocus';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { useFeatureFlag } from '../../hooks/useFeatureFlag';

const API = import.meta.env.VITE_API_URL || '/api';

const SERVICE_TYPES = ['Pest', 'Lawn', 'Termite', 'Mosquito', 'Tree & Shrub', 'Other'];

// GATE_COMMISSION_SOLD_BY (owner 2026-10-29, D5 part 3b-1): a "Neighbor" flag for a new customer,
// and the visit id so the server can check the truck GPS. Both exist only while the gate is on.
const EMPTY_PROSPECT = { firstName: '', lastName: '', phone: '', address: '', city: '', zip: '' };
const PROSPECT_FIELDS = [
  ['firstName', 'First name', 'given-name'],
  ['lastName', 'Last name', 'family-name'],
  ['phone', 'Phone', 'tel'],
  ['address', 'Address', 'street-address'],
  ['city', 'City', 'address-level2'],
  ['zip', 'ZIP', 'postal-code'],
];

// Gate off: exactly the body the modal always sent.
function buildLeadBody({ neighbor, neighborEnabled, service, serviceType, notes, urgency, prospect }) {
  const base = { leadServiceType: serviceType, notes, urgency };
  if (neighbor) return { ...base, prospect };
  const body = { customerId: service?.customer_id || service?.customerId, ...base };
  return neighborEnabled ? { ...body, scheduledServiceId: service?.id } : body;
}

function prospectProblem(neighbor, prospect) {
  if (!neighbor) return '';
  const missing = ['firstName', 'phone', 'address', 'zip'].some((key) => !prospect[key].trim());
  return missing ? 'First name, phone, address and ZIP are required' : '';
}

// The customer card, or with the gate on a choice between this visit and a Neighbor.
function LeadWho({ neighborEnabled, mode, onMode, prospect, onProspect, customerName, address }) {
  return (
    <>
      {neighborEnabled && (
        <div className="tf-sales-pair">
          {[['visit', 'This visit'], ['neighbor', 'Neighbor']].map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => onMode(key)}
              aria-pressed={mode === key}
              className="tf-chip tf-sales-pair-btn"
            >
              {label}
            </button>
          ))}
        </div>
      )}
      {neighborEnabled && mode === 'neighbor' ? (
        <div className="tf-sales-stack">
          {PROSPECT_FIELDS.map(([key, label, autoComplete]) => (
            <label key={key} className="tf-sales-field">
              <span className="tf-sales-label">{label}</span>
              <input
                className="tf-input"
                placeholder={label}
                autoComplete={autoComplete}
                inputMode={key === 'phone' ? 'tel' : undefined}
                value={prospect[key]}
                onChange={e => onProspect(p => ({ ...p, [key]: e.target.value }))}
              />
            </label>
          ))}
        </div>
      ) : (
        /* Customer info */
        <div className="tf-sales-card">
          <div className="tf-sales-card-name">{customerName}</div>
          {address && <div className="tf-sales-sub">{address}</div>}
        </div>
      )}
    </>
  );
}

function resolveInitialServiceType(value) {
  return SERVICE_TYPES.includes(value) ? value : '';
}

// `initialProspect` (from the estimate tool's "the office needs to price this one") opens the Neighbor form filled in.
// `initialServiceType` (from the Visit Brief's zero-price Add-On prompt) pre-selects Lawn or Pest for one-tap flagging.
export default function FieldLeadModal({ service, onClose, onSubmit, initialProspect = null, initialServiceType }) {
  const fieldPortalClass = useFieldPortalClass();
  const dialogRef = useModalFocus(true, onClose);
  const [serviceType, setServiceType] = useState(() => resolveInitialServiceType(initialServiceType));
  const [notes, setNotes] = useState('');
  const [urgency, setUrgency] = useState('normal');
  const [submitting, setSubmitting] = useState(false);
  const [success, setSuccess] = useState(false);
  const [error, setError] = useState('');
  const neighborEnabled = useFeatureFlag('commission_sold_by', false);
  const [mode, setMode] = useState(initialProspect ? 'neighbor' : 'visit');
  const [prospect, setProspect] = useState({ ...EMPTY_PROSPECT, ...(initialProspect || {}) });

  const customerName = service?.customerName || `${service?.first_name || ''} ${service?.last_name || ''}`.trim() || 'Unknown';
  const address = service?.address || service?.address_line1 || '';

  const handleSubmit = async () => {
    if (!serviceType) { setError('Please select a service type'); return; }
    const neighbor = neighborEnabled && mode === 'neighbor';
    const problem = prospectProblem(neighbor, prospect);
    if (problem) { setError(problem); return; }
    setSubmitting(true);
    setError('');
    try {
      const token = getAdminAuthToken();
      const r = await fetch(`${API}/tech/field-lead`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(buildLeadBody({ neighbor, neighborEnabled, service, serviceType, notes, urgency, prospect })),
      });
      if (!r.ok) { const d = await r.json().catch(() => ({})); throw new Error(d.error || 'Failed'); }
      setSuccess(true);
      if (onSubmit) onSubmit();
      setTimeout(() => onClose(), 1500);
    } catch (err) {
      setError(err.message);
    }
    setSubmitting(false);
  };

  const portalClass = [fieldPortalClass, 'tech-sales-sheet', 'tf-sales-backdrop'].filter(Boolean).join(' ');

  return createPortal(
    <div ref={dialogRef} className={portalClass} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Flag Opportunity" onClick={onClose}>
      <div className="tf-sales-sheet" onClick={e => e.stopPropagation()}>
        <div className="tf-sales-head">
          <h3 className="tf-sales-title">Flag Opportunity</h3>
          <button type="button" aria-label="Close" onClick={onClose} className="tf-button tf-close-btn">&times;</button>
        </div>

        {success ? (
          <div className="tf-sales-success">
            <div className="tf-sales-check">&#10003;</div>
            <div className="tf-sales-done">Lead submitted!</div>
          </div>
        ) : (
          <>
            <div className="tf-sales-body">
              <LeadWho
                neighborEnabled={neighborEnabled} mode={mode} onMode={setMode} prospect={prospect} onProspect={setProspect}
                customerName={customerName} address={address}
              />

              {/* Service type */}
              <div className="tf-sales-field">
                <label className="tf-sales-label" htmlFor="fl-service-type">Service Type</label>
                <select id="fl-service-type" className="tf-input" value={serviceType} onChange={e => setServiceType(e.target.value)}>
                  <option value="">Select service...</option>
                  {SERVICE_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
                </select>
              </div>

              {/* Notes */}
              <div className="tf-sales-field">
                <label className="tf-sales-label" htmlFor="fl-notes">Notes</label>
                <textarea
                  id="fl-notes"
                  className="tf-input tf-sales-textarea"
                  value={notes} onChange={e => setNotes(e.target.value)}
                  placeholder="What did you observe?"
                  rows={3}
                />
              </div>

              {/* Urgency */}
              <div className="tf-sales-field">
                <span className="tf-sales-label" id="fl-urgency-label">Urgency</span>
                <div className="tf-sales-pair" role="group" aria-labelledby="fl-urgency-label">
                  {['normal', 'high'].map(u => (
                    <button
                      key={u}
                      type="button"
                      aria-pressed={urgency === u}
                      onClick={() => setUrgency(u)}
                      className="tf-chip tf-sales-pair-btn"
                    >
                      {u === 'high' ? 'Urgent' : 'Normal'}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <div className="tf-sales-foot">
              {error && <div role="alert" className="tf-alert tf-error tf-sales-alert">{error}</div>}
              <button type="button" onClick={handleSubmit} disabled={submitting} className="tf-button tf-primary">
                {submitting ? 'Submitting...' : 'Submit Lead'}
              </button>
            </div>
          </>
        )}
      </div>
    </div>,
    document.body,
  );
}
