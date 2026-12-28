import React, { useContext, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import { CalendarClock, Mail, MessageSquare, Phone } from 'lucide-react';
import { directionsHref } from '../../lib/directionsHref';
import { formatPhone } from '../../lib/formatPhone';
import { keepsClassicCompleteSheet } from '../../lib/classic-complete-sheet';
import { CustomerRecordContext, VisitDetailsAction, resolveHeaderContact } from './FastCompleteHeaderParts';
import { buttonStyles } from '../ui/Button';
import CallBridgeLink from '../admin/CallBridgeLink';
import { useCustomerSms } from '../admin/customer360/CustomerSmsPanel';
import useEmailTo from '../../pages/admin/email/useEmailTo';

const newTab = { target: '_blank', rel: 'noopener noreferrer' };
const action = buttonStyles({ variant: 'primary', density: 'touch', className: 'waves-cs-contact-btn' });

function EmailAction({ email, userId, setNotice }) {
  const { open, composer } = useEmailTo(userId, setNotice);
  return (
    <>
      <button type="button" className={action} onClick={() => open(email)} title={email} aria-label={`Email ${email}`}>
        <Mail size={16} aria-hidden /><span className="md:hidden">Email</span><span className="hidden md:inline">{email}</span>
      </button>
      {composer}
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

// The conversation opens over the sheet. The link is for a page with no conversation to open.
function TextAction({ href, customer }) {
  const openMessages = useCustomerSms();
  const words = <><MessageSquare size={16} aria-hidden />Text</>;
  if (openMessages) return <button type="button" className={action} onClick={() => openMessages(customer, { layout: 'sheet' })}>{words}</button>;
  return <a className={action} href={href} {...newTab}>{words}</a>;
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
        {href && <TextAction href={href} customer={{ id: customerId || null, firstName: name, phone }} />}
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

export default function CompleteServiceContactBlock({
  service = {}, visit, contact, showNumber = keepsClassicCompleteSheet({ ...service, serviceType: visit?.serviceType || service.serviceType }),
}) {
  const customerId = visitCustomerId(visit, service);
  const details = resolveHeaderContact(contact, service);
  const name = visit?.customerName || service.customerName || 'Customer';
  const serviceType = visit?.serviceType || service.serviceType;
  const profile = customerId ? `/admin/customers?customerId=${encodeURIComponent(customerId)}` : null;
  const openRecord = useContext(CustomerRecordContext);
  const profileLink = (label) => {
    if (!profile) return label;
    if (openRecord) return <button type="button" className="tech-visit-header-link" onClick={() => openRecord(customerId)}>{label}</button>;
    return <a href={profile} {...newTab}>{label}</a>;
  };
  return (
    <div className="waves-cs-contact">
      <strong>{profileLink(name)}</strong>
      {serviceType && <div>{profileLink(serviceType)}</div>}
      {visitDirections(visit, service)}
      <ContactActions key={`${customerId}:${details.email}`} customerId={customerId} name={name}
        showNumber={showNumber}
        phone={String(details.phone || '').trim()} email={String(details.email || '').trim()} />
    </div>
  );
}
