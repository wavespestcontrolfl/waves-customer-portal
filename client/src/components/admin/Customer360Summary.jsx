// admin-ui-standard: v1
import { Link } from "react-router-dom";
import { AlertCircle, Calendar, ClipboardCheck, KeyRound, MessageSquare, User } from "lucide-react";
import { appointmentUrl, canRescheduleVisit } from "../schedule/visitActions";
import { buttonStyles, Button } from "../ui";
import { formatETDateOnly, formatETDateTime } from "../../lib/timezone";
import { formatTimeWindow } from "../schedule/timeWindow";

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const date = (value) => formatETDateOnly(value, { month: "long", day: "numeric" });

function verifiedOpenBalance(balance) {
  if (!balance?.complete) return null;
  if (typeof balance.openBalance !== "number" || !Number.isFinite(balance.openBalance)) return null;
  return balance.openBalance;
}

export function bookingUrl(id) {
  return `/admin/dispatch?tab=schedule&customer=${encodeURIComponent(id)}&chooseTime=1`;
}

function NextAppointment({ isAdmin, upcoming, onViewServices }) {
  const next = upcoming[0];
  if (!next) return <section className="c360-next-service"><h2><Calendar size={16} aria-hidden="true" />Next appointment</h2><p>No upcoming appointment.</p></section>;
  const windowLabel = formatTimeWindow(next.window_start, next.window_end);
  const appointmentHref = appointmentUrl(next.id, next.scheduled_date);
  return <section className="c360-next-service"><h2><Calendar size={16} aria-hidden="true" />Next appointment</h2>
    <h3>{next.service_type || "Service"}</h3>
    <p>{date(next.scheduled_date)} · {windowLabel || "Window not set"}</p>
    <p>{next.technician_name || "Unassigned"} · {String(next.status || "Status not set").replaceAll("_", " ")}</p>
    <div className="mt-4 grid auto-cols-fr grid-flow-col gap-2">
      <Link className={buttonStyles({ density: "comfortable", className: "w-full" })} to={appointmentHref}>View appointment</Link>
      {isAdmin && canRescheduleVisit(next) && (
        <Link className={buttonStyles({ density: "comfortable", className: "w-full" })} to={`${appointmentHref}&moveVisit=${encodeURIComponent(next.id)}`}>Reschedule</Link>
      )}
    </div>
    {upcoming.length > 1 && <Button variant="ghost" className="-ml-4 mt-2" onClick={onViewServices}>{upcoming.length - 1} more upcoming</Button>}
  </section>;
}

function LatestCommunication({ comms, loading, error, customer, onMessage }) {
  const latest = comms[0];
  return <section className="c360-latest-message"><h2><MessageSquare size={16} aria-hidden="true" />Latest communication</h2>
    {error ? <p>Communication history is unavailable. Open the conversation to retry.</p> : loading ? <p>Loading communication…</p> : latest ? <><p className="text-ink-secondary">{latest.channel === "voice" ? "Call" : latest.direction === "inbound" ? "Received" : "Outbound"} · {formatETDateTime(latest.createdAt, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</p><p className="c360-summary-excerpt">{latest.aiSummary || latest.body || "Attachment"}</p></> : <p>No communication recorded.</p>}
    {customer.phone && <Button className="w-full sm:w-auto" aria-haspopup="dialog" onClick={(event) => { event.currentTarget.focus({ preventScroll: true }); onMessage(); }}>Open conversation</Button>}
  </section>;
}

function balanceLabel(balance) {
  const openBalance = verifiedOpenBalance(balance);
  if (openBalance === null) return "Balance unverified";
  const label = `Balance ${money.format(openBalance)}`;
  if (!(balance.overdueCount > 0)) return label;
  const part = balance.overdueBalance === openBalance ? "" : ` (${money.format(balance.overdueBalance)})`;
  return `${label} · ${balance.overdueCount} overdue${part}`;
}

function AttentionSummary({ isAdmin, customer, balance, unread, alerts, onTab }) {
  const attention = (isAdmin ? alerts : []).filter((item) => item.alert && item.label !== "$").map((item) => item.text);
  if (isAdmin && customer.servicePausedAt) attention.push("Billing is paused");
  if (unread > 0) attention.push(`${unread} conversation${unread === 1 ? "" : "s"} needing a reply`);
  const overdue = isAdmin && balance?.complete && balance.overdueCount > 0;
  return <section className="c360-attention-summary"><h2><AlertCircle size={16} aria-hidden="true" />{attention.length || overdue ? "Needs attention" : "Attention"}</h2>
    {isAdmin && <div><Button variant="secondary" className="w-full sm:w-auto" onClick={() => onTab("billing")}>{balanceLabel(balance)}</Button></div>}
    {attention.length ? <ul className="mt-2">{attention.map((text) => <li key={text}>{text}</li>)}</ul> : !overdue && <p>No alerts in the loaded records.</p>}
  </section>;
}

// Membership and "Customer since" are in the record header.
function AccountSummary({ customer, discounts, referral }) {
  if (!discounts.length && !referral) return null;
  return <section className="c360-account-summary"><h2><User size={16} aria-hidden="true" />Account</h2>
    {discounts.map((discount, index) => <p key={index}>{discount.discount_name || "Discount"}: {discount.discount_type === "percentage" ? `${discount.discount_value}%` : money.format(discount.discount_value)}</p>)}
    {referral && <p>Referral code: {customer.referralCode || "Not set"}{referral.total_referrals != null ? ` · ${referral.total_referrals} referrals` : ""}</p>}
  </section>;
}

export default function Customer360Summary({ isAdmin, customer, upcoming, services, comms, commsLoading, commsError, balance, unread, alerts, onMessage, onTab, onViewServices, discounts, referral }) {
  const service = services[0];
  const accessNotes = alerts.filter((item) => !item.alert);
  return <div className="c360-operational-summary">
    <AttentionSummary isAdmin={isAdmin} customer={customer} balance={balance} unread={unread} alerts={alerts} onTab={onTab} />
    <NextAppointment isAdmin={isAdmin} upcoming={upcoming} onViewServices={onViewServices} />
    <section className="c360-access-summary"><h2><KeyRound size={16} aria-hidden="true" />Access & important notes</h2>{accessNotes.map((item, index) => <p key={index}>{item.text}</p>)}{isAdmin ? !accessNotes.length && <p>No access instructions recorded.</p> : <p>Gate codes and access notes show on the visit card on the day of service.</p>}{customer.crmNotes && <p>{customer.crmNotes}</p>}</section>
    <LatestCommunication comms={comms} loading={commsLoading} error={commsError} customer={customer} onMessage={onMessage} />
    <section className="c360-latest-service"><h2><ClipboardCheck size={16} aria-hidden="true" />Latest service</h2>{service ? <><h3>{service.service_type}</h3><p>{date(service.service_date)}{service.technician_name ? ` · ${service.technician_name}` : ""}</p><Button className="w-full sm:w-auto" onClick={onViewServices}>View service record & report</Button></> : <p>No completed service recorded.</p>}</section>
    <AccountSummary customer={customer} discounts={discounts} referral={referral} />
  </div>;
}
