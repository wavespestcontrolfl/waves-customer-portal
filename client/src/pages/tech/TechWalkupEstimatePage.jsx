// admin-ui-standard: v1
import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import EstimateToolViewV2 from '../admin/EstimateToolViewV2';
import { ActionFeedback, Button, Checkbox, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle } from '../../components/ui';
import { getAdminAuthToken } from '../../lib/adminAuth';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

async function postWalkupSend(intakeId, channel) {
  const token = getAdminAuthToken();
  const res = await fetch(`${API_BASE}/tech/walkup-estimates/intakes/${encodeURIComponent(intakeId)}/send`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ channel }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || 'Could not send estimate.');
  return data;
}

function buildSendChoices(intake) {
  const remaining = Math.max(0, Number(intake.maxSends || 3) - Number(intake.sendCount || 0));
  const canSms = intake.smsAllowed === true && intake.typedByTech !== true && remaining > 0;
  const canEmail = intake.emailAllowed === true && remaining > 0;
  const choices = [];
  if (canSms && canEmail) choices.push({ channel: 'both', label: 'Send text and email' });
  if (canSms) choices.push({ channel: 'sms', label: 'Send by text' });
  if (canEmail) choices.push({ channel: 'email', label: 'Send by email' });
  return choices;
}

function WalkupSendButtons({ intake, sending, disabled = false, onSend }) {
  const choices = buildSendChoices(intake);
  return (
    <div className="grid grid-cols-1 gap-2">
      {choices.map((choice, idx) => (
        <Button
          key={choice.channel}
          type="button"
          variant={idx === 0 ? 'primary' : 'ghost'}
          loading={sending}
          disabled={sending || disabled}
          className={idx === 0
            ? 'w-full min-h-[48px] text-16 font-semibold'
            : 'w-full min-h-[48px] text-16 font-semibold !border !border-[var(--border-default)]'}
          onClick={() => onSend(choice.channel)}
        >
          {choice.label}
        </Button>
      ))}
    </div>
  );
}

function WalkupSendWarningAck({ warning, acknowledged, disabled, onChange }) {
  if (!warning) return null;
  return (
    <div className="space-y-2">
      <ActionFeedback error>{warning}</ActionFeedback>
      <label className="flex items-start gap-3 rounded-[14px] border border-[var(--border-subtle)] bg-[var(--surface-hover)] p-3 cursor-pointer min-h-[48px]">
        <Checkbox
          id="walkup-send-warning-ack"
          checked={acknowledged}
          disabled={disabled}
          onChange={(e) => onChange(e.target.checked)}
          className="mt-0.5 shrink-0"
        />
        <span className="text-14 text-[var(--text-primary)] leading-snug">
          I reviewed this pricing warning and still want to send.
        </span>
      </label>
    </div>
  );
}

function WalkupSendDialog({ open, intake, warning = '', onClose, onSent }) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState(null);
  const [warningAck, setWarningAck] = useState(false);

  useEffect(() => {
    if (!open) return;
    setError('');
    setResult(null);
    setWarningAck(false);
  }, [open, warning]);

  if (!open || !intake) return null;

  const warningBlocksSend = Boolean(warning) && !warningAck;
  const sendVia = async (channel) => {
    if (sending || warningBlocksSend) return;
    setSending(true);
    setError('');
    try {
      const data = await postWalkupSend(intake.intakeId, channel);
      setResult(data);
      onSent?.(data);
    } catch (err) {
      setError(err?.message || 'Could not send estimate.');
    } finally {
      setSending(false);
    }
  };

  return (
    <Dialog open={open} onClose={() => { if (!sending) onClose(); }}>
      <DialogHeader>
        <DialogTitle>Send estimate</DialogTitle>
      </DialogHeader>
      <DialogBody className="space-y-3">
        <div className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--surface-hover)] p-3.5 text-14 space-y-1">
          <div className="font-medium text-[var(--text-primary)]">{intake.customerName}</div>
          <div className="text-[var(--text-secondary)]">{intake.address}</div>
          {intake.phone && <div className="text-[var(--text-secondary)]">Mobile: {intake.phone}</div>}
          {intake.email && <div className="text-[var(--text-secondary)]">Email: {intake.email}</div>}
          <div className="text-[var(--text-secondary)]">Sends used: {intake.sendCount} of {intake.maxSends}</div>
        </div>
        {intake.typedByTech && (
          <ActionFeedback>
            Entered by technician — email delivery only (no on-device SMS consent).
          </ActionFeedback>
        )}
        {!result && (
          <WalkupSendWarningAck
            warning={warning}
            acknowledged={warningAck}
            disabled={sending}
            onChange={setWarningAck}
          />
        )}
        {error && <ActionFeedback error>{error}</ActionFeedback>}
        {result ? (
          <ActionFeedback>
            {result.fallbackEmailed
              ? 'Customer previously opted out of SMS (STOP), so Waves emailed the estimate and alerted the office.'
              : 'Estimate sent.'}
          </ActionFeedback>
        ) : (
          <WalkupSendButtons intake={intake} sending={sending} disabled={warningBlocksSend} onSend={sendVia} />
        )}
      </DialogBody>
      <DialogFooter>
        <Button type="button" variant="ghost" className="min-h-[44px]" onClick={onClose} disabled={sending}>
          Close
        </Button>
      </DialogFooter>
    </Dialog>
  );
}

