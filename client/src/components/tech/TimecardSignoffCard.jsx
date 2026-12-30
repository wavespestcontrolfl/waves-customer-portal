// admin-ui-standard: v1
import { useCallback, useEffect, useState } from 'react';
import useReadAgain from '../../hooks/useReadAgain';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { formatETDateOnly } from '../../lib/timezone';
import { OpenRow, RowCard } from '../protocols/SheetRows';
import { SignatureName } from '../staffDocuments/FormParts';
import { signedNameValid } from '../staffDocuments/common';
import { ActionFeedback, Button, UiSurface } from '../ui';
import { requestReason } from '../../lib/requestReason';

const API = import.meta.env.VITE_API_URL || '';

// What the tech attests is what payroll pays: with an unpaid lunch on the week it is the paid hours (regular + overtime, both
// from the server) and the lunch taken off. With none (gate off) it is the shift hours.
function hoursOf(weekly) {
  const minutes = (key) => parseFloat(weekly[key]) || 0;
  const hours = (total) => `${(total / 60).toFixed(1)}h`;
  const lunch = minutes('unpaid_meal_minutes');
  return [
    lunch > 0 ? ['Paid', hours(minutes('regular_minutes') + minutes('overtime_minutes'))] : ['Total', hours(minutes('total_shift_minutes'))],
    lunch > 0 && ['Unpaid lunch', hours(lunch)],
    ['Overtime', hours(minutes('overtime_minutes'))],
    ['Jobs', String(weekly.job_count || 0)],
  ].filter(Boolean);
}

async function timecard(path, options = {}) {
  const res = await fetch(`${API}/api/tech/timetracking${path}`, {
    ...options, headers: { Authorization: `Bearer ${getAdminAuthToken()}`, ...(options.body && { 'Content-Type': 'application/json' }) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(requestReason(data.error, res.status, options.method)), { status: res.status });
  return data;
}

// The server says which week this tech should sign now, and whether they still can. Railway runs in UTC and a browser may not be
// in ET, so a date worked out here would drift near midnight.
const readWeek = () => timecard('/pending-signoff').then((week) => (week.weekly ? week : null));

export function useSignoffWeek() {
  const [week, setWeek] = useState(null);
  const [round, failed] = useReadAgain();
  const load = useCallback(() => readWeek().then(setWeek, (err) => { setWeek(null); failed(err); }), [failed]);
  useEffect(() => { load(); }, [load, round]);
  return { week, load };
}

// The hours of the week, and a full name that signs them.
export function TimecardForm({ week, onSigned }) {
  const [shown, setShown] = useState(week);
  const [signature, setSignature] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const { weekly, weekStart, reviewToken } = shown;
  const sign = async (event) => {
    event.preventDefault();
    setSaving(true);
    setError('');
    try {
      await timecard('/sign-week', { method: 'POST', body: JSON.stringify({ weekStart, signature: signature.trim(), reviewToken }) });
      await onSigned();
    } catch (failure) {
      // The office changed the hours while they were on screen: show them as they are now, to be read and signed again.
      const now = failure.status === 409 ? await readWeek().catch(() => null) : null;
      const changed = now?.pending && now.weekStart === weekStart && now.reviewToken !== reviewToken;
      if (changed) { setShown(now); setSignature(''); }
      setError(changed ? 'Your hours changed. Check them, then sign again.' : failure.message || 'Sign failed');
    }
    setSaving(false);
  };
  return (
    <form onSubmit={sign} className="space-y-5">
      <p className="m-0">Week of {formatETDateOnly(weekly.week_start || weekStart, { month: 'short', day: 'numeric' })}. Review and attest these hours.</p>
      <RowCard>{hoursOf(weekly).map(([name, value]) => <OpenRow key={name} name={name} value={value} />)}</RowCard>
      <SignatureName label="Type your full name (first and last) to sign" value={signature} onChange={setSignature} />
      <Button type="submit" className="w-full sm:w-auto" loading={saving} disabled={!signedNameValid(signature)}>Sign</Button>
      {error && <ActionFeedback error>{error}</ActionFeedback>}
    </form>
  );
}

// Last week's hours, on Today. Nothing shows without a week to sign, or once the office approved it: the week is final. A signed week
// that waits for the office says so. A tech attests their own hours before a manager approves them, for the audit.
export default function TimecardSignoffCard() {
  const { week, load } = useSignoffWeek();
  if (!week) return null;
  const { weekly, pending } = week;
  if (!pending) {
    if (weekly.status === 'approved' || !weekly.tech_signed_at) return null;
    const signedAs = weekly.tech_signature ? ` as "${weekly.tech_signature}"` : '';
    return (
      <div className="tf-card tf-signoff-done">
        Last week signed{signedAs} — awaiting admin approval.
      </div>
    );
  }
  return (
    <UiSurface as="section" density="comfortable" aria-label="Sign Last Week's Timecard" className="space-y-2 text-16 text-zinc-900">
      <h3 className="m-0 text-18 font-medium text-zinc-900">Sign Last Week&apos;s Timecard</h3>
      <TimecardForm key={week.reviewToken} week={week} onSigned={load} />
    </UiSurface>
  );
}
