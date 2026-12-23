import React, { useRef, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import { CalendarClock, Mail, MessageSquare, Phone } from 'lucide-react';
import { directionsHref } from '../../lib/directionsHref';
import { formatPhone } from '../../lib/formatPhone';
import { keepsClassicCompleteSheet } from '../../lib/classic-complete-sheet';
import { VisitDetailsAction, resolveHeaderContact } from './FastCompleteHeaderParts';
import { buttonStyles } from '../ui/Button';
import CallBridgeLink from '../admin/CallBridgeLink';
import EmailComposer from '../../pages/admin/email/EmailComposer';
import UndoSend from '../../pages/admin/email/UndoSend';
import useEmailEditor from '../../pages/admin/email/useEmailEditor';

const newTab = { target: '_blank', rel: 'noopener noreferrer' };
const action = buttonStyles({ variant: 'primary', density: 'touch', className: 'waves-cs-contact-btn' });

// Use the same draft, send protections and focus trap as Communications.
function EmailAction({ email, userId, setNotice }) {
  const editor = useEmailEditor(userId);
  const prefilled = useRef(false);
  const pending = editor.composeSending || editor.sendAttempts.compose ||
    editor.scheduling === 'compose' || editor.scheduleUnconfirmed();
  function open() {
    if (pending) {
      setNotice('Check the pending email in Communications before writing another.');
      return;
    }
    if (editor.hasComposeDraft && editor.composeForm.to.trim().toLowerCase() !== email.toLowerCase()) {
      setNotice('Finish or discard your existing draft in Communications before emailing this customer.');
      return;
    }
    setNotice('');
    prefilled.current = !editor.hasComposeDraft;
    if (prefilled.current) editor.setComposeForm(form => ({ ...form, to: email }));
    editor.setShowCompose(true);
  }
  function setShowCompose(visible) {
    if (!visible && prefilled.current && !pending) {
      // Closing an untouched prefill must not leave a recipient in the next email.
      const { to, ...rest } = editor.composeForm;
      const untouched = to === email && !Object.values(rest).some(Boolean) && !editor.uploadsOf().length;
      if (untouched) editor.setComposeForm(form => ({ ...form, to: '' }));
    }
    editor.setShowCompose(visible);
  }
  return (
    <>
      <button type="button" className={action} onClick={open} title={email} aria-label={`Email ${email}`}>
        <Mail size={16} aria-hidden /><span className="md:hidden">Email</span><span className="hidden md:inline">{email}</span>
      </button>
      {editor.showCompose && <EmailComposer active editor={{ ...editor, setShowCompose }}
        onSent={() => setNotice('Email sent.')} />}
      <UndoSend editor={editor} />
    </>
  );
}

function addressLine(address) {
  if (typeof address === 'string') return address;
  if (!address?.line1) return '';
  const street = [address.line1, address.line2].filter(Boolean).join(' ');
  return [street, address.city, [address.state, address.zip].filter(Boolean).join(' ')].filter(Boolean).join(', ');
}

function textLink(role, phone, customerId) {
  const tech = role === 'technician';
  if (!phone || (role !== 'admin' && !(tech && customerId))) return null;
  const params = new URLSearchParams({ phone, action: 'sms' });
  if (customerId) params.set('customerId', customerId);
  if (tech) params.set('thread', customerId);
  return `/admin/communications?${params}#tab=sms`;
}

function ContactActions({ customerId, name, phone, email, showNumber }) {
  const { user, techRole } = useOutletContext() || {};
  const [notice, setNotice] = useState('');
  const role = user?.role || techRole;
  const admin = role === 'admin';
  const href = textLink(role, phone, customerId);
  return (
    <>
      <div role="group" aria-label="Contact customer" className="waves-cs-contact-actions u-mobile-slider">
        {phone && (admin ? (
          <CallBridgeLink styledButton className={action} phone={phone} customerName={name}
            customerIdHint={customerId} aria-label={`Call ${formatPhone(phone)} via Waves`}>
            <Phone size={16} aria-hidden />{showNumber ? formatPhone(phone) : 'Call'}
          </CallBridgeLink>
        ) : <span>{formatPhone(phone)}</span>)}
        {href && (
          <a className={action} href={href} {...newTab}>
            <MessageSquare size={16} aria-hidden />Text
          </a>
        )}
        {email && (admin && user?.id
          ? <EmailAction key={user.id} userId={user.id} email={email} setNotice={setNotice} />
          : <span>{email}</span>)}
        <VisitDetailsAction className={action}><CalendarClock size={16} aria-hidden />Details</VisitDetailsAction>
      </div>
      {notice && <span role="status">{notice}</span>}
    </>
  );
}

export function visitCustomerId(visit, service) {
  return visit?.customerId || service?.customerId || service?.customer_id || service?.routedCustomerId;
}

function visitDirections(visit, service) {
  const address = addressLine(visit?.address) || addressLine(service?.fullAddress) || addressLine(service?.address);
  return address && <a href={directionsHref(address, visit?.gateWaypoint || service?.gateWaypoint)} {...newTab}>{address}</a>;
}

export default function CompleteServiceContactBlock({ service = {}, visit, contact }) {
  const customerId = visitCustomerId(visit, service);
  const details = resolveHeaderContact(contact, service);
  const name = visit?.customerName || service.customerName || 'Customer';
  const serviceType = visit?.serviceType || service.serviceType;
  const profile = customerId ? `/admin/customers?customerId=${encodeURIComponent(customerId)}` : null;
  const profileLink = label => profile ? <a href={profile} {...newTab}>{label}</a> : label;
  return (
    <div className="waves-cs-contact">
      <strong>{profileLink(name)}</strong>
      {serviceType && <div>{profileLink(serviceType)}</div>}
      {visitDirections(visit, service)}
      <ContactActions key={`${customerId}:${details.email}`} customerId={customerId} name={name}
        showNumber={keepsClassicCompleteSheet({ ...service, serviceType })}
        phone={String(details.phone || '').trim()} email={String(details.email || '').trim()} />
    </div>
  );
}
