// admin-ui-standard: v1
import { useCallback, useEffect, useRef, useState } from 'react';
import { FieldSwitchRow } from '../../components/tech/FieldSwitch';
import { useNavigate, useParams } from 'react-router-dom';
import { FileText } from 'lucide-react';
import AdminCommandHeader from '../../components/admin/AdminCommandHeader';
import EstimateToolViewV2 from '../admin/EstimateToolViewV2';
import { ActionFeedback, Button, Card, Dialog, DialogBody, DialogHeader, DialogTitle, Field, Input, UiSurface } from '../../components/ui';
import { getAdminAuthToken } from '../../lib/adminAuth';
import { formatPhone } from '../../lib/formatPhone';
import { TECHNICIAN_HOME } from '../../lib/fieldView';
import { priceOf, stateOf } from './TechEstimatesPage';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

function newSendAttemptKey() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  return `ws-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

async function fetchIntake(intakeId) {
  const token = getAdminAuthToken();
  const res = await fetch(`${API_BASE}/tech/walkup-estimates/intakes/${encodeURIComponent(intakeId)}`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    cache: 'no-store',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || 'Walk-up intake unavailable.');
  return data;
}

async function fetchWalkupEditVersion(intakeId, estimateId) {
  if (!intakeId || !estimateId) return null;
  const token = getAdminAuthToken();
  const res = await fetch(`${API_BASE}/tech/walkup-estimates/intakes/${encodeURIComponent(intakeId)}/estimates/${encodeURIComponent(estimateId)}/edit-source`, { headers: token ? { Authorization: `Bearer ${token}` } : {}, cache: 'no-store' }).catch(() => null);
  const data = res?.ok ? await res.json().catch(() => null) : null;
  return typeof data?.editVersion === 'string' ? data.editVersion : null;
}

async function postWalkupSend(intakeId, { channel, expectedEditVersion, idempotencyKey, shownPhone, shownEmail, ...confirmed }) {
  const token = getAdminAuthToken();
  const res = await fetch(`${API_BASE}/tech/walkup-estimates/intakes/${encodeURIComponent(intakeId)}/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({
      channel,
      idempotencyKey,
      ...(expectedEditVersion ? { expectedEditVersion } : {}),
      shownPhone,
      shownEmail,
      ...confirmed,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error || 'Could not send estimate.');
    err.status = res.status;
    err.code = data?.code || null;
    throw err;
  }
  return data;
}

function failedSendReason(data, sms, email) {
  if (sms?.error) return sms.error;
  if (email?.error) return email.error;
  if (data?.stoppedSms) {
    return 'Customer previously opted out of SMS (STOP) and no email is on file. The office has been alerted.';
  }
  return 'Estimate was not sent. Ask the office to follow up.';
}

function partialChannelNote(sms, email) {
  if (sms?.ok === false && email?.ok) return `Email sent. Text message was not sent: ${sms.error || 'blocked'}.`;
  if (email?.ok === false && sms?.ok) return `Text message sent. Email was not sent: ${email.error || 'failed'}.`;
  return 'Estimate sent.';
}

function summarizeWalkupSendOutcome(data) {
  const d = data || {};
  const ch = d.channels || {};
  if (d.uncertain) {
    return { isError: true, text: 'Delivery outcome is uncertain. Check delivery records or ask the office before sending again.' };
  }
  if (!d.sent && !d.ok) return { isError: true, text: failedSendReason(d, ch.sms, ch.email) };
  if (d.fallbackEmailed) {
    return { isError: false, text: 'Customer previously opted out of SMS (STOP), so Waves emailed the estimate and alerted the office.' };
  }
  if (d.stoppedSms) {
    return { isError: false, text: 'Email sent. SMS was skipped because this customer previously opted out (STOP), and the office was alerted.' };
  }
  return { isError: false, text: partialChannelNote(ch.sms, ch.email) };
}

