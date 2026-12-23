// admin-ui-standard: v1
import React, { useState } from 'react';
import AdminLink from '../admin/AdminLink';
import { useDispatchAlerts } from '../../hooks/useDispatchAlerts';
import AlertCard from './AlertCard';
import { ActionFeedback, Button, UiSurface, buttonStyles, useConfirmDialog } from '../ui';

const PROTECTED_DECISION_TYPES = new Set([
  'visit_not_closed_out',
  'follow_up_needed',
  'tech_out_overflow',
]);

function ActionQueueBody({
  loading, error, feedbackRetryEnabled, retryAlerts, alerts,
  clearError, clearNotice, resolveAlert, onOpenJob, onOpenCloseout, decideNotClosedOut,
}) {
  if (loading) return <div className="text-14 text-ink-tertiary px-1 py-2">Loading alerts…</div>;
  if (error) {
    return feedbackRetryEnabled ? (
      <ActionFeedback error onRetry={retryAlerts} className="px-1 py-2">
        Failed to load alerts: {error}
      </ActionFeedback>
    ) : (
      <div className="text-14 text-alert-fg px-1 py-2">Failed to load alerts: {error}</div>
    );
  }
  if (alerts.length === 0) return <div className="text-14 text-ink-tertiary px-1 py-2">No active alerts.</div>;
  return (
    <>
      {clearError && <div className="text-14 text-alert-fg px-1 pb-2">Clear failed: {clearError}</div>}
      {clearNotice && <div role="status" className="text-14 text-ink-secondary px-1 pb-2">{clearNotice}</div>}
      {alerts.map((a) => (
        <AlertCard key={a.id} alert={a} onResolve={resolveAlert} onOpenJob={onOpenJob} onOpenCloseout={onOpenCloseout} onDecide={decideNotClosedOut} />
      ))}
    </>
  );
}

export default function ActionQueuePane({ onOpenJob, onOpenCloseout, feedbackRetryEnabled = false }) {
  const { alerts, total, loading, error, retryAlerts, resolveAlert, clearAlerts, decideNotClosedOut } = useDispatchAlerts();
  const [confirm, confirmDialog] = useConfirmDialog();
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState(null);
  const [clearNotice, setClearNotice] = useState(null);

  const openTotal = Math.max(alerts.length, Number.isFinite(total) ? total : alerts.length);
  const isTruncated = openTotal > alerts.length;
  const protectedCount = alerts.filter((a) => PROTECTED_DECISION_TYPES.has(a.type)).length;

  async function handleClearAll() {
    if (clearing || alerts.length === 0) return;
    const msg = protectedCount > 0
      ? 'Clear informational and overdue alerts? Decision cards (missed closeouts, follow-ups, and tech-out stops) stay open until decided.'
      : 'Clear all active Action Queue alerts? This marks them resolved and keeps audit history.';
    if (!(await confirm(msg, { confirmLabel: "Clear alerts" }))) return;
    setClearing(true);
    setClearError(null);
    setClearNotice(null);
    try {
      const data = await clearAlerts();
      const cleared = Number(data?.resolved ?? 0);
      if (protectedCount > 0) {
        setClearNotice(cleared > 0
          ? `Cleared ${cleared} alert${cleared === 1 ? '' : 's'}. Decision cards stay open until acted on.`
          : 'Only decision cards remain — each requires an action on the card.');
      }
    } catch (err) {
      setClearError(err?.message || 'Clear failed');
    } finally {
      setClearing(false);
    }
  }

  return (
    <UiSurface as="aside" density="comfortable" className="w-full xl:w-80 xl:flex-shrink-0 bg-white xl:border-l border-hairline border-zinc-200 flex flex-col">
      {confirmDialog}
      <div className="px-4 py-3 border-b border-hairline border-zinc-200 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <h2 className="text-14 font-bold text-ink-primary">Alerts</h2>
          <span className="text-14 text-ink-secondary tabular-nums">{isTruncated ? `${alerts.length} / ${openTotal}` : openTotal}</span>
        </div>
        <div className="flex items-center gap-1">
          <AdminLink href="/admin/alerts?tab=dispatch" className={buttonStyles({ variant: 'primary', density: 'comfortable', className: 'min-h-11 px-2' })}>All alerts</AdminLink>
          <Button variant="primary" onClick={handleClearAll} disabled={loading || clearing || alerts.length === 0} className="min-h-11 px-2">
            {clearing ? 'Clearing...' : 'Clear'}
          </Button>
        </div>
      </div>
      {isTruncated && (
        <div role="status" className="px-4 py-2 text-14 text-ink-secondary bg-zinc-50 border-b border-hairline border-zinc-200">
          Showing top {alerts.length} of {openTotal} open alerts. Resolve or decide cards to see more.
        </div>
      )}
      <div className="flex-1 overflow-y-auto p-3">
        <ActionQueueBody
          loading={loading}
          error={error}
          feedbackRetryEnabled={feedbackRetryEnabled}
          retryAlerts={retryAlerts}
          alerts={alerts}
          clearError={clearError}
          clearNotice={clearNotice}
          resolveAlert={resolveAlert}
          onOpenJob={onOpenJob}
          onOpenCloseout={onOpenCloseout}
          decideNotClosedOut={decideNotClosedOut}
        />
      </div>
    </UiSurface>
  );
}
