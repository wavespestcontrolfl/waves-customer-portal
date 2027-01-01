// admin-ui-standard: v1
import ActionSlider from "../../../components/admin/ActionSlider";
import { MobileCreateAction } from "../../../components/admin/AdminMobileActionSlot";
import { GmailMark } from "../../../components/admin/brandMarks";
import {
  ActionFeedback, Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, SearchInput, cn,
} from "../../../components/ui";
import { formatPhone } from "../../../lib/formatPhone";
import { CustomerResults, customerDisplayName } from "./CustomerDialogs";
import { ErrorRow, Phone, ROW, Section, StatusTag, fc, friendName, opening, promoterName } from "./parts";

const REJECT_HIDDEN = ["signed_up", "credited", "rejected"];

const CONVERT_FROM = ["contacted", "estimated", "pending", "sms_failed"];

// rows: { busy: "<id>:<status>" while a row saves, locked: no row may act, error: { id, message } }.
function QueueRow({ referral: r, isAdmin, rows, onStatus, onReject, onConvert }) {
  const phone = r.referee_phone || r.referral_phone;
  const email = r.referee_email || r.referral_email;
  const from = promoterName(r);
  const off = { disabled: rows.locked };
  const actions = [
    isAdmin && ["pending", "sms_failed"].includes(r.status)
      && { key: "contacted", label: "Contacted", ...off, loading: rows.busy === `${r.id}:contacted`, onClick: () => onStatus(r.id, "contacted") },
    CONVERT_FROM.includes(r.status) && { key: "convert", label: "Convert", ...off, onClick: opening(() => onConvert(r)) },
    isAdmin && !REJECT_HIDDEN.includes(r.status)
      && { key: "reject", label: "Reject", quiet: true, ...off, loading: rows.busy === `${r.id}:rejected`, onClick: opening(() => onReject(r)) },
  ];
  return <div className={cn(ROW, "space-y-2 md:flex md:items-center md:justify-between md:gap-4 md:space-y-0")}>
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-x-3 text-16 font-medium text-zinc-900">{friendName(r)} <StatusTag status={r.status} /></div>
      <div className="flex flex-wrap items-center gap-x-4">
        {phone && <Phone number={phone} />}
        {email && <span className="inline-flex min-w-0 items-center gap-2"><GmailMark size={20} />{email}</span>}
      </div>
      {from && <div className="text-ink-secondary">From {from}</div>}
      {rows.error?.id === r.id && <ActionFeedback error>{rows.error.message}</ActionFeedback>}
    </div>
    <ActionSlider className="md:shrink-0" label={`Actions for ${friendName(r)}`} actions={actions} />
  </div>;
}

export function SubmitAction({ onClick }) {
  return <MobileCreateAction onClick={opening(onClick)}>Submit referral</MobileCreateAction>;
}

export function QueueSection({ queue, failed, isAdmin, rows, onRetry, onStatus, onReject, onConvert }) {
  if (failed) return <ErrorRow what="the referral queue" onRetry={onRetry} />;
  return <Section title={queue.length ? `Referral queue (${queue.length})` : "Referral queue"}>
    {queue.map((r) => <QueueRow key={r.id} referral={r} isAdmin={isAdmin} rows={rows} onStatus={onStatus} onReject={onReject} onConvert={onConvert} />)}
  </Section>;
}

function ReferrerPicker({ referrer, search, onSearch, found, onPick, disabled }) {
  return <div role="group" aria-label="Who referred them?" className="sm:col-span-2">
    <div className="mb-1 font-medium text-zinc-900">Who referred them? *</div>
    {referrer
      ? <div className="flex items-center justify-between gap-3 rounded-md border-hairline border-zinc-200 pl-3">
        <span className="min-w-0 [overflow-wrap:anywhere]">{[customerDisplayName(referrer), formatPhone(referrer.phone)].filter(Boolean).join(" · ")}</span>
        <Button variant="ghost" className="shrink-0" onClick={() => onPick(null)} disabled={disabled}>Change</Button>
      </div>
      : <>
        <SearchInput aria-label="Search for the customer who referred them" autoFocus value={search} onChange={(e) => onSearch(e.target.value)} />
        <CustomerResults found={found} onPick={onPick} />
      </>}
  </div>;
}

export function SubmitDialog({ draft, search, onSearch, found, onPick, submitting, error, onSubmit, onClose }) {
  const { form, referrer } = draft;
  const input = (key, label, props) => (
    <Field label={label} required={props?.required}>
      <Input {...props} value={form[key]} onChange={(e) => draft.change({ [key]: e.target.value })} />
    </Field>
  );
  const ready = form.customerId && form.name.trim() && form.phone.trim();
  return <Dialog open onClose={onClose}>
    <DialogHeader><DialogTitle>Submit referral</DialogTitle></DialogHeader>
    <DialogBody className="grid grid-cols-1 content-start gap-4 sm:grid-cols-2">
      <ReferrerPicker referrer={referrer} search={search} onSearch={onSearch} found={found} onPick={onPick} disabled={submitting} />
      {input("name", "Friend's name", { required: true, ref: draft.nameRef })}
      {input("phone", "Phone", { required: true, type: "tel" })}
      {input("email", "Email", { type: "email" })}
      {input("address", "Address")}
      <p className="m-0 text-ink-secondary sm:col-span-2">Submitting texts the friend an invite from Waves.</p>
      {error && <ActionFeedback error className="sm:col-span-2">{error}</ActionFeedback>}
    </DialogBody>
    <DialogFooter>
      <Button variant="ghost" onClick={onClose} disabled={submitting}>Cancel</Button>
      <Button onClick={opening(onSubmit)} loading={submitting} disabled={!ready}>Submit</Button>
    </DialogFooter>
  </Dialog>;
}

// The words of the three confirm steps. A text cannot be unsent, and this page has no undo for the other two.
export const submitQuestion = ({ form, referrer }) => [
  `Waves will text ${form.phone} right away. The text says ${referrer.firstName || "a neighbor"} referred them and has a link to get a quote.`,
  { title: `Text ${form.name}?`, confirmLabel: "Submit and text" },
];

export const rejectQuestion = (referral) => [
  "This takes the referral out of the queue. You can't undo it on this page. Nobody gets a text.",
  { title: `Reject ${friendName(referral) || "this referral"}?`, confirmLabel: "Reject referral" },
];

export const payoutQuestion = (payout) => {
  const amount = fc(payout.amount_cents);
  const name = [payout.first_name, payout.last_name].filter(Boolean).join(" ");
  return [
    `This marks the payout as applied and takes ${amount} off ${name ? `${name}'s` : "the promoter's"} referral balance. You can't undo it on this page.`,
    { title: `Approve ${amount} payout?`, confirmLabel: "Approve payout" },
  ];
};