function shouldDropAttemptKeyOnError(err) {
  const status = Number(err?.status || 0);
  return status >= 400 && status < 500 && err?.code !== 'SEND_OUTCOME_UNCERTAIN';
}

function buildSendChoices(intake) {
  // A client's own estimate has no walk-up limit (maxSends null).
  const remaining = intake.maxSends === null ? 1 : Math.max(0, Number(intake.maxSends || 3) - Number(intake.sendCount || 0));
  const canSms = intake.smsAllowed === true && intake.typedByTech !== true && remaining > 0;
  const canEmail = intake.emailAllowed === true && remaining > 0;
  const choices = [];
  if (canSms && canEmail) choices.push({ channel: 'both', label: 'Send text and email' });
  if (canSms) choices.push({ channel: 'sms', label: 'Send by text' });
  if (canEmail) choices.push({ channel: 'email', label: 'Send by email' });
  return { choices, remaining };
}

function WalkupSendButtons({ intake, sending, disabled = false, onSend }) {
  const { choices, remaining } = buildSendChoices(intake);
  if (remaining <= 0) {
    return (
      <ActionFeedback error>
        Maximum {intake.maxSends || 3} sends per walk-up intake reached. Ask the office to resend.
      </ActionFeedback>
    );
  }
  if (choices.length === 0) {
    return <ActionFeedback error>{intake.clientEstimate ? 'No mobile number or email on this estimate.' : 'No send channel is available for this intake.'}</ActionFeedback>;
  }
  if (choices.length === 3) {
    const [primary, ...pair] = choices;
    return (
      <div className="space-y-2">
        <Button type="button" variant="primary" loading={sending} disabled={sending || disabled}
          className="w-full min-h-[48px] text-16 font-semibold" onClick={() => onSend(primary.channel)}>
          {primary.label}
        </Button>
        <div className="grid grid-cols-2 gap-2">
          {pair.map((c) => (
            <Button key={c.channel} type="button" variant="primary" loading={sending} disabled={sending || disabled}
              className="w-full min-h-[48px] text-14 font-semibold" onClick={() => onSend(c.channel)}>
              {c.label}
            </Button>
          ))}
        </div>
      </div>
    );
  }
  return (
    <div className={choices.length === 2 ? 'grid grid-cols-2 gap-2' : 'grid grid-cols-1 gap-2'}>
      {choices.map((c) => (
        <Button key={c.channel} type="button" variant="primary" loading={sending} disabled={sending || disabled}
          className="w-full min-h-[48px] text-16 font-semibold" onClick={() => onSend(c.channel)}>
          {c.label}
        </Button>
      ))}
    </div>
  );
}

function WalkupSendWarningAck({ warning, label = 'I reviewed this pricing warning and still want to send.', acknowledged, disabled, onChange }) {
  if (!warning) return null;
  return (
    <div className="space-y-2">
      <ActionFeedback error>{warning}</ActionFeedback>
      <FieldSwitchRow className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--surface-hover)] p-3"
        label={label} checked={acknowledged} disabled={disabled} onChange={onChange} />
    </div>
  );
}

// A client's estimate can cover more than one home, on one link. Read when Send opens: every home and its price as it is now.
function useSendGroup(open, intake) {
  const wanted = open && intake?.clientEstimate === true;
  const [group, setGroup] = useState({ state: 'loading' });
  const load = useCallback(async () => {
    setGroup({ state: 'loading' });
    try {
      const fresh = await fetchIntake(intake.intakeId);
      setGroup({ state: 'ready', ...fresh.group });
    } catch {
      setGroup({ state: 'failed' });
    }
  }, [intake?.intakeId]);
  useEffect(() => { if (wanted) void load(); }, [wanted, load]);
  return wanted ? { ...group, load } : { state: 'ready' };
}

