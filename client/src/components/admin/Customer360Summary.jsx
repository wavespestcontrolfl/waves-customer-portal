import { Link } from "react-router-dom";
import { AlertCircle, Calendar, ClipboardCheck, FileText, History, KeyRound, MessageSquare, Receipt, StickyNote, User, Wallet } from "lucide-react";
import { appointmentUrl, canRescheduleVisit } from "../schedule/visitActions";
import { buttonStyles, Button } from "../ui";
import { formatETDateOnly, formatETDateTime } from "../../lib/timezone";
import { formatWindowWithPlanned } from "../../lib/arrivalWindowDisplay";

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const date = (value) => formatETDateOnly(value, { month: "long", day: "numeric" });
const shortDate = (value) => formatETDateOnly(value, { month: "short", day: "numeric" });

function verifiedOpenBalance(balance) {
  if (!balance?.complete) return null;
  if (typeof balance.openBalance !== "number" || !Number.isFinite(balance.openBalance)) return null;
  return balance.openBalance;
}

function BalanceLink({ balance, onTab }) {
  const openBalance = verifiedOpenBalance(balance);
  const overdueCount = openBalance !== null ? balance.overdueCount : 0;
  return (
    <button type="button" className="c360-glance-item c360-glance-action u-focus-ring" onClick={() => onTab("billing")}>
      <span className="c360-glance-label"><Wallet size={15} aria-hidden="true" />Balance</span>
      <strong className="c360-glance-value">{openBalance !== null ? money.format(openBalance) : "Unverified"}</strong>
      <span className="c360-glance-sub">{overdueCount > 0 ? `${overdueCount} overdue` : openBalance !== null ? "Open balance" : "Not verified"}</span>
    </button>
  );
}

function AtAGlance({ isAdmin, customer, upcoming, services, balance, unread, onMessage, onTab, onViewServices }) {
  const next = upcoming[0];
  const service = services[0];
  return <section className="c360-glance" aria-label="At a glance">
    <div className="c360-glance-grid">
      <div className="c360-glance-item">
        <span className="c360-glance-label"><Calendar size={15} aria-hidden="true" />Next visit</span>
        <strong className="c360-glance-value">{next ? shortDate(next.scheduled_date) : "None scheduled"}</strong>
        {next && <span className="c360-glance-sub">{next.service_type || "Service"}</span>}
      </div>
      <div className="c360-glance-item">
        <span className="c360-glance-label"><ClipboardCheck size={15} aria-hidden="true" />Latest service</span>
        <strong className="c360-glance-value">{service ? shortDate(service.service_date) : "None recorded"}</strong>
        {service && <span className="c360-glance-sub">{service.service_type || "Service"}</span>}
      </div>
      {isAdmin && <BalanceLink balance={balance} onTab={onTab} />}
    </div>
    <div className="c360-glance-jumps" role="group" aria-label="Quick access">
      {!next && isAdmin && customer.id && <Link className={buttonStyles({ variant: "primary", density: "comfortable", className: "c360-glance-jump" })} to={bookingUrl(customer.id)}><Calendar size={15} aria-hidden="true" />Book</Link>}
      {next && <Link className={buttonStyles({ variant: "secondary", density: "comfortable", className: "c360-glance-jump" })} to={appointmentUrl(next.id, next.scheduled_date)}><Calendar size={15} aria-hidden="true" />Visit</Link>}
      <Button variant="secondary" className="c360-glance-jump" onClick={() => onTab("comms")}><StickyNote size={15} aria-hidden="true" />Notes</Button>
      {customer.phone && <Button variant="secondary" className="c360-glance-jump" aria-haspopup="dialog" onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); onMessage(); }}><MessageSquare size={15} aria-hidden="true" />Texts{unread > 0 && <span className="c360-glance-badge">{unread}</span>}</Button>}
      <Button variant="secondary" className="c360-glance-jump" onClick={onViewServices}><History size={15} aria-hidden="true" />History</Button>
      {isAdmin && <>
        <Button variant="secondary" className="c360-glance-jump" onClick={() => onTab("billing", ".c360-estimates")}><FileText size={15} aria-hidden="true" />Estimates</Button>
        <Button variant="secondary" className="c360-glance-jump" onClick={() => onTab("billing", ".c360-invoices-heading")}><Receipt size={15} aria-hidden="true" />Invoices</Button>
      </>}
    </div>
  </section>;
}

