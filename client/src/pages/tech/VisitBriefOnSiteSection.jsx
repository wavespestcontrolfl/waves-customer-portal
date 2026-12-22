import { useCallback, useEffect, useRef, useState } from 'react';
import { MessageSquare, Phone } from 'lucide-react';
import BeforeYouGoBox from '../../components/schedule/BeforeYouGoBox';
import { JobOnSiteContact, resolveOnSiteContact } from '../../components/schedule/OnSiteContactRow';
import { useIsStaffAdmin } from '../../hooks/useStaffRole';
import { useConfirmDialog } from '../../components/ui';
import { formatETTime } from '../../lib/timezone';
import { TERMINAL_STATUSES } from './routeStops';

const memberServiceLabel = (m) => m.serviceTypeDisplay || m.serviceType || m.service_type || '';
const isActiveMember = (m) => Boolean(m && !TERMINAL_STATUSES.has(m.status));

function collectOnSiteEntries(services, fallbackService) {
  const list = Array.isArray(services) && services.length ? services : [fallbackService].filter(Boolean);
  const byKey = new Map();
  for (const member of list) {
    const contact = resolveOnSiteContact(member);
    if (!contact?.name) continue;
    const key = `${contact.name.trim().toLowerCase()}|${contact.role || ''}`;
    const entry = byKey.get(key) || { key, contact, service: member, visitIds: [], serviceLabels: [] };
    if (!isActiveMember(entry.service) && isActiveMember(member)) entry.service = member;
    if (member.id) entry.visitIds.push(member.id);
    const label = memberServiceLabel(member);
    if (label && !entry.serviceLabels.includes(label)) entry.serviceLabels.push(label);
    byKey.set(key, entry);
  }
  const entries = [...byKey.values()];
  const showServiceLabel = list.length > 1 && (entries.length > 1 || entries.some((e) => e.visitIds.length < list.length));
  return { entries, showServiceLabel };
}

const CARD = {
  bg: 'var(--tfx-bg, #FAFAFA)',
  surface: 'var(--tfx-card, #FFFFFF)',
  border: 'var(--tfx-border, #E4E4E7)',
  borderStrong: 'var(--tfx-border, #D4D4D8)',
  text: 'var(--tfx-text, #18181B)',
  muted: 'var(--tfx-muted, #71717A)',
  ink: 'var(--tfx-accent, #18181B)',
  onInk: 'var(--tfx-on-accent, #FFFFFF)',
  red: 'var(--tfx-red, #A32D2D)',
  amber: 'var(--tfx-amber, #854D0E)',
};
// The same card the office screens draw (owner 2026-12-22: the office rendering "for both").
const ONSITE_CARD = { marginBottom: 12, padding: '12px 14px', borderRadius: 14, border: `1px solid ${CARD.border}`, background: CARD.surface };
const CALL_LOCK_MS = 45000;
const LINE_TEXT_MAX = 600;
const noteStyle = { fontSize: 13, color: CARD.muted, margin: '6px 0 0' };
const setTextBtnStyle = {
  minHeight: 40, padding: '6px 10px', borderRadius: 4, border: `1px solid ${CARD.borderStrong}`,
  background: CARD.surface, color: CARD.text, fontSize: 13, cursor: 'pointer',
};