function GroupHomes({ group }) {
  if (group.state === 'loading') return <p role="status" className="m-0 text-14 text-[var(--text-secondary)]">Loading estimate…</p>;
  if (group.state === 'failed') return <ActionFeedback error onRetry={group.load}>The estimate did not load.</ActionFeedback>;
  if (!(group.homes?.length > 1)) return null;
  return (
    <section aria-label="Homes on this estimate" className="rounded-[14px] border border-[var(--border-subtle)] p-3.5 text-14 space-y-2">
      <div className="font-medium text-[var(--text-primary)]">Sending {group.homes.length} homes</div>
      {group.homes.map((home) => (
        <div key={home.id}>
          <div className="text-[var(--text-primary)] [overflow-wrap:anywhere]">{home.address}</div>
          <div className="text-[var(--text-secondary)]">{[stateOf(home), priceOf(home)].filter(Boolean).join(' · ')}</div>
        </div>
      ))}
    </section>
  );
}

// What the server asks to be checked before a client's estimate goes: a price it flagged, or palms counted from a photo.
const NO_CHECKS = { review: '', reviewed: false, palmsAsked: '', palms: '' };
const palmsTyped = (checks) => /^\d+$/.test(checks.palms.trim());
const checksOpen = (checks) => Boolean((checks.review && !checks.reviewed) || (checks.palmsAsked && !palmsTyped(checks)));
function checkedFields(checks, group) {
  return {
    ...(checks.review ? { acknowledgeEngineReview: true } : {}),
    ...(checks.palmsAsked ? { confirmedPalmCount: Number(checks.palms) } : {}),
    ...(group.versions ? { groupVersions: group.versions } : {}),
  };
}
function askedCheck(err) {
  if (err?.code === 'ENGINE_REVIEW_REQUIRED') return { review: err.message, reviewed: false };
  if (err?.code === 'PALM_COUNT_REQUIRED') return { palmsAsked: err.message, palms: '' };
  return null;
}

function SendChecks({ checks, disabled, onChange }) {
  return (
    <>
      <WalkupSendWarningAck warning={checks.review} label="I checked the sizes and prices" acknowledged={checks.reviewed} disabled={disabled} onChange={(reviewed) => onChange({ reviewed })} />
      {checks.palmsAsked && (
        <div className="space-y-2">
          <ActionFeedback error>{checks.palmsAsked}</ActionFeedback>
          <Field label="Palms counted"><Input inputMode="numeric" value={checks.palms} disabled={disabled} onChange={(event) => onChange({ palms: event.target.value })} /></Field>
        </div>
      )}
    </>
  );
}

