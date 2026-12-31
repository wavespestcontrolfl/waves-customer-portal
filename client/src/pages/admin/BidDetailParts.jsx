// admin-ui-standard: v1
import { Link } from "react-router-dom";
import { Badge, Button, CloseButton, Field, Input, Select, Textarea } from "../../components/ui";
import { formatETDate } from "../../lib/timezone";
import { STATUS_LABEL, SOURCE_LABEL, buyerOf, dueText, titleOf } from "./bidWords";

// The parts of an open bid that hold no state of their own: what it is, its due date, the decision and its emails. The
// drafts and the saves belong to BidDetail (BidDeskPage.jsx).

// A SAM.gov bid links to its public notice; only an https sam.gov address is rendered as a link.
function isSamLink(value) {
  try {
    const url = new URL(String(value || ""));
    return url.protocol === "https:" && (url.hostname === "sam.gov" || url.hostname.endsWith(".sam.gov"));
  } catch {
    return false;
  }
}
// Where the due date was read (only while the date needs a check), the solicitation number, and (a SAM.gov bid) the link to its notice.
function SourceLines({ bid }) {
  return (
    <>
      {bid.due_source_line && (!bid.due_confirmed || bid.needs_date_confirmation) && <div><span className="text-ink-secondary">{bid.source === "sam_gov" ? "Read from SAM.gov: " : "Read from the email: "}</span>“{bid.due_source_line}”</div>}
      {bid.solicitation_number && <div><span className="text-ink-secondary">Solicitation: </span>{bid.solicitation_number}</div>}
      {isSamLink(bid.external_url) && (
        <div><a className="text-[var(--waves-ocean)] underline" href={bid.external_url} target="_blank" rel="noopener noreferrer">Open the notice on SAM.gov</a></div>
      )}
      {bid.source === "sam_gov" && bid.source_active === false && (
        <div className="text-alert-fg">
          SAM.gov no longer lists this notice as active. Check the notice on SAM.gov and decide the bid.
        </div>
      )}
    </>
  );
}
const KIND_LABEL = { invite: "Invite", addendum: "Addendum", reminder: "Reminder", message: "Message" };

const emailHref = (emailId) => `/admin/communications?id=${encodeURIComponent(emailId)}#tab=email`;

function DateWarning({ bid }) {
  if (bid.needs_date_confirmation) {
    return (
      <div className="text-warn-fg">{bid.source === "sam_gov"
        ? "SAM.gov changed this notice: the line above says what changed (a new deadline, no deadline, or a closed notice). Check the notice on SAM.gov before you type or confirm a date."
        : "A later email may have changed the date. Check the emails below, then type or confirm the date."}</div>
    );
  }
  const reminds = bid.due_confirmed || (bid.status === "bid" && bid.due_at);
  return reminds ? null : <div className="text-warn-fg">No reminders until the due date is confirmed.</div>;
}

export function BidSummary({ bid, headingRef, onClose }) {
  const about = [buyerOf(bid), SOURCE_LABEL[bid.source], bid.location].filter(Boolean).join(" · ");
  const lead = [bid.buyer_name, bid.buyer_email].filter(Boolean).join(" · ");
  return (
    <>
      <div className="mb-3 flex items-start justify-between gap-2">
        <div className="min-w-0 text-ui-body text-ink-secondary">
          <h2 ref={headingRef} tabIndex={-1} className="break-words text-18 font-medium leading-[1.35] text-zinc-900 outline-none">{titleOf(bid)}</h2>
          <div>{about}</div>
          {lead && <div className="break-words">{lead}</div>}
        </div>
        <CloseButton className="shrink-0" onClick={onClose} />
      </div>
      <div className="mb-4 grid gap-1 text-ui-body">
        <div className="flex flex-wrap items-center gap-x-2">
          <span><span className="text-ink-secondary">Due: </span>{dueText(bid.due_at)}</span>
          {bid.due_at && <Badge tone={bid.due_confirmed ? "strong" : "warn"}>{bid.due_confirmed ? "Confirmed" : "Unconfirmed"}</Badge>}
          {bid.status === "submitted" && <Badge tone="strong">Submitted</Badge>}
        </div>
        <SourceLines bid={bid} />
        <DateWarning bid={bid} />
        {bid.job_walk_at && <div><span className="text-ink-secondary">Job walk: </span>{dueText(bid.job_walk_at)}</div>}
      </div>
    </>
  );
}

// `editedAt` is the bid version a typed date was typed against (null when the field is untouched).
export function DueDateForm({ bid, busy, value, editedAt, onType, save }) {
  // One yellow button: Confirm while the date read from the invite waits for a yes, Save date once someone types.
  const confirmNext = Boolean(bid.due_at) && !bid.due_confirmed && !editedAt;
  return (
    <div className="mb-4 grid gap-3 md:grid-cols-[minmax(0,18rem)_auto] md:items-end">
      <Field id="bid-due" label="Due date (Eastern time)">
        <Input type="datetime-local" value={value} onChange={(event) => onType(event.target.value)} />
      </Field>
      <div className="u-mobile-slider flex gap-2">
        <Button variant={confirmNext ? "row" : "primary"} disabled={busy || !value} onClick={() => save({ due_at: value, expected_updated_at: editedAt || bid.updated_at }, "Due date saved and confirmed")}>Save date</Button>
        {bid.due_at && !bid.due_confirmed && (
          <Button variant={confirmNext ? "primary" : "row"} disabled={busy} onClick={() => save({ confirm_due: true, expected_updated_at: bid.updated_at }, "Date confirmed as read")}>Confirm date</Button>
        )}
        {bid.due_at && (
          <Button variant="ghost" disabled={busy} onClick={() => save({ due_at: null, expected_updated_at: bid.updated_at }, "Due date cleared")}>Clear date</Button>
        )}
      </div>
    </div>
  );
}

export function DecisionForm({ status, onStatus, note, onNote, busy, onSave }) {
  return (
    <div className="mb-4 grid gap-3 md:grid-cols-[minmax(0,12rem)_minmax(0,1fr)_auto] md:items-end">
      <Field id="bid-status" label="Decision">
        <Select value={status} onChange={(event) => onStatus(event.target.value)}>
          {Object.entries(STATUS_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </Select>
      </Field>
      <Field id="bid-note" label="Note">
        <Textarea rows={2} maxLength={2000} value={note} onChange={(event) => onNote(event.target.value)} />
      </Field>
      <Button disabled={busy} onClick={onSave}>Save decision</Button>
    </div>
  );
}

export function BidEmails({ emails }) {
  if (!emails.length) return null;
  return (
    <section className="mt-4 border-t-hairline border-zinc-200 pt-3">
      <h3 className="mb-2 text-ui-body font-medium text-zinc-900">Emails</h3>
      <ul className="m-0 grid list-none gap-2 p-0">
        {emails.map((email) => (
          <li key={email.email_id} className="flex flex-wrap items-center gap-x-2 text-ui-body">
            <Badge>{KIND_LABEL[email.kind] || email.kind}</Badge>
            <span className="text-ink-secondary">{formatETDate(email.received_at, { month: "short", day: "numeric", year: "numeric" })}</span>
            <span className="min-w-0 break-words">{email.subject || "(no subject)"}</span>
            <Link className="text-[var(--waves-ocean)] underline" to={emailHref(email.email_id)}>Open email</Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
