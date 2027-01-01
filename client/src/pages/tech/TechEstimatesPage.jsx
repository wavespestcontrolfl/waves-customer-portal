// admin-ui-standard: v1
// A technician's estimates (owner 2026-12-30): every one of a customer on their route, and the ones they made. The office has
// every estimate on the Quotes page.
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { FileText } from 'lucide-react';
import AdminCommandHeader from '../../components/admin/AdminCommandHeader';
import RowActionsMenu from '../../components/admin/RowActionsMenu';
import { DeclineModalV2, ExtendEstimateModalV2, FollowUpModalV2 } from '../../components/admin/EstimateModalsV2';
import { ActionFeedback, Button, Card, UiSurface, useConfirmDialog } from '../../components/ui';
import { adminFetch } from '../../utils/admin-fetch';
import { formatETDate } from '../../lib/timezone';
import {
  copyEstimateLink, copyLinkMenuItem, deleteDraftEstimate, deleteDraftMenuItem, extendMenuItem, followUpMenuItem, markLostMenuItem,
  extendedNotice, markWonMenuItem, pickReasonMenuItem, useActionLocks, wonQuestion,
} from '../admin/estimateRowActions';

const money = (value) => value.toLocaleString('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: Number.isInteger(value) ? 0 : 2 });
const STATUS = { sending: 'Sending', viewed: 'Viewed', declined: 'Declined', expired: 'Expired', send_failed: 'Not sent' };

export const priceOf = ({ monthlyTotal, oneTimeTotal, oneTimeInstead }) => [monthlyTotal && `${money(monthlyTotal)} a month${oneTimeInstead ? ', or one time' : ''}`, oneTimeTotal && `${money(oneTimeTotal)} one time`]
  .filter(Boolean).join(' + ');

export function stateOf({ status, createdAt, sentAt, acceptedAt }) {
  const on = (at) => formatETDate(at, { month: 'short', day: 'numeric' });
  if (acceptedAt || status === 'accepted') return acceptedAt ? `Accepted ${on(acceptedAt)}` : 'Accepted';
  if (STATUS[status]) return STATUS[status];
  return sentAt ? `Sent ${on(sentAt)}` : `Draft ${on(createdAt)}`;
}

// The office's own menu, for an estimate of a customer on their route. The server says which (tech-estimate-actions.js).
const menuItems = ({ menu, ...row }, on) => {
  if (!menu) return [];
  const estimate = { ...row, ...menu };
  return [
    !menu.followedUp && followUpMenuItem(estimate, on.follow), extendMenuItem(estimate, on.extend), pickReasonMenuItem(estimate, on.reason),
    menu.canWin && markWonMenuItem(estimate, on.won), copyLinkMenuItem(estimate, on.copy), markLostMenuItem(estimate, on.lost),
    deleteDraftMenuItem(estimate, on.remove),
  ];
};

function useEstimateActions(load) {
  const [confirm, confirmDialog] = useConfirmDialog();
  const [popup, setPopup] = useState(null);
  const [notice, setNotice] = useState(null);
  const actionLocks = useActionLocks();
  const open = (kind) => (estimate) => { setNotice(null); setPopup({ kind, estimate }); };
  const close = () => setPopup(null);
  const saved = () => { close(); void load(); };
  const won = async (estimate) => {
    setNotice(null);
    if (!(await confirm(wonQuestion(estimate), { confirmLabel: 'Mark won' })) || !actionLocks.enter(`won:${estimate.id}`)) return;
    try {
      const { warnings = [] } = await adminFetch(`/admin/estimates/${estimate.id}/mark-accepted`, { method: 'POST', body: JSON.stringify({ monthlyTotal: estimate.monthlyTotal, oneTimeTotal: estimate.oneTimeTotal }) });
      if (warnings.length) setNotice({ text: warnings.join('\n') });
      void load();
    } catch (err) {
      setNotice({ error: true, text: `Mark won failed: ${err.message}` });
    } finally { actionLocks.leave(`won:${estimate.id}`); }
  };
  const remove = (estimate) => deleteDraftEstimate({
    estimate, actionLocks, confirm, notify: setNotice, onDeleted: load, performDelete: () => adminFetch(`/admin/estimates/${estimate.id}`, { method: 'DELETE' }),
  });
  const { kind, estimate } = popup || {};
  const dialogs = (
    <>
      {confirmDialog}
      {kind === 'follow' && <FollowUpModalV2 estimate={estimate} onClose={close} onSent={saved} />}
      {kind === 'extend' && <ExtendEstimateModalV2 estimate={estimate} onClose={close} onExtended={(result) => { saved(); setNotice(extendedNotice(result)); }} />}
      {(kind === 'reason' || kind === 'lost') && <DeclineModalV2 estimate={estimate} reasonOnly={kind === 'reason'} onClose={close} onSaved={saved} />}
    </>
  );
  const on = { follow: open('follow'), extend: open('extend'), reason: open('reason'), lost: open('lost'), won, remove, copy: (e) => copyEstimateLink(e, setNotice) };
  return { on, dialogs, notice };
}

function EstimateRow({ estimate, onEdit, on }) {
  const preview = () => window.open(`/estimate/${encodeURIComponent(estimate.token)}?adminPreview=1`, '_blank', 'noopener,noreferrer');
  const name = estimate.name || estimate.address || 'Estimate';
  return (
    <Card className="p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 basis-48">
          <div className="text-16 font-semibold text-ink-primary [overflow-wrap:anywhere]">{name}</div>
          <div className="mt-1 text-14 text-ink-primary">{[stateOf(estimate), priceOf(estimate)].filter(Boolean).join(' · ')}</div>
          {estimate.name && estimate.address && <div className="mt-1 text-14 text-ink-secondary">{estimate.address}</div>}
        </div>
        <div className="flex gap-2">
          {estimate.editIntakeId && <Button aria-label={`Edit ${name}`} onClick={() => onEdit(estimate.editIntakeId)}>Edit</Button>}
          {estimate.token && <Button variant={estimate.editIntakeId ? 'row' : 'primary'} aria-label={`Preview ${name}`} onClick={preview}>Preview</Button>}
          <RowActionsMenu variant="row" items={menuItems(estimate, on)} label={`More for ${name}`} title={name} />
        </div>
      </div>
    </Card>
  );
}

export default function TechEstimatesPage() {
  const navigate = useNavigate();
  const [estimates, setEstimates] = useState(null);
  const [error, setError] = useState('');
  const load = useCallback(async () => {
    setError('');
    try {
      setEstimates(await adminFetch('/tech/walkup-estimates/mine'));
    } catch (err) {
      setError(err.status === 404 ? 'Estimates are off for you. Ask the office.' : err.message || 'Your estimates did not load.');
    }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const { on, dialogs, notice } = useEstimateActions(load);
  return (
    <UiSurface density="comfortable" className="min-h-full pb-36 md:pb-6">
      <AdminCommandHeader title="Estimates" icon={FileText} />
      {notice && <div className="mb-3 whitespace-pre-line"><ActionFeedback error={notice.error}>{notice.text}</ActionFeedback></div>}
      {error && <ActionFeedback error onRetry={load}>{error}</ActionFeedback>}
      {!error && !estimates && <ActionFeedback>Loading</ActionFeedback>}
      {estimates?.length === 0 && <p className="text-14 text-ink-secondary">No estimates.</p>}
      <div className="space-y-3">
        {(estimates || []).map((estimate) => <EstimateRow key={estimate.id} estimate={estimate} on={on} onEdit={(id) => navigate(`/admin/walkup-estimate/${encodeURIComponent(id)}`)} />)}
      </div>
      {dialogs}
    </UiSurface>
  );
}
