// client/src/components/tech/CustomerMessages.jsx
//
// The top of every complete sheet (owner 2026-12-21: "look at it and know what we need to do", no paragraph): the pests
// the customer reported, one line each with the place, then their texts and emails, one line each, opened in full with a
// tap. The server reads and screens them (server/services/customer-messages.js).
import React, { useEffect, useId, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import '../../styles/tech-workflow.css';

const SHOWN_MESSAGES = 3;
const listOf = (value) => (Array.isArray(value) ? value : []);

export function customerMessagesFromContext(data) {
  const found = data?.customerMessages;
  const reported = listOf(found?.reported).filter((item) => item?.pest);
  const messages = listOf(found?.messages).filter((item) => item?.text);
  return reported.length || messages.length ? { reported, messages } : null;
}

// For a sheet with no context of its own (the assessment sheet, the full form). A failed read shows nothing.
function useCustomerMessages({ serviceId, request, enabled = true }) {
  const [found, setFound] = useState(null);
  useEffect(() => {
    let live = true;
    setFound(null);
    if (!enabled || !serviceId) return undefined;
    Promise.resolve(request(`/admin/dispatch/${encodeURIComponent(serviceId)}/customer-messages`))
      .then((data) => { if (live) setFound(customerMessagesFromContext(data)); })
      .catch(() => {});
    return () => { live = false; };
  }, [serviceId, request, enabled]);
  return found;
}

// '2026-12-08' as "Dec 8": a calendar day, never shifted by the phone's time zone.
function shortDay(day) {
  const at = new Date(`${day}T12:00:00Z`);
  return Number.isNaN(at.getTime()) ? '' : at.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
}
const sourceLabel = ({ source, day }) => [source, shortDay(day)].filter(Boolean).join(', ');

function MessageRow({ message }) {
  const [open, setOpen] = useState(false);
  return (
    <li>
      <button type="button" className="tech-brief-row tech-brief-message" aria-expanded={open} onClick={() => setOpen((was) => !was)}>
        <span className="tech-brief-text">
          <span className="tech-brief-source">{sourceLabel(message)}</span>
          <span className={open ? 'tech-brief-words' : 'tech-brief-words is-cut'}>{message.text}</span>
        </span>
        <ChevronDown size={18} aria-hidden="true" className="tech-brief-chevron" />
      </button>
    </li>
  );
}

// `hideReported`: the re-service sheet's "They told us" block already lists the same problems with an answer for each.
export default function CustomerMessages({ found, enabled = true, hideReported = false }) {
  const reportedId = useId();
  const messagesId = useId();
  const [all, setAll] = useState(false);
  if (!enabled || !found) return null;
  const reported = hideReported ? [] : found.reported;
  const messages = all ? found.messages : found.messages.slice(0, SHOWN_MESSAGES);
  const more = found.messages.length - messages.length;
  return (
    <div className="tech-brief">
      {reported.length > 0 && (
        <section aria-labelledby={reportedId}>
          <h3 id={reportedId} className="tech-visit-section-title">Customer reported</h3>
          <ul className="tech-brief-list">
            {reported.map((item) => (
              <li key={`${item.pest}|${item.place}`} className="tech-brief-row">
                <strong>{item.pest}</strong>
                {item.place && <strong className="tech-brief-value">{item.place}</strong>}
              </li>
            ))}
            <li className="tech-brief-row tech-brief-source">{[...new Set(reported.map(sourceLabel))].join(' · ')}</li>
          </ul>
        </section>
      )}
      {messages.length > 0 && (
        <section aria-labelledby={messagesId}>
          <h3 id={messagesId} className="tech-visit-section-title">Messages</h3>
          <ul className="tech-brief-list">
            {messages.map((message, index) => <MessageRow key={`${message.day}|${index}`} message={message} />)}
            {more > 0 && (
              <li><button type="button" className="tech-brief-row tech-brief-more" onClick={() => setAll(true)}>{`${more} more`}</button></li>
            )}
          </ul>
        </section>
      )}
    </div>
  );
}

export function VisitCustomerMessages({ serviceId, request, enabled }) {
  return <CustomerMessages found={useCustomerMessages({ serviceId, request, enabled })} />;
}
