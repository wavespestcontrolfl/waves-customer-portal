// admin-ui-standard: v1
import { Link } from "react-router-dom";
import { appointmentUrl, canRescheduleVisit } from "../schedule/visitActions";
import { buttonStyles, Button } from "../ui";
import { etDateString, formatETDateOnly, formatETDateTime } from "../../lib/timezone";
import { formatTimeWindow } from "../schedule/timeWindow";

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const date = (value) => formatETDateOnly(value, { month: "long", day: "numeric" });
const joined = (...parts) => parts.filter(Boolean).join(" · ");

export function bookingUrl(id) {
  return `/admin/dispatch?tab=schedule&customer=${encodeURIComponent(id)}&chooseTime=1`;
}

// Focus stays on the button, so closing the conversation returns to it.
const openFrom = (onMessage) => (event) => { event.currentTarget.focus({ preventScroll: true }); onMessage(); };

// Words on the left, the one thing to do about them on the right.
function Item({ title, alert, children, action }) {
  return <div className="c360-summary-item">
    <div className="min-w-0">{title && <h3 className={alert ? "text-alert-fg" : undefined}>{title}</h3>}{children}</div>
    {action}
  </div>;
}

// The balance always shows and opens Billing: the late part in red, and all of it when more is owed than is late.
function balanceItem(balance) {
  if (!balance?.complete || !Number.isFinite(balance.openBalance)) return { title: "Balance unverified" };
  const late = balance.overdueCount > 0 && `${money.format(balance.overdueBalance)} overdue`;
  const owed = (!late || balance.openBalance > balance.overdueBalance) && `${money.format(balance.openBalance)} owed`;
  return { title: joined(late, owed), alert: Boolean(late) };
}

function billingItems({ customer, balance, alerts }) {
  return [
    balanceItem(balance),
    customer.servicePausedAt && { title: "Billing is paused" },
    ...alerts.filter((item) => item.alert && item.label !== "$").map((item) => ({ title: item.text })),
  ].filter(Boolean);
}

function waitingExcerpt({ comms, loading, error }) {
  if (loading) return "Loading…";
  // The newest entry can be a call or our own text, so find the text that waits.
  const waiting = !error && comms.find((item) => item.channel === "sms" && item.direction === "inbound" && !item.isRead && !item.courtesyOnly);
  return waiting ? waiting.aiSummary || waiting.body || "Attachment" : "Open the conversation to read it.";
}

// What someone has to act on. The balance is always here, under its own name when nothing waits.
function NeedsAttention({ customer, balance, unread, alerts, comms, loading, error, onMessage, onTab }) {
  const billing = billingItems({ customer, balance, alerts });
  const waits = unread > 0 || billing.length > 1 || billing[0].alert;
  return <section className="c360-summary-needs"><h2>{waits ? "Needs attention" : "Balance"}</h2>
    {unread > 0 && <Item title={unread > 1 ? `${unread} waiting for a reply` : "Waiting for a reply"} action={<Button aria-haspopup="dialog" onClick={openFrom(onMessage)}>Reply</Button>}>
      <p className="c360-summary-excerpt">{waitingExcerpt({ comms, loading, error })}</p>
    </Item>}
    {billing.map((item, index) => <Item key={index} {...item} action={index === 0 && <Button onClick={() => onTab("billing")}>Billing</Button>} />)}
  </section>;
}

function NextVisit({ isAdmin, upcoming, onViewServices }) {
  const next = upcoming[0];
  if (!next) return <section><h2>Next visit</h2><p>None booked.</p></section>;
  const href = appointmentUrl(next.id, next.scheduled_date);
  const link = buttonStyles({ density: "comfortable" });
  // Confirmed is how a visit should stand, so only another status is said.
  const status = next.status && next.status !== "confirmed" && next.status.replaceAll("_", " ");
  return <section><h2>Next visit</h2>
    <h3>{next.service_type || "Service"}</h3>
    <p>{joined(date(next.scheduled_date), formatTimeWindow(next.window_start, next.window_end) || "Window not set")}</p>
    <p>{joined(next.technician_name || "Unassigned", status)}</p>
    <div className="c360-summary-buttons">
      <Link className={link} to={href}>Open</Link>
      {isAdmin && canRescheduleVisit(next) && <Link className={link} to={`${href}&moveVisit=${encodeURIComponent(next.id)}`}>Move</Link>}
      {upcoming.length > 1 && <Button onClick={onViewServices}>Visits</Button>}
    </div>
  </section>;
}