function bookingUrl(id) {
  return `/admin/dispatch?tab=schedule&customer=${encodeURIComponent(id)}&chooseTime=1`;
}

function NextAppointment({ isAdmin, customer, upcoming, instructions, onViewServices }) {
  const next = upcoming[0];
  if (!next) return <section className="c360-next-service"><h2><Calendar size={15} aria-hidden="true" />Next appointment</h2><p>No upcoming appointment.</p>{isAdmin && customer.id && <Link className={buttonStyles({ variant: "secondary", density: "comfortable" })} to={bookingUrl(customer.id)}>Book appointment</Link>}</section>;
  const windowLabel = formatWindowWithPlanned({
    windowStart: next.window_start,
    windowEnd: next.window_end,
    plannedArrivalMin: next.planned_arrival_min ?? next.plannedArrivalMin ?? null,
  });
  const appointmentHref = appointmentUrl(next.id, next.scheduled_date);
  return <section className="c360-next-service"><h2><Calendar size={15} aria-hidden="true" />Next appointment</h2>
    <h3>{next.service_type || "Service"}</h3>
    <p>{date(next.scheduled_date)} · {windowLabel || "Window not set"}</p>
    <p>{next.technician_name || "Unassigned"} · {String(next.status || "Status not set").replaceAll("_", " ")}</p>
    {instructions && <p className="c360-appointment-note">{instructions}</p>}
    <div className="c360-summary-actions">
      <Link className={buttonStyles({ variant: "secondary", density: "comfortable" })} to={appointmentHref}>View appointment</Link>
      {isAdmin && canRescheduleVisit(next) && (
        <Link className={buttonStyles({ variant: "secondary", density: "comfortable" })} to={`${appointmentHref}&moveVisit=${encodeURIComponent(next.id)}`}>Reschedule</Link>
      )}
    </div>
    {upcoming.length > 1 && <p className="text-ink-secondary">{upcoming.length - 1} more upcoming · <button data-ui-text-action type="button" onClick={onViewServices}>View service records</button></p>}
  </section>;
}

function LatestCommunication({ comms, loading, error, customer, onMessage }) {
  const latest = comms[0];
  return <section className="c360-latest-message"><h2><MessageSquare size={15} aria-hidden="true" />Latest communication</h2>
    {error ? <p>Communication history is unavailable. Open the conversation to retry.</p> : loading ? <p>Loading communication…</p> : latest ? <><p className="text-ink-secondary">{latest.channel === "voice" ? "Call" : latest.direction === "inbound" ? "Received" : "Outbound"} · {formatETDateTime(latest.createdAt, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</p><p className="c360-summary-excerpt">{latest.aiSummary || latest.body || "Attachment"}</p></> : <p>No communication recorded.</p>}
    {customer.phone && <Button variant="secondary" aria-haspopup="dialog" onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); onMessage(); }}>Open conversation</Button>}
  </section>;
}

