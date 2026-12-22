import { useEffect, useState } from 'react';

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
  return savedDay ? `Saved · ${savedDay}` : 'Optional';
}

function MowingDayChips({ savedDay, disabled, onPick }) {
  return (
    <div role="group" aria-label="Mowing day" className="mt-2.5 grid grid-cols-7 gap-1">
      {MOW_DAYS.map((day) => {
        const active = savedDay === day;
        const cls = active
          ? 'min-h-[44px] rounded-md border border-sky-800 bg-sky-800 px-0.5 text-xs font-semibold text-white'
          : 'min-h-[44px] rounded-md border border-zinc-200 bg-zinc-50 px-0.5 text-xs font-medium text-zinc-800 hover:bg-zinc-100';
        return (
          <button key={day} type="button" aria-pressed={active} disabled={disabled} onClick={() => onPick(day)} className={cls}>
            {day}
          </button>
        );
      })}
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
    <div data-testid="tech-mowing-day-card" className="mt-3 rounded-lg border border-zinc-200 bg-white p-3">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-ui-body font-medium text-zinc-900">Which day is this lawn mowed?</span>
        <span className="shrink-0 text-xs text-zinc-500">{statusLabel({ customerNote, savingDay, savedDay })}</span>
      </div>
      {customerNote ? (
        <div data-testid="tech-mowing-day-conflict" className="mt-2 text-xs font-medium text-zinc-700">{customerNote}</div>
      ) : (
        <MowingDayChips savedDay={savedDay} disabled={disabled} onPick={handlePick} />
      )}
      {error ? <div role="alert" className="mt-2 text-xs text-red-600">{error}</div> : null}
    </div>
  );
}