function OnSiteTextCompose({ line, contactName, onSend, onClose, onBusyChange }) {
  const [body, setBody] = useState('');
  const [state, setState] = useState({ busy: false, error: '', sent: false });
  async function send() {
    const text = body.trim();
    if (!text || state.busy) return;
    setState({ busy: true, error: '', sent: false });
    onBusyChange?.(true);
    try {
      await onSend(text);
      setState({ busy: false, error: '', sent: true });
      setBody('');
    } catch (err) {
      setState({ busy: false, error: String(err?.message || err).slice(0, 160), sent: false });
    } finally {
      onBusyChange?.(false);
    }
  }
  return (
    <div data-testid="onsite-line-text-compose" style={{ marginTop: 8, padding: 10, borderRadius: 4, border: `1px solid ${CARD.borderStrong}`, background: CARD.surface }}>
      <div style={{ fontSize: 13, color: CARD.muted, margin: '0 0 6px' }}>Text {contactName} (on-site) from {line.formatted}</div>
      <textarea
        value={body}
        onChange={(e) => setBody(e.target.value.slice(0, LINE_TEXT_MAX))}
        placeholder="Arriving in about 10 minutes."
        rows={3}
        aria-label="Message to on-site contact"
        style={{ width: '100%', boxSizing: 'border-box', padding: 8, borderRadius: 4, border: `1px solid ${CARD.borderStrong}`, background: CARD.surface, color: CARD.text, fontSize: 15, resize: 'vertical' }}
      />
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 6 }}>
        <button type="button" onClick={send} disabled={state.busy || !body.trim()} style={{ minHeight: 44, minWidth: 88, padding: '8px 14px', borderRadius: 4, border: 'none', background: CARD.ink, color: CARD.onInk, fontSize: 14, fontWeight: 500, cursor: 'pointer', opacity: state.busy || !body.trim() ? 0.6 : 1 }}>
          {state.busy ? 'Sending…' : 'Send'}
        </button>
        <button type="button" onClick={onClose} disabled={state.busy} style={{ minHeight: 44, minWidth: 88, padding: '8px 14px', borderRadius: 4, border: `1px solid ${CARD.borderStrong}`, background: 'transparent', color: CARD.muted, fontSize: 14, cursor: 'pointer', opacity: state.busy ? 0.6 : 1 }}>
          Close
        </button>
        <span style={{ fontSize: 13, color: CARD.muted, marginLeft: 'auto' }}>{body.length}/{LINE_TEXT_MAX}</span>
      </div>
      {state.sent && <p role="status" style={{ ...noteStyle, color: CARD.text }}>Sent.</p>}
      {state.error && <p role="alert" style={{ ...noteStyle, color: CARD.red }}>{state.error}</p>}
    </div>
  );
}

function OnSiteSetTextReply({ request, visitIds, contactName, refreshKey }) {
  const [tick, setTick] = useState(0);
  const [state, setState] = useState({ data: null, error: '' });
  const idsKey = visitIds.join(',');
  useEffect(() => {
    let live = true;
    request(`/tech/line/replies?scheduledServiceIds=${encodeURIComponent(idsKey)}&target=onsite`)
      .then((data) => { if (live) setState({ data, error: '' }); })
      .catch((err) => { if (live) setState({ data: null, error: String(err?.message || err).slice(0, 160) }); });
    return () => { live = false; };
  }, [request, idsKey, refreshKey, tick]);
  const again = <button type="button" onClick={() => setTick((t) => t + 1)} style={{ ...setTextBtnStyle, marginLeft: 8 }}>Check again</button>;
  if (state.error) return <p role="alert" style={{ ...noteStyle, color: CARD.amber }}>Couldn&apos;t check for a reply.{again}</p>;
  const d = state.data;
  if (!d?.setText) return null;
  const sent = `${d.setText.label || 'Set text'} sent ${formatETTime(d.setText.sentAt)}.`;
  if (d.ambiguous) return <p data-testid="onsite-set-text-reply" style={noteStyle}>{sent} A reply can&apos;t be matched to one visit — check your texts.</p>;
  if (!d.reply) return <p data-testid="onsite-set-text-reply" style={noteStyle}>{sent} No reply yet.{again}</p>;
  const photos = d.reply.mediaCount > 0 ? ` (${d.reply.mediaCount} photo${d.reply.mediaCount === 1 ? '' : 's'})` : '';
  return (
    <div data-testid="onsite-set-text-reply" style={{ marginTop: 6, padding: 8, borderRadius: 4, border: `1px solid ${CARD.border}`, background: CARD.surface }}>
      <div style={{ fontSize: 13, color: CARD.muted }}>Reply from {contactName} · {formatETTime(d.reply.receivedAt)}{photos}</div>
      <p style={{ fontSize: 14, color: CARD.text, margin: '4px 0 0', whiteSpace: 'pre-wrap' }}>{d.reply.body}</p>
      <div style={{ marginTop: 6 }}>{again}</div>
    </div>
  );
}

