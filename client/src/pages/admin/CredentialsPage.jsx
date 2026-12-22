// Virginia's admin surface for the business_credentials single source of truth.
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ActionFeedback, Badge, Button, Card, CardBody, Checkbox, Dialog, DialogBody,
  DialogFooter, DialogHeader, DialogTitle, Field, Input, Select, Textarea, UiSurface, useConfirmDialog,
} from "../../components/ui";
import { MobileCreateAction } from "../../components/admin/AdminMobileActionSlot";
import { formatETDate, formatETDateOnly } from "../../lib/timezone";

const API_BASE = import.meta.env.VITE_API_URL || "/api";

// A refused request throws the server's own reason; the status code only when it sent none.
async function adminFetch(path, options = {}) {
  const response = await fetch(`${API_BASE}${path}`, {
    headers: {
      Authorization: `Bearer ${localStorage.getItem("waves_admin_token")}`,
      "Content-Type": "application/json",
      ...options.headers,
    },
    ...options,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `HTTP ${response.status}`);
  return body;
}

const TYPE_LABELS = {
  license: "License",
  insurance: "Insurance",
  certification: "Certification",
  registration: "Registration",
};
const STATUS_LABELS = {
  active: "Active",
  expired: "Expired",
  pending_renewal: "Pending Renewal",
  revoked: "Revoked",
};
const EMPTY_FORM = {
  slug: "", displayName: "", credentialType: "license", issuingAuthority: "",
  credentialNumber: "", holderName: "", issuedDate: "", expirationDate: "",
  status: "active", jurisdictions: "", displayFormatShort: "", displayFormatLong: "",
  displayFormatLegal: "", isPublic: true, sortOrder: 100, notes: "",
};

// `days` is the server's count of Eastern calendar days to the expiry day. A credential is valid through that day (0).
function ExpirationBadge({ days, status }) {
  if (status === "expired") return <Badge tone="alert">Expired</Badge>;
  if (status === "pending_renewal") return <Badge tone="alert">Pending Renewal</Badge>;
  if (status === "revoked") return <Badge tone="neutral">Revoked</Badge>;
  if (days == null) return <Badge tone="strong">Active</Badge>;
  if (days < 0) return <Badge tone="alert">Expired</Badge>;
  if (days === 0) return <Badge tone="alert">Expires today</Badge>;
  if (days <= 60) return <Badge tone="alert">{`Expires in ${days}d`}</Badge>;
  return <Badge tone="strong">Active</Badge>;
}

// Reports and sites find a credential by its slug, so a new one is named after the credential and then never changes.
const slugFromName = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 60);

