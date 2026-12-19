import React, { useEffect, useState } from "react";
import { Button } from "../ui";

const API_BASE = import.meta.env?.VITE_API_URL || "/api";

async function adminRequest(path, options = {}) {
  const token = typeof localStorage !== "undefined" ? localStorage.getItem("waves_admin_token") : "";
  const headers = { "Content-Type": "application/json", ...(options.headers || {}) };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${API_BASE}${path}`, { ...options, headers });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || data?.message || `HTTP ${res.status}`);
  return data;
}

const MAX_EDITABLE_CHARS = 110;

function WarningStrip({ hasUnpaidBill, hasOpenStop }) {
  if (!hasUnpaidBill && !hasOpenStop) return null;
  const parts = [];
  if (hasUnpaidBill) parts.push("Unpaid balance on account");
  if (hasOpenStop) parts.push("Open stop or service request");
  return (
    <div
      role="alert"
      className="mb-2 rounded-sm border border-red-300 bg-red-50 px-2.5 py-1.5 text-ui-caption text-red-700"
    >
      <strong>Check before sending:</strong> {parts.join(" · ")}
    </div>
  );
}

function TemplateChipRow({ templates, templateId, busy, onPick }) {
  return (
    <div className="mb-2 flex md:flex-wrap gap-1.5 u-mobile-slider" role="group" aria-label="Praise reply templates">
      {templates.map((tpl) => {
        const selected = tpl.id === templateId;
        return (
          <button
            key={tpl.id}
            type="button"
            disabled={busy}
            aria-pressed={selected}
            onClick={() => onPick(tpl)}
            className={selected
              ? "rounded-sm border border-zinc-900 bg-zinc-900 px-2 py-1 text-ui-caption font-medium text-white"
              : "rounded-sm border border-zinc-300 bg-white px-2 py-1 text-ui-caption text-zinc-800 hover:bg-zinc-50"}
          >
            {tpl.label}
          </button>
        );
      })}
    </div>
  );
}

function PraiseCardItem({ card, onDone }) {
  const templates = Array.isArray(card.templates) ? card.templates : [];
  const initialTpl = templates.find((t) => t.id === card.defaultTemplateId) || templates[0] || { id: "praise_quick", body: "" };
  const [templateId, setTemplateId] = useState(initialTpl.id);
  const [body, setBody] = useState(initialTpl.body);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const pickTemplate = (tpl) => {
    setTemplateId(tpl.id);
    setBody(tpl.body);
    setError("");
  };

  const runAction = async (path, payload, outcome, fallbackErr) => {
    setBusy(true);
    setError("");
    try {
      await adminRequest(path, { method: "POST", body: JSON.stringify(payload) });
      onDone(card.alertId, outcome);
    } catch (err) {
      setError(err?.message || fallbackErr);
    } finally {
      setBusy(false);
    }
  };

  const remaining = MAX_EDITABLE_CHARS - String(body || "").length;
  const encodedId = encodeURIComponent(card.alertId);

  return (
    <div className="mb-3 rounded-sm border-hairline border-zinc-300 bg-white px-3 py-2.5" data-testid="review-praise-card">
      <div className="mb-1.5 flex items-center justify-between gap-2">
        <span className="text-ui-caption font-medium uppercase tracking-label text-zinc-900">Happy reply · 1-tap review ask</span>
        <span className="text-ui-caption text-ink-tertiary">{card.hasActiveCheckinSequence ? "Cancels scheduled ask on send" : "Expires in 48h"}</span>
      </div>
      {card.quote && <div className="mb-2 rounded-sm bg-zinc-50 px-2.5 py-1.5 text-ui-body text-zinc-800">{`"${card.quote}"`}</div>}
      <WarningStrip hasUnpaidBill={card.hasUnpaidBill} hasOpenStop={card.hasOpenStop} />
      <TemplateChipRow templates={templates} templateId={templateId} busy={busy} onPick={pickTemplate} />
      <textarea
        rows={2}
        value={body}
        disabled={busy}
        aria-label="Review ask message"
        onChange={(e) => { setBody(e.target.value); setError(""); }}
        className="box-border w-full rounded-sm border border-zinc-300 bg-white px-2.5 py-1.5 text-14 text-zinc-900 focus:border-zinc-900 focus:outline-none"
      />
      <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-ui-caption text-ink-tertiary">
        <span>Tracked review link is server-locked and added automatically.</span>
        <span className={remaining < 0 ? "font-medium text-red-700" : ""}>{`${String(body || "").length}/${MAX_EDITABLE_CHARS} chars (1 SMS)`}</span>
      </div>
      {error && <p role="alert" className="mt-1.5 text-ui-caption text-red-700">{error}</p>}
      <div className="mt-2.5 flex items-center gap-2">
        <Button type="button" size="sm" variant="primary" disabled={busy || remaining < 0} onClick={() => runAction(`/admin/reviews/praise-cards/${encodedId}/approve`, { templateId, body }, "sent", "Could not send review text.")}>
          {busy ? "Sending..." : "Approve & send"}
        </Button>
        <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => runAction(`/admin/reviews/praise-cards/${encodedId}/dismiss`, {}, "dismissed", "Could not dismiss card.")}>
          Dismiss
        </Button>
      </div>
    </div>
  );
}

function threadRefreshSignal(activeThread) {
  const msgs = activeThread?.messages;
  if (!Array.isArray(msgs) || !msgs.length) return "";
  return `${msgs.length}:${msgs[0]?.id || msgs[0]?.createdAt || ""}`;
}

export default function ReviewPraiseCardInline({ customerId, activeThread, onSent }) {
  const [cards, setCards] = useState([]);
  const [loadedCustomerId, setLoadedCustomerId] = useState(null);
  const threadSignal = threadRefreshSignal(activeThread);

  useEffect(() => {
    setCards([]);
    setLoadedCustomerId(null);
  }, [customerId]);

  useEffect(() => {
    if (!customerId) return undefined;
    let cancelled = false;
    adminRequest(`/admin/reviews/praise-cards?customerId=${encodeURIComponent(customerId)}`)
      .then((res) => {
        if (cancelled) return;
        const rows = Array.isArray(res?.cards) ? res.cards : [];
        setCards(rows.filter((c) => !c.customerId || String(c.customerId) === String(customerId)));
        setLoadedCustomerId(String(customerId));
      })
      .catch(() => {
        if (cancelled) return;
        setCards([]);
        setLoadedCustomerId(String(customerId));
      });
    return () => { cancelled = true; };
  }, [customerId, threadSignal]);

  const visibleCards = customerId && loadedCustomerId === String(customerId)
    ? cards.filter((c) => !c.customerId || String(c.customerId) === String(customerId))
    : [];
  if (!visibleCards.length) return null;

  const handleDone = (alertId, outcome) => {
    setCards((prev) => prev.filter((c) => c.alertId !== alertId));
    if (outcome === "sent" && typeof onSent === "function") onSent();
  };

  return (
    <div>
      {visibleCards.map((card) => (
        <PraiseCardItem key={card.alertId} card={card} onDone={handleDone} />
      ))}
    </div>
  );
}