function OnSiteSetTexts({ line, service, visitIds, contactName, request, onBusyChange, confirm }) {
  const [sends, setSends] = useState(0);
  const [state, setState] = useState({ busyKind: '', sent: '', error: '' });
  const sendLockRef = useRef(false);
  const options = Array.isArray(line?.setTexts) ? line.setTexts : [];
  if (!options.length || TERMINAL_STATUSES.has(service.status)) return null;
  async function send(option) {
    if (state.busyKind || sendLockRef.current) return;
    sendLockRef.current = true;
    try {
      const ok = await confirm(`Text ${contactName} (on-site) "${option.label}" from ${line.line.formatted}?`, {
        title: 'Send on-site text?',
        confirmLabel: 'Send text',
      });
      if (!ok) return;
      setState({ busyKind: option.kind, sent: '', error: '' });
      onBusyChange?.(true);
      try {
        const out = await request('/tech/line/set-text', {
          method: 'POST',
          body: JSON.stringify({ scheduledServiceId: service.id, kind: option.kind, target: 'onsite' }),
        });
        setState({ busyKind: '', sent: out?.body || option.label, error: '' });
        setSends((n) => n + 1);
      } catch (err) {
        setState({ busyKind: '', sent: '', error: String(err?.message || err).slice(0, 160) });
      } finally {
        onBusyChange?.(false);
      }
    } finally {
      sendLockRef.current = false;
    }
  }
  return (
    <div data-testid="onsite-set-text-row" style={{ marginTop: 8 }}>
      <div style={{ fontSize: 12, color: CARD.muted, marginBottom: 4 }}>Quick access texts to on-site</div>
      <div className="u-scroll-strip" style={{ display: 'flex', gap: 6 }}>
        {options.map((o) => (
          <button key={o.kind} type="button" onClick={() => send(o)} disabled={Boolean(state.busyKind)} style={{ ...setTextBtnStyle, flex: '0 0 160px', whiteSpace: 'nowrap' }}>
            {state.busyKind === o.kind ? 'Sending…' : o.label}
          </button>
        ))}
      </div>
      {state.sent && <p role="status" style={{ ...noteStyle, color: CARD.text }}>Sent: {state.sent}</p>}
      {state.error && <p role="alert" style={{ ...noteStyle, color: CARD.red }}>{state.error}</p>}
      <OnSiteSetTextReply request={request} visitIds={visitIds} contactName={contactName} refreshKey={sends} />
    </div>
  );
}

function OnSiteContactCardItem({ entry, showServiceLabel, line, lineUnknown, request, onEntryBusy, confirm }) {
  const { contact, service, visitIds, serviceLabels } = entry;
  const [composeOpen, setComposeOpen] = useState(false);
  const [textBusy, setTextBusy] = useState(false);
  const [presetBusy, setPresetBusy] = useState(false);
  const [callState, setCallState] = useState({ busy: false, note: '', error: '' });
  const callLockTimer = useRef(null);
  const callLockRef = useRef(false);
  useEffect(() => () => clearTimeout(callLockTimer.current), []);
  const busy = textBusy || presetBusy || callState.busy;
  useEffect(() => { onEntryBusy(entry.key, busy); }, [entry.key, busy, onEntryBusy]);
  useEffect(() => () => onEntryBusy(entry.key, false), [entry.key, onEntryBusy]);

  async function callOnSite() {
    if (callState.busy || callLockRef.current) return;
    callLockRef.current = true;
    try {
      const ok = await confirm(`Ring your phone, then connect you to ${contact.name} (on-site) from ${line.line.formatted}?`, {
        title: 'Start bridge call?',
        confirmLabel: 'Call now',
      });
      if (!ok) return;
      setCallState({ busy: true, note: '', error: '' });
      try {
        await request('/tech/line/call', { method: 'POST', body: JSON.stringify({ scheduledServiceId: service.id, target: 'onsite' }) });
        setCallState({ busy: true, note: 'Ringing your phone — press 1 to connect.', error: '' });
        clearTimeout(callLockTimer.current);
        callLockTimer.current = setTimeout(() => setCallState((s) => ({ ...s, busy: false })), CALL_LOCK_MS);
      } catch (err) {
        setCallState({ busy: false, note: '', error: String(err?.message || err).slice(0, 160) });
      }
    } finally {
      callLockRef.current = false;
    }
  }

  return (
    <div style={ONSITE_CARD}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
        <span style={{ fontSize: 14, fontWeight: 500, color: CARD.muted }}>On-site contact</span>
        {contact.roleLabel ? <span className="rounded-md bg-[var(--waves-ice)] text-[color:var(--waves-ocean)]" style={{ fontSize: 14, padding: '2px 8px', wordBreak: 'break-word' }}>{contact.roleLabel}</span> : null}
      </div>
      <div style={{ fontSize: 16, fontWeight: 500, color: CARD.text, wordBreak: 'break-word' }}>{contact.name}</div>
      {showServiceLabel && serviceLabels.length > 0 && (
        <div style={{ fontSize: 12, color: CARD.muted }}>{serviceLabels.join(', ')}</div>
      )}
      {!lineUnknown && !line && <p style={noteStyle}>Contact through the office — no tech line assigned.</p>}
      {!lineUnknown && line && (
        <>
          <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
            {line.canCall && (
              <button type="button" className="tf-button tf-primary" disabled={callState.busy} onClick={callOnSite} style={{ flex: 1 }}>
                <Phone aria-hidden="true" /> {callState.busy ? 'Calling…' : 'Call on-site'}
              </button>
            )}
            <button type="button" className="tf-button tf-primary" disabled={textBusy} onClick={() => setComposeOpen((o) => !o)} style={{ flex: 1 }}>
              <MessageSquare aria-hidden="true" /> Text on-site
            </button>
          </div>
          {callState.note && <p role="status" style={noteStyle}>{callState.note}</p>}
          {callState.error && <p role="alert" style={{ ...noteStyle, color: CARD.red }}>{callState.error}</p>}
          {composeOpen && (
            <OnSiteTextCompose
              line={line.line}
              contactName={contact.name}
              onSend={(body) => request('/tech/line/sms', { method: 'POST', body: JSON.stringify({ scheduledServiceId: service.id, body, target: 'onsite' }) })}
              onClose={() => setComposeOpen(false)}
              onBusyChange={setTextBusy}
            />
          )}
          <OnSiteSetTexts line={line} service={service} visitIds={visitIds} contactName={contact.name} request={request} onBusyChange={setPresetBusy} confirm={confirm} />
        </>
      )}
    </div>
  );
}

