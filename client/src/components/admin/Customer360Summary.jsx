// admin-ui-standard: v1
import { Link } from "react-router-dom";
import { AlertCircle, Calendar, ClipboardCheck, KeyRound, MessageSquare, User, Wallet } from "lucide-react";
import { appointmentUrl, canRescheduleVisit } from "../schedule/visitActions";
import { buttonStyles, Button, cn } from "../ui";
import { formatETDateOnly, formatETDateTime } from "../../lib/timezone";
import { formatTimeWindow } from "../schedule/timeWindow";

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" });
const date = (value) => formatETDateOnly(value, { month: "long", day: "numeric" });
const shortDate = (value) => formatETDateOnly(value, { month: "short", day: "numeric" });

function verifiedOpenBalance(balance) {
  if (!balance?.complete) return null;
  if (typeof balance.openBalance !== "number" || !Number.isFinite(balance.openBalance)) return null;
  return balance.openBalance;
}

// One fact about the customer. A card that leads somewhere is a link or a button.
function GlanceCard({ icon: Icon, label, value, sub, to, onClick }) {
  const Element = to ? Link : onClick ? "button" : "div";
  const target = to ? { to } : onClick ? { type: "button", onClick } : {};
  return <Element {...target} className={cn("c360-glance-item", (to || onClick) && "c360-glance-action u-focus-ring")}>
    <span className="c360-glance-label"><Icon size={16} aria-hidden="true" />{label}</span>
    <strong className="c360-glance-value">{value}</strong>
    {sub && <span className="c360-glance-sub">{sub}</span>}
  </Element>;
}

function AtAGlance({ isAdmin, upcoming, services, balance, onTab, onViewServices }) {
  const next = upcoming[0];
  const service = services[0];
  const openBalance = verifiedOpenBalance(balance);
  const overdueCount = openBalance !== null ? balance.overdueCount : 0;
  return <section className="c360-glance" aria-label="At a glance">
    <div className="c360-glance-grid">
      <GlanceCard icon={Calendar} label="Next visit" value={next ? shortDate(next.scheduled_date) : "None scheduled"} sub={next && (next.service_type || "Service")} to={next && appointmentUrl(next.id, next.scheduled_date)} />
      <GlanceCard icon={ClipboardCheck} label="Latest service" value={service ? shortDate(service.service_date) : "None recorded"} sub={service && (service.service_type || "Service")} onClick={service && onViewServices} />
      {isAdmin && <GlanceCard icon={Wallet} label="Balance" value={openBalance !== null ? money.format(openBalance) : "Unverified"} sub={overdueCount > 0 ? `${overdueCount} overdue` : openBalance !== null ? "Open balance" : "Not verified"} onClick={() => onTab("billing")} />}
    </div>
  </section>;
}

export function bookingUrl(id) {
  return `/admin/dispatch?tab=schedule&customer=${encodeURIComponent(id)}&chooseTime=1`;
}

function NextAppointment({ isAdmin, upcoming, instructions, onViewServices }) {
  const next = upcoming[0];
  if (!next) return <section className="c360-next-service"><h2><Calendar size={16} aria-hidden="true" />Next appointment</h2><p>No upcoming appointment.</p></section>;
  const windowLabel = formatTimeWindow(next.window_start, next.window_end);
  const appointmentHref = appointmentUrl(next.id, next.scheduled_date);
  return <section className="c360-next-service"><h2><Calendar size={16} aria-hidden="true" />Next appointment</h2>
    <h3>{next.service_type || "Service"}</h3>
    <p>{date(next.scheduled_date)} · {windowLabel || "Window not set"}</p>
    <p>{next.technician_name || "Unassigned"} · {String(next.status || "Status not set").replaceAll("_", " ")}</p>
    {instructions && <p className="c360-appointment-note">{instructions}</p>}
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

function AttentionSummary({ isAdmin, customer, balance, unread, alerts }) {
  const attention = (isAdmin ? alerts : []).filter((item) => item.alert && item.label !== "$");
  if (isAdmin) {
    if (balance?.complete && balance.overdueCount > 0) attention.unshift({ text: `${balance.overdueCount} overdue invoice${balance.overdueCount === 1 ? "" : "s"} · ${money.format(balance.overdueBalance)}` });
    if (customer.servicePausedAt) attention.push({ text: "Billing is paused" });
  }
  if (unread > 0) attention.push({ text: `${unread} conversation${unread === 1 ? "" : "s"} needing a reply` });
  return <section className="c360-attention-summary"><h2><AlertCircle size={16} aria-hidden="true" />{attention.length ? "Needs attention" : "Attention"}</h2>
    {attention.length ? <ul>{attention.map((item, index) => <li key={index}>{item.text}</li>)}</ul> : <p>No alerts in the loaded records.</p>}
    {isAdmin && !balance?.complete && <p>Balance could not be verified.</p>}
  </section>;
}

function AccountSummary({ customer, discounts, referral, onTab }) {
  return <section className="c360-account-summary"><h2><User size={16} aria-hidden="true" />Account</h2>
    <p>{customer.tier ? `${customer.tier} membership` : "No membership tier recorded"}</p>
    {customer.memberSince && <p>Customer since {formatETDateOnly(customer.memberSince, { month: "long", year: "numeric" })}</p>}
    {discounts.map((discount, index) => <p key={index}>{discount.discount_name || "Discount"}: {discount.discount_type === "percentage" ? `${discount.discount_value}%` : money.format(discount.discount_value)}</p>)}
    {referral && <p>Referral code: {customer.referralCode || "Not set"}{referral.total_referrals != null ? ` · ${referral.total_referrals} referrals` : ""}</p>}
    <Button className="w-full sm:w-auto" onClick={() => onTab("contacts")}>Account details</Button>
  </section>;
}

export default function Customer360Summary({ isAdmin, customer, upcoming, services, comms, commsLoading, commsError, balance, unread, preferences, alerts, onMessage, onTab, onViewServices, discounts, referral }) {
  const service = services[0];
  const accessNotes = alerts.filter((item) => !item.alert);
  return <div className="c360-operational-summary">
    <AtAGlance isAdmin={isAdmin} upcoming={upcoming} services={services} balance={balance} onTab={onTab} onViewServices={onViewServices} />
    <NextAppointment isAdmin={isAdmin} upcoming={upcoming} instructions={preferences.special_instructions} onViewServices={onViewServices} />
    <LatestCommunication comms={comms} loading={commsLoading} error={commsError} customer={customer} onMessage={onMessage} />
    <section className="c360-latest-service"><h2><ClipboardCheck size={16} aria-hidden="true" />Latest service</h2>{service ? <><h3>{service.service_type}</h3><p>{date(service.service_date)}{service.technician_name ? ` · ${service.technician_name}` : ""}</p><Button className="w-full sm:w-auto" onClick={onViewServices}>View service record & report</Button></> : <p>No completed service recorded.</p>}</section>
    <AttentionSummary isAdmin={isAdmin} customer={customer} balance={balance} unread={unread} alerts={alerts} />
    <section className="c360-access-summary"><h2><KeyRound size={16} aria-hidden="true" />Access & important notes</h2>{accessNotes.map((item, index) => <p key={index}>{item.text}</p>)}{isAdmin ? !accessNotes.length && <p>No access instructions recorded.</p> : <p>Gate codes and access notes show on the visit card on the day of service.</p>}{customer.crmNotes && <p>{customer.crmNotes}</p>}</section>
    <AccountSummary customer={customer} discounts={discounts} referral={referral} onTab={onTab} />
  </div>;
}