// The office opens the report itself. A visit with no report link, and a technician (never sent one), gets the visit's record.
function LastVisitAction({ token, onViewServices }) {
  if (!token) return <Button onClick={onViewServices}>Report</Button>;
  return <a className={buttonStyles({ density: "comfortable", className: "shrink-0 whitespace-nowrap" })} href={`/report/${encodeURIComponent(token)}`} target="_blank" rel="noopener noreferrer">Report</a>;
}

function LastVisit({ service, onViewServices }) {
  if (!service) return null;
  return <section><h2>Last visit</h2>
    <Item title={service.service_type || "Service"} action={<LastVisitAction token={service.report_view_token} onViewServices={onViewServices} />}>
      <p>{joined(date(service.service_date), service.technician_name)}</p>
    </Item>
  </section>;
}

// Older than the last completed visit's day (owner 2026-12-23): about work already done, so not shown here. The conversation keeps it.
function beforeLastVisit(latest, services) {
  const visit = services.find((item) => item.service_date && (item.status || "completed") === "completed");
  return Boolean(visit && latest?.createdAt) && etDateString(new Date(latest.createdAt)) < String(visit.service_date).slice(0, 10);
}

// A waiting text is already under Needs attention, so this shows only when none waits.
function LastMessage({ latest, services, loading, error, unread, customer, onMessage }) {
  if (unread > 0 || loading || !(latest || error)) return null;
  const from = latest && (latest.channel === "voice" ? "Call" : latest.direction === "inbound" ? "Received" : "Sent");
  return <section><h2>Last message</h2>
    <Item action={customer.phone && <Button aria-haspopup="dialog" aria-label="Open conversation" onClick={openFrom(onMessage)}>Open</Button>}>
      {error ? <p>Could not load.</p> : beforeLastVisit(latest, services) ? <p>None since the last visit.</p> : <>
        <p className="text-ink-secondary">{joined(from, formatETDateTime(latest.createdAt, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }))}</p>
        <p className="c360-summary-excerpt">{latest.aiSummary || latest.body || "Attachment"}</p>
      </>}
    </Item>
  </section>;
}

function Account({ customer, discounts, referral }) {
  const lines = [
    ...discounts.map((item) => `${item.discount_name || "Discount"}: ${item.discount_type === "percentage" ? `${item.discount_value}%` : money.format(item.discount_value)}`),
    joined(customer.referralCode && `Referral code: ${customer.referralCode}`, referral?.total_referrals > 0 && `${referral.total_referrals} referred`),
  ].filter(Boolean);
  if (!lines.length) return null;
  return <section><h2>Account</h2>{lines.map((line, index) => <p key={index}>{line}</p>)}</section>;
}

function AccessNotes({ isAdmin, customer, alerts }) {
  const lines = [
    ...alerts.filter((item) => !item.alert).map((item) => item.text),
    !isAdmin && "Gate codes show on the visit card on service day.",
    customer.crmNotes,
  ].filter(Boolean);
  if (!lines.length) return null;
  return <section className="c360-summary-access"><h2>Access and notes</h2>{lines.map((line, index) => <p key={index}>{line}</p>)}</section>;
}

export default function Customer360Summary({ isAdmin, customer, upcoming, services, comms, commsLoading, commsError, balance, unread, alerts, onMessage, onTab, onViewServices, discounts, referral }) {
  return <div className="c360-operational-summary">
    <NeedsAttention customer={customer} balance={balance} unread={unread} alerts={alerts} comms={comms} loading={commsLoading} error={commsError} onMessage={onMessage} onTab={onTab} />
    <NextVisit isAdmin={isAdmin} upcoming={upcoming} onViewServices={onViewServices} />
    <AccessNotes isAdmin={isAdmin} customer={customer} alerts={alerts} />
    <LastMessage latest={comms[0]} services={services} loading={commsLoading} error={commsError} unread={unread} customer={customer} onMessage={onMessage} />
    <LastVisit service={services[0]} onViewServices={onViewServices} />
    <Account customer={customer} discounts={discounts} referral={referral} />
  </div>;
}