/**
 * Tech Today single-visit on-site contact card. Never renders raw phone digits
 * or personal tel:/sms: links; Call, Text, and Set Texts route strictly through
 * /api/tech/line/* with target='onsite' when the tech holds a Waves line.
 */
function OnSiteContactCard({ service, services, line, lineUnknown, request, onBusyChange }) {
  const [confirm, confirmDialog] = useConfirmDialog();
  const { entries, showServiceLabel } = collectOnSiteEntries(services, service);
  const busyMapRef = useRef(new Map());
  const onBusyRef = useRef(onBusyChange);
  onBusyRef.current = onBusyChange;
  const handleEntryBusy = useRef((key, isBusy) => {
    if (isBusy) busyMapRef.current.set(key, true);
    else busyMapRef.current.delete(key);
    onBusyRef.current?.(busyMapRef.current.size > 0);
  }).current;
  useEffect(() => () => onBusyRef.current?.(false), []);
  if (!entries.length) return null;

  return (
    <div data-testid="visit-brief-onsite-contact">
      {entries.map((entry) => (
        <OnSiteContactCardItem
          key={entry.key}
          entry={entry}
          showServiceLabel={showServiceLabel}
          line={line}
          lineUnknown={lineUnknown}
          request={request}
          onEntryBusy={handleEntryBusy}
          confirm={confirm}
        />
      ))}
      {confirmDialog}
    </div>
  );
}

// An admin without a Waves line gets the office's own contact card here too: the number, Call and Text.
function OfficeContacts({ service, services }) {
  return collectOnSiteEntries(services, service).entries.map((entry) => <JobOnSiteContact key={entry.key} job={entry.service} contact={entry.contact} nameButtons />);
}

/** What callers said about getting in, for each visit still open at the stop, then who is on site. */
export default function VisitBriefOnSiteSection(props) {
  const { request, service, line, lineUnknown } = props;
  const officeCard = useIsStaffAdmin() && !line && !lineUnknown;
  // A contact the office just added from the box shows at once; the next route refresh brings it on the row itself.
  const [saved, setSaved] = useState({});
  const onContact = useCallback((id, contact) => setSaved((was) => (was[id] === contact || (!was[id] && !contact) ? was : { ...was, [id]: contact })), []);
  const withSaved = (m) => (m && !resolveOnSiteContact(m) && saved[m.id] ? { ...m, onSiteContact: saved[m.id] } : m);
  const services = Array.isArray(props.services) ? props.services : [service].filter(Boolean);
  const shown = services.map(withSaved);
  return (
    <>
      {request && services.filter((m) => m?.id && isActiveMember(m)).map((m) => (
        <BeforeYouGoBox key={m.id} visitId={m.id} request={request} refreshKey={m} onContact={onContact} nameShown={Boolean(resolveOnSiteContact(withSaved(m))?.name)} />
      ))}
      {officeCard
        ? <OfficeContacts service={withSaved(service)} services={shown} />
        : <OnSiteContactCard {...props} service={withSaved(service)} services={shown} />}
    </>
  );
}
