// admin-ui-standard: v1
/**
 * Payers (Bill-To accounts) management.
 *
 * A payer is a reusable third-party Bill-To: a builder/GC, property manager,
 * realtor, HOA, etc. who pays for a customer's service. Assign a payer as a
 * customer's default (Customer 360) or per-job (Edit appointment). Invoices
 * then route to the payer's AP inbox with a proper bill-to block.
 *
 * Tier 1 V2 surface — components/ui + Tailwind zinc.
 */

import { useAdminDialogs } from "../../hooks/useAdminDialogs";
import { useUnsavedLeaveGuard } from "../../hooks/useUnsavedLeaveGuard";
import { useState, useEffect, useCallback, useRef } from "react";
import { BarChart3, Building2, ChevronRight, Plus, Search } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import {
  MoneyHeader,
  MoneyHelpNote,
  MoneySectionCard,
} from "../../components/admin/MoneyLayout";
import {
  Button,
  Input,
  Select,
  Textarea,
  Badge,
  ActionFeedback,
  Checkbox,
  Field,
  UiSurface,
  Dialog,
  DialogHeader,
  DialogTitle,
  DialogBody,
  DialogFooter,
} from "../../components/ui";
import { adminFetch } from "../../lib/adminFetch";
import PayerDetailSheet from "./PayerDetailSheet";
import PayerArAgingDialog from "./PayerArAgingDialog";

const TERMS = [
  { value: "due_on_receipt", label: "Due on receipt" },
  { value: "net15", label: "Net 15" },
  { value: "net30", label: "Net 30" },
  { value: "net60", label: "Net 60" },
];

const EMPTY = {
  display_name: "",
  company_name: "",
  ap_email: "",
  ap_phone: "",
  billing_address_line1: "",
  billing_city: "",
  billing_state: "",
  billing_zip: "",
  payment_terms: "due_on_receipt",
  requires_po: false,
  tax_exempt: false,
  tax_exempt_cert: "",
  notes: "",
  active: true,
};

const FORM_FIELDS = Object.keys(EMPTY);
const BOOLEAN_FIELDS = new Set(["requires_po", "tax_exempt", "active"]);

// An edit sends only the fields staff changed, so a form opened before someone
// else's change cannot write the old values back (Active above all: it decides
// who is billed).
function changedPayerFields(current, initial) {
  const changed = FORM_FIELDS.filter((key) => (BOOLEAN_FIELDS.has(key)
    ? Boolean(current[key]) !== Boolean(initial[key])
    : (current[key] ?? "") !== (initial[key] ?? "")));
  return Object.fromEntries(changed.map((key) => [key, current[key]]));
}

function isPayerFormDirty(current, initial) {
  return Object.keys(changedPayerFields(current, initial)).length > 0;
}

function activeChangeAsk(form) {
  const name = form.display_name.trim();
  return form.active
    ? [`Turn on ${name}? Invoices for customers and jobs set to this payer will go to it again.`, { confirmLabel: "Turn on payer" }]
    : [`Turn off ${name}? Invoices for customers and jobs set to this payer will go to the homeowner.`, { confirmLabel: "Turn off payer" }];
}

function termLabel(value) {
  return TERMS.find((t) => t.value === value)?.label || value || "—";
}

function PayerList({ payers, loading, loadError, load, search, openStatements, openEdit }) {
  return (
    <MoneySectionCard
      title="Third-party payers"
      right={
        !loadError && (!loading || payers.length > 0)
          ? `${payers.length} ${payers.length === 1 ? "result" : "results"}`
          : undefined
      }
    >
      {loading && payers.length === 0 ? (
        <div role="status" className="money-card-section-pad text-center text-ink-secondary min-h-[160px] flex items-center justify-center">
          Loading…
        </div>
      ) : loadError ? (
        <div className="money-card-section-pad">
          <ActionFeedback error onRetry={load}>{loadError}</ActionFeedback>
        </div>
      ) : payers.length === 0 ? (
        <div className="money-card-section-pad text-center text-ink-secondary py-6">
          {search.trim() ? "No payers match your search." : "No payers yet. Create one to bill a third party."}
        </div>
      ) : (
        payers.map((p) => (
          <article key={p.id} className="money-payer-row">
            <div className="money-identity">
              <div className="money-payer-head">
                <button
                  type="button"
                  className="money-payer-name u-focus-ring"
                  onClick={(event) => openStatements(p, event)}
                >
                  {p.display_name}
                </button>
                {p.active ? (
                  <span className="money-status-active">Active</span>
                ) : (
                  <Badge tone="neutral">Inactive</Badge>
                )}
              </div>
              {p.company_name && p.company_name !== p.display_name && (
                <div className="money-subline">{p.company_name}</div>
              )}
              <div className="money-subline">{p.ap_email || "—"}</div>
            </div>
            <div className="money-payer-terms">
              {termLabel(p.payment_terms)} · {p.requires_po ? "PO required" : "PO optional"}
            </div>
            <div className="money-row-actions">
              <button
                type="button"
                className="money-link-btn u-focus-ring"
                aria-label={`Statements for ${p.display_name}`}
                onClick={(event) => openStatements(p, event)}
              >
                <span>Statements</span>
                <ChevronRight size={15} strokeWidth={1.9} aria-hidden="true" />
              </button>
              <Button
                aria-label={`Edit ${p.display_name}`}
                onClick={(event) => {
                  event.currentTarget.focus({ preventScroll: true });
                  openEdit(p);
                }}
              >
                Edit
              </Button>
            </div>
          </article>
        ))
      )}
    </MoneySectionCard>
  );
}