function useWalkupIntakeLoader(intakeId) {
  const [intake, setIntake] = useState(null);
  const [initialEdit, setInitialEdit] = useState({ intakeId: '', estimateId: '' });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const loadIntake = useCallback(async () => {
    if (!intakeId) return;
    setLoading(true);
    setError('');
    try {
      const token = getAdminAuthToken();
      const res = await fetch(`${API_BASE}/tech/walkup-estimates/intakes/${encodeURIComponent(intakeId)}`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        cache: 'no-store',
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || 'Walk-up intake unavailable.');
      setIntake(data);
      setInitialEdit((prev) => (
        prev.intakeId === intakeId && prev.estimateId
          ? prev
          : { intakeId, estimateId: data.estimateId || '' }
      ));
    } catch (err) {
      setError(err?.message || 'Walk-up intake unavailable.');
    } finally {
      setLoading(false);
    }
  }, [intakeId]);

  useEffect(() => {
    setIntake(null);
    setInitialEdit({ intakeId: intakeId || '', estimateId: '' });
    void loadIntake();
  }, [intakeId, loadIntake]);

  const initialEditEstimateId = initialEdit.intakeId === intakeId ? initialEdit.estimateId : '';
  return { intake, setIntake, initialEditEstimateId, loading, error, loadIntake };
}

export default function TechWalkupEstimatePage() {
  const { intakeId } = useParams();
  const navigate = useNavigate();
  const [sendOpen, setSendOpen] = useState(false);
  const [sendWarning, setSendWarning] = useState('');
  const { intake, setIntake, initialEditEstimateId, loading, error, loadIntake } = useWalkupIntakeLoader(intakeId);

  if (loading) {
    return <div className="p-4 text-14 text-[var(--text-secondary)]">Loading walk-up estimate…</div>;
  }

  if (error || !intake) {
    return (
      <div className="p-4 space-y-3">
        <ActionFeedback error onRetry={loadIntake}>{error || 'Walk-up intake not found.'}</ActionFeedback>
        <Button type="button" variant="ghost" className="min-h-[44px]" onClick={() => navigate('/admin/today')}>
          Back to Today
        </Button>
      </div>
    );
  }

  return (
    <>
      <EstimateToolViewV2
        key={intake.intakeId}
        initialAddress={intake.address}
        initialCustomerName={intake.customerName}
        initialCustomerPhone={intake.phone}
        initialCustomerEmail={intake.email}
        editEstimateId={initialEditEstimateId}
        walkupScope={{
          intakeId: intake.intakeId,
          intake,
          onOpenWalkupSend: (meta) => {
            setSendWarning(typeof meta?.warning === 'string' ? meta.warning.trim() : '');
            setSendOpen(true);
          },
        }}
        onDraftSaved={(savedEstimateId) => {
          if (savedEstimateId && !intake.estimateId) {
            setIntake((prev) => (prev ? { ...prev, estimateId: savedEstimateId } : prev));
          }
        }}
        onBack={() => navigate('/admin/today')}
      />
      <WalkupSendDialog
        open={sendOpen}
        intake={intake}
        warning={sendWarning}
        onClose={() => { setSendOpen(false); setSendWarning(''); }}
        onSent={(data) => {
          setIntake((prev) => (prev ? { ...prev, sendCount: data?.sendCount ?? prev.sendCount + 1 } : prev));
        }}
      />
    </>
  );
}
