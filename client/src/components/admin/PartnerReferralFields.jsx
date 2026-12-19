import React, { useEffect, useState } from "react";
import { adminFetch } from "../../utils/admin-fetch";

/**
 * Optional cooperative Referral Partner selector for the Add Lead modal.
 * Lazy-loads active partners ONLY when the modal mounts (zero initial Leads-page GET).
 * Partner-attributed leads stay on a hard automated-comms hold until direct homeowner opt-in.
 */
export function PartnerReferralFields({ formData, setFormData }) {
  const [partners, setPartners] = useState([]);
  useEffect(() => {
    let active = true;
    adminFetch("/admin/communications/referral-partners")
      .then((res) => {
        if (!active) return;
        const list = Array.isArray(res?.partners) ? res.partners.filter((p) => p.active !== false) : [];
        setPartners(list);
      })
      .catch(() => {});
    return () => { active = false; };
  }, []);

  const partnerId = formData.referral_partner_id || "";
  const permissionConfirmed = Boolean(formData.partner_referral_meta?.homeowner_permission_confirmed);

  const onPartnerChange = (e) => {
    const val = e.target.value;
    setFormData((f) => ({
      ...f,
      referral_partner_id: val ? Number(val) : "",
      ...(val ? {} : { partner_referral_meta: null }),
    }));
  };

  const onPermissionChange = (e) => {
    const checked = e.target.checked;
    setFormData((f) => ({
      ...f,
      partner_referral_meta: {
        ...(f.partner_referral_meta || {}),
        homeowner_permission_confirmed: checked,
      },
    }));
  };

  return (
    <div className="mb-[14px]">
      <label className="block text-ui-label text-ink-secondary mb-[4px]">
        Referral Partner (optional — manual outreach only)
      </label>
      <select
        aria-label="Referral Partner"
        value={partnerId}
        onChange={onPartnerChange}
        className="w-full min-h-[44px] rounded-[6px] border border-zinc-300 bg-white px-[10px] py-[8px] text-ui-body text-zinc-900"
      >
        <option value="">None (direct Waves inquiry)</option>
        {partners.map((p) => (
          <option key={p.id} value={p.id}>
            {p.businessName} ({p.trade})
          </option>
        ))}
      </select>
      {partnerId && (
        <div className="mt-[8px] rounded-[6px] border border-amber-300 bg-amber-50 p-[10px] text-ui-caption text-zinc-900 space-y-2">
          <div>
            Automated texts and emails stay paused for partner referrals until the homeowner opts in directly. Call manually first.
          </div>
          <label className="flex items-center gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={permissionConfirmed}
              onChange={onPermissionChange}
              className="h-4 w-4 rounded-sm border-zinc-400"
            />
            <span>Partner confirmed homeowner gave permission for Waves to call</span>
          </label>
        </div>
      )}
    </div>
  );
}

export function PartnerReferralBadge({ lead, onOptInRecorded }) {
  const [saving, setSaving] = useState(false);
  const [recorded, setRecorded] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [err, setErr] = useState("");

  if (!lead?.referral_partner_id && lead?.partner_comms_hold !== true) return null;
  const optIn = recorded || lead.partner_referral_meta?.direct_homeowner_opt_in === true;
  const label = lead.referral_partner_name
    ? `Partner: ${lead.referral_partner_name}`
    : "Partner referral";

  const handleRecordOptIn = async () => {
    setSaving(true);
    setErr("");
    try {
      const nextMeta = {
        ...(lead.partner_referral_meta && typeof lead.partner_referral_meta === "object" ? lead.partner_referral_meta : {}),
        direct_homeowner_opt_in: true,
      };
      const res = await adminFetch(`/admin/leads/${lead.id}`, {
        method: "PUT",
        body: JSON.stringify({ partner_referral_meta: nextMeta }),
      });
      setRecorded(true);
      setConfirming(false);
      if (typeof onOptInRecorded === "function") onOptInRecorded(res?.lead || null);
    } catch {
      setErr("Could not save opt-in. Try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <span className="inline-flex flex-wrap items-center gap-2">
      <span className="inline-flex items-center rounded px-2 py-0.5 text-xs font-medium bg-amber-100 text-amber-900 border border-amber-300">
        {optIn ? `${label} · direct opt-in recorded` : `${label} · manual call only`}
      </span>
      {!optIn && lead.id && !confirming && (
        <button
          type="button"
          onClick={() => setConfirming(true)}
          className="text-xs font-medium text-sky-700 underline hover:text-sky-900"
        >
          Record homeowner opt-in
        </button>
      )}
      {!optIn && confirming && (
        <span className="inline-flex items-center gap-1.5 text-xs">
          <span className="text-zinc-700">Homeowner directly opted in to automated texts/emails?</span>
          <button
            type="button"
            disabled={saving}
            onClick={handleRecordOptIn}
            className="rounded bg-emerald-700 px-2 py-0.5 text-white hover:bg-emerald-800 disabled:opacity-50"
          >
            {saving ? "Saving..." : "Confirm opt-in"}
          </button>
          <button
            type="button"
            disabled={saving}
            onClick={() => setConfirming(false)}
            className="rounded border border-zinc-300 px-2 py-0.5 text-zinc-700 hover:bg-zinc-100"
          >
            Cancel
          </button>
        </span>
      )}
      {err && <span className="text-xs text-red-700">{err}</span>}
    </span>
  );
}
