// admin-ui-standard: v1
import ActionSlider from "../../../components/admin/ActionSlider";
import { MobileCreateAction } from "../../../components/admin/AdminMobileActionSlot";
import {
  ActionFeedback, Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, cn,
} from "../../../components/ui";
import { Empty, ErrorRow, ROW, Section, StatusTag, friendName, promoterName } from "./parts";

const REJECT_HIDDEN = ["signed_up", "credited", "rejected"];

const CONVERT_FROM = ["contacted", "estimated", "pending", "sms_failed"];

function QueueRow({ referral: r, isAdmin, onStatus, onConvert }) {
  const contact = [r.referee_phone || r.referral_phone, r.referee_email || r.referral_email].filter(Boolean).join(" · ");
  const actions = [
    isAdmin && ["pending", "sms_failed"].includes(r.status) && { key: "contacted", label: "Contacted", onClick: () => onStatus(r.id, "contacted") },
    CONVERT_FROM.includes(r.status) && { key: "convert", label: "Convert", onClick: () => onConvert(r) },
    isAdmin && !REJECT_HIDDEN.includes(r.status) && { key: "reject", label: "Reject", quiet: true, onClick: () => onStatus(r.id, "rejected") },
  ];
  return <div className={cn(ROW, "space-y-2 md:flex md:items-center md:justify-between md:gap-4 md:space-y-0")}>
    <div className="min-w-0">
      <div className="flex flex-wrap items-center gap-x-3 text-16 font-medium text-zinc-900">{friendName(r)} <StatusTag status={r.status} /></div>
      {contact && <div className="u-nums">{contact}</div>}
      <div className="text-ink-secondary">From {promoterName(r)} · {r.source || "portal"}</div>
    </div>
    <ActionSlider className="md:shrink-0" label={`Actions for ${friendName(r)}`} actions={actions} />
  </div>;
}

export function SubmitAction({ onClick }) {
  return <MobileCreateAction onClick={onClick}>Submit referral</MobileCreateAction>;
}

export function QueueSection({ queue, failed, isAdmin, onRetry, onStatus, onConvert }) {
  if (failed) return <ErrorRow what="the referral queue" onRetry={onRetry} />;
  return <Section title={`Referral queue (${queue.length})`}>
    {!queue.length && <Empty>No pending referrals</Empty>}
    {queue.map((r) => <QueueRow key={r.id} referral={r} isAdmin={isAdmin} onStatus={onStatus} onConvert={onConvert} />)}
  </Section>;
}

export const EMPTY_REFERRAL = { promoterId: "", name: "", phone: "", email: "", address: "", notes: "" };

export function SubmitDialog({ form, onChange, submitting, error, onSubmit, onClose }) {
  const input = (key, label, props) => (
    <Field label={label} required={props?.required}>
      <Input {...props} value={form[key]} onChange={(e) => onChange({ [key]: e.target.value })} />
    </Field>
  );
  return <Dialog open onClose={onClose}>
    <DialogHeader><DialogTitle>Submit referral</DialogTitle></DialogHeader>
    <DialogBody className="grid grid-cols-1 content-start gap-4 sm:grid-cols-2">
      {input("name", "Friend's name", { required: true, autoFocus: true })}
      {input("phone", "Phone", { required: true, type: "tel" })}
      {input("email", "Email", { type: "email" })}
      {input("promoterId", "Promoter ID")}
      {input("address", "Address")}
      {input("notes", "Notes")}
      {error && <ActionFeedback error className="sm:col-span-2">{error}</ActionFeedback>}
    </DialogBody>
    <DialogFooter>
      <Button variant="ghost" onClick={onClose} disabled={submitting}>Cancel</Button>
      <Button onClick={onSubmit} disabled={submitting || !form.name || !form.phone}>{submitting ? "Submitting..." : "Submit"}</Button>
    </DialogFooter>
  </Dialog>;
}
