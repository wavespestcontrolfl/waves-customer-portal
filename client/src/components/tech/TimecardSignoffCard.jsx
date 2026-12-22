import { useCallback, useEffect, useState } from 'react';
import { getAdminAuthToken } from '../../lib/adminAuth';

const API = import.meta.env.VITE_API_URL || '';

function isValidSignoffName(value) {
  const cleaned = String(value || '').replace(/\s+/g, ' ').trim();
  return cleaned.length >= 3 && cleaned.length <= 180 && /^\S+(\s+\S+)+$/.test(cleaned);
}

function summarizeSignoffWeek(weekly, fallbackWeekStart) {
  const unpaidLunchMin = parseFloat(weekly.unpaid_meal_minutes) || 0;
  const otMin = parseFloat(weekly.overtime_minutes) || 0;
  const regMin = parseFloat(weekly.regular_minutes) || 0;
  const totalMin = parseFloat(weekly.total_shift_minutes) || 0;
  const hasUnpaidLunch = unpaidLunchMin > 0;
  const hoursMin = hasUnpaidLunch ? regMin + otMin : totalMin;
  return {
    weekLabel: weekly.week_start ? String(weekly.week_start).split('T')[0] : fallbackWeekStart,
    hours: (hoursMin / 60).toFixed(1),
    hoursLabel: hasUnpaidLunch ? 'paid' : 'total',
    hasUnpaidLunch,
    unpaidLunchHrs: (unpaidLunchMin / 60).toFixed(1),
    otHrs: (otMin / 60).toFixed(1),
    jobCount: weekly.job_count || 0,
  };
}

function useSignoffWeek() {
  const [weekly, setWeekly] = useState(null);
  const [weekStart, setWeekStart] = useState(null);
  const [reviewToken, setReviewToken] = useState(null);
  const [pending, setPending] = useState(false);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      // Server is the source of truth for "what week should this tech
      // sign right now?" — Railway runs UTC, browser may not be in ET,
      // so computing the boundary client-side drifts near midnight.
      // The endpoint anchors on ET via shared helpers.
      const token = getAdminAuthToken();
      const res = await fetch(`${API}/api/tech/timetracking/pending-signoff`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        setWeekly(null);
        setPending(false);
        setReviewToken(null);
      } else {
        const data = await res.json();
        setWeekly(data.weekly || null);
        setWeekStart(data.weekStart || null);
        setReviewToken(data.reviewToken || null);
        setPending(data.pending === true);
      }
    } catch {
      setWeekly(null);
      setReviewToken(null);
    } finally {
      // Always clear loading — a non-OK fetch used to early-return
      // before this line, leaving loading stuck true and the card
      // permanently null until a full page reload.
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);
  return { weekly, weekStart, reviewToken, pending, loading, load };
}

function SignoffForm({ techName, weekly, weekStart, reviewToken, onSigned }) {
  const [signature, setSignature] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState(null); // {message, isError}
  // What the tech attests is what payroll pays: with an unpaid lunch on the
  // week, show paid hours (regular + overtime, both from the server) and the
  // lunch taken off. With none (gate off), the card is exactly as before.
  const summary = summarizeSignoffWeek(weekly, weekStart);
  const canSign = isValidSignoffName(signature);
  const disabled = submitting || !canSign;

  const handleSign = async () => {
    if (!canSign) {
      setFeedback({ message: 'Type your full name (first and last) to sign', isError: true });
      return;
    }
    setSubmitting(true);
    setFeedback(null);
    try {
      const token = getAdminAuthToken();
      const r = await fetch(`${API}/api/tech/timetracking/sign-week`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          weekStart,
          signature: signature.trim(),
          reviewToken,
        }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
      setSignature('');
      setFeedback({ message: 'Timecard signed', isError: false });
      onSigned();
    } catch (e) {
      setFeedback({ message: e.message || 'Sign failed', isError: true });
    }
    setSubmitting(false);
  };

  return (
    <div className="tf-card tf-card-main tf-signoff-card">
      <h3 className="tf-sheet-title">Sign Last Week's Timecard</h3>
      <div className="tf-muted tf-sheet-sub">Week of {summary.weekLabel} — review and attest these hours.</div>
      <div className="tf-signoff-stats">
        <div><strong>{summary.hours}h</strong> <span>{summary.hoursLabel}</span></div>
        {summary.hasUnpaidLunch && (
          <div><span>Unpaid lunch</span> <strong>{summary.unpaidLunchHrs}h</strong></div>
        )}
        <div><strong>{summary.otHrs}h</strong> <span>OT</span></div>
        <div><strong>{summary.jobCount}</strong> <span>jobs</span></div>
      </div>
      <label htmlFor="tf-timecard-signature" className="tf-signoff-label">Type your full name (first and last) to sign:</label>
      <input
        id="tf-timecard-signature"
        value={signature}
        onChange={(e) => setSignature(e.target.value)}
        placeholder={techName ? `e.g. ${techName}` : 'Your full name'}
        autoComplete="name"
        className="tf-input tf-signoff-input"
      />
      <button
        onClick={handleSign}
        disabled={disabled}
        className="tf-button tf-primary tf-sheet-submit"
        style={submitting ? { cursor: 'wait' } : undefined}
      >
        {submitting ? 'Signing…' : 'Sign Timecard'}
      </button>
      {feedback && (
        <div className={`tf-alert tf-signoff-feedback ${feedback.isError ? 'tf-error' : 'tf-signoff-ok'}`}>{feedback.message}</div>
      )}
    </div>
  );
}

// Sign-off card — surfaces last week's weekly summary and a "Sign
// timecard" button when the tech hasn't yet acknowledged the hours.
// Quietly hides itself when there's no last-week data, when the week
// is already approved by admin (sign-off is moot), or when the tech
// has already signed. Lets the employee attest their own hours
// before manager approval, which is the audit value here.
export default function TimecardSignoffCard({ techName }) {
  const { weekly, weekStart, reviewToken, pending, loading, load } = useSignoffWeek();
  if (loading || !weekly) return null;
  // Server is authoritative on whether sign-off is pending. pending
  // is false for both "already signed" AND "already approved" — split
  // those: approved weeks render nothing (the week is final, no need
  // to surface anything to the tech), signed-but-not-yet-approved
  // weeks render the green "awaiting" confirmation.
  if (!pending) {
    if (weekly.status === 'approved' || !weekly.tech_signed_at) return null;
    const signedAs = weekly.tech_signature ? ` as "${weekly.tech_signature}"` : '';
    return (
      <div className="tf-card tf-signoff-done">
        Last week signed{signedAs} — awaiting admin approval.
      </div>
    );
  }

  return <SignoffForm techName={techName} weekly={weekly} weekStart={weekStart} reviewToken={reviewToken} onSigned={load} />;
}