function WalkupSendDialog({ open, intake, estimateId = '', warning = '', expectedEditVersion = '', onClose, onSent }) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState('');
  const [outcome, setOutcome] = useState(null);
  const [warningAck, setWarningAck] = useState(false);
  const [activeEditVersion, setActiveEditVersion] = useState(expectedEditVersion);
  const [checks, setChecks] = useState(NO_CHECKS);
  const group = useSendGroup(open, intake);
  const attemptKeysRef = useRef({});

  useEffect(() => {
    if (!open) return;
    setError('');
    setOutcome(null);
    setWarningAck(false);
    setChecks(NO_CHECKS);
    setActiveEditVersion(expectedEditVersion);
    attemptKeysRef.current = {};
  }, [open, warning, expectedEditVersion]);

  if (!open || !intake) return null;

  const refreshDialogVersion = async () => {
    // What goes out is what they looked at: a client's estimate that changed is opened again, not sent as it is now.
    if (intake.clientEstimate) return;
    const nextVer = await fetchWalkupEditVersion(intake.intakeId, estimateId || intake.estimateId);
    if (nextVer) setActiveEditVersion(nextVer);
  };
  const warningBlocksSend = (Boolean(warning) && !warningAck) || group.state !== 'ready' || checksOpen(checks);
  const sendRefused = async (err, channel) => {
    if (shouldDropAttemptKeyOnError(err)) delete attemptKeysRef.current[channel];
    if (err?.code === 'SEND_OUTCOME_UNCERTAIN') { onSent?.({ uncertain: true }); await refreshDialogVersion(); }
    const asked = intake.clientEstimate ? askedCheck(err) : null;
    if (asked) setChecks((now) => ({ ...now, ...asked }));
    else setError(err?.message || 'Could not send estimate.');
  };
  const sendVia = async (channel) => {
    if (sending || warningBlocksSend) return;
    setSending(true);
    setError('');
    const key = attemptKeysRef.current[channel] || newSendAttemptKey();
    attemptKeysRef.current[channel] = key;
    try {
      const data = await postWalkupSend(intake.intakeId, { channel, expectedEditVersion: activeEditVersion, idempotencyKey: key, shownPhone: intake.phone, shownEmail: intake.email, ...checkedFields(checks, group) });
      if (!data?.uncertain) delete attemptKeysRef.current[channel];
      const summary = summarizeWalkupSendOutcome(data);
      onSent?.(data);
      if (summary.isError) { await refreshDialogVersion(); setError(summary.text); } else setOutcome(summary);
    } catch (err) {
      await sendRefused(err, channel);
    } finally {
      setSending(false);
    }
  };

  return (
    <Dialog open={open} onClose={() => { if (!sending) onClose(); }}>
      <DialogHeader onClose={onClose} closeDisabled={sending}>
        <DialogTitle>Send estimate</DialogTitle>
      </DialogHeader>
      <DialogBody className="space-y-3">
        <div className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--surface-hover)] p-3.5 text-14 space-y-1">
          <div className="font-medium text-[var(--text-primary)]">{intake.customerName}</div>
          <div className="text-[var(--text-secondary)]">{intake.address}</div>
          {intake.phone && <div className="text-[var(--text-secondary)]">Mobile: {formatPhone(intake.phone)}</div>}
          {intake.email && <div className="text-[var(--text-secondary)]">Email: {intake.email}</div>}
          {intake.maxSends !== null && <div className="text-[var(--text-secondary)]">Sends used: {intake.sendCount} of {intake.maxSends}</div>}
        </div>
        {intake.typedByTech && <ActionFeedback>Entered by technician. Email delivery only (no on-device SMS consent).</ActionFeedback>}
        {outcome ? <ActionFeedback>{outcome.text}</ActionFeedback> : (
          <>
            <GroupHomes group={group} />
            <WalkupSendWarningAck warning={warning} acknowledged={warningAck} disabled={sending} onChange={setWarningAck} />
            <SendChecks checks={checks} disabled={sending} onChange={(change) => setChecks((now) => ({ ...now, ...change }))} />
            {error && <ActionFeedback error>{error}</ActionFeedback>}
            <WalkupSendButtons intake={intake} sending={sending} disabled={warningBlocksSend} onSend={sendVia} />
          </>
        )}
      </DialogBody>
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
      const data = await fetchIntake(intakeId);
      setIntake(data);
      setInitialEdit((prev) => (
        prev.intakeId === intakeId && prev.estimateId ? prev : { intakeId, estimateId: data.estimateId || '' }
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

// An estimate nobody may edit now (the customer has answered, or it is on its way): what it is, the
// customer's page, and Send while it can still go.
function ReadOnlyClientEstimate({ intake, onSend, onBack }) {
  const { readOnly } = intake;
  const preview = () => window.open(`/estimate/${encodeURIComponent(readOnly.token)}?adminPreview=1`, '_blank', 'noopener,noreferrer');
  return (
    <div>
      <AdminCommandHeader title="Estimate" icon={FileText} sticky={false} className="!mb-4" action={{ label: 'Back', variant: 'ghost', onClick: onBack }} />
      <Card className="p-4 space-y-3">
        <div>
          <div className="text-16 font-semibold text-ink-primary [overflow-wrap:anywhere]">{intake.customerName}</div>
          <div className="mt-1 text-14 text-ink-primary">{[stateOf(readOnly), priceOf(readOnly)].filter(Boolean).join(' · ')}</div>
          <div className="mt-1 text-14 text-ink-secondary">{intake.address}</div>
        </div>
        <ActionFeedback>{readOnly.reason}</ActionFeedback>
        <div className="flex gap-2 sm:max-w-sm">
          {readOnly.token && <Button className="flex-1" onClick={preview}>Preview</Button>}
          {readOnly.canSend && <Button className="flex-1" onClick={onSend}>Send</Button>}
        </div>
      </Card>
    </div>
  );
}

export default function TechWalkupEstimatePage() {
  const { intakeId } = useParams();
  const navigate = useNavigate();
  // The list opens this page in place; the assessment sheet opens it in a new tab, with nothing to go back to.
  const goBack = () => (window.history.state?.idx > 0 ? navigate(-1) : navigate(TECHNICIAN_HOME));
  const [sendModal, setSendModal] = useState({ open: false, estimateId: '', warning: '', expectedEditVersion: '' });
  const sendResolverRef = useRef(null);
  const sentOutcomeRef = useRef(null);
  const { intake, setIntake, initialEditEstimateId, loading, error, loadIntake } = useWalkupIntakeLoader(intakeId);

  const openWalkupSend = useCallback((estimateId, opts = {}) => new Promise((resolve) => {
    sendResolverRef.current = resolve;
    sentOutcomeRef.current = null;
    setSendModal({
      open: true,
      estimateId: typeof estimateId === 'string' ? estimateId : '',
      warning: typeof opts?.warning === 'string' ? opts.warning.trim() : '',
      expectedEditVersion: typeof opts?.expectedEditVersion === 'string' ? opts.expectedEditVersion : '',
    });
  }), []);

  const closeSendModal = useCallback(() => {
    setSendModal({ open: false, estimateId: '', warning: '', expectedEditVersion: '' });
    const resolve = sendResolverRef.current;
    sendResolverRef.current = null;
    const outcome = sentOutcomeRef.current;
    sentOutcomeRef.current = null;
    resolve?.(outcome);
  }, []);

  useEffect(() => () => {
    sendResolverRef.current?.(null);
    sendResolverRef.current = null;
  }, []);

  if (loading) {
    return <div className="p-4 text-14 text-[var(--text-secondary)]">Loading walk-up estimate…</div>;
  }
  if (error || !intake) {
    return (
      <UiSurface className="p-4 space-y-3">
        <ActionFeedback error onRetry={loadIntake}>{error || 'Walk-up intake not found.'}</ActionFeedback>
        <Button type="button" variant="ghost" className="min-h-[44px]" onClick={goBack}>
          Back
        </Button>
      </UiSurface>
    );
  }

  const readOnlyView = intake.readOnly && (
    <ReadOnlyClientEstimate intake={intake} onBack={goBack}
      onSend={() => { void openWalkupSend(intake.estimateId, { expectedEditVersion: intake.readOnly.editVersion }).then((sent) => { if (sent) void loadIntake(); }); }} />
  );

  return (
    <UiSurface>
      {readOnlyView || <EstimateToolViewV2
        key={intake.intakeId}
        sayIt
        initialAddress={intake.address}
        initialCustomerName={intake.customerName}
        initialCustomerPhone={intake.phone}
        initialCustomerEmail={intake.email}
        editEstimateId={initialEditEstimateId}
        walkupScope={{ intakeId: intake.intakeId, intake, openWalkupSend }}
        onDraftSaved={(savedEstimateId) => {
          if (savedEstimateId && !intake.estimateId) {
            setIntake((prev) => (prev ? { ...prev, estimateId: savedEstimateId } : prev));
          }
        }}
        onBack={goBack}
      />}
      <WalkupSendDialog
        open={sendModal.open}
        intake={intake}
        estimateId={sendModal.estimateId}
        warning={sendModal.warning}
        expectedEditVersion={sendModal.expectedEditVersion}
        onClose={closeSendModal}
        onSent={(data) => {
          sentOutcomeRef.current = data || { attempted: true };
          setIntake((prev) => (prev ? { ...prev, sendCount: data?.sendCount ?? prev.sendCount } : prev));
        }}
      />
    </UiSurface>
  );
}
