import { showScheduleSaveNotice } from './ScheduleSaveNotice';
// admin-ui-standard: v1
// client/src/components/schedule/RecurringAlertsBannerV2.jsx
// Monochrome V2 of RecurringAlertsBanner. Strict 1:1 on data and behavior:
//   - GET  /admin/schedule/recurring-alerts  (fetch list)
//   - POST /admin/schedule/recurring-alerts/:id/action { action, count: 4 }
//   - recurring plan actions only: a prepaid year, termite plan or bond that ends is asked about at the visit (owner 2026-12-24)
// Visual changes: banner uses alert-bg/alert-fg (these ARE alerts requiring
// action); warning emoji dropped; action buttons flatten to zinc+alert pattern.
import { useState } from 'react';
import useKeptRead from '../../hooks/useKeptRead';
import { adminFetch as readStaff } from '../../utils/admin-fetch';
import { HoldUntilFresh } from '../../hooks/usePhoneListReturn';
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
      throw Object.assign(new Error(text || `${r.status} ${r.statusText}`), { status: r.status });
    }
    return r.json();
  });
}

export const readRecurringAlerts = async () => (await readStaff('/admin/schedule/recurring-alerts')).alerts || [];

// The Schedule page reads them beside the day, so the banner is there when the day is.
export function useRecurringAlerts({ enabled = true } = {}) {
  const { value: alerts = [], known, answered, change, reread } = useKeptRead('recurring-alerts', readRecurringAlerts, { enabled });
  const [confirm, confirmDialog] = useConfirmDialog();
  const [busyId, setBusyId] = useState(null);

  const act = async (row, action) => {
    if (action === 'let_lapse') {
      const subject = [row.customerName, row.serviceType].filter(Boolean).join(' · ') || 'this plan';
      if (!(await confirm(`${subject}\n\nNo new visits will be added. Visits already booked stay.`, { title: 'Let this plan lapse?', confirmLabel: 'Let lapse' }))) return;
    }
    setBusyId(row.id);
    try {
      await adminFetch(`/admin/schedule/recurring-alerts/${row.id}/action`, {
        method: 'POST',
        body: JSON.stringify({ action, count: 4 }),
      });
      change((rows) => rows.filter((a) => a.id !== row.id));
      reread();
    } catch (e) {
      showScheduleSaveNotice('Failed: ' + e.message);
    }
    setBusyId(null);
  };

  return { alerts, act, busyId, confirmDialog, known, answered };
}

export default function RecurringAlertsBannerV2({ feed }) {
  const [expanded, setExpanded] = useState(false);
  const { alerts, act, busyId, confirmDialog, known } = feed;
  if (!alerts.length) return null;

  return (
    <HoldUntilFresh held={!known} noted>
    <div className="bg-alert-bg border-hairline border-alert-fg/30 rounded-sm p-3 mb-3">
      {confirmDialog}
      <button
        type="button"
        onClick={() => setExpanded((e) => !e)}
        className="w-full min-h-11 flex items-center justify-between u-focus-ring"
      >
        <span className="text-14 font-medium text-alert-fg">
          {alerts.length} recurring plan{alerts.length === 1 ? '' : 's'} {alerts.length === 1 ? 'needs' : 'need'} review
        </span>
        <span className="text-14 font-medium text-alert-fg">{expanded ? 'Hide' : 'Review'}</span>
      </button>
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
                  {a.serviceType} · {a.pattern} · last visit {a.lastVisitDate || '—'} · {a.remainingVisits ?? 0} pending
                </div>
              </div>
              <div className="u-mobile-slider u-action-row flex min-w-0 gap-2 [&>button]:shrink-0 [&>button]:min-h-11">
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
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
    </HoldUntilFresh>
  );
}