export default function PayersPage() {
  const [payers, setPayers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [detailError, setDetailError] = useState("");
  const [search, setSearch] = useState("");
  const [editing, setEditing] = useState(null); // payer object, {} for new, or null
  const [form, setForm] = useState(EMPTY);
  const { ask, dialog } = useAdminDialogs(form);
  const initialFormRef = useRef(EMPTY);
  const [saving, setSaving] = useState(false);
  const [nameMissing, setNameMissing] = useState(false);
  const nameInputRef = useRef(null);
  const savingRef = useRef(false);
  const loadVersion = useRef(0);
  const detailVersion = useRef(0);
  const mountedRef = useRef(true);
  const [error, setError] = useState("");
  const [detailPayer, setDetailPayer] = useState(null); // open the statements/AR sheet
  const [arOpen, setArOpen] = useState(false); // cross-payer AR aging dialog
  const arTriggerRef = useRef(null);
  const [searchParams, setSearchParams] = useSearchParams();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const load = useCallback(async () => {
    const version = ++loadVersion.current;
    setLoading(true);
    setLoadError("");
    try {
      const params = new URLSearchParams();
      if (search.trim()) params.set("search", search.trim());
      // Inactive payers load too (listed after active ones), so search finds a
      // payer that a "deactivated payer already uses this AP email" refusal names.
      params.set("includeInactive", "true");
      const r = await adminFetch(`/admin/payers?${params.toString()}`);
      const data = await r.json().catch(() => null);
      if (version !== loadVersion.current) return;
      if (!r.ok) throw new Error(data?.error || `HTTP ${r.status}`);
      if (!Array.isArray(data?.payers)) throw new Error("Could not load payers.");
      setPayers(data.payers);
    } catch (err) {
      if (version === loadVersion.current) setLoadError(err.message || "Could not load payers.");
    } finally {
      if (version === loadVersion.current) setLoading(false);
    }
  }, [search]);

  useEffect(() => {
    const t = setTimeout(load, 200);
    return () => {
      clearTimeout(t);
      loadVersion.current += 1;
    };
  }, [load]);

  function openNew(event) {
    event.currentTarget.focus({ preventScroll: true });
    detailVersion.current += 1;
    setDetailError("");
    initialFormRef.current = EMPTY;
    setForm(EMPTY);
    setEditing({});
    setError("");
    setNameMissing(false);
  }

  function openEdit(p) {
    detailVersion.current += 1;
    setDetailError("");
    // Blank database values (null) become the empty defaults, so every input
    // stays controlled and an untouched field never reads as changed.
    const initial = Object.fromEntries(FORM_FIELDS.map((key) => [key, p[key] ?? EMPTY[key]]));
    initialFormRef.current = initial;
    setForm(initial);
    setEditing(p);
    setError("");
    setNameMissing(false);
  }

  function openStatements(p, event) {
    event.currentTarget.focus({ preventScroll: true });
    detailVersion.current += 1;
    setDetailError("");
    setDetailPayer(p);
  }

  function openUnpaidStatements(event) {
    arTriggerRef.current = event.currentTarget;
    event.currentTarget.focus({ preventScroll: true });
    detailVersion.current += 1;
    setDetailError("");
    setArOpen(true);
  }

  const set = (k, v) => setForm((f) => ({ ...f, [k]: v }));

  // Open a payer's statements/AR sheet from the AR worklist (which only has an
  // id). Use the loaded row if present; otherwise fetch it (it may be filtered
  // out of the current list, e.g. inactive).
  async function openDetailById(rawId) {
    const version = ++detailVersion.current;
    setDetailError("");
    setArOpen(false);
    // A deep-link id arrives as text; the list holds numbers.
    const found = payers.find((p) => String(p.id) === String(rawId));
    if (found) {
      // The selected worklist button is about to unmount. The sheet returns
      // focus to the directory's persistent AR opener after this handoff.
      arTriggerRef.current?.focus({ preventScroll: true });
      setDetailPayer(found);
      return;
    }
    try {
      const id = encodeURIComponent(rawId);
      const r = await adminFetch(`/admin/payers/${id}`);
      const d = await r.json().catch(() => null);
      if (!mountedRef.current || version !== detailVersion.current) return;
      if (!r.ok || !d?.payer) throw new Error("Could not open payer details. Try selecting the payer again.");
      arTriggerRef.current?.focus({ preventScroll: true });
      setDetailPayer(d.payer);
    } catch {
      if (mountedRef.current && version === detailVersion.current) {
        setDetailError("Could not open payer details. Try selecting the payer again.");
      }
    }
  }

  // Deep link from an invoice row: /admin/payers?payer=<id> opens that payer's
  // sheet, then drops the param so refresh or Back does not reopen it. Keyed on
  // the param, so a link followed while this page is open works too.
  const linkedPayerId = searchParams.get("payer");
  useEffect(() => {
    if (!linkedPayerId) return;
    openDetailById(linkedPayerId);
    const next = new URLSearchParams(searchParams);
    next.delete("payer");
    setSearchParams(next, { replace: true });
  }, [linkedPayerId]);

  async function save() {
    if (savingRef.current) return;
    if (!form.display_name.trim()) {
      setNameMissing(true);
      nameInputRef.current?.focus();
      return;
    }
    const isNew = !editing?.id;
    const [path, method, body] = isNew
      ? ["/admin/payers", "POST", form]
      : [`/admin/payers/${editing.id}`, "PUT", changedPayerFields(form, initialFormRef.current)];
    if (!isNew && "active" in body && !(await ask(...activeChangeAsk(form)))) return;
    savingRef.current = true;
    setSaving(true);
    setError("");
    try {
      const r = await adminFetch(path, { method, body });
      const data = await r.json().catch(() => null);
      if (!r.ok) {
        setError(data?.error || "Could not save payer.");
        return;
      }
      setEditing(null);
      await load();
    } catch {
      setError("Could not save payer.");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  useUnsavedLeaveGuard(Boolean(editing) && isPayerFormDirty(form, initialFormRef.current), "Leave with unsaved payer changes?");

  const closeEditor = async () => {
    if (savingRef.current) return;
    if (isPayerFormDirty(form, initialFormRef.current) && !(await ask("Discard unsaved payer changes?", { confirmLabel: "Discard changes" }))) {
      return;
    }
    setEditing(null);
  };

  return (
    <UiSurface density="comfortable" className="money-page max-w-[1300px] mx-auto">
      {dialog}
      <MoneyHeader
        title="Payers"
        icon={Building2}
        right={
          <Button variant="primary" onClick={openNew}>
            <Plus size={17} strokeWidth={2} aria-hidden="true" />
            New payer
          </Button>
        }
      />

      <div className="money-payers-tools">
        <label className="money-search-wrap">
          <span className="sr-only">Search payers</span>
          <Search size={17} strokeWidth={1.9} className="money-search-icon" aria-hidden="true" />
          <Input className="money-search-input" value={search} onChange={(e) => setSearch(e.target.value)} />
        </label>
        <Button
          className="money-payers-unpaid"
          onClick={openUnpaidStatements}
        >
          Unpaid statements
          <BarChart3 size={16} strokeWidth={1.9} aria-hidden="true" />
        </Button>
      </div>
      {detailError && <ActionFeedback error className="mb-4">{detailError}</ActionFeedback>}
      {loading && payers.length > 0 && <ActionFeedback className="mb-3">Refreshing payers…</ActionFeedback>}

      <PayerList payers={payers} loading={loading} loadError={loadError} load={load}
        search={search} openStatements={openStatements} openEdit={openEdit} />

      <MoneyHelpNote>
        Assign a payer on the customer profile or on a single job.
      </MoneyHelpNote>

      {editing && (
        <Dialog open onClose={closeEditor}>
          <DialogHeader>
            <DialogTitle>{editing.id ? "Edit payer" : "New payer"}</DialogTitle>
          </DialogHeader>
          <DialogBody>
          <fieldset disabled={saving} className="min-w-0 m-0 p-0 border-0 space-y-3">
            <Field label="Payer name" required error={nameMissing && "Payer name is required."}>
              <Input
                ref={nameInputRef}
                value={form.display_name}
                onChange={(e) => { set("display_name", e.target.value); setNameMissing(false); }}
                placeholder="e.g. Homes by West Bay"
              />
            </Field>
            <Field label="Company name (shown as Bill-To on the invoice)">
              <Input
                value={form.company_name}
                onChange={(e) => set("company_name", e.target.value)}
              />
            </Field>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="AP email (where invoices go)">
                <Input
                  type="email"
                  value={form.ap_email}
                  onChange={(e) => set("ap_email", e.target.value)}
                  placeholder="ap@example.com"
                />
              </Field>
              <Field label="AP phone">
                <Input
                  type="tel"
                  value={form.ap_phone}
                  onChange={(e) => set("ap_phone", e.target.value)}
                />
              </Field>
            </div>
            <Field label="Billing address">
              <Input
                value={form.billing_address_line1}
                onChange={(e) => set("billing_address_line1", e.target.value)}
                placeholder="Street"
              />
            </Field>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <Field label="City">
                <Input
                  value={form.billing_city}
                  onChange={(e) => set("billing_city", e.target.value)}
                />
              </Field>
              <Field label="State">
                <Input
                  value={form.billing_state}
                  onChange={(e) => set("billing_state", e.target.value)}
                  maxLength={2}
                />
              </Field>
              <Field label="ZIP">
                <Input
                  value={form.billing_zip}
                  onChange={(e) => set("billing_zip", e.target.value)}
                />
              </Field>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <Field label="Payment terms">
                <Select
                  value={form.payment_terms}
                  onChange={(e) => set("payment_terms", e.target.value)}
                >
                  {TERMS.map((t) => (
                    <option key={t.value} value={t.value}>
                      {t.label}
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Tax-exempt certificate #" help={!form.tax_exempt ? "Select Tax-exempt to enter a certificate." : undefined}>
                <Input
                  value={form.tax_exempt_cert}
                  onChange={(e) => set("tax_exempt_cert", e.target.value)}
                  disabled={!form.tax_exempt}
                />
              </Field>
            </div>
            {form.payment_terms !== "due_on_receipt" && (
              <p className="text-ui-caption text-ink-secondary">
                Net terms consolidate this payer&rsquo;s visits onto a monthly
                statement billed to the AP inbox. Open the payer to close, send,
                reconcile, and track AR on its statements.
              </p>
            )}
            <div className="flex flex-col gap-2 pt-1">
                <Checkbox
                  label="Usually needs a PO (advisory — staff are reminded, not blocked)"
                  checked={!!form.requires_po}
                  onChange={(e) => set("requires_po", e.target.checked)}
                />
                <Checkbox
                  label="Tax-exempt (zeroes tax on this payer’s invoices)"
                  checked={!!form.tax_exempt}
                  onChange={(e) => set("tax_exempt", e.target.checked)}
                />
                <Checkbox
                  label="Active"
                  checked={!!form.active}
                  onChange={(e) => set("active", e.target.checked)}
                />
            </div>
            <Field label="Notes">
              <Textarea
                rows={2}
                value={form.notes}
                onChange={(e) => set("notes", e.target.value)}
              />
            </Field>
          </fieldset>
            {error && <ActionFeedback error className="mt-3">{error}</ActionFeedback>}
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" disabled={saving} onClick={closeEditor}>
              Cancel
            </Button>
            <Button onClick={save} loading={saving}>
              Save payer
            </Button>
          </DialogFooter>
        </Dialog>
      )}

      {detailPayer && (
        <PayerDetailSheet
          key={detailPayer.id}
          payer={detailPayer}
          onClose={() => {
            detailVersion.current += 1;
            setDetailPayer(null);
          }}
        />
      )}

      {arOpen && (
        <PayerArAgingDialog
          onClose={() => setArOpen(false)}
          onSelectPayer={openDetailById}
        />
      )}
    </UiSurface>
  );
}
