import { showScheduleSaveNotice } from './ScheduleSaveNotice';
// admin-ui-standard: v1
// client/src/components/schedule/RecurringAlertsBannerV2.jsx
// Monochrome V2 of RecurringAlertsBanner. Strict 1:1 on data and behavior:
//   - GET  /admin/schedule/recurring-alerts  (fetch list)
//   - POST /admin/schedule/recurring-alerts/:id/action { action, count: 4 }
//   - recurring plan actions plus annual-prepay renewal decisions
// Visual changes: banner uses alert-bg/alert-fg (these ARE alerts requiring
// action); warning emoji dropped; action buttons flatten to zinc+alert pattern.
import { useState, useEffect, useCallback } from 'react';
import { Button, cn, useConfirmDialog } from '../ui';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

function adminFetch(path, options = {}) {
  return fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem('waves_admin_token')}`,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
    ...options,
  }).then(async (r) => {
    if (r.status === 401) { window.location.href = '/admin/login'; throw new Error('Session expired'); }
    if (!r.ok) {
      const text = await r.text().catch(() => '');
      throw new Error(text || `${r.status} ${r.statusText}`);
    }
    return r.json();
  });
}

function useRecurringAlerts() {
  const [alerts, setAlerts] = useState([]);
  const [confirm, confirmDialog] = useConfirmDialog();
  const [busyId, setBusyId] = useState(null);

  const load = useCallback(async () => {
    try {
      const r = await adminFetch('/admin/schedule/recurring-alerts');
      setAlerts(r.alerts || []);
    } catch { /* non-critical */ }
  }, []);

  useEffect(() => { load(); }, [load]);

  const act = async (row, action) => {
    if (action === 'cancel' || action === 'let_lapse') {
      const label = action === 'cancel' ? 'Record cancellation' : 'Let lapse';
      const subject = [row.customerName, row.serviceType].filter(Boolean).join(' · ') || 'this plan';
      if (!(await confirm(`${label} for ${subject}?`, { confirmLabel: label }))) return;
    }
    setBusyId(row.id);
    try {
      await adminFetch(`/admin/schedule/recurring-alerts/${row.id}/action`, {
        method: 'POST',
        body: JSON.stringify({ action, count: 4 }),
      });
      await load();
    } catch (e) {
      showScheduleSaveNotice('Failed: ' + e.message);
    }
    setBusyId(null);
  };

  return { alerts, act, busyId, confirmDialog };
}

export default function RecurringAlertsBannerV2() {
  const [expanded, setExpanded] = useState(false);
  const { alerts, act, busyId, confirmDialog } = useRecurringAlerts();
  if (!alerts.length) return null;
  const annualCount = alerts.filter((a) => a.source === 'annual_prepay').length;
  const recurringCount = alerts.length - annualCount;

  return (
    <div className="bg-alert-bg border-hairline border-alert-fg/30 rounded-sm p-3 mb-3">
      {confirmDialog}
      <button
        type="button"
        onClick={() => setExpanded((e) => !e)}
        className="w-full min-h-11 flex items-center justify-between u-focus-ring"
      >
        <span className="text-14 font-medium text-alert-fg">
          {alerts.length} {annualCount === 0 ? 'recurring ' : ''}plan{alerts.length === 1 ? '' : 's'} {alerts.length === 1 ? 'needs' : 'need'} review
        </span>
        <span className="u-label text-alert-fg">{expanded ? 'Hide' : 'Review'}</span>
      </button>
      {(annualCount > 0 || recurringCount > 0) && (
        <div className="mt-1 text-14 text-alert-fg/80">
          {recurringCount > 0 ? `${recurringCount} recurring plan${recurringCount === 1 ? '' : 's'}` : ''}
          {recurringCount > 0 && annualCount > 0 ? ' · ' : ''}
          {annualCount > 0 ? `${annualCount} annual prepay` : ''}
        </div>
      )}

      {expanded && (
        <div className="mt-3 flex flex-col gap-2">
          {alerts.map((a) => (
            <div
              key={a.id}
              className="bg-white border-hairline border-zinc-200 rounded-sm p-3 flex flex-wrap items-center gap-3"
            >
              <div className="flex-1 min-w-[200px]">
                <div className="text-14 font-medium text-ink-primary">{a.customerName || 'Customer'}</div>
                <div className="text-14 text-ink-secondary mt-0.5">
                  {a.source === 'annual_prepay'
                    ? `${a.serviceType} · term ends ${a.termEnd || '—'} · last scheduled ${a.lastVisitDate || '—'}`
                    : `${a.serviceType} · ${a.pattern} · last visit ${a.lastVisitDate || '—'} · ${a.remainingVisits ?? 0} pending`}
                </div>
              </div>
              <div className="u-mobile-slider u-action-row flex min-w-0 gap-2 [&>button]:shrink-0 [&>button]:min-h-11">
                {a.source === 'annual_prepay' ? (
                  <>
                    <Button density="comfortable" variant="primary" disabled={busyId === a.id} onClick={() => act(a, 'contacted')}>
                      Contacted
                    </Button>
                    <Button density="comfortable" variant="primary" disabled={busyId === a.id} onClick={() => act(a, 'renew')}>
                      Renew
                    </Button>
                    <Button density="comfortable" variant="primary" disabled={busyId === a.id} onClick={() => act(a, 'switch_plan')}>
                      Switch
                    </Button>
                    <Button density="comfortable" variant="ghost" disabled={busyId === a.id} onClick={() => act(a, 'cancel')}>
                      Cancel
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      density="comfortable"
                      variant="primary"
                      disabled={busyId === a.id}
                      onClick={() => act(a, 'extend')}
                    >
                      +4 visits
                    </Button>
                    <Button
                      density="comfortable"
                      variant="primary"
                      disabled={busyId === a.id}
                      onClick={() => act(a, 'convert_ongoing')}
                    >
                      Convert to ongoing
                    </Button>
                    <Button
                      density="comfortable"
                      variant="ghost"
                      disabled={busyId === a.id}
                      onClick={() => act(a, 'let_lapse')}
                    >
                      Let lapse
                    </Button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
