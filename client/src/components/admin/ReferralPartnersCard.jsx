import React, { useState } from "react";
import { X } from "lucide-react";
import { adminFetch } from "../../utils/admin-fetch";
import { Card, CardHeader, CardTitle, CardBody } from "../ui/Card";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { Field } from "../ui/Field";
import { Badge } from "../ui/Badge";
import { ActionFeedback } from "../ui/ActionFeedback";

const SUGGESTED_TRADES = [
  "Mowing Crew", "Pool Service", "Lawn Mowing", "Irrigation", "Landscaping",
  "Home Watch", "Wildlife Removal", "Tree Trimming", "Home Services",
];
const QUICK_TRADE_PRESETS = ["Mowing Crew", "Pool Service", "Landscaping", "Home Watch", "Irrigation"];
const EMPTY_FORM = {
  businessName: "", contactName: "", trade: "", phone: "",
  googleProfileUrl: "", websiteUrl: "", serviceArea: "", notes: "", notifySmsEnabled: false,
};
const displayHost = (url) => String(url || "").replace(/^https?:\/\//, "");

function PartnerRow({ row, busyId, onToggleActive, onToggleNotify, onRemove }) {
  const busy = busyId === row.id;
  const links = [
    row.googleProfileUrl ? `Google: ${displayHost(row.googleProfileUrl)}` : null,
    row.websiteUrl ? `Web: ${displayHost(row.websiteUrl)}` : null,
  ].filter(Boolean);
  return (
    <div className="flex flex-col gap-2.5 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-medium text-zinc-900 break-words">
            {row.businessName}{row.contactName ? ` (${row.contactName})` : ""}
          </span>
          <Badge tone="neutral">{row.trade}</Badge>
          {!row.active && <Badge tone="neutral">Paused</Badge>}
          {row.notifySmsEnabled && <Badge tone="strong">Heads-up SMS OK</Badge>}
        </div>
        <div className="text-ui-caption text-ink-secondary truncate">
          {[row.phone, row.serviceArea].filter(Boolean).join(" · ")}
        </div>
        {links.length > 0 && (
          <div className="text-ui-caption text-ink-secondary truncate">{links.join(" · ")}</div>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-1.5 shrink-0">
        <Button variant="secondary" disabled={busy} onClick={() => onToggleNotify(row)}>
          {row.notifySmsEnabled ? "Heads-up: On" : "Heads-up: Off"}
        </Button>
        <Button variant="secondary" disabled={busy} onClick={() => onToggleActive(row)}>
          {row.active ? "Pause" : "Resume"}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={() => onRemove(row)} aria-label={`Remove ${row.businessName}`} className="px-3">
          <X size={16} aria-hidden />
        </Button>
      </div>
    </div>
  );
}

function PartnerAddForm({ form, setField, onToggleNotify, saving, onSubmit }) {
  return (
    <form onSubmit={onSubmit} className="grid gap-3 pt-3 border-t border-hairline border-zinc-200">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Business name" required><Input value={form.businessName} onChange={setField("businessName")} placeholder="e.g. Suncoast Mowing LLC" /></Field>
        <Field label="Contact name"><Input value={form.contactName} onChange={setField("contactName")} placeholder="e.g. Alex" /></Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="space-y-1.5">
          <Field label="Trade / service" required>
            <Input list="referral-partner-trades" value={form.trade} onChange={setField("trade")} placeholder="e.g. Mowing Crew, Pool Service, Landscaping" />
          </Field>
          <div className="flex flex-wrap gap-1">
            {QUICK_TRADE_PRESETS.map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setField("trade")({ target: { value: preset } })}
                className={`px-2 py-0.5 text-xs rounded border ${form.trade === preset ? "bg-zinc-900 text-white border-zinc-900" : "bg-white text-zinc-700 border-zinc-300 hover:bg-zinc-50"}`}
              >
                {preset}
              </button>
            ))}
          </div>
        </div>
        <Field label="Phone" required><Input type="tel" value={form.phone} onChange={setField("phone")} placeholder="(941) 555-0100" /></Field>
      </div>
      <datalist id="referral-partner-trades">{SUGGESTED_TRADES.map((t) => <option key={t} value={t} />)}</datalist>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Google Business Profile URL (optional)"><Input type="url" value={form.googleProfileUrl} onChange={setField("googleProfileUrl")} placeholder="https://maps.google.com/…" /></Field>
        <Field label="Website URL (optional)"><Input type="url" value={form.websiteUrl} onChange={setField("websiteUrl")} placeholder="https://…" /></Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Service area (optional)"><Input value={form.serviceArea} onChange={setField("serviceArea")} placeholder="e.g. Lakewood Ranch, Bradenton" /></Field>
        <Field label="Internal notes (optional)"><Input value={form.notes} onChange={setField("notes")} placeholder="e.g. Mowing only, no chem overlap" /></Field>
      </div>
      <label className="flex items-center gap-2 text-ui-body text-zinc-900">
        <input type="checkbox" checked={form.notifySmsEnabled} onChange={onToggleNotify} className="h-4 w-4 rounded-sm border-zinc-400" />
        <span>Partner agreed to receive referral heads-up texts (zero customer details)</span>
      </label>
      <Button type="submit" loading={saving} className="sm:justify-self-start">{saving ? "Adding…" : "Add referral partner"}</Button>
    </form>
  );
}