function AttentionSummary({ isAdmin, customer, balance, unread, alerts, onTab }) {
  const attention = (isAdmin ? alerts : []).filter((item) => item.alert && item.label !== "$");
  if (isAdmin) {
    if (balance?.complete && balance.overdueCount > 0) attention.unshift({ text: `${balance.overdueCount} overdue invoice${balance.overdueCount === 1 ? "" : "s"} · ${money.format(balance.overdueBalance)}` });
    if (customer.servicePausedAt) attention.push({ text: "Billing is paused" });
  }
  if (unread > 0) attention.push({ text: `${unread} conversation${unread === 1 ? "" : "s"} needing a reply` });
  return <section className="c360-attention-summary"><h2><AlertCircle size={15} aria-hidden="true" />{attention.length ? "Needs attention" : "Attention"}</h2>
    {attention.length ? <ul>{attention.map((item, index) => <li key={index}>{item.text}</li>)}</ul> : <p>No alerts in the loaded records.</p>}
    {isAdmin && !balance?.complete && <p>Balance could not be verified.</p>}
    <details><summary>Why this status?</summary><p>{isAdmin ? "Based on billing records, conversations needing a reply, saved card expiry and recorded prepay renewals." : "Based on conversations needing a reply."} Customer requests are listed below.</p>{isAdmin && <>{balance?.asOf && <p>Billing checked {date(balance.asOf)}.</p>}<div className="c360-summary-actions"><Button variant="secondary" onClick={() => onTab("billing")}>View billing</Button></div></>}</details>
  </section>;
}

function AccountSummary({ customer, discounts, referral, onTab }) {
  return <section className="c360-account-summary"><h2><User size={15} aria-hidden="true" />Account</h2>
    <p>{customer.tier ? `${customer.tier} membership` : "No membership tier recorded"}</p>
    {customer.memberSince && <p>Customer since {formatETDateOnly(customer.memberSince, { month: "long", year: "numeric" })}</p>}
    {discounts.map((discount, index) => <p key={index}>{discount.discount_name || "Discount"}: {discount.discount_type === "percentage" ? `${discount.discount_value}%` : money.format(discount.discount_value)}</p>)}
    {referral && <p>Referral code: {customer.referralCode || "Not set"}{referral.total_referrals != null ? ` · ${referral.total_referrals} referrals` : ""}</p>}
    <Button variant="secondary" onClick={() => onTab("property")}>Account details</Button>
  </section>;
}

export default function Customer360Summary({ isAdmin, customer, upcoming, services, comms, commsLoading, commsError, balance, unread, preferences, alerts, onMessage, onTab, onViewServices, discounts, referral }) {
  const service = services[0];
  const accessNotes = alerts.filter((item) => !item.alert);
  return <div className="c360-operational-summary">
    <AtAGlance isAdmin={isAdmin} customer={customer} upcoming={upcoming} services={services} balance={balance} unread={unread} onMessage={onMessage} onTab={onTab} onViewServices={onViewServices} />
    <NextAppointment isAdmin={isAdmin} customer={customer} upcoming={upcoming} instructions={preferences.special_instructions} onViewServices={onViewServices} />
    <LatestCommunication comms={comms} loading={commsLoading} error={commsError} customer={customer} onMessage={onMessage} />
    <section className="c360-latest-service"><h2><ClipboardCheck size={15} aria-hidden="true" />Latest service</h2>{service ? <><h3>{service.service_type}</h3><p>{date(service.service_date)}{service.technician_name ? ` · ${service.technician_name}` : ""}</p><Button variant="secondary" onClick={onViewServices}>View service record & report</Button></> : <p>No completed service recorded.</p>}</section>
    <AttentionSummary isAdmin={isAdmin} customer={customer} balance={balance} unread={unread} alerts={alerts} onTab={onTab} />
    <section className="c360-access-summary"><h2><KeyRound size={15} aria-hidden="true" />Access & important notes</h2>{accessNotes.map((item, index) => <p key={index}>{item.text}</p>)}{isAdmin ? !accessNotes.length && <p>No access instructions recorded.</p> : <p>Gate codes and access notes show on the visit card on the day of service.</p>}{customer.crmNotes && <p>{customer.crmNotes}</p>}</section>
    <AccountSummary customer={customer} discounts={discounts} referral={referral} onTab={onTab} />
  </div>;
}
