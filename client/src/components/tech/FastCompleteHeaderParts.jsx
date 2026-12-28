import AdminLink from '../admin/AdminLink';
import React, { createContext, useContext } from 'react';

// Details (owner 2026-10-09) opens the appointment details sheet: quick move, cancel, reschedule, price edit. It sits
// in the customer's contact row on every Complete service sheet (owner 2026-12-22). The sheet provides
// { open, disabled }; no `open` (a page that mounts no details sheet, or a saved visit) = no button,
// or `fallback` in its place.
export const VisitDetailsContext = createContext(null);
// Opens the customer's record over a Complete sheet, which waits behind it with everything kept. Null where nothing can wait.
export const CustomerRecordContext = createContext(null);
// Tells the sheet it holds work that Close would lose, for a change no input or button press shows it (useFastCompleteCloseGuard).
export const SheetEditedContext = createContext(() => {});
// A video or photos still being read (useVisitCapture), which the footer waits for: [{ hold, late }, set]. `hold` holds the button; `late` lines do not.
export const NOT_READING = { hold: '', late: [] };
export const CaptureReadingContext = createContext([NOT_READING, () => {}]);

export function VisitDetailsAction({ className = 'tech-visit-header-link', children = 'Details', fallback = null }) {
  const details = useContext(VisitDetailsContext);
  if (!details?.open) return fallback;
  return <button type="button" className={className} onClick={() => details.open()} disabled={details.disabled}>{children}</button>;
}

function mapsHrefForAddress(address) {
  const clean = String(address || '').trim();
  return clean ? `https://maps.google.com/?q=${encodeURIComponent(clean)}` : null;
}

function HeaderCustomerName({ customerName, customerId, done }) {
  const details = useContext(VisitDetailsContext);
  if (details?.open) return <VisitDetailsAction>{customerName}</VisitDetailsAction>;
  if (!done && customerId) {
    return <AdminLink className="tech-visit-header-link" href={`/admin/customers?customerId=${encodeURIComponent(customerId)}`}>{customerName}</AdminLink>;
  }
  return customerName;
}

function HeaderServiceLine({ serviceType }) {
  if (!serviceType) return null;
  return <p className="tech-visit-muted"><VisitDetailsAction fallback={serviceType}>{serviceType}</VisitDetailsAction></p>;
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

// "123 Oak St, Bradenton" from the context's resolved address.
function liveAddressLine(address) {
  if (!address || typeof address !== 'object') return '';
  return [[address.line1, address.line2].filter(Boolean).join(' '), address.city].filter(Boolean).join(', ');
}

export function HeaderMetaLines({ service, visit, contactLinks, customerName, done }) {
  const address = liveAddressLine(visit?.address) || liveAddressLine(service?.address);
  const details = useContext(VisitDetailsContext);
  const customerId = visit?.customerId || service?.customerId || service?.customer_id || null;
  return (
    <>
      <p className="tech-visit-muted">
        <HeaderCustomerName customerName={customerName || 'Customer'} customerId={customerId} done={done} />
      </p>
      <HeaderServiceLine serviceType={service?.serviceType} />
      <HeaderAddressLine address={address} />
      {(contactLinks.length > 0 || details?.open) && (
        <p className="tech-visit-muted tech-visit-contact">
          {contactLinks.map((link) => <a key={link.key} href={link.href(link.value)} aria-label={link.name?.(link.value)}>{link.label(link.value)}</a>)}
          <VisitDetailsAction />
        </p>
      )}
    </>
  );
}
