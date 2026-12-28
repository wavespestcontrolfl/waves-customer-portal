import { useEffect, useState } from 'react';
import { Button, buttonStyles } from '../ui/Button';
import CallBridgeLink from '../admin/CallBridgeLink';
import LineTextBox from '../tech/LineTextBox';
import { useStaffRole } from '../../hooks/useStaffRole';
import { adminFetch } from '../../utils/admin-fetch';
import { showAdminDialog } from '../admin/showAdminDialog';
import { callFromTechLine } from './techLineCall';
import { PhoneMark } from '../admin/brandMarks';
import CustomerSmsPanel from '../admin/customer360/CustomerSmsPanel';
import BeforeYouGoBox from './BeforeYouGoBox';

const TECH_CARD = { bg: '#FAFAFA', border: '#E4E4E7', text: '#18181B', muted: '#71717A' };

function resolveOnSiteContact(service) {
  return service?.onSiteContact || service?.on_site_contact || null;
}

export function buildOnSiteMessageTarget(isAdminRole, svc, contact) {
  if (!isAdminRole || !svc?.id || !contact?.phone) return null;
  return {
    customer: { id: null, firstName: contact.name || 'On-site contact', lastName: '', phone: contact.phone },
    onSiteVisitId: svc.id,
    subtitle: [contact.roleLabel || 'On-site contact', svc.serviceType || svc.service_type].filter(Boolean).join(' · '),
  };
}

const FIELD_BUTTON = 'flex-1 !min-h-12';

// Their line was taken away since this loaded: never the technician's own cell.
const noLine = () => { void showAdminDialog('You have no Waves number right now, so this call cannot go out. Ask the office.', { confirmLabel: 'OK', cancelLabel: null }); };

// A technician's Call and Text go out from their own Waves line. The server sends the number only to one who holds a line.
function LineButtons({ contact, visitId, optedOut }) {
  const [texting, setTexting] = useState(false);
  const send = (text) => adminFetch('/tech/line/sms', { method: 'POST', body: JSON.stringify({ scheduledServiceId: visitId, target: 'onsite', ...text }) });
  return (
    <>
      <div className="flex items-center gap-2 mt-3">
        <Button density="touch" className={FIELD_BUTTON} onClick={() => callFromTechLine({ id: visitId }, contact.phone, contact.name, noLine, 'onsite')}>Call</Button>
        <Button density="touch" className={FIELD_BUTTON} disabled={optedOut} aria-expanded={texting} onClick={() => setTexting(true)}>Text</Button>
      </div>
      {texting && <LineTextBox heading={`Text ${contact.name} from your Waves line`} to={{ onSiteVisitId: visitId }} onSend={send} onClose={() => setTexting(false)} />}
    </>
  );
}

/**
 * Shared admin-facing On-Site Contact block for JobDrawer, MobileAppointmentDetailSheet,
 * and ScheduleCustomerSidebar. Reserve alert text for the opt-out notice.
 */
export default function OnSiteContactRow({ contact, visitId, onMessage, nameButtons = false, className = '' }) {
  const field = useStaffRole() === 'technician';
  if (!contact || !contact.name) return null;
  const phone = contact.phone || '';
  const displayPhone = contact.formattedPhone || phone;
  const optedOut = contact.smsOptedOut === true;
  // Today draws the customer's own Call and Text right below: the name says whose these are.
  const whom = nameButtons ? ` ${contact.name.trim().split(/\s+/)[0]}` : '';

  return (
    <div
      data-testid="onsite-contact-row"
      className={`rounded-md border border-hairline border-solid border-[color:var(--border-default)] bg-[var(--surface-primary)] p-3 ${className}`.trim()}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
        <span className="text-14 font-medium text-ink-secondary">
          On-site contact
        </span>
        {contact.roleLabel && <span className="text-14 text-ink-secondary break-words">{contact.roleLabel}</span>}
      </div>

      <div className="text-16 font-medium text-[color:var(--text-primary)] break-words">
        {contact.name}
      </div>
      {displayPhone && (
        <div className="flex items-center gap-2 text-14 text-ink-secondary u-nums mt-1">
          <PhoneMark size={20} />{displayPhone}
        </div>
      )}

      {optedOut && (
        <div role="status" className="text-14 font-medium text-alert-fg mt-1.5">
          Opted out of texts — call only
        </div>
      )}

      {phone && (field ? <LineButtons key={visitId} contact={contact} visitId={visitId} optedOut={optedOut} /> : (
        <div className="flex items-center gap-2 mt-3">
          <CallBridgeLink
            phone={phone}
            customerName={contact.name}
            onSiteVisitId={visitId}
            styledButton
            className={buttonStyles({ density: 'touch', className: 'flex-1 !min-h-12' })}
          >
            {`Call${whom}`}
          </CallBridgeLink>
          {typeof onMessage === 'function' && (
            <Button
              density="touch"
              disabled={optedOut}
              onClick={() => onMessage(contact)}
              className="flex-1 !min-h-12"
            >
              {`Text${whom}`}
            </Button>
          )}
        </div>
      ))}
    </div>
  );
}

