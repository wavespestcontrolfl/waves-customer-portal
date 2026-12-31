// admin-ui-standard: v1
// A technician's estimates (owner 2026-12-30): every one of a customer on their route, and the ones they made. The office has
// every estimate on the Quotes page.
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { FileText } from 'lucide-react';
import AdminCommandHeader from '../../components/admin/AdminCommandHeader';
import { ActionFeedback, Button, Card, UiSurface } from '../../components/ui';
import { adminFetch } from '../../utils/admin-fetch';
import { formatETDate } from '../../lib/timezone';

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

function EstimateRow({ estimate, onEdit }) {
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
          {estimate.token && <Button aria-label={`Preview ${name}`} onClick={preview}>Preview</Button>}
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
  return (
    <UiSurface density="comfortable" className="min-h-full pb-36 md:pb-6">
      <AdminCommandHeader title="Estimates" icon={FileText} />
      {error && <ActionFeedback error onRetry={load}>{error}</ActionFeedback>}
      {!error && !estimates && <ActionFeedback>Loading</ActionFeedback>}
      {estimates?.length === 0 && <p className="text-14 text-ink-secondary">No estimates.</p>}
      <div className="space-y-3">
        {(estimates || []).map((estimate) => <EstimateRow key={estimate.id} estimate={estimate} onEdit={(id) => navigate(`/admin/walkup-estimate/${encodeURIComponent(id)}`)} />)}
      </div>
    </UiSurface>
  );
}
