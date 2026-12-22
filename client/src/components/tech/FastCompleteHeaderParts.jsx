import AdminLink from '../admin/AdminLink';
import React from 'react';

function mapsHrefForAddress(address) {
  const clean = String(address || '').trim();
  return clean ? `https://maps.google.com/?q=${encodeURIComponent(clean)}` : null;
}

function HeaderCustomerName({ customerName, customerId, done, onViewDetails, detailsDisabled }) {
  if (!done && onViewDetails) {
    return <button type="button" className="tech-visit-header-link" onClick={() => onViewDetails()} disabled={detailsDisabled}>{customerName}</button>;
  }
  if (!done && customerId) {
    return <AdminLink className="tech-visit-header-link" href={`/admin/customers?customerId=${encodeURIComponent(customerId)}`}>{customerName}</AdminLink>;
  }
  return customerName;
}

function HeaderServiceLine({ serviceType, done, onViewDetails, detailsDisabled }) {
  if (!serviceType) return null;
  if (!done && onViewDetails) {
    return (
      <p className="tech-visit-muted">
        <button type="button" className="tech-visit-header-link" onClick={() => onViewDetails()} disabled={detailsDisabled}>{serviceType}</button>
      </p>
    );
  }
  return <p className="tech-visit-muted">{serviceType}</p>;
}

function HeaderAddressLine({ address }) {
  if (!address) return null;
  const mapsHref = mapsHrefForAddress(address);
  return (
    <p className="tech-visit-muted">
      {mapsHref ? <a className="tech-visit-header-link" href={mapsHref} target="_blank" rel="noopener noreferrer">{address}</a> : address}
    </p>
  );
}

export function resolveHeaderContact(contact, service) {
  if (contact) return contact;
  return {
    phone: service?.customerPhone || service?.phone || null,
    email: service?.customerEmail || service?.email || null,
  };
}

export function HeaderMetaLines({ service, visit, address, contactLinks, customerName, done, onViewDetails, detailsDisabled }) {
  const customerId = visit?.customerId || service?.customerId || service?.customer_id || null;
  return (
    <>
      <p className="tech-visit-muted">
        <HeaderCustomerName customerName={customerName || 'Customer'} customerId={customerId} done={done} onViewDetails={onViewDetails} detailsDisabled={detailsDisabled} />
      </p>
      <HeaderServiceLine serviceType={service?.serviceType} done={done} onViewDetails={onViewDetails} detailsDisabled={detailsDisabled} />
      <HeaderAddressLine address={address} />
      {contactLinks.length > 0 && (
        <p className="tech-visit-muted tech-visit-contact">
          {contactLinks.map((link) => <a key={link.key} href={link.href(link.value)} aria-label={link.name?.(link.value)}>{link.label(link.value)}</a>)}
        </p>
      )}
    </>
  );
}
