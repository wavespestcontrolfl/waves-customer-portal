import { useRowDialogs } from "../../hooks/useRowDialogs";
import React, { useEffect, useState } from "react";
import { Button } from "../ui";

function HouseholdContactActions({ hc, contactPhone, busy, onAction }) {
  const confirmPayload = {
    action: "confirm",
    phone: contactPhone,
    customerId: hc.customerId,
    contactName: hc.contactName || undefined,
  };
  const unlinkPrompt = `Unlink ${contactPhone} from ${hc.customerName}'s account?`;
  return (
    <>
      {hc.autoLinked && (
        <Button size="sm" variant="secondary" disabled={busy} onClick={() => onAction(confirmPayload)}>
          Confirm
        </Button>
      )}
      <Button size="sm" variant="secondary" disabled={busy} onClick={() => onAction({ action: "unlink", phone: contactPhone, customerId: hc.customerId }, unlinkPrompt)}>
        Unlink
      </Button>
    </>
  );
}

function HouseholdSuggestionActions({ suggestion, contactPhone, busy, onAction }) {
  if (!suggestion?.hasFreeSlot) return null;
  const linkPayload = {
    action: "link",
    phone: contactPhone,
    customerId: suggestion.customerId,
    contactName: suggestion.extractedContactName || undefined,
    role: "family_member",
  };
  return (
    <Button size="sm" variant="secondary" disabled={busy} onClick={() => onAction(linkPayload)}>
      Link to account
    </Button>
  );
}

function stripLabel(hc, suggestion) {
  if (hc) {
    if (hc.autoLinked) return `Auto-linked to ${hc.customerName} (SMS only until confirmed)`;
    return `Household contact on ${hc.customerName}'s account`;
  }
  if (!suggestion) return "";
  const addr = suggestion.address ? ` (${suggestion.address})` : "";
  return `Matches ${suggestion.customerName}${addr}`;
}

function canSuggestForThread(thread, isAdmin, hasInbound) {
  return Boolean(
    isAdmin
    && hasInbound
    && thread?.contactPhone
    && !thread.householdContact
    && !thread.linkedCustomerId
    && !thread.customerId,
  );
}

function threadInboundKey(thread) {
  if (!Array.isArray(thread?.messages)) return "";
  return thread.messages
    .filter((m) => m?.direction === "inbound")
    .map((m) => `${m.id || m.createdAt || ""}:${m.body || ""}`)
    .join("|");
}

function HouseholdStripBody({ hc, suggestion, contactPhone, busy, actionError, onAction }) {
  const showFull = !hc && suggestion && !suggestion.hasFreeSlot;
  const label = stripLabel(hc, suggestion);
  return (
    <div className="mb-3 rounded-sm border-hairline border-zinc-200 bg-zinc-50 px-3 py-2 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
      <div className="text-14 md:text-13 text-zinc-700 min-w-0">
        {label && <span className="font-medium text-zinc-900">{label}</span>}
        {showFull && <span className="ml-2 text-zinc-500">All 3 contact slots full</span>}
        {actionError && <div className="text-14 md:text-13 text-alert-fg mt-0.5">{actionError}</div>}
      </div>
      <div className="flex items-center gap-2 shrink-0 flex-wrap">
        {hc ? (
          <HouseholdContactActions hc={hc} contactPhone={contactPhone} busy={busy} onAction={onAction} />
        ) : (
          <HouseholdSuggestionActions suggestion={suggestion} contactPhone={contactPhone} busy={busy} onAction={onAction} />
        )}
      </div>
    </div>
  );
}

const fetchThreadLog = (adminFetch, phone, limit) => adminFetch(
  `/admin/communications/log?phone=${encodeURIComponent(phone)}&limit=${limit}`,
);

async function verifyLinkSuggestionCurrent(adminFetch, contactPhone, payload) {
  if (payload.action !== "link" || !contactPhone) return { current: true };
  const latest = await fetchThreadLog(adminFetch, contactPhone, 10);
  const freshMatch = latest?.householdSuggestion || null;
  const current = Boolean(freshMatch && freshMatch.customerId === payload.customerId && freshMatch.hasFreeSlot);
  return { current, freshMatch, messages: latest?.messages || null };
}

export default function HouseholdLinkStrip({ thread, isAdmin, hasInbound, adminFetch, onChanged }) {
  const [suggestion, setSuggestion] = useState(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState(null);
  const contactPhone = thread?.contactPhone;
  const hc = thread?.householdContact || null;
  const shouldSuggest = canSuggestForThread(thread, isAdmin, hasInbound);
  const inboundKey = threadInboundKey(thread);
  const { ask, dialog } = useRowDialogs(isAdmin && hc ? [hc] : [], (link) =>
    JSON.stringify([contactPhone, link.customerId, link.customerName, link.contactName, link.slotKind, link.slotRole, link.autoLinked]));

  useEffect(() => {
    setActionError(null);
    setSuggestion(null);
    if (!shouldSuggest) return undefined;
    let cancelled = false;
    fetchThreadLog(adminFetch, contactPhone, 10)
      .then((res) => { if (!cancelled) setSuggestion(res?.householdSuggestion || null); })
      .catch(() => { if (!cancelled) setSuggestion(null); });
    return () => { cancelled = true; };
  }, [shouldSuggest, contactPhone, inboundKey, adminFetch]);

  if (!isAdmin || hc?.slotKind === "secondary_phone" || (!hc && !suggestion && !actionError)) return null;

  const runAction = async (payload, confirmPrompt = null) => {
    if (confirmPrompt && !(await ask(hc, confirmPrompt, { confirmLabel: "Unlink" }))) return;
    setBusy(true);
    setActionError(null);
    try {
      const check = await verifyLinkSuggestionCurrent(adminFetch, contactPhone, payload);
      if (!check.current) {
        setSuggestion(check.freshMatch);
        setActionError("Thread changed — review updated match before linking");
        if (typeof onChanged === "function") onChanged(check.messages);
        return;
      }
      await adminFetch("/admin/communications/household-link", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      setSuggestion(null);
      const refreshed = contactPhone ? await fetchThreadLog(adminFetch, contactPhone, 50).catch(() => null) : null;
      if (typeof onChanged === "function") onChanged(refreshed?.messages || null);
    } catch (err) {
      setActionError(err?.message || "Could not update household link");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      {dialog}
      <HouseholdStripBody
        hc={hc}
        suggestion={suggestion}
        contactPhone={contactPhone}
        busy={busy}
        actionError={actionError}
        onAction={runAction}
      />
    </>
  );
}
