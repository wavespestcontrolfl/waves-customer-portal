// admin-ui-standard: v1
import { useState, useRef, useEffect } from "react";
import { Download, FileText, Mail, Trash2, Upload } from "lucide-react";
import { adminFetch } from "../../lib/adminFetch";
import { etDateString } from "../../lib/timezone";
import useKeptRead from "../../hooks/useKeptRead";
import { HoldUntilFresh } from "../../hooks/usePhoneListReturn";
import KeptRoom from "../KeptRoom";
import CustomerAgreementRecord from "./CustomerAgreementRecord";
import {
  Badge, Button, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, Select, Textarea,
} from "../ui";

const MAX_FILE_BYTES = 7 * 1024 * 1024;
const UPLOAD_CATEGORIES = [
  { value: "service_agreement", label: "Agreement / Termite Bond" },
  { value: "insurance_cert", label: "Certificate of Insurance" },
  { value: "pesticide_record", label: "Compliance / Pesticide Record" },
  { value: "annual_summary", label: "Annual Summary" },
  { value: "proposal", label: "Proposal" },
  { value: "other", label: "Other Paperwork" },
];

async function readJsonOrThrow(res, fallback) {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || fallback), { status: res.status });
  return data;
}
function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes}\u00a0B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}\u00a0KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}\u00a0MB`;
}
function formatDateLabel(value) {
  if (!value) return "—";
  const dt = new Date(value);
  return Number.isNaN(dt.getTime()) ? "—" : dt.toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "America/New_York" });
}
const titleFromFilename = (name) =>
  String(name || "").replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);
function recipientOf(customer) {
  const email = String(customer?.email || "").trim();
  const fullName = `${customer?.firstName || ""} ${customer?.lastName || ""}`.trim();
  return { email, label: `${fullName || "Customer"} (${email || "No email on file"})` };
}
function AlertBanner({ message, className = "" }) {
  return message ? <div role="alert" className={`rounded-sm border-hairline border-alert-fg/30 bg-alert-bg px-3 py-2 text-14 text-alert-fg ${className}`}>{message}</div> : null;
}

function UploadDocumentFields({
  fileInputRef, documentType, setDocumentType, file, onFileChange,
  title, setTitle, documentDate, setDocumentDate, description, setDescription, disabled,
}) {
  const fileHelp = file && `${file.name} · ${formatBytes(file.size)}`;
  return (
    <>
      <Field label="Category" help="WDO inspection reports stay in Reports so payment holds stay enforced.">
        <Select aria-label="Category" value={documentType} onChange={(e) => setDocumentType(e.target.value)} disabled={disabled}>
          {UPLOAD_CATEGORIES.map((opt) => <option key={opt.value} value={opt.value}>{opt.label}</option>)}
        </Select>
      </Field>
      <Field label="File (PDF, JPG, or PNG, max 7 MB)" help={fileHelp}>
        <input
          ref={fileInputRef} type="file" aria-label="Document file"
          accept=".pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png"
          onChange={onFileChange} disabled={disabled}
          className="block w-full text-14 text-ink-primary file:mr-3 file:min-h-11 file:rounded-[10px] file:border file:border-solid file:border-[color:var(--border-strong)] file:bg-white file:px-3 file:text-14 file:font-medium file:text-[color:var(--waves-ocean)]"
        />
      </Field>
      <Field label="Title">
        <Input aria-label="Title" value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} placeholder="e.g. WaveGuard Termite Bond" disabled={disabled} />
      </Field>
      <Field label="Document or signed date">
        <Input aria-label="Document date" type="date" value={documentDate} onChange={(e) => setDocumentDate(e.target.value)} disabled={disabled} />
      </Field>
      <Field label="Notes shown in customer portal (optional)">
        <Textarea aria-label="Description" rows={2} maxLength={500} value={description} onChange={(e) => setDescription(e.target.value)} disabled={disabled} />
      </Field>
      <div className="rounded-sm border-hairline border-zinc-200 bg-zinc-50 px-3 py-2 text-14 text-ink-secondary">
        Uploading saves this file silently with zero customer emails or texts.
      </div>
    </>
  );
}

function UploadDocumentDialog({ open, onClose, customerId, onUploaded }) {
  const [documentType, setDocumentType] = useState("service_agreement");
  const [title, setTitle] = useState("");
  const [documentDate, setDocumentDate] = useState(() => etDateString());
  const [description, setDescription] = useState("");
  const [file, setFile] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  const fileInputRef = useRef(null);
  useEffect(() => {
    if (!open) return;
    setDocumentType("service_agreement"); setTitle(""); setDocumentDate(etDateString()); setDescription(""); setFile(null); setError("");
    if (fileInputRef.current) fileInputRef.current.value = "";
  }, [open, customerId]);
  const handleFileChange = (e) => {
    const picked = e.target.files?.[0] || null;
    setError("");
    if (picked && picked.size > MAX_FILE_BYTES) {
      setFile(null);
      if (fileInputRef.current) fileInputRef.current.value = "";
      setError("File must be 7 MB or smaller.");
      return;
    }
    setFile(picked);
    if (picked && !title.trim()) setTitle(titleFromFilename(picked.name));
  };
  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submitting || !file || !title.trim()) return;
    const targetCustomerId = customerId;
    setSubmitting(true); setError("");
    try {
      const form = new FormData();
      form.append("file", file); form.append("documentType", documentType); form.append("title", title.trim());
      if (documentDate) form.append("documentDate", documentDate);
      if (description.trim()) form.append("description", description.trim());
      const res = await adminFetch(`/admin/customers/${targetCustomerId}/documents`, { method: "POST", body: form });
      const data = await readJsonOrThrow(res, "Could not upload document.");
      onUploaded(targetCustomerId, data.document || null);
      onClose();
    } catch (err) { setError(err.message || "Could not upload document."); }
    finally { setSubmitting(false); }
  };
  return (
    <Dialog open={open} onClose={submitting ? () => {} : onClose} size="md" layer={1100}>
      <form onSubmit={handleSubmit}>
        <DialogHeader onClose={submitting ? undefined : onClose}><DialogTitle>Upload Customer Document</DialogTitle></DialogHeader>
        <DialogBody className="space-y-4">
          <AlertBanner message={error} />
          <UploadDocumentFields
            fileInputRef={fileInputRef} documentType={documentType} setDocumentType={setDocumentType}
            file={file} onFileChange={handleFileChange} title={title} setTitle={setTitle}
            documentDate={documentDate} setDocumentDate={setDocumentDate}
            description={description} setDescription={setDescription} disabled={submitting}
          />
        </DialogBody>
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onClose} disabled={submitting}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={submitting || !file || !title.trim()}>{submitting ? "Uploading…" : "Upload silently"}</Button>
        </DialogFooter>
      </form>
    </Dialog>
  );
}

function EmailDocumentConfirmDialog({ doc, customer, onClose, onSent }) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const recipient = recipientOf(customer);
  const docId = doc ? doc.id : "";
  const customerId = customer ? customer.id : "";
  useEffect(() => { setError(""); setSending(false); }, [docId, customerId]);
  const handleConfirm = async () => {
    if (!docId || !customerId || !recipient.email || sending) return;
    setSending(true); setError("");
    try {
      const res = await adminFetch(`/admin/customers/${customerId}/documents/${docId}/email`, {
        method: "POST",
        body: { expectedEmail: recipient.email },
      });
      const data = await readJsonOrThrow(res, "Could not send document email.");
      onSent(customerId, data.document || null, recipient.email);
      onClose();
    } catch (err) { setError(err.message || "Could not send document email."); }
    finally { setSending(false); }
  };
  const sizeLabel = doc?.fileSizeBytes ? ` · ${formatBytes(doc.fileSizeBytes)}` : "";
  return (
    <Dialog open={Boolean(doc)} onClose={sending ? () => {} : onClose} size="sm" layer={1100}>
      <DialogHeader onClose={sending ? undefined : onClose}><DialogTitle>Email document to customer?</DialogTitle></DialogHeader>
      <DialogBody className="space-y-3">
        <AlertBanner message={error} />
        <div className="rounded-sm border-hairline border-zinc-200 bg-zinc-50 p-3 space-y-2 text-14">
          <div><span className="text-ink-secondary">To: </span><span className="font-medium text-ink-primary break-all">{recipient.label}</span></div>
          <div><span className="text-ink-secondary">Document: </span><span className="font-medium text-ink-primary break-words">{doc?.title}</span></div>
          <div className="text-14 text-ink-secondary break-all">{doc?.fileName}{sizeLabel}</div>
        </div>
        <p className="text-14 text-ink-secondary">
          Waves will email this file as an attachment with a link to the customer portal. Each document can be emailed once.
        </p>
      </DialogBody>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose} disabled={sending}>Cancel</Button>
        <Button type="button" variant="primary" onClick={handleConfirm} disabled={sending || !recipient.email}>{sending ? "Sending…" : "Send"}</Button>
      </DialogFooter>
    </Dialog>
  );
}

function DeleteDocumentConfirmDialog({ doc, busy, error, onClose, onConfirm }) {
  return (
    <Dialog open={Boolean(doc)} onClose={busy ? () => {} : onClose} size="sm" layer={1100}>
      <DialogHeader onClose={busy ? undefined : onClose}><DialogTitle>Remove document?</DialogTitle></DialogHeader>
      <DialogBody className="space-y-2 text-14 text-ink-secondary">
        <AlertBanner message={error} />
        <p className="break-words">Remove <span className="font-medium text-ink-primary">{doc?.title}</span> from this customer&apos;s portal?</p>
        <p>This deletes the uploaded file permanently. Already-emailed documents cannot be removed.</p>
      </DialogBody>
      <DialogFooter>
        <Button type="button" variant="ghost" onClick={onClose} disabled={busy}>Cancel</Button>
        <Button type="button" variant="primary" onClick={() => onConfirm(doc)} disabled={busy}>{busy ? "Removing…" : "Remove"}</Button>
      </DialogFooter>
    </Dialog>
  );
}

function EmailStatusBadge({ state }) {
  if (state === "sent") return <Badge tone="neutral">Emailed</Badge>;
  if (state === "sending") return <Badge tone="warn">Sending</Badge>;
  if (state === "uncertain") return <Badge tone="alert">Email unconfirmed</Badge>;
  return null;
}

function DocumentRow({ doc, customerEmail, emailEnabled, busyId, onView, onEmailClick, onDeleteClick }) {
  const isBusy = busyId === doc.id;
  const emailTitle = customerEmail ? "Email this document to the customer" : "Customer has no email address on file";
  return (
    <article className="rounded-sm border-hairline border-zinc-200 bg-white p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex min-w-0 items-start gap-2 text-14 font-semibold text-ink-primary">
              <FileText size={14} className="mt-1 shrink-0 text-ink-secondary" /><span className="min-w-0 [overflow-wrap:anywhere]">{doc.title}</span>
            </span>
            <Badge tone="neutral">{doc.documentTypeLabel || doc.documentType}</Badge>
            <EmailStatusBadge state={doc.emailSendState} />
          </div>
          <div className="text-14 text-ink-secondary [overflow-wrap:anywhere]">
            {formatDateLabel(doc.createdAt)} · {doc.fileName}{doc.fileSizeBytes ? ` · ${formatBytes(doc.fileSizeBytes)}` : ""}
          </div>
          {doc.description && <p className="text-14 text-ink-secondary break-words">{doc.description}</p>}
          {doc.emailedAt && doc.emailedTo && (
            <div className="text-14 text-ink-secondary [overflow-wrap:anywhere]">Emailed to {doc.emailedTo} on {formatDateLabel(doc.emailedAt)}</div>
          )}
          {doc.emailSendState === "uncertain" && (
            <div className="text-14 text-alert-fg">Previous email send could not be confirmed. Check email logs before resending.</div>
          )}
        </div>
        <div className="flex flex-wrap gap-2 shrink-0 [&>button]:grow [&>button]:basis-2/5 sm:flex-nowrap sm:[&>button]:grow-0 sm:[&>button]:basis-auto">
          {doc.hasFile && <Button variant="primary" className="shrink-0" onClick={() => onView(doc)} disabled={isBusy}><Download size={14} className="mr-1" />View</Button>}
          {emailEnabled && doc.canEmail && (
            <Button variant="primary" className="shrink-0" onClick={() => onEmailClick(doc)} disabled={isBusy || !customerEmail} title={emailTitle}><Mail size={14} className="mr-1" />Email</Button>
          )}
          {doc.canDelete && <Button variant="ghost" className="shrink-0" onClick={() => onDeleteClick(doc)} disabled={isBusy}><Trash2 size={14} className="mr-1" />Remove</Button>}
        </div>
      </div>
    </article>
  );
}

const NO_DOCUMENTS = { documents: [], agreements: [], emailEnabled: false };
async function readDocuments(customerId) {
  const res = await adminFetch(`/admin/customers/${customerId}/documents`);
  const data = await readJsonOrThrow(res, "Could not load customer documents.");
  return {
    documents: Array.isArray(data.documents) ? data.documents : [], emailEnabled: data.emailEnabled === true,
    agreements: data.agreements || [], withOffice: data.withOffice === true,
  };
}

function DocumentsListBody({ customerId, read, customerEmail, busyId, onView, onEmailClick, onDeleteClick }) {
  const { documents, emailEnabled, withOffice } = read.value || NO_DOCUMENTS;
  const [retrying, setRetrying] = useState(false);
  const retry = () => { setRetrying(true); void read.reread().then(() => setRetrying(false)); };
  const waiting = !read.answered || retrying;
  return (
    <KeptRoom id={`customer-documents|${customerId}`} waiting={waiting}>
      {waiting && <div role="status" className="text-14 text-ink-secondary">Loading uploaded documents…</div>}
      {!waiting && read.error && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-sm border-hairline border-alert-fg/30 bg-alert-bg px-3 py-2 text-14 text-alert-fg" role="alert">
          <span>{read.error.message}</span>
          <Button variant="primary" className="w-full sm:w-auto" onClick={retry}>Retry</Button>
        </div>
      )}
      {!waiting && !read.error && (
        <HoldUntilFresh held={!read.known} noted>
          <div className="space-y-3">
            {withOffice && <p className="text-14 text-ink-secondary">The office keeps this customer&apos;s documents.</p>}
            {documents.map((doc) => (
              <DocumentRow
                key={doc.id} doc={doc} customerEmail={customerEmail} emailEnabled={emailEnabled}
                busyId={busyId} onView={onView} onEmailClick={onEmailClick} onDeleteClick={onDeleteClick}
              />
            ))}
          </div>
        </HoldUntilFresh>
      )}
    </KeptRoom>
  );
}

// A technician reads where each agreement stands. The office has its own list, with its buttons.
function AgreementHistory({ agreements = [] }) {
  if (!agreements.length) return null;
  return (
    <section aria-label="Contracts" className="rounded-sm border-hairline border-zinc-200 bg-white p-4">
      <h3 className="mb-3 text-16 font-semibold text-ink-primary">Contract history ({agreements.length})</h3>
      <div className="c360-contract-records">
        {agreements.map((agreement) => <CustomerAgreementRecord key={agreement.id} contract={agreement} />)}
      </div>
    </section>
  );
}

// A technician opens and emails the files and reads where each agreement stands; uploading, removing and the contract tools
// passed as children are the office's.
export default function CustomerDocumentsSection({ customer, isAdmin = false, children = null }) {
  const customerId = customer?.id || "";
  const customerIdRef = useRef(customerId);
  customerIdRef.current = customerId;
  const read = useKeptRead(`customer-documents|${customerId}`, () => readDocuments(customerId), { enabled: Boolean(customerId), anyWidth: true });
  const [uploadOpen, setUploadOpen] = useState(false);
  const [emailTarget, setEmailTarget] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleteError, setDeleteError] = useState("");
  const [busyId, setBusyId] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  useEffect(() => {
    setUploadOpen(false); setEmailTarget(null); setDeleteTarget(null); setDeleteError("");
    setBusyId(""); setNotice(""); setError("");
  }, [customerId]);
  if (!customerId) return null;
  const handleView = async (doc) => {
    if (busyId) return;
    const activeId = customerId;
    const tab = window.open("", "_blank");
    if (tab) tab.opener = null;
    setBusyId(doc.id); setError("");
    try {
      const res = await adminFetch(`/admin/customers/${activeId}/documents/${doc.id}/download-url`);
      const data = await readJsonOrThrow(res, "Could not open document.");
      if (customerIdRef.current !== activeId) { tab?.close(); return; }
      if (!data.url) throw new Error("Download link was not returned.");
      if (tab) tab.location.assign(data.url); else window.open(data.url, "_blank", "noopener,noreferrer");
    } catch (err) {
      tab?.close();
      if (customerIdRef.current === activeId) setError(err.message || "Could not open document.");
    } finally { if (customerIdRef.current === activeId) setBusyId(""); }
  };
  const handleDeleteConfirm = async (doc) => {
    if (!doc?.id || busyId) return;
    const activeId = customerId;
    setBusyId(doc.id); setDeleteError(""); setNotice("");
    try {
      const res = await adminFetch(`/admin/customers/${activeId}/documents/${doc.id}`, { method: "DELETE" });
      await readJsonOrThrow(res, "Could not remove document.");
      if (customerIdRef.current !== activeId) return;
      setDeleteTarget(null); setDeleteError(""); setNotice(`Removed "${doc.title}".`);
      await read.reread();
    } catch (err) { if (customerIdRef.current === activeId) setDeleteError(err.message || "Could not remove document."); }
    finally { if (customerIdRef.current === activeId) setBusyId(""); }
  };
  const openDeleteDialog = (doc) => { setDeleteError(""); setDeleteTarget(doc); };
  const closeDeleteDialog = () => { setDeleteError(""); setDeleteTarget(null); };
  const finishMutation = async (targetId, msg) => {
    if (customerIdRef.current !== targetId) return;
    setError(""); setNotice(msg); await read.reread();
  };
  return (
    <>
    <section aria-label="Customer Documents" className="mb-6 rounded-sm border-hairline border-zinc-200 bg-white p-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between mb-3">
        <div className="min-w-0">
          <h3 className="text-16 font-semibold text-ink-primary">Uploaded Documents</h3>
        </div>
        {isAdmin && <Button variant="primary" onClick={() => setUploadOpen(true)} className="w-full sm:w-auto shrink-0 sm:self-start">
          <Upload size={14} className="mr-2" />Upload
        </Button>}
      </div>
      {notice && <div className="mb-3 rounded-sm border-hairline border-zinc-200 bg-zinc-50 px-3 py-2 text-14 text-ink-primary">{notice}</div>}
      <AlertBanner message={error} className="mb-3" />
      <DocumentsListBody
        customerId={customerId} read={read} customerEmail={String(customer.email || "").trim()} busyId={busyId}
        onView={handleView} onEmailClick={setEmailTarget} onDeleteClick={openDeleteDialog}
      />
      <UploadDocumentDialog open={uploadOpen} onClose={() => setUploadOpen(false)} customerId={customerId} onUploaded={(id, d) => finishMutation(id, d?.title ? `Uploaded "${d.title}" silently.` : "Document uploaded silently.")} />
      <EmailDocumentConfirmDialog doc={emailTarget} customer={customer} onClose={() => setEmailTarget(null)} onSent={(id, d, to) => finishMutation(id, `Emailed "${d?.title || "document"}" to ${to}.`)} />
      <DeleteDocumentConfirmDialog doc={deleteTarget} busy={Boolean(deleteTarget && busyId === deleteTarget.id)} error={deleteError} onClose={closeDeleteDialog} onConfirm={handleDeleteConfirm} />
    </section>
    {isAdmin ? children : <AgreementHistory agreements={read.value?.agreements} />}
    </>
  );
}