function PartnerList({ partners, busyId, onPatch, onRemove }) {
  if (partners.length === 0) {
    return (
      <div className="py-4 text-ui-body text-ink-secondary">
        No referral partners saved yet. Add one below to make it searchable in Quick Links.
      </div>
    );
  }
  return (
    <div className="divide-y divide-zinc-200">
      {partners.map((row) => (
        <PartnerRow
          key={row.id}
          row={row}
          busyId={busyId}
          onToggleActive={(r) => onPatch(r, { active: !r.active }, r.active ? `${r.businessName} paused.` : `${r.businessName} resumed.`)}
          onToggleNotify={(r) => onPatch(
            r,
            { notifySmsEnabled: !r.notifySmsEnabled, expectedPhoneE164: r.phoneE164 },
            r.notifySmsEnabled ? `Heads-up texts turned off for ${r.businessName}.` : `Heads-up texts enabled for ${r.businessName}.`,
          )}
          onRemove={onRemove}
        />
      ))}
    </div>
  );
}

/** Referral partners CRUD card inside Settings ▸ Link Library (zero extra initial GET). */
export default function ReferralPartnersCard({ partners = [], partnerNotifySmsEnabled = false, onChanged }) {
  const [form, setForm] = useState(EMPTY_FORM);
  const [saving, setSaving] = useState(false);
  const [busyId, setBusyId] = useState(null);
  const [notice, setNotice] = useState(null);
  const setField = (key) => (e) => setForm((f) => ({ ...f, [key]: e.target.value }));

  const handleAdd = async (e) => {
    e.preventDefault();
    if (saving) return;
    setSaving(true); setNotice(null);
    try {
      await adminFetch("/admin/communications/referral-partners", { method: "POST", body: JSON.stringify(form) });
      setNotice({ ok: true, text: `${form.businessName.trim()} added — now searchable under Quick Links ▸ Referral partners.` });
      setForm(EMPTY_FORM); onChanged?.();
    } catch (err) { setNotice({ ok: false, text: err.message }); } finally { setSaving(false); }
  };

  const handlePatch = async (row, patch, okText) => {
    if (busyId != null) return;
    setBusyId(row.id); setNotice(null);
    try {
      await adminFetch(`/admin/communications/referral-partners/${row.id}`, { method: "PATCH", body: JSON.stringify(patch) });
      setNotice({ ok: true, text: okText }); onChanged?.();
    } catch (err) { setNotice({ ok: false, text: err.message }); } finally { setBusyId(null); }
  };

  const handleRemove = async (row) => {
    if (busyId != null) return;
    setBusyId(row.id); setNotice(null);
    try {
      await adminFetch(`/admin/communications/referral-partners/${row.id}`, { method: "DELETE" });
      setNotice({ ok: true, text: `${row.businessName} removed.` }); onChanged?.();
    } catch (err) { setNotice({ ok: false, text: err.message }); } finally { setBusyId(null); }
  };

  return (
    <Card>
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <CardTitle>Referral partners (Quick Links)</CardTitle>
        <Badge tone={partnerNotifySmsEnabled ? "strong" : "neutral"}>
          {partnerNotifySmsEnabled ? "Heads-up texting: On" : "Heads-up texting: Copy only"}
        </Badge>
      </CardHeader>
      <CardBody className="space-y-4">
        <p className="text-ui-body text-ink-secondary">
          Active partners appear under Quick Links &rsaquo; Referral partners in Messages and Email.
          Picking one inserts their name, phone, and optional link with a plain independent-pro note.
          Heads-up texts to partners never include customer details.
        </p>
        {notice && <ActionFeedback error={!notice.ok}><span>{notice.text}</span></ActionFeedback>}
        <PartnerList partners={partners} busyId={busyId} onPatch={handlePatch} onRemove={handleRemove} />
        <PartnerAddForm
          form={form} setField={setField} saving={saving} onSubmit={handleAdd}
          onToggleNotify={(e) => setForm((f) => ({ ...f, notifySmsEnabled: e.target.checked }))}
        />
      </CardBody>
    </Card>
  );
}
