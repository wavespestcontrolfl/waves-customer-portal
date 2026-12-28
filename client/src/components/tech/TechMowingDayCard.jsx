// admin-ui-standard: v1
import { useEffect, useState } from 'react';
import { ActionFeedback, Button } from '../ui';

const MOW_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

function conflictMessage(err) {
  const payload = err?.details || err?.data || err?.body || err || {};
  const days = Array.isArray(payload.existingMowingDays) ? payload.existingMowingDays.filter(Boolean) : [];
  return days.length ? `Saved by customer: ${days.join(', ')}` : 'Mowing details already saved by customer';
}

function isAlreadySavedConflict(err) {
  const payload = err?.details || err?.data || err?.body || err || {};
  return err?.status === 409 && payload.code === 'MOWING_ALREADY_SAVED';
}

function statusLabel({ customerNote, savingDay, savedDay }) {
  if (customerNote) return 'On file';
  if (savingDay) return 'Saving…';
  return savedDay ? `Saved · ${savedDay}` : '';
}

// Seven across, like the watering days on the same sheet: 48px field targets, 14px words.
function MowingDayChips({ savedDay, disabled, onPick }) {
  return (
    <div role="group" aria-label="Mowing day" className="mt-2.5 grid grid-cols-7 gap-0.5">
      {MOW_DAYS.map((day) => (
        <Button key={day} density="touch" className="min-w-0 !px-0" aria-pressed={savedDay === day} disabled={disabled} onClick={() => onPick(day)}>
          {day}
        </Button>
      ))}
    </div>
  );
}

export default function TechMowingDayCard({ service, request, eligible = false, locked = false }) {
  const customerId = service?.customerId || service?.customer_id;
  const serviceId = service?.id;
  const [latched, setLatched] = useState(eligible === true);
  const [savedDay, setSavedDay] = useState(null);
  const [savingDay, setSavingDay] = useState(null);
  const [customerNote, setCustomerNote] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    setLatched(eligible === true);
    setSavedDay(null);
    setSavingDay(null);
    setCustomerNote('');
    setError('');
  }, [serviceId]);

  useEffect(() => {
    if (eligible === true) setLatched(true);
  }, [eligible]);

  const ready = latched && Boolean(customerId) && Boolean(serviceId) && typeof request === 'function';
  if (!ready) return null;

  const disabled = locked || Boolean(savingDay) || Boolean(customerNote);

  const handlePick = async (day) => {
    if (disabled || day === savedDay) return;
    setError('');
    setSavingDay(day);
    try {
      await request('/admin/lawn-assessment/mowing-day', {
        method: 'POST',
        body: JSON.stringify({ customerId, serviceId, mowingDay: day, replacingDay: savedDay }),
      });
      setSavedDay(day);
    } catch (err) {
      if (isAlreadySavedConflict(err)) setCustomerNote(conflictMessage(err));
      else setError(err?.message || 'Could not save mowing day');
    }
    setSavingDay(null);
  };

  return (
    <div data-testid="tech-mowing-day-card" className="tech-visit-light-card mt-3">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-ui-body font-medium">Which day is this lawn mowed?</span>
        <span role="status" className="shrink-0 text-14 text-ink-secondary">{statusLabel({ customerNote, savingDay, savedDay })}</span>
      </div>
      {customerNote ? (
        <div data-testid="tech-mowing-day-conflict" className="mt-2 text-14 font-medium">{customerNote}</div>
      ) : (
        <MowingDayChips savedDay={savedDay} disabled={disabled} onPick={handlePick} />
      )}
      {error ? <ActionFeedback error className="mt-2">{error}</ActionFeedback> : null}
    </div>
  );
}
