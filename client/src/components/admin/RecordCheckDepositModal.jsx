import { useState, useEffect, useRef } from "react";
import { Upload, X } from "lucide-react";
import { ActionFeedback, Button, Checkbox, Dialog, DialogBody, DialogTitle, Field, Input, Textarea } from "../ui";
import { etDateString } from "../../lib/timezone";

const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const ALLOWED_PHOTO_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const CLOSED_STATUSES = new Set(["paid", "prepaid", "processing", "void", "draft", "archived", "refunded", "cancelled", "canceled"]);
const ORPHAN_OPEN_STATUSES = new Set(["sent", "viewed", "overdue"]);
const UNCOLLECTIBLE_STAMP_RE = /^(payer_billed|chemical_addon_review):/;
const dueCentsOf = (inv) => { const c = (v) => Math.round((Number(v) || 0) * 100); return Math.max(0, c(inv.total) - c(inv.credit_applied) - c(inv.amount_paid)); };
const isCollectibleInvoice = (inv, orphanMode = false) => {
  const st = String(inv?.status || "").toLowerCase();
  if (!inv || CLOSED_STATUSES.has(st) || inv.payer_statement_id || UNCOLLECTIBLE_STAMP_RE.test(String(inv.scheduled_send_error || "")) || dueCentsOf(inv) <= 0) return false;
  return !orphanMode || (ORPHAN_OPEN_STATUSES.has(st) && !(Number(inv.amount_paid || 0) > 0) && !inv.payer_id);
};
const fmtCents = (cents) => `$${(Number(cents || 0) / 100).toFixed(2)}`;
const parseDollarsToCents = (raw) => { const m = /^\$?\s*(\d+(?:\.\d{1,2})?)\s*$/.exec(String(raw || "").trim()); return m ? Math.round(Number(m[1]) * 100) : 0; };
const validatePhoto = (f) => (!f ? "" : f.size > MAX_PHOTO_BYTES ? "Check photo must be 10 MB or smaller." : f.type && !ALLOWED_PHOTO_TYPES.has(f.type) ? "Upload a JPG, PNG, or WebP front check photo." : "");
function buildCheckFormData({ customerId, selectedInvoices, submitCents, checkNumber, receivedDate, note, photo, allowDuplicate, orphanId }) {
  const fd = new FormData();
  if (customerId) fd.append("customerId", customerId);
  fd.append("invoiceIds", JSON.stringify(selectedInvoices.map((i) => i.id)));
  fd.append("amountCents", String(submitCents));
  if (checkNumber.trim()) fd.append("checkNumber", checkNumber.trim());
  if (receivedDate) fd.append("receivedDate", receivedDate);
  if (note.trim()) fd.append("note", note.trim());
  if (orphanId) fd.append("orphanId", orphanId);
  if (allowDuplicate) fd.append("allowDuplicateCheck", "true");
  if (photo) fd.append("photo", photo);
  return fd;
}
function CustomerPicker({ query, setQuery, results, loading, onPick, disabled }) {
  return (
    <div className="space-y-2">
      <Field label="Customer" htmlFor="check-customer-search"><Input id="check-customer-search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search customer by name, email, or phone…" disabled={disabled} /></Field>
      {loading && <div className="text-ui-body text-ink-secondary">Searching customers…</div>}
      {results.length > 0 && (
        <div className="border-hairline border-zinc-200 rounded-md divide-y divide-zinc-200 max-h-44 overflow-y-auto bg-white">
          {results.map((c) => {
            const fullName = [c.first_name, c.last_name].filter(Boolean).join(" ") || c.email || "Customer";
            return (
              <button key={c.id} type="button" onClick={() => onPick({ id: c.id, name: fullName })} className="w-full text-left px-3 py-2 text-ui-body hover:bg-zinc-50 flex items-center justify-between gap-2 min-w-0">
                <span className="font-medium text-zinc-900 truncate">{fullName}</span><span className="text-ink-secondary truncate text-ui-meta">{c.phone || c.email || ""}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
function OpenInvoiceList({ invoices, loading, error, selectedIds, onToggle, disabled }) {
  if (loading) return <div className="text-ui-body text-ink-secondary">Loading open invoices…</div>;
  if (error) return <ActionFeedback error>{error}</ActionFeedback>;
  if (!invoices.length) return <div className="text-ui-body text-ink-secondary">No open invoices found for this customer.</div>;
  return (
    <div className="border-hairline border-zinc-200 rounded-md divide-y divide-zinc-200 max-h-52 overflow-y-auto bg-white">
      {invoices.map((inv) => (
        <label key={inv.id} className="flex items-center justify-between gap-3 px-3 py-2.5 cursor-pointer hover:bg-zinc-50 min-w-0">
          <span className="flex items-center gap-2.5 min-w-0">
            <Checkbox checked={selectedIds.has(inv.id)} onChange={() => onToggle(inv.id)} disabled={disabled} />
            <span className="min-w-0"><span className="font-medium text-zinc-900 block truncate">{inv.invoice_number}</span><span className="text-ui-meta text-ink-secondary block truncate">{inv.title || inv.status}</span></span>
          </span>
          <span className="font-medium text-zinc-900 shrink-0 u-nums">{fmtCents(dueCentsOf(inv))}</span>
        </label>
      ))}
    </div>
  );
}
function CustomerInvoiceSection({ customer, query, setQuery, search, invState, selectedIds, onPickCustomer, onChangeCustomer, onToggleInvoice, saving }) {
  if (!customer) return <CustomerPicker query={query} setQuery={setQuery} results={search.results} loading={search.loading} onPick={onPickCustomer} disabled={saving} />;
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2 pb-2 border-b border-zinc-200 min-w-0"><div className="font-medium text-zinc-900 truncate">{customer.name}</div><Button type="button" variant="secondary" onClick={onChangeCustomer} disabled={saving}>Change customer</Button></div>
      <Field label="Open invoices paid by this check"><OpenInvoiceList invoices={invState.invoices} loading={invState.loading} error={invState.error} selectedIds={selectedIds} onToggle={onToggleInvoice} disabled={saving} /></Field>
    </div>
  );
}
function CheckDetailsFields({ orphanMode, checkAmount, onCheckAmount, checkNumber, onCheckNumber, receivedDate, setReceivedDate, todayEt, photo, onPhotoPick, onClearPhoto, note, setNote, saving }) {
  return (
    <>
      <div className={`grid grid-cols-1 gap-3 ${orphanMode ? "sm:grid-cols-2" : "sm:grid-cols-3"}`}>
        {!orphanMode && <Field label="Check amount ($)" htmlFor="check-amount-input"><Input id="check-amount-input" inputMode="decimal" value={checkAmount} onChange={(e) => onCheckAmount(e.target.value)} placeholder="e.g. 260.30" disabled={saving} /></Field>}
        <Field label="Check number (optional)" htmlFor="check-number-input"><Input id="check-number-input" value={checkNumber} onChange={(e) => onCheckNumber(e.target.value)} placeholder="e.g. 1042" maxLength={64} disabled={saving} /></Field>
        <Field label="Date received" htmlFor="check-date-input"><Input id="check-date-input" type="date" value={receivedDate} max={todayEt} onChange={(e) => setReceivedDate(e.target.value)} disabled={saving} /></Field>
      </div>
      <div className="space-y-1.5">
        <div className="text-ui-body font-medium text-zinc-900">Front check photo (optional)</div>
        <div className="flex flex-wrap items-center gap-2">
          <label className="inline-flex items-center gap-2 px-3 py-2 border-hairline border-zinc-300 rounded-md bg-white text-ui-body font-medium text-zinc-900 cursor-pointer hover:bg-zinc-50">
            <Upload className="w-4 h-4" /><span>{photo ? "Replace photo" : "Upload front photo"}</span>
            <input type="file" accept="image/jpeg,image/png,image/webp" onChange={onPhotoPick} className="sr-only" disabled={saving} />
          </label>
          {photo && (
            <span className="inline-flex items-center gap-1.5 text-ui-meta text-ink-secondary max-w-full min-w-0">
              <span className="truncate">{photo.name} ({Math.max(1, Math.round(photo.size / 1024))} KB)</span>
              <button type="button" onClick={onClearPhoto} aria-label="Remove check photo" className="text-zinc-600 hover:text-zinc-900 p-0.5" disabled={saving}><X className="w-4 h-4" /></button>
            </span>
          )}
        </div>
        <div className="text-ui-meta text-ink-secondary">Front of check only. Private admin file; never attached to customer invoices.</div>
      </div>
      <Field label="Private internal note (optional)" htmlFor="check-note-input"><Textarea id="check-note-input" rows={2} maxLength={400} value={note} onChange={(e) => setNote(e.target.value)} placeholder="Private internal note (never shown to customer)" disabled={saving} /></Field>
    </>
  );
}
function footerHintText({ orphanId, submitCents, totalCents }) {
  if (orphanId && submitCents !== totalCents) return `Selected invoices must total ${fmtCents(submitCents)} to match this Capital One deposit.`;
  if (!orphanId && submitCents <= 0) return "Enter the face amount written on the paper check to match the selected invoices.";
  if (!orphanId && totalCents > 0 && submitCents !== totalCents) return `Check amount (${fmtCents(submitCents)}) must match selected invoices (${fmtCents(totalCents)}).`;
  return "Marks selected invoices paid with no customer message now. Check receipt status or send a receipt manually once the Capital One deposit clears.";
}
function CheckModalFooter({ orphanId, submitCents, totalCents, saving, disabled, dupPrompt, onClose, onSubmit }) {
  const submitLabel = dupPrompt ? "Record duplicate anyway" : `Record check (${fmtCents(submitCents || totalCents)})`;
  return (
    <>
      <div className="rounded-md bg-zinc-50 border-hairline border-zinc-200 px-3 py-2.5 text-ui-body text-zinc-700 flex flex-wrap items-center justify-between gap-2">
        <span>{footerHintText({ orphanId, submitCents, totalCents })}</span>
        <span className="font-semibold text-zinc-900 u-nums">Selected total: {fmtCents(totalCents)}</span>
      </div>
      <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
        <Button type="button" variant="secondary" onClick={onClose} disabled={saving}>Cancel</Button>
        <Button type="button" variant="primary" onClick={onSubmit} disabled={disabled}>{saving ? "Recording…" : submitLabel}</Button>
      </div>
    </>
  );
}
async function fetchAllUnpaidInvoices(customerId, adminFetch, orphanMode) {
  const rows = [];
  for (let page = 1; page <= 10; page += 1) {
    const d = await adminFetch(`/admin/invoices?customer_id=${encodeURIComponent(customerId)}&status=unpaid&limit=100&page=${page}`);
    const batch = Array.isArray(d?.invoices) ? d.invoices : [];
    rows.push(...batch.filter((inv) => isCollectibleInvoice(inv, orphanMode)));
    const total = Number(d?.total);
    if (batch.length < 100 || (Number.isFinite(total) && page * 100 >= total)) break;
  }
  return rows;
}
function useCustomerInvoices(open, customer, orphanMode, adminFetch, setSelectedIds) {
  const [invoices, setInvoices] = useState([]); const [loading, setLoading] = useState(false); const [error, setError] = useState("");
  useEffect(() => {
    if (!open || !customer?.id) { setInvoices([]); setError(""); return undefined; }
    let alive = true; setLoading(true); setError("");
    fetchAllUnpaidInvoices(customer.id, adminFetch, orphanMode)
      .then((rows) => { if (!alive) return; setInvoices(rows); const valid = new Set(rows.map((r) => r.id)); setSelectedIds((prev) => new Set([...prev].filter((id) => valid.has(id)))); })
      .catch((err) => { if (alive) { setInvoices([]); setError(err.message || "Could not load open invoices."); } })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [open, customer, orphanMode, adminFetch, setSelectedIds]);
  return { invoices, loading, error };
}
function useCustomerSearch(open, customer, query, adminFetch) {
  const [results, setResults] = useState([]); const [loading, setLoading] = useState(false);
  useEffect(() => {
    if (!open || customer || query.trim().length < 2) { setResults([]); return undefined; }
    let alive = true; setLoading(true);
    const t = setTimeout(() => {
      adminFetch(`/admin/invoices/customers/search?q=${encodeURIComponent(query.trim())}`)
        .then((d) => { if (alive) setResults(Array.isArray(d?.customers) ? d.customers : []); })
        .catch(() => { if (alive) setResults([]); })
        .finally(() => { if (alive) setLoading(false); });
    }, 220);
    return () => { alive = false; clearTimeout(t); };
  }, [open, customer, query, adminFetch]);
  return { results, loading };
}
function resolveOrphanContext(prefill, receivedDate, todayEt) {
  const orphanId = prefill?.orphanId || null; const expectedCents = orphanId ? Number(prefill?.expectedAmountCents || 0) : 0;
  const maxDate = orphanId && prefill?.receivedDate && prefill.receivedDate < todayEt ? prefill.receivedDate : todayEt;
  const banner = expectedCents ? `Matching Capital One mobile deposit (${fmtCents(expectedCents)} on ${prefill.receivedDate || receivedDate}).` : "";
  return { orphanId, expectedCents, maxDate, banner };
}
export default function RecordCheckDepositModal({ open, onClose, onRecorded, initialPrefill = null, adminFetch, adminUpload }) {
  const todayEt = etDateString();
  const busyRef = useRef(false);
  const [customer, setCustomer] = useState(null); const [query, setQuery] = useState("");
  const [selectedIds, setSelectedIds] = useState(new Set()); const [checkAmount, setCheckAmount] = useState("");
  const [checkNumber, setCheckNumber] = useState(""); const [receivedDate, setReceivedDate] = useState(todayEt);
  const [note, setNote] = useState(""); const [photo, setPhoto] = useState(null);
  const [error, setError] = useState(""); const [dupPrompt, setDupPrompt] = useState(false); const [saving, setSaving] = useState(false);
  const search = useCustomerSearch(open, customer, query, adminFetch);
  const invState = useCustomerInvoices(open, customer, Boolean(initialPrefill?.orphanId), adminFetch, setSelectedIds);
  useEffect(() => {
    if (!open) return;
    setError(""); setDupPrompt(false); setCheckAmount(""); setCheckNumber(""); setNote(""); setPhoto(null); setQuery("");
    setReceivedDate(initialPrefill?.receivedDate || todayEt);
    setCustomer(initialPrefill?.customerId ? { id: initialPrefill.customerId, name: initialPrefill.customerName || "Customer" } : null);
    setSelectedIds(new Set(initialPrefill?.invoiceIds || []));
  }, [open, initialPrefill, todayEt]);
  if (!open) return null;
  const { orphanId, expectedCents, maxDate, banner } = resolveOrphanContext(initialPrefill, receivedDate, todayEt);
  const selectedInvoices = invState.invoices.filter((inv) => selectedIds.has(inv.id));
  const totalCents = selectedInvoices.reduce((sum, inv) => sum + dueCentsOf(inv), 0);
  const submitCents = orphanId ? expectedCents : parseDollarsToCents(checkAmount);
  const canSubmit = !saving && selectedInvoices.length > 0 && submitCents > 0 && totalCents === submitCents;
  const toggleInvoice = (id) => { setDupPrompt(false); setSelectedIds((prev) => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; }); };
  const onPhotoPick = (e) => { const f = e.target.files?.[0] || null; e.target.value = ""; const p = validatePhoto(f); if (p) { setPhoto(null); setError(p); return; } setError(""); setPhoto(f); };
  const submit = async () => {
    if (busyRef.current || !canSubmit) return;
    busyRef.current = true; setSaving(true); setError("");
    try {
      const res = await adminUpload("/admin/invoices/check-deposits", buildCheckFormData({ customerId: customer?.id, selectedInvoices, submitCents, checkNumber, receivedDate, note, photo, allowDuplicate: dupPrompt, orphanId }));
      onRecorded?.(res?.check || null); onClose?.();
    } catch (err) {
      const msg = err.message || "Could not record paper check.";
      setError(msg);
      if (err.status === 409 && /duplicate check/i.test(msg)) setDupPrompt(true);
    } finally { busyRef.current = false; setSaving(false); }
  };
  return (
    <Dialog open={open} onClose={saving ? undefined : onClose} layer={400}>
      <DialogBody className="space-y-4 text-ui-body text-zinc-900">
        <DialogTitle>Record paper check</DialogTitle>
        {banner && <div className="rounded-md bg-zinc-50 border-hairline border-zinc-200 px-3 py-2 text-ui-body text-zinc-800">{banner}</div>}
        {error && <ActionFeedback error>{error}</ActionFeedback>}
        <CustomerInvoiceSection customer={customer} query={query} setQuery={setQuery} search={search} invState={invState} selectedIds={selectedIds} onPickCustomer={(c) => { setCustomer(c); setSelectedIds(new Set()); }} onChangeCustomer={() => { setCustomer(null); setSelectedIds(new Set()); setDupPrompt(false); }} onToggleInvoice={toggleInvoice} saving={saving} />
        <CheckDetailsFields orphanMode={Boolean(orphanId)} checkAmount={checkAmount} onCheckAmount={(v) => { setCheckAmount(v); setDupPrompt(false); }} checkNumber={checkNumber} onCheckNumber={(v) => { setCheckNumber(v); setDupPrompt(false); }} receivedDate={receivedDate} setReceivedDate={setReceivedDate} todayEt={maxDate} photo={photo} onPhotoPick={onPhotoPick} onClearPhoto={() => setPhoto(null)} note={note} setNote={setNote} saving={saving} />
        <CheckModalFooter orphanId={orphanId} submitCents={submitCents} totalCents={totalCents} saving={saving} disabled={!canSubmit} dupPrompt={dupPrompt} onClose={onClose} onSubmit={submit} />
      </DialogBody>
    </Dialog>
  );
}
