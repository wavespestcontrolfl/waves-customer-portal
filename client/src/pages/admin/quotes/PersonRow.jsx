// admin-ui-standard: v1
// One person in Quotes (owner 2026-12-25): name, Urgent, service and price, what happened last, source, stage, and one
// line of buttons with the next step first. Phone layout up to 1280px, then columns.
import ActionSlider from "../../../components/admin/ActionSlider";
import LeadSourceCell from "../../../components/admin/LeadSourceCell";
import { GmailMark, MapsMark, PhoneMark } from "../../../components/admin/brandMarks";
import { Button, Select, cn } from "../../../components/ui";
import { formatPhone } from "../../../lib/formatPhone";
import { formatETDate } from "../../../lib/timezone";
import { buttonOrder, draftHold, estimateStage, followUpOwed, isUrgent, stageWord } from "./quote-people";

export const personName = ({ lead, estimate }) => {
  const named = [lead?.first_name, lead?.last_name].filter(Boolean).join(" ") || estimate?.customerName;
  return named || lead?.phone || estimate?.customerPhone || lead?.email || estimate?.customerEmail || "No name";
};

const LEAD_STAGES = [["new", "New"], ["contacted", "Contacted"], ["estimate_sent", "Sent"], ["won", "Won"], ["lost", "Lost"]];

// A lead moves through every stage. An estimate with no lead can only be won or lost, and only when the server takes it.
function stageChoices({ lead, estimate }, desk) {
  if (!lead) {
    const now = estimateStage(estimate);
    return { value: "now", options: [["now", now], desk.canWin(estimate) && ["won", "Won"], desk.canLose(estimate) && ["lost", "Lost"]].filter(Boolean) };
  }
  const value = lead.status === "estimate_viewed" ? "estimate_sent" : lead.status;
  const known = LEAD_STAGES.some(([key]) => key === value);
  return { value, options: known ? LEAD_STAGES : [...LEAD_STAGES, [value, stageWord(value)]] };
}

function Stage({ person, desk, onStage }) {
  const { value, options } = stageChoices(person, desk);
  return (
    <Select className="waves-ice-select" aria-label={`Stage for ${personName(person)}`} value={value} onChange={(e) => onStage(person, e.target.value)}>
      {options.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
    </Select>
  );
}

const LINE = "flex min-h-11 w-fit max-w-full items-center gap-2 text-14 text-ink-primary md:min-h-8";
function ContactLink({ Mark, href, children }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer" className={cn(LINE, "rounded-sm no-underline u-focus-ring")}>
      <Mark size={20} /><span className="min-w-0 [overflow-wrap:anywhere]">{children}</span>
    </a>
  );
}
/** Phone, email and address, right under the name of an open row. The phone is not a link: Call dials through the office line. */
export function ContactLines({ phone, email, address }) {
  return (
    <div className="empty:hidden xl:col-span-full">
      {phone && <div className={LINE}><PhoneMark size={20} />{formatPhone(phone)}</div>}
      {email && <ContactLink Mark={GmailMark} href={`https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(email)}`}>{email}</ContactLink>}
      {address && <ContactLink Mark={MapsMark} href={`https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`}>{address}</ContactLink>}
    </div>
  );
}

function Source({ person: { lead, estimate }, desk }) {
  if (!lead) return desk.source(estimate);
  // How sure we are is in the open row.
  const evidence = lead.source_evidence && { ...lead.source_evidence, strength: undefined };
  return <LeadSourceCell compact evidence={evidence} legacySource={lead.source_name} />;
}

function What({ service, price, problem }) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-14 text-ink-primary">
      <span className="min-w-0 [overflow-wrap:anywhere]">
        <span className="font-medium">{service}</span>
        {price && <span className="u-nums font-semibold">{service ? `, ${price}` : price}</span>}
      </span>
      {problem && (problem.onClick
        ? <Button variant="ghost" className="h-auto min-h-0 p-0 !text-alert-fg underline max-md:min-h-11" onClick={problem.onClick}>{problem.label}</Button>
        : <span className="text-alert-fg">{problem.label}</span>)}
    </div>
  );
}

const Urgent = () => <span className="shrink-0 text-14 font-semibold text-alert-fg">Urgent</span>;

/** The row's buttons in order, without the ones that do not apply. Only the first is yellow. */
export function rowButtons(person, buttons) {
  return buttonOrder(person).map((key) => buttons[key] && { key, ...buttons[key] }).filter(Boolean)
    .map((button, i) => ({ ...button, variant: i ? "row" : "primary" }));
}

export default function PersonRow({ person, desk, buttons, service, contact, open, highlighted, onToggle, onStage, outcomes, children }) {
  const { lead, estimate } = person;
  const name = personName(person);
  const urgent = isUrgent(person);
  const hold = draftHold(lead, estimate);
  const followUp = followUpOwed(person);
  const stage = <Stage person={person} desk={desk} onStage={onStage} />;
  const actions = rowButtons(person, { ...buttons, history: { label: "History", onClick: onToggle, "aria-expanded": open } });
  return (
    <div data-person={person.key} className={cn("border-t border-hairline border-zinc-200 px-4 py-3 first:border-t-0", highlighted && "bg-zinc-50")}>
      <div className="grid gap-1 xl:grid-cols-[1fr_1.3fr_1.4fr_1.1fr_140px_72px] xl:items-center xl:gap-x-4">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <Button variant="ghost" aria-expanded={open} onClick={onToggle}
            className="h-auto min-h-11 min-w-0 !justify-start whitespace-normal p-0 text-left !text-16 font-semibold !text-[var(--waves-navy)] [overflow-wrap:anywhere]">
            {name}
          </Button>
          {urgent && <span className="xl:hidden"><Urgent /></span>}
        </div>
        {open && <div className="xl:order-last xl:col-span-full"><ContactLines {...contact} /></div>}
        <What service={service} price={desk.price(estimate)} problem={hold ? { label: hold } : desk.problem(estimate)} />
        <div className="text-14 text-ink-secondary u-nums">
          {person.last.text}
          {followUp && <div>Follow up {formatETDate(new Date(followUp), { month: "short", day: "numeric" })}</div>}
        </div>
        <div className="flex min-w-0 items-center justify-between gap-2 text-14 text-ink-secondary xl:contents">
          <span className="min-w-0"><Source person={person} desk={desk} /></span>
          <span className="w-[136px] shrink-0 xl:w-auto">{stage}</span>
        </div>
        <span className="hidden justify-self-end xl:block">{urgent && <Urgent />}</span>
      </div>
      <ActionSlider className="mt-2" label={`Actions for ${name}`} actions={actions} />
      {outcomes}
      {open && <div className="mt-3">{children}</div>}
    </div>
  );
}
