// admin-ui-standard: v1
import { Link } from "react-router-dom";
import { appointmentUrl, canRescheduleVisit } from "../schedule/visitActions";
import { buttonStyles, Button } from "../ui";
import { formatETDateOnly } from "../../lib/timezone";
import { formatTimeWindow } from "../schedule/timeWindow";

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const date = (value) => formatETDateOnly(value, { month: "long", day: "numeric" });
const joined = (...parts) => parts.filter(Boolean).join(" · ");

export function bookingUrl(id) {
  return `/admin/dispatch?tab=schedule&customer=${encodeURIComponent(id)}&chooseTime=1`;
}

// Words on the left, the one thing to do about them on the right.
function Item({ title, alert, children, action }) {
  return <div className="c360-summary-item">
    <div className="min-w-0"><h3 className={alert ? "text-alert-fg" : undefined}>{title}</h3>{children}</div>
    {action}
  </div>;
}

// Money owed always shows: the late part in red, and all of it when more is owed than is late.
function balanceItem(balance) {
  if (!balance?.complete) return { title: "Balance could not be verified" };
  const late = balance.overdueCount > 0 && `${money.format(balance.overdueBalance)} overdue`;
  const owed = balance.openBalance > (late ? balance.overdueBalance : 0) && `${money.format(balance.openBalance)} owed`;
  return (late || owed) && { title: joined(late, owed), alert: Boolean(late) };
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

// Only what someone has to act on; with nothing waiting it is not there.
function NeedsAttention({ isAdmin, customer, balance, unread, alerts, comms, loading, error, onMessage, onTab }) {
  const billing = isAdmin ? billingItems({ customer, balance, alerts }) : [];
  if (!billing.length && !(unread > 0)) return null;
  const open = (event) => { event.currentTarget.focus({ preventScroll: true }); onMessage(); };
  return <section className="c360-summary-needs"><h2>Needs attention</h2>
    {unread > 0 && <Item title={unread > 1 ? `${unread} waiting for a reply` : "Waiting for a reply"} action={<Button aria-haspopup="dialog" onClick={open}>Reply</Button>}>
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

function LastVisit({ service, onViewServices }) {
  return <section><h2>Last visit</h2>
    {service ? <Item title={service.service_type || "Service"} action={<Button onClick={onViewServices}>Report</Button>}>
      <p>{joined(date(service.service_date), service.technician_name)}</p>
    </Item> : <p>None yet.</p>}
  </section>;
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

export default function Customer360Summary({ isAdmin, customer, upcoming, services, comms, commsLoading, commsError, balance, unread, alerts, onMessage, onTab, onViewServices }) {
  return <div className="c360-operational-summary">
    <NeedsAttention isAdmin={isAdmin} customer={customer} balance={balance} unread={unread} alerts={alerts} comms={comms} loading={commsLoading} error={commsError} onMessage={onMessage} onTab={onTab} />
    <NextVisit isAdmin={isAdmin} upcoming={upcoming} onViewServices={onViewServices} />
    <LastVisit service={services[0]} onViewServices={onViewServices} />
    <AccessNotes isAdmin={isAdmin} customer={customer} alerts={alerts} />
  </div>;
}
