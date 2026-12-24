// admin-ui-standard: v1
import { useState } from 'react';
import { Button } from '../ui';
import { adminFetch } from '../../lib/adminFetch';

// Confirm on the "check this address" box of New Appointment and the estimate
// screen. The server offers it (notice.confirm) only when a yes settles the
// question; onAnswer gets what the box should say now, null when settled.
export default function AddressConfirmButton({ notice, customerId, propertyId, serviceAddress, onAnswer }) {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  if (!notice?.confirm) return null;

  const confirm = async () => {
    setSaving(true);
    setError('');
    try {
      const r = await adminFetch('/admin/triage/confirm-address', {
        method: 'POST',
        body: { customer_id: customerId, property_id: propertyId, service_address: serviceAddress, cards: notice.confirm.cards },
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
    <div className="mt-2">
      <Button variant="secondary" size="sm" loading={saving} onClick={confirm}>Confirm</Button>
      {error && <div role="alert" className="mt-1 text-14">{error}</div>}
    </div>
  );
}