// The schedule's own copy holds no number for a technician: the box's answer, read as this person, may.
function contactOf(service, saved) {
  const contact = resolveOnSiteContact(service) || saved;
  return contact && !contact.phone && saved?.phone ? saved : contact;
}

export function OnSiteContactSection({ service, canMessage, onMessage, onClose, wrapMessage, className = '' }) {
  const handleMessage = canMessage && typeof onMessage === 'function'
    ? (c) => {
      const open = () => { onClose?.(); onMessage(service, c); };
      if (typeof wrapMessage === 'function') wrapMessage(open);
      else open();
    }
    : undefined;
  const row = (contact) => (contact?.name
    ? <div className={className}><OnSiteContactRow contact={contact} visitId={service.id} onMessage={handleMessage} /></div>
    : null);
  if (!service?.id) return row(resolveOnSiteContact(service));
  return <BeforeYouGoBox visitId={service.id} className={className}>{(saved) => row(contactOf(service, saved))}</BeforeYouGoBox>;
}

export function JobOnSiteContactSection({ job }) {
  if (!job?.id) return null;
  return (
    <BeforeYouGoBox visitId={job.id}>
      {(saved) => <JobOnSiteContact job={job} contact={contactOf(job, saved)} />}
    </BeforeYouGoBox>
  );
}

function JobOnSiteContact({ job, contact, nameButtons = false }) {
  const [smsOpen, setSmsOpen] = useState(false);
  useEffect(() => { setSmsOpen(false); }, [job?.id]);
  if (!contact?.name) return null;
  return (
    <>
      <div className="mb-3">
        <OnSiteContactRow contact={contact} visitId={job.id} nameButtons={nameButtons} onMessage={() => setSmsOpen(true)} />
      </div>
      {contact.phone && smsOpen && (
        <CustomerSmsPanel
          key={`onsite:${job.id}:${contact.phone}`}
          customer={{ id: null, firstName: contact.name, lastName: '', phone: contact.phone }}
          subtitle={[contact.roleLabel || 'On-site contact', job.service_type].filter(Boolean).join(' · ')}
          onSiteVisitId={job.id}
          layout="sheet"
          isAdmin
          markReadOnOpen
          open
          onClose={() => setSmsOpen(false)}
        />
      )}
    </>
  );
}

const memberServiceLabel = (m) => m.serviceTypeDisplay || m.serviceType || m.service_type || '';

export function collectStopOnSiteContacts(services, fallbackService) {
  const list = Array.isArray(services) && services.length ? services : [fallbackService].filter(Boolean);
  const byKey = new Map();
  for (const member of list) {
    const contact = resolveOnSiteContact(member);
    if (!contact?.name) continue;
    const key = `${contact.name.trim().toLowerCase()}|${contact.role || ''}`;
    const entry = byKey.get(key) || { key, contact, service: member, visitIds: [], serviceLabels: [] };
    if (member.id) entry.visitIds.push(member.id);
    const label = memberServiceLabel(member);
    if (label && !entry.serviceLabels.includes(label)) entry.serviceLabels.push(label);
    byKey.set(key, entry);
  }
  const entries = [...byKey.values()];
  const showServiceLabel = list.length > 1 && (entries.length > 1 || entries.some((e) => e.visitIds.length < list.length));
  return { entries, showServiceLabel };
}

export function VisitBriefOnSiteCard({ service, services }) {
  const { entries, showServiceLabel } = collectStopOnSiteContacts(services, service);
  if (!entries.length) return null;
  return (
    <div
      data-testid="visit-brief-onsite-contact"
      style={{ marginBottom: 10, padding: '10px 12px', borderRadius: 6, border: `1px solid ${TECH_CARD.border}`, background: TECH_CARD.bg }}
    >
      <div style={{ fontSize: 12, fontWeight: 500, color: TECH_CARD.muted, textTransform: 'uppercase', letterSpacing: '0.04em' }}>
        {entries.length > 1 ? 'On-site contacts' : 'On-site contact'}
      </div>
      {entries.map((entry, idx) => (
        <div key={entry.key} style={{ marginTop: idx === 0 ? 2 : 6 }}>
          <div style={{ fontSize: 15, fontWeight: 600, color: TECH_CARD.text, wordBreak: 'break-word' }}>
            {entry.contact.name}
            {entry.contact.roleLabel ? <span style={{ fontWeight: 400, color: TECH_CARD.muted }}> · {entry.contact.roleLabel}</span> : null}
          </div>
          {showServiceLabel && entry.serviceLabels.length > 0 && (
            <div style={{ fontSize: 12, color: TECH_CARD.muted }}>{entry.serviceLabels.join(', ')}</div>
          )}
        </div>
      ))}
    </div>
  );
}
