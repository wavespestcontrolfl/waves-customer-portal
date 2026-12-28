// admin-ui-standard: v1
import { useState, useEffect, useCallback, useRef } from "react";
import { Image as ImageIcon } from "lucide-react";
import { ActionFeedback, Badge, Button, DialogHeader, Card, Dialog, DialogBody, DialogTitle, Select, useConfirmDialog } from "../ui";
import { getAdminUser } from "../../lib/adminAuth";
import { fmtMoney } from "../../lib/money";
import { formatETDateOnly } from "../../lib/timezone";
import RecordCheckDepositModal from "./RecordCheckDepositModal";

function fmtCents(cents) { return fmtMoney(Number(cents || 0) / 100); }
function shortDate(day) { return formatETDateOnly(day, { month: "short", day: "numeric", year: "numeric" }); }
function checkStatusBadge(status) {
  if (status === "deposited") return { tone: "neutral", label: "Deposited" };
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
      <DialogHeader onClose={onClose}><DialogTitle>{label}</DialogTitle></DialogHeader>
      <DialogBody className="space-y-3 text-ui-body text-zinc-900">
        {loading && <div className="text-ink-secondary">Loading photo…</div>}
        {error && <ActionFeedback error>{error}</ActionFeedback>}
        {url && <img src={url} alt={`Front of check ${check.check_number || ""}`.trim()} className="w-full max-h-[65vh] object-contain rounded-md border-hairline border-zinc-200 bg-zinc-50" />}
      </DialogBody>
    </Dialog>
  );
}
// A question ("which check is this?") lists checks already marked paid, told apart by number and date; the other rows list open invoices.
const candidateDetail = (c) => (c.check_deposit_ids ? [c.check_number && `#${c.check_number}`, formatETDateOnly(c.received_date, { month: "short", day: "numeric" })].filter(Boolean).map((part) => `, ${part}`).join("") : ` (${fmtCents(c.amount_due_cents)})`);
const candidateKey = (c) => (c.check_deposit_ids ? c.check_deposit_ids.join("+") : c.invoice_id);
function OrphanCheckDepositsCard({ orphans, busyId, choice, setChoice, onStartRecord, onMatch, onDismiss, isMobile }) {
  if (!orphans.length) return null;
  const pending = busyId !== null;
  return (
    <Card data-testid="orphan-check-deposits-card" className="p-4 mb-5">
      <div className="mb-3 text-ui-field font-medium text-zinc-900">Unmatched bank check deposits ({orphans.length})</div>
      {orphans.map((o) => {
        const candidates = Array.isArray(o.candidates) ? o.candidates : []; const pickedId = choice[o.id] || ""; const picked = candidates.find((c) => candidateKey(c) === pickedId) || null;
        const isQuestion = candidates.some((c) => c.check_deposit_ids);
        const submit = () => (isQuestion ? onMatch(o, picked) : onStartRecord({ orphanId: o.id, expectedAmountCents: o.amount_cents, customerId: picked.customer_id, customerName: picked.customer_name, invoiceIds: [picked.invoice_id], receivedDate: o.txn_date }));
        return (
          <div key={o.id} className={`grid gap-3 items-center py-3 border-t border-zinc-200 ${isMobile ? "grid-cols-1" : "grid-cols-[minmax(0,1.2fr)_minmax(0,1.6fr)_auto]"}`}>
            <div className="min-w-0"><div className="font-medium text-zinc-900 u-nums">{fmtCents(o.amount_cents)} · {shortDate(o.txn_date) || "Recent deposit"}</div><div className="text-ui-meta text-ink-secondary break-words">{o.description || "Mobile Deposit"}{o.account_label ? ` · ${o.account_label}` : ""}</div></div>
            <div className="min-w-0">
              <Select aria-label={`Select ${isQuestion ? "check" : "invoice"} for ${fmtCents(o.amount_cents)} bank deposit`} value={pickedId} onChange={(e) => setChoice((prev) => ({ ...prev, [o.id]: e.target.value }))} disabled={pending}>
                <option value="">{isQuestion ? "Which check is this?" : "Choose an invoice…"}</option>
                {candidates.map((c) => <option key={candidateKey(c)} value={candidateKey(c)}>{c.invoice_number} — {c.customer_name || "Customer"}{candidateDetail(c)}</option>)}
              </Select>
            </div>
            <div className="grid grid-cols-2 gap-2"><Button variant="ghost" className="w-full" disabled={pending} onClick={() => onDismiss(o)}>Dismiss</Button><Button className="w-full" disabled={pending || !picked} onClick={() => picked && submit()}>{isQuestion ? "Match" : "Record check"}</Button></div>
          </div>
        );
      })}
    </Card>
  );
}
// The newest few, and every check the bank has not reported yet.
const CHECKS_SHOWN = 3;
function RecentCheckDepositsCard({ checks, onViewPhoto, isMobile }) {
  const [showAll, setShowAll] = useState(false);
  if (!checks.length) return null;
  const shown = checks.filter((c, i) => showAll || i < CHECKS_SHOWN || c.status === "received");
  const awaiting = checks.filter((c) => c.status === "received").length;
  return (
    <Card data-testid="recent-check-deposits-card" className="px-4 py-1 mb-5">
      <div className="flex min-h-11 flex-wrap items-center gap-2"><span className="text-ui-field font-medium text-zinc-900">Paper checks ({checks.length})</span>{awaiting > 0 && <Badge tone="warn">{awaiting} awaiting deposit</Badge>}</div>
      <div className="divide-y divide-zinc-200 border-t border-zinc-200">
        {shown.map((c) => {
          const invNums = (c.invoices || []).map((i) => i.invoice_number).filter(Boolean).join(", "); const badge = checkStatusBadge(c.status);
          return (
            <div key={c.id} className={`grid gap-2.5 items-center py-3 ${isMobile ? "grid-cols-1" : "grid-cols-[minmax(0,1.5fr)_minmax(0,1.2fr)_auto]"}`}>
              <div className="min-w-0"><div className="font-medium text-zinc-900 break-words">{c.customer_name || "Paper check"}{c.check_number ? ` · #${c.check_number}` : ""} · <span className="u-nums">{fmtCents(c.amount_cents)}</span></div><div className="text-ui-meta text-ink-secondary break-words">{invNums || "Linked invoice"} · Received {shortDate(c.received_date)}{c.status === "deposited" && c.deposit_txn_date ? ` · Deposited ${shortDate(c.deposit_txn_date)}` : ""}</div></div>
              <div className="flex flex-wrap items-center gap-2"><Badge tone={badge.tone}>{badge.label}</Badge>{c.notes && <span className="text-ui-meta text-ink-secondary break-words">{c.notes}</span>}</div>
              {c.has_photo && <Button className="w-full gap-2 md:w-auto" onClick={() => onViewPhoto(c)}><ImageIcon size={18} strokeWidth={1.8} aria-hidden />View photo</Button>}
            </div>
          );
        })}
      </div>
      {shown.length < checks.length && <div className="py-2 text-center"><Button variant="ghost" onClick={() => setShowAll(true)}>Load</Button></div>}
    </Card>
  );
}
// Deposits waiting for a person show on All, recorded checks on Paid. It stays mounted on every section, because it holds the Record check window.
export default function CheckDepositsSection({ section, adminFetch, adminUpload, showToast, onRefresh, modalOpen = false, onCloseModal, refreshKey = 0, isMobile }) {
  const isAdmin = getAdminUser()?.role === "admin";
  const [confirm, confirmDialog] = useConfirmDialog();
  const busyRef = useRef(false);
  const [checks, setChecks] = useState([]); const [orphans, setOrphans] = useState([]);
  const [error, setError] = useState(""); const [choice, setChoice] = useState({});
  const [busyId, setBusyId] = useState(null);
  const [photoCheck, setPhotoCheck] = useState(null); const [orphanPrefill, setOrphanPrefill] = useState(null);
  const load = useCallback(async () => {
    if (!isAdmin) return;
    try {
      const data = await adminFetch("/admin/invoices/check-deposits?limit=50");
      setChecks(Array.isArray(data?.checks) ? data.checks : []); setOrphans(Array.isArray(data?.orphans) ? data.orphans : []);
      setError("");
    } catch (err) {
      if (err?.status !== 404 && err?.status !== 403) setError(err.message || "Could not load paper checks.");
      setChecks([]); setOrphans([]);
    }
  }, [adminFetch, isAdmin]);
  useEffect(() => { load(); }, [load, refreshKey]);
  if (!isAdmin) return null;
  const dismissOrphan = async (o) => {
    if (busyRef.current) return;
    const shown = (o.candidates || []).flatMap((c) => c.check_deposit_ids || []);
    const ask = shown.length ? `Is the ${fmtCents(o.amount_cents)} deposit none of these checks? They will not be offered for it again.` : `Dismiss the ${fmtCents(o.amount_cents)} deposit? No invoice or bank record changes.`;
    if (!(await confirm(ask, { confirmLabel: shown.length ? "None of these" : "Dismiss" })) || busyRef.current) return;
    busyRef.current = true; setBusyId(o.id);
    try {
      await adminFetch(`/admin/invoices/check-deposits/orphans/${encodeURIComponent(o.id)}/dismiss`, { method: "POST", body: JSON.stringify({ checkDepositIds: shown }) });
      showToast?.("Deposit dismissed."); await load(); onRefresh?.();
    } catch (err) { showToast?.(err.message || "Could not dismiss unmatched check deposit.", "error"); await load(); }
    finally { busyRef.current = false; setBusyId(null); }
  };
  const matchOrphan = async (o, picked) => {
    if (busyRef.current) return;
    busyRef.current = true; setBusyId(o.id);
    try {
      await adminFetch(`/admin/invoices/check-deposits/orphans/${encodeURIComponent(o.id)}/match`, { method: "POST", body: JSON.stringify({ checkDepositIds: picked.check_deposit_ids }) });
      showToast?.("Deposit matched to the check.");
    } catch (err) { showToast?.(err.message || "Could not match the deposit.", "error"); }
    finally { await load(); busyRef.current = false; setBusyId(null); }
  };
  const closeDialog = () => { setOrphanPrefill(null); onCloseModal?.(); };
  return (
    <>
      {confirmDialog}
      {error && (section === "all" || section === "paid") && <ActionFeedback error onRetry={load} className="mb-5">{error}</ActionFeedback>}
      {section === "all" && <OrphanCheckDepositsCard orphans={orphans} busyId={busyId} choice={choice} setChoice={setChoice} onStartRecord={setOrphanPrefill} onMatch={matchOrphan} onDismiss={dismissOrphan} isMobile={isMobile} />}
      {section === "paid" && <RecentCheckDepositsCard checks={checks} onViewPhoto={setPhotoCheck} isMobile={isMobile} />}
      <CheckPhotoDialog check={photoCheck} adminFetch={adminFetch} onClose={() => setPhotoCheck(null)} />
      <RecordCheckDepositModal open={Boolean(modalOpen || orphanPrefill)} initialPrefill={orphanPrefill} adminFetch={adminFetch} adminUpload={adminUpload} onClose={closeDialog} onRecorded={(check) => { const count = check?.invoices?.length || 1; showToast?.(`Paper check recorded (${count} invoice${count === 1 ? "" : "s"} marked paid; no customer message sent).`); load(); onRefresh?.(); }} />
    </>
  );
}
