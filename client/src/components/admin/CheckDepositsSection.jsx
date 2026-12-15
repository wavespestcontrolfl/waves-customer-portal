import { useState, useEffect, useCallback, useRef } from "react";
import { ChevronDown, ChevronUp, Image as ImageIcon } from "lucide-react";
import { ActionFeedback, Badge, Button, Card, Dialog, DialogBody, DialogTitle, Select } from "../ui";
import { getAdminUser } from "../../lib/adminAuth";
import RecordCheckDepositModal from "./RecordCheckDepositModal";

function fmtCents(cents) { return `$${(Number(cents || 0) / 100).toFixed(2)}`; }
function checkStatusBadge(status) {
  if (status === "deposited") return { tone: "strong", label: "Deposited" };
  if (status === "voided") return { tone: "neutral", label: "Voided" };
  return { tone: "warn", label: "Received" };
}
function CheckPhotoDialog({ check, adminFetch, onClose }) {
  const [url, setUrl] = useState(""); const [loading, setLoading] = useState(true); const [error, setError] = useState("");
  useEffect(() => {
    if (!check?.id) return undefined;
    let alive = true; setUrl(""); setLoading(true); setError("");
    adminFetch(`/admin/invoices/check-deposits/${encodeURIComponent(check.id)}/photo-url`)
      .then((d) => { if (alive) setUrl(d?.url || ""); })
      .catch((err) => { if (alive) setError(err.message || "Could not load check photo."); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; setUrl(""); };
  }, [check, adminFetch]);
  if (!check) return null;
  const label = [check.customer_name || "Paper check", check.check_number ? `#${check.check_number}` : null, fmtCents(check.amount_cents)].filter(Boolean).join(" · ");
  return (
    <Dialog open={true} onClose={onClose} layer={410}>
      <DialogBody className="space-y-3 text-ui-body text-zinc-900">
        <DialogTitle>{label}</DialogTitle>
        {loading && <div className="text-ink-secondary">Loading private check photo…</div>}
        {error && <ActionFeedback error>{error}</ActionFeedback>}
        {url && <img src={url} alt={`Front of check ${check.check_number || ""}`.trim()} className="w-full max-h-[65vh] object-contain rounded-md border-hairline border-zinc-200 bg-zinc-50" />}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-1"><span className="text-ui-meta text-ink-secondary">Private admin view · temporary link expires in 60 seconds.</span><Button type="button" variant="secondary" onClick={onClose}>Close</Button></div>
      </DialogBody>
    </Dialog>
  );
}
function OrphanCheckDepositsCard({ orphans, busyId, choice, setChoice, onStartRecord, onDismiss, isMobile }) {
  if (!orphans.length) return null;
  const pending = busyId !== null;
  return (
    <Card data-testid="orphan-check-deposits-card" className="p-4 mb-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2 mb-3">
        <div className="text-ui-field font-medium text-zinc-900">Unmatched bank check deposits ({orphans.length})</div>
        <div className="text-ui-body text-ink-secondary">Capital One mobile deposits with open invoice matches. Pick the invoice before recording.</div>
      </div>
      {orphans.map((o) => {
        const candidates = Array.isArray(o.candidates) ? o.candidates : [];
        const pickedId = choice[o.id] || "";
        const picked = candidates.find((c) => c.invoice_id === pickedId) || null;
        return (
          <div key={o.id} className={`grid gap-3 items-center py-3 border-t border-zinc-200 ${isMobile ? "grid-cols-1" : "grid-cols-[minmax(0,1.2fr)_minmax(0,1.6fr)_auto]"}`}>
            <div className="min-w-0">
              <div className="font-medium text-zinc-900 u-nums">{fmtCents(o.amount_cents)} · {o.txn_date || "Recent deposit"}</div>
              <div className="text-ui-meta text-ink-secondary break-words">{o.description || "Mobile Deposit"}{o.account_label ? ` · ${o.account_label}` : ""}</div>
            </div>
            <div className="min-w-0">
              <Select aria-label={`Select invoice for ${fmtCents(o.amount_cents)} bank deposit`} value={pickedId} onChange={(e) => setChoice((prev) => ({ ...prev, [o.id]: e.target.value }))} disabled={pending}>
                <option value="">Choose an invoice…</option>
                {candidates.map((c) => <option key={c.invoice_id} value={c.invoice_id}>{c.invoice_number} — {c.customer_name || "Customer"} ({fmtCents(c.amount_due_cents)})</option>)}
              </Select>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button type="button" variant="primary" disabled={pending || !picked} onClick={() => picked && onStartRecord({ orphanId: o.id, expectedAmountCents: o.amount_cents, customerId: picked.customer_id, customerName: picked.customer_name, invoiceIds: [picked.invoice_id], receivedDate: o.txn_date })}>Record check</Button>
              <Button type="button" variant="secondary" disabled={pending} onClick={() => onDismiss(o)}>{busyId === o.id ? "Dismissing…" : "Dismiss"}</Button>
            </div>
          </div>
        );
      })}
    </Card>
  );
}
function RecentCheckDepositsCard({ checks, expanded, onToggle, onViewPhoto, isMobile }) {
  if (!checks.length) return null;
  const awaiting = checks.filter((c) => c.status === "received").length;
  const deposited = checks.filter((c) => c.status === "deposited").length;
  return (
    <Card data-testid="recent-check-deposits-card" className="p-4 mb-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2 min-w-0">
          <span className="text-ui-field font-medium text-zinc-900">Paper checks ({checks.length})</span>
          {awaiting > 0 && <Badge tone="warn">{awaiting} awaiting Capital One deposit</Badge>}
          {deposited > 0 && <Badge tone="neutral">{deposited} deposited</Badge>}
        </div>
        <Button type="button" variant="secondary" onClick={onToggle}>{expanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}<span>{expanded ? "Hide list" : "Show list"}</span></Button>
      </div>
      {expanded && (
        <div className="mt-3 divide-y divide-zinc-200 border-t border-zinc-200">
          {checks.map((c) => {
            const invNums = (c.invoices || []).map((i) => i.invoice_number).filter(Boolean).join(", ");
            const badge = checkStatusBadge(c.status);
            return (
              <div key={c.id} className={`grid gap-2.5 items-center py-3 ${isMobile ? "grid-cols-1" : "grid-cols-[minmax(0,1.5fr)_minmax(0,1.2fr)_auto]"}`}>
                <div className="min-w-0">
                  <div className="font-medium text-zinc-900 break-words">{c.customer_name || "Paper check"}{c.check_number ? ` · #${c.check_number}` : ""} · <span className="u-nums">{fmtCents(c.amount_cents)}</span></div>
                  <div className="text-ui-meta text-ink-secondary break-words">{invNums || "Linked invoice"} · Received {c.received_date}{c.status === "deposited" && c.deposit_txn_date ? ` · Deposited ${c.deposit_txn_date}` : ""}</div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge tone={badge.tone}>{badge.label}</Badge>
                  {c.notes && <span className="text-ui-meta text-ink-secondary break-words">{c.notes}</span>}
                </div>
                <div className="flex items-center gap-2">
                  {c.has_photo && <Button type="button" variant="secondary" onClick={() => onViewPhoto(c)}><ImageIcon className="w-4 h-4" /><span>View photo</span></Button>}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </Card>
  );
}
export default function CheckDepositsSection({ adminFetch, adminUpload, showToast, onRefresh, modalOpen = false, onCloseModal, refreshKey = 0, isMobile }) {
  const isAdmin = getAdminUser()?.role === "admin";
  const busyRef = useRef(false);
  const [checks, setChecks] = useState([]); const [orphans, setOrphans] = useState([]);
  const [error, setError] = useState(""); const [choice, setChoice] = useState({});
  const [busyId, setBusyId] = useState(null); const [expanded, setExpanded] = useState(true);
  const [photoCheck, setPhotoCheck] = useState(null); const [orphanPrefill, setOrphanPrefill] = useState(null);
  const load = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const data = await adminFetch("/admin/invoices/check-deposits?limit=50");
      const nextChecks = Array.isArray(data?.checks) ? data.checks : [];
      setChecks(nextChecks); setOrphans(Array.isArray(data?.orphans) ? data.orphans : []);
      setExpanded(nextChecks.some((c) => c.status === "received")); setError("");
    } catch (err) {
      if (err?.status !== 404 && err?.status !== 403) setError(err.message || "Could not load paper checks.");
      setChecks([]); setOrphans([]);
    }
  }, [adminFetch, isAdmin]);
  useEffect(() => { load(); }, [load, refreshKey]);
  if (!isAdmin) return null;
  const dismissOrphan = async (o) => {
    if (busyRef.current || !window.confirm(`Dismiss the ${fmtCents(o.amount_cents)} unmatched bank check deposit card? No invoices or bank rows will change.`)) return;
    busyRef.current = true; setBusyId(o.id);
    try {
      await adminFetch(`/admin/invoices/check-deposits/orphans/${encodeURIComponent(o.id)}/dismiss`, { method: "POST" });
      showToast?.("Unmatched check deposit card dismissed."); await load(); onRefresh?.();
    } catch (err) { showToast?.(err.message || "Could not dismiss unmatched check deposit.", "error"); await load(); }
    finally { busyRef.current = false; setBusyId(null); }
  };
  const closeDialog = () => { setOrphanPrefill(null); onCloseModal?.(); };
  return (
    <>
      {error && <ActionFeedback error className="mb-5">{error}</ActionFeedback>}
      <OrphanCheckDepositsCard orphans={orphans} busyId={busyId} choice={choice} setChoice={setChoice} onStartRecord={setOrphanPrefill} onDismiss={dismissOrphan} isMobile={isMobile} />
      <RecentCheckDepositsCard checks={checks} expanded={expanded} onToggle={() => setExpanded((e) => !e)} onViewPhoto={setPhotoCheck} isMobile={isMobile} />
      <CheckPhotoDialog check={photoCheck} adminFetch={adminFetch} onClose={() => setPhotoCheck(null)} />
      <RecordCheckDepositModal open={Boolean(modalOpen || orphanPrefill)} initialPrefill={orphanPrefill} adminFetch={adminFetch} adminUpload={adminUpload} onClose={closeDialog} onRecorded={(check) => { const count = check?.invoices?.length || 1; showToast?.(`Paper check recorded (${count} invoice${count === 1 ? "" : "s"} marked paid; no customer message sent).`); load(); onRefresh?.(); }} />
    </>
  );
}
