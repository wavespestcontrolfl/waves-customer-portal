// admin-ui-standard: v1
import { useState, useEffect, useRef } from "react";
import { Trash2, Upload } from "lucide-react";
import { ActionFeedback, Button, Checkbox, Dialog, DialogBody, DialogFooter, DialogHeader, DialogTitle, Field, Input, SearchInput, Textarea } from "../ui";
import { fmtMoney } from "../../lib/money";
import { etDateString, formatETDateOnly } from "../../lib/timezone";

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
const fmtCents = (cents) => fmtMoney(Number(cents || 0) / 100);
const parseDollarsToCents = (raw) => { const m = /^\$?\s*((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?)$/.exec(String(raw || "").trim()); return m ? Math.round(Number(m[1].replaceAll(",", "")) * 100) : 0; };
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
function CustomerPicker({ query, setQuery, results, loading, failed, onPick, disabled }) {
  return (
    <div className="space-y-2">
      <Field label="Customer" htmlFor="check-customer-search"><SearchInput aria-label="Customer" value={query} onChange={(e) => setQuery(e.target.value)} disabled={disabled} /></Field>
      {loading && <div className="text-ui-body text-ink-secondary">Searching customers…</div>}
      {failed && <ActionFeedback error>Customers could not be searched. Change the text to try again.</ActionFeedback>}
      {!loading && !failed && query.trim().length >= 2 && results.length === 0 && <ActionFeedback>No customers found.</ActionFeedback>}
      {results.length > 0 && (
        <div className="border-hairline border-zinc-200 rounded-md divide-y divide-zinc-200 max-h-44 overflow-y-auto bg-white">
          {results.map((c) => {
            const fullName = [c.first_name, c.last_name].filter(Boolean).join(" ") || c.email || "Customer";
            return (
              <button key={c.id} type="button" onClick={() => onPick({ id: c.id, name: fullName })} className="flex min-h-11 w-full min-w-0 items-center justify-between gap-2 px-3 text-left text-ui-body hover:bg-zinc-50 u-focus-ring">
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
  if (!customer) return <CustomerPicker query={query} setQuery={setQuery} results={search.results} loading={search.loading} failed={search.failed} onPick={onPickCustomer} disabled={saving} />;
  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2 pb-2 border-b border-zinc-200 min-w-0"><div className="font-medium text-zinc-900 truncate">{customer.name}</div><Button variant="ghost" onClick={onChangeCustomer} disabled={saving}>Change</Button></div>
      <Field label="Open invoices paid by this check"><OpenInvoiceList invoices={invState.invoices} loading={invState.loading} error={invState.error} selectedIds={selectedIds} onToggle={onToggleInvoice} disabled={saving} /></Field>
    </div>
  );
}
function CheckDetailsFields({ orphanMode, checkAmount, onCheckAmount, checkNumber, onCheckNumber, receivedDate, setReceivedDate, todayEt, photo, onPhotoPick, onClearPhoto, note, setNote, saving }) {
  const photoInputRef = useRef(null);
  return (
    <>
      <div className={`grid grid-cols-1 gap-3 ${orphanMode ? "sm:grid-cols-2" : "sm:grid-cols-3"}`}>
        {!orphanMode && <Field label="Check amount ($)" htmlFor="check-amount-input"><Input id="check-amount-input" inputMode="decimal" value={checkAmount} onChange={(e) => onCheckAmount(e.target.value)} disabled={saving} /></Field>}
        <Field label="Check number (optional)" htmlFor="check-number-input"><Input id="check-number-input" value={checkNumber} onChange={(e) => onCheckNumber(e.target.value)} maxLength={64} disabled={saving} /></Field>
        <Field label="Date received" htmlFor="check-date-input"><Input id="check-date-input" type="date" value={receivedDate} max={todayEt} onChange={(e) => setReceivedDate(e.target.value)} disabled={saving} /></Field>
      </div>
      <div className="space-y-1.5">
        <div className="ui-label">Photo of the front (optional)</div>
        <input ref={photoInputRef} type="file" accept="image/jpeg,image/png,image/webp" onChange={onPhotoPick} aria-label="Photo of the front" className="hidden" />
        <Button onClick={() => photoInputRef.current?.click()} disabled={saving} className="w-full gap-2"><Upload size={18} strokeWidth={1.8} aria-hidden />{photo ? "Replace photo" : "Add photo"}</Button>
        {photo && (
          <div className="flex min-w-0 items-center justify-between gap-2 text-ink-secondary">
            <span className="truncate">{photo.name} ({Math.max(1, Math.round(photo.size / 1024))} KB)</span>
            <Button variant="ghost" onClick={onClearPhoto} aria-label="Remove check photo" disabled={saving}><Trash2 size={18} strokeWidth={1.8} aria-hidden /></Button>
          </div>
        )}
        <div className="text-ink-secondary">Only the office sees this photo.</div>
      </div>
      <Field label="Private internal note (optional)" htmlFor="check-note-input"><Textarea id="check-note-input" rows={2} maxLength={400} value={note} onChange={(e) => setNote(e.target.value)} disabled={saving} /></Field>
    </>
  );
}
function footerHintText({ orphanId, submitCents, totalCents }) {
  if (orphanId && submitCents !== totalCents) return `Selected invoices must total ${fmtCents(submitCents)} to match this Capital One deposit.`;
  if (!orphanId && submitCents <= 0) return "Enter the face amount written on the paper check to match the selected invoices.";
  if (!orphanId && totalCents > 0 && submitCents !== totalCents) return `Check amount (${fmtCents(submitCents)}) must match selected invoices (${fmtCents(totalCents)}).`;
  return "Marks the selected invoices paid. The customer gets no message now. After the deposit clears, check for a receipt before you send one.";
}
function SelectedTotal({ orphanId, submitCents, totalCents }) {
  return (
    <div className="rounded-md bg-zinc-50 border-hairline border-zinc-200 px-3 py-2.5 text-ui-body text-zinc-700">
      <div className="font-medium text-zinc-900 u-nums">Selected total: {fmtCents(totalCents)}</div>
      <div>{footerHintText({ orphanId, submitCents, totalCents })}</div>
    </div>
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
  const [results, setResults] = useState([]); const [loading, setLoading] = useState(false); const [failed, setFailed] = useState(false);
  useEffect(() => {
    // New text shows no rows until its own search answers.
    setResults([]); setFailed(false);
    if (!open || customer || query.trim().length < 2) { setLoading(false); return undefined; }
    let alive = true; setLoading(true);
    const t = setTimeout(() => {
      adminFetch(`/admin/invoices/customers/search?q=${encodeURIComponent(query.trim())}`)
        .then((d) => { if (alive) setResults(Array.isArray(d?.customers) ? d.customers : []); })
        .catch(() => { if (alive) setFailed(true); })
        .finally(() => { if (alive) setLoading(false); });
    }, 220);
    return () => { alive = false; clearTimeout(t); };
  }, [open, customer, query, adminFetch]);
  return { results, loading, failed };
}
function resolveOrphanContext(prefill, receivedDate, todayEt) {
  const orphanId = prefill?.orphanId || null; const expectedCents = orphanId ? Number(prefill?.expectedAmountCents || 0) : 0;
  const maxDate = orphanId && prefill?.receivedDate && prefill.receivedDate < todayEt ? prefill.receivedDate : todayEt;
  const banner = expectedCents ? `Matching Capital One mobile deposit (${fmtCents(expectedCents)} on ${formatETDateOnly(prefill.receivedDate || receivedDate, { month: "short", day: "numeric", year: "numeric" })}).` : "";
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
  const submitLabel = dupPrompt ? "Record duplicate anyway" : `Record check (${fmtCents(submitCents || totalCents)})`;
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
      <DialogHeader><DialogTitle>Record paper check</DialogTitle></DialogHeader>
      <DialogBody className="space-y-4 text-ui-body text-zinc-900">
        {banner && <div className="rounded-md bg-zinc-50 border-hairline border-zinc-200 px-3 py-2 text-ui-body text-zinc-800">{banner}</div>}
        {error && <ActionFeedback error>{error}</ActionFeedback>}
        <CustomerInvoiceSection customer={customer} query={query} setQuery={setQuery} search={search} invState={invState} selectedIds={selectedIds} onPickCustomer={(c) => { setCustomer(c); setSelectedIds(new Set()); }} onChangeCustomer={() => { setCustomer(null); setSelectedIds(new Set()); setDupPrompt(false); }} onToggleInvoice={toggleInvoice} saving={saving} />
        <CheckDetailsFields orphanMode={Boolean(orphanId)} checkAmount={checkAmount} onCheckAmount={(v) => { setCheckAmount(v); setDupPrompt(false); }} checkNumber={checkNumber} onCheckNumber={(v) => { setCheckNumber(v); setDupPrompt(false); }} receivedDate={receivedDate} setReceivedDate={setReceivedDate} todayEt={maxDate} photo={photo} onPhotoPick={onPhotoPick} onClearPhoto={() => setPhoto(null)} note={note} setNote={setNote} saving={saving} />
        <SelectedTotal orphanId={orphanId} submitCents={submitCents} totalCents={totalCents} />
      </DialogBody>
      <DialogFooter>
        <Button variant="ghost" onClick={onClose} disabled={saving}>Cancel</Button>
        <Button onClick={submit} disabled={!canSubmit}>{saving ? "Recording…" : submitLabel}</Button>
      </DialogFooter>
    </Dialog>
  );
}