function CredentialForm({ initial, onSave, onCancel, saving, error }) {
  const [form, setForm] = useState(() => {
    if (!initial) return { ...EMPTY_FORM };
    return {
      ...EMPTY_FORM,
      ...initial,
      jurisdictions: (initial.jurisdictions || []).join(", "),
      issuedDate: initial.issuedDate ? String(initial.issuedDate).slice(0, 10) : "",
      expirationDate: initial.expirationDate ? String(initial.expirationDate).slice(0, 10) : "",
    };
  });
  const [slugTyped, setSlugTyped] = useState(false);
  const set = (key, value) => setForm((current) => ({ ...current, [key]: value }));
  const setName = (value) => setForm((current) => ({ ...current, displayName: value, ...(initial || slugTyped ? {} : { slug: slugFromName(value) }) }));
  const submit = (event) => {
    event.preventDefault();
    const payload = { ...form };
    if (initial) delete payload.slug; // set once at creation; the server ignores it on an edit too
    payload.jurisdictions = form.jurisdictions
      ? form.jurisdictions.split(",").map((item) => item.trim()).filter(Boolean)
      : [];
    const sortOrder = Number(form.sortOrder);
    payload.sortOrder = form.sortOrder === "" || !Number.isFinite(sortOrder) ? 100 : sortOrder;
    if (!payload.issuedDate) payload.issuedDate = null;
    if (!payload.expirationDate) payload.expirationDate = null;
    onSave(payload);
  };

  return <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col">
    <DialogBody className="flex-1 space-y-4">
      <div className="grid gap-4 md:grid-cols-2">
        {initial
          ? <div className="text-ui-body"><div className="font-medium text-zinc-900">Slug</div><div className="break-words text-ink-secondary">{form.slug}</div></div>
          : <Field label="Slug" required><Input value={form.slug} onChange={(event) => { setSlugTyped(true); set("slug", event.target.value); }} placeholder="fdacs_pest_control" /></Field>}
        <Field label="Display Name" required><Input value={form.displayName} onChange={(event) => setName(event.target.value)} placeholder="FDACS Pest Control Operator License" /></Field>
        <Field label="Type" required><Select value={form.credentialType} onChange={(event) => set("credentialType", event.target.value)}>
          {Object.entries(TYPE_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </Select></Field>
        <Field label="Status"><Select value={form.status} onChange={(event) => set("status", event.target.value)}>
          {Object.entries(STATUS_LABELS).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
        </Select></Field>
        <Field label="Issuing Authority"><Input value={form.issuingAuthority} onChange={(event) => set("issuingAuthority", event.target.value)} /></Field>
        <Field label="Credential Number" required><Input value={form.credentialNumber} onChange={(event) => set("credentialNumber", event.target.value)} /></Field>
        <Field label="Holder Name"><Input value={form.holderName} onChange={(event) => set("holderName", event.target.value)} /></Field>
        <Field label="Jurisdictions"><Input value={form.jurisdictions} onChange={(event) => set("jurisdictions", event.target.value)} placeholder="FL, GA" /></Field>
        <Field label="Issued Date"><Input type="date" value={form.issuedDate} onChange={(event) => set("issuedDate", event.target.value)} /></Field>
        <Field label="Expiration Date"><Input type="date" value={form.expirationDate} onChange={(event) => set("expirationDate", event.target.value)} /></Field>
        <Field label="Sort Order"><Input type="number" value={form.sortOrder} onChange={(event) => set("sortOrder", event.target.value)} /></Field>
        <div className="flex items-end"><Checkbox id="credential-public" label="Public (surfaces on customer-facing sites)" checked={form.isPublic} onChange={(event) => set("isPublic", event.target.checked)} /></div>
      </div>
      <Field label="Short Display Format"><Input value={form.displayFormatShort} onChange={(event) => set("displayFormatShort", event.target.value)} placeholder="License #JB351547" /></Field>
      <Field label="Long Display Format"><Input value={form.displayFormatLong} onChange={(event) => set("displayFormatLong", event.target.value)} placeholder="FDACS Pest Control License #JB351547" /></Field>
      <Field label="Legal Display Format (public-facing footers)"><Textarea rows={2} value={form.displayFormatLegal} onChange={(event) => set("displayFormatLegal", event.target.value)} placeholder="Licensed and regulated by the Florida Department of Agriculture and Consumer Services, License #JB351547" /></Field>
      <Field label="Notes (admin-only)"><Textarea rows={2} value={form.notes} onChange={(event) => set("notes", event.target.value)} /></Field>
    </DialogBody>
    {/* Outside the scrolling body: a refused save must show without scrolling past 16 fields on a phone. */}
    {error && <ActionFeedback error className="shrink-0 px-5 py-2">{error}</ActionFeedback>}
    <DialogFooter>
      <Button variant="ghost" onClick={onCancel} disabled={saving}>Cancel</Button>
      <Button type="submit" loading={saving}>{initial ? "Save changes" : "Create credential"}</Button>
    </DialogFooter>
  </form>;
}

export default function CredentialsPage({ embedded = false }) {
  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [actionError, setActionError] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [confirm, confirmDialog] = useConfirmDialog();
  const savePending = useRef(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await adminFetch("/admin/credentials");
      setRows(data.credentials || []);
      setError(null);
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const openForm = (event, row = null) => {
    event.currentTarget.focus({ preventScroll: true });
    setActionError(null);
    setEditing(row);
    setShowForm(true);
  };

  const closeForm = () => {
    if (savePending.current) return;
    setShowForm(false);
    setEditing(null);
    setActionError(null);
  };

  const onSave = async (payload) => {
    if (savePending.current) return;
    savePending.current = true;
    setSaving(true);
    setActionError(null);
    try {
      if (editing) {
        await adminFetch(`/admin/credentials/${editing.id}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
      } else {
        await adminFetch("/admin/credentials", {
          method: "POST",
          body: JSON.stringify(payload),
        });
      }
      setShowForm(false);
      setEditing(null);
      await load();
    } catch (requestError) {
      setActionError(`Save failed: ${requestError.message}`);
    } finally {
      savePending.current = false;
      setSaving(false);
    }
  };

  // Archive and Restore share one path: one request at a time, the failure named above the list.
  const runRowAction = async (row, send, failure) => {
    if (busyId) return;
    setBusyId(row.id);
    setActionError(null);
    try {
      await send();
      await load();
    } catch (requestError) {
      setActionError(`${failure}: ${requestError.message}`);
    } finally {
      setBusyId(null);
    }
  };

  const onArchive = async (row) => {
    // A public, active credential is what customers are shown (the pest license prints on service reports).
    const shown = row.isPublic && row.status === "active";
    const ok = await confirm(
      `Archive "${row.displayName}"?${shown ? " It is public: customers will no longer see it." : ""} You can restore it later.`,
      { title: "Archive credential", confirmLabel: "Archive credential" },
    );
    if (ok) await runRowAction(row, () => adminFetch(`/admin/credentials/${row.id}`, { method: "DELETE" }), "Archive failed");
  };

  const onRestore = (row) => runRowAction(row, () => adminFetch(`/admin/credentials/${row.id}/restore`, { method: "POST" }), "Restore failed");

  const active = rows.filter((row) => !row.archivedAt);
  const archived = rows.filter((row) => row.archivedAt);

  return <UiSurface density="comfortable" className="space-y-5">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 className={embedded ? "text-18 font-medium text-zinc-900" : "text-16 font-medium text-zinc-900"}>Credentials</h2>
      <MobileCreateAction onClick={(event) => openForm(event)}>+ Add Credential</MobileCreateAction>
    </div>
    {error && <ActionFeedback error onRetry={load}>{`Couldn't load credentials: ${error}`}</ActionFeedback>}
    {actionError && !showForm && <ActionFeedback error>{actionError}</ActionFeedback>}
    {loading ? <ActionFeedback className="min-h-20">Loading…</ActionFeedback> : <>
      <div className="flex flex-col gap-3">
        {/* A failed load is not an empty list: the "no credentials" card shows only after a load that worked. */}
        {active.length === 0 ? !error && <Card><CardBody>
          <div className="text-ui-body font-medium text-zinc-900">No credentials yet</div>
          <div className="mt-1 text-ui-caption text-ink-secondary">Tap Add Credential to seed your first one.</div>
        </CardBody></Card> : active.map((row) => <Card key={row.id}><CardBody className="flex flex-wrap items-center gap-3">
          <div className="min-w-0 flex-1 basis-64">
            <div className="flex flex-wrap items-center gap-2"><span className="text-ui-body font-medium text-zinc-900">{row.displayName}</span><ExpirationBadge days={row.daysUntilExpiration} status={row.status} />{!row.isPublic && <Badge tone="neutral">Internal</Badge>}</div>
            <div className="mt-1 break-words text-ui-caption text-ink-secondary u-nums">
              {TYPE_LABELS[row.credentialType] || row.credentialType} · {row.credentialNumber}
              {row.expirationDate ? ` · Expires ${formatETDateOnly(row.expirationDate)}` : ""}
              {row.slug ? ` · ${row.slug}` : ""}
            </div>
          </div>
          <div className="ui-record-actions"><Button onClick={(event) => openForm(event, row)}>Edit</Button><Button variant="ghost" disabled={busyId !== null} onClick={() => onArchive(row)}>Archive</Button></div>
        </CardBody></Card>)}
      </div>
      {archived.length > 0 && <section className="space-y-3" aria-labelledby="archived-credentials-title">
        <h3 id="archived-credentials-title" className="text-14 font-medium text-zinc-900">Archived</h3>
        <div className="flex flex-col gap-3">{archived.map((row) => <Card key={row.id} className="bg-zinc-50"><CardBody className="flex flex-wrap items-center gap-3">
          <div className="min-w-0 flex-1 basis-64">
            <div className="text-ui-body text-zinc-900">{row.displayName}</div>
            <div className="mt-1 break-words text-ui-caption text-ink-secondary u-nums">{row.credentialNumber} · archived {formatETDate(row.archivedAt)}</div>
          </div>
          <Button loading={busyId === row.id} disabled={busyId !== null} onClick={() => onRestore(row)}>Restore</Button>
        </CardBody></Card>)}</div>
      </section>}
    </>}

    <Dialog open={showForm} onClose={closeForm} size="lg">
      <DialogHeader><DialogTitle>{editing ? "Edit credential" : "Add credential"}</DialogTitle></DialogHeader>
      <CredentialForm key={editing?.id || "new"} initial={editing} onSave={onSave} onCancel={closeForm} saving={saving} error={actionError} />
    </Dialog>

    {confirmDialog}
  </UiSurface>;
}
