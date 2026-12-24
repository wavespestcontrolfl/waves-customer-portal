// admin-ui-standard: v1
import { useState } from 'react';
import { Button } from '../ui';
import { adminFetch } from '../../lib/adminFetch';
import { ADDRESS_ASK_FOOTER } from '../../lib/addressAsks';

// What the "check this address" box says on New Appointment and the estimate
// screen (which passes the address typed on it), and its Confirm. The server
// offers Confirm (notice.confirm) only when a yes settles the question;
// onAnswer gets what the box should say now, null when settled.
export default function AddressAskContent({ notice, customerId, propertyId, serviceAddress, onAnswer }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const confirm = async () => {
    setSaving(true);
    setError('');
    try {
      const r = await adminFetch('/admin/triage/confirm-address', {
        method: 'POST',
        body: { customer_id: customerId, property_id: propertyId, service_address: serviceAddress, ...notice.confirm },
      });
      const data = await r.json();
      if (!r.ok) setError(data.error || 'Could not confirm the address');
      if ('address_notice' in data) onAnswer(data.address_notice);
    } catch {
      setError('Could not confirm the address. Try again.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
      <strong>{notice.heading}</strong>
      {` — ${notice.message} ${ADDRESS_ASK_FOOTER}`}
      {serviceAddress !== undefined && notice.kind === 'unit' && ' This lookup may be the whole building, not the unit.'}
      {notice.confirm && (
        <div className="mt-2">
          <Button variant="primary" size="sm" loading={saving} onClick={confirm}>Confirm</Button>
        </div>
      )}
      {error && <div role="alert" className="mt-1 text-14">{error}</div>}
    </>
  );
}
