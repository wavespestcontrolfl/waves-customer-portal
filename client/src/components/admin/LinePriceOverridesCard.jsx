import React, { useEffect, useRef, useState } from "react";
import { Button, Field, Input } from "../ui";
import { fmtInt } from "../../lib/estimateEngine";
import {
  buildLinePriceOverridesPayload,
  formatRaiseUnitSuffix,
  overridableLines,
  PRICE_RAISE_REASON_PRESETS,
  raisableLines,
  resolveDraftRaise,
} from "../../lib/linePriceOverrides";

function seedSingleRaiseDraft(existing, line) {
  if (String(existing?.price ?? "").trim() !== "") return existing;
  const raiseAmt = Number(existing?.raiseAmount || (line.priceRaised ? line.raiseAmount : 0));
  if (!(raiseAmt > 0 && Number(line.enginePrice) > 0)) return existing;
  return {
    ...existing,
    name: line.name,
    raiseAmount: raiseAmt,
    price: String(Math.round((Number(line.enginePrice) + raiseAmt) * 100) / 100),
    reason: existing?.reason || line.reason || "",
  };
}

function seedLinePriceDrafts(stored, lines, raiseMode) {
  const next = { ...(stored && typeof stored === "object" ? stored : {}) };
  if (!raiseMode) return next;
  for (const line of lines) {
    const seeded = seedSingleRaiseDraft(next[line.service], line);
    if (seeded) next[line.service] = seeded;
  }
  return next;
}

function rowCopyForMode(line, entry, raiseMode) {
  const unitSuffix = formatRaiseUnitSuffix(line.unit);
  const suffixText = unitSuffix ? ` ${unitSuffix}` : "";
  const draftCheck = raiseMode ? resolveDraftRaise({ ...entry, raiseAmount: undefined }, line) : null;
  const raiseBadge = raiseMode && draftCheck?.raiseAmount > 0 ? `+$${draftCheck.raiseAmount.toFixed(2)}${suffixText}` : "";
  const legacyNote = !raiseMode && line.priceOverridden ? ` · currently ${fmtInt(line.price)}` : "";
  return {
    draftCheck,
    listText: `${raiseMode ? "List" : "Engine price"} ${fmtInt(line.enginePrice)}${suffixText}${legacyNote}`,
    raiseBadge,
    priceLabel: raiseMode ? "New price ($)" : "Override ($)",
    priceMin: raiseMode ? String(Math.round((Number(line.enginePrice) + 0.01) * 100) / 100) : "0.01",
    pricePlaceholder: raiseMode ? `Above ${fmtInt(line.enginePrice)}` : "Engine price",
    reasonLabel: raiseMode ? "Internal reason" : "Reason (internal)",
    reasonPlaceholder: raiseMode ? "Required — internal note" : "e.g. carpenter ant infestation",
  };
}

function LinePriceOverrideRow({ line, entry, raiseMode, onChange }) {
  const priceId = `estimate-line-override-${line.service}`;
  const reasonId = `estimate-line-override-reason-${line.service}`;
  const copy = rowCopyForMode(line, entry, raiseMode);
  const showPresets = Boolean(raiseMode && copy.draftCheck?.active && !copy.draftCheck?.error);
  return (
    <div className="py-3 border-b border-zinc-200 last:border-b-0 last:pb-0 first:pt-0">
      <div className="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_132px_minmax(0,1.25fr)] gap-3 items-end">
        <div className="text-14 text-zinc-900 min-w-0">
          <div className="font-medium">{line.name}</div>
          <div className="text-ink-secondary u-nums">
            {copy.listText}
            {copy.raiseBadge ? <span className="font-medium text-zinc-900"> · {copy.raiseBadge}</span> : null}
          </div>
        </div>
        <Field label={copy.priceLabel} id={priceId} className="mb-0">
          <Input
            id={priceId}
            type="number"
            min={copy.priceMin}
            step="0.01"
            placeholder={copy.pricePlaceholder}
            value={entry.price ?? ""}
            onChange={(e) => onChange({ price: e.target.value })}
          />
        </Field>
        <Field label={copy.reasonLabel} id={reasonId} className="mb-0">
          <Input
            id={reasonId}
            type="text"
            maxLength={300}
            placeholder={copy.reasonPlaceholder}
            value={entry.reason ?? ""}
            onChange={(e) => onChange({ reason: e.target.value })}
          />
        </Field>
      </div>
      {copy.draftCheck?.error && <div role="alert" className="text-14 text-alert-fg mt-2">{copy.draftCheck.error}</div>}
      {showPresets && (
        <div className="flex flex-wrap gap-2 mt-2.5">
          {PRICE_RAISE_REASON_PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              className="text-14 px-2.5 py-1 rounded-md border border-zinc-300 bg-white text-zinc-700 hover:bg-zinc-50 hover:border-zinc-400"
              onClick={() => onChange({ reason: preset })}
            >
              {preset}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function normalizeAppliedLineOverrides(drafts, typedPayload, raiseMode) {
  const nextStored = {};
  for (const [service, entry] of Object.entries(drafts || {})) {
    if (!entry || typeof entry !== "object") continue;
    if (raiseMode) {
      if (typedPayload?.[service]) nextStored[service] = { ...typedPayload[service], name: entry.name };
    } else if (String(entry.price ?? "").trim() !== "") {
      nextStored[service] = entry;
    }
  }
  return nextStored;
}

export default function LinePriceOverridesCard({ estimate, appliedOverrides, generating, onApply }) {
  const raiseMode = estimate?.priceRaiseAvailable === true;
  const lines = raiseMode ? raisableLines(estimate) : overridableLines(estimate);
  const [drafts, setDrafts] = useState(() => seedLinePriceDrafts(appliedOverrides, lines, raiseMode));
  const [opened, setOpened] = useState(false);
  const [error, setError] = useState(null);
  const firstDraw = useRef(true);
  useEffect(() => {
    // The first draw already starts from these values. Resetting here closed a card that was opened at once.
    if (firstDraw.current) { firstDraw.current = false; return; }
    setDrafts(seedLinePriceDrafts(appliedOverrides, lines, raiseMode));
    setOpened(false);
    setError(null);
  }, [estimate, appliedOverrides, raiseMode]);
  const inUse = lines.some((line) => line.priceOverridden || line.priceRaised
    || String(drafts[line.service]?.price ?? "").trim() !== "" || Number(drafts[line.service]?.raiseAmount) > 0);
  if (lines.length === 0) return null;
  const title = raiseMode ? "Raise Price (optional)" : "Price Overrides (optional)";
  if (!opened && !inUse) {
    return (
      <div>
        <h3 className="text-18 font-medium text-zinc-900 mt-0 mb-3">{title}</h3>
        <Button variant="secondary" size="sm" onClick={() => setOpened(true)}>
          {raiseMode ? "Raise a line price" : "Override a line price"}
        </Button>
      </div>
    );
  }
  const update = (line, patch) => {
    setError(null);
    setDrafts((current) => {
      const prev = { price: "", reason: "", ...current[line.service], ...patch, name: line.name };
      if (raiseMode) prev.raiseAmount = resolveDraftRaise({ ...prev, raiseAmount: undefined }, line).raiseAmount || undefined;
      return { ...current, [line.service]: prev };
    });
  };
  const payloadOpts = { raiseMode, lines };
  const typed = buildLinePriceOverridesPayload(drafts, payloadOpts);
  const applied = buildLinePriceOverridesPayload(seedLinePriceDrafts(appliedOverrides, lines, raiseMode), payloadOpts);
  const hasPending = typed.error !== null || JSON.stringify(typed.payload) !== JSON.stringify(applied.payload);
  const apply = () => {
    if (typed.error) { setError(typed.error); return; }
    onApply(normalizeAppliedLineOverrides(drafts, typed.payload, raiseMode));
  };
  return (
    <div>
      <h3 className="text-18 font-medium text-zinc-900 mt-0 mb-3">{title}</h3>
      <div className="text-14 text-ink-secondary mb-3">
        {raiseMode
          ? "Raise any priced service line above list price for this estimate. Recurring raises apply across all cadences. Internal reasons are never shown to customers. To lower a price, use Discounts below."
          : "Replace the engine price of a one-time or specialty line for this estimate only. The typed amount is the line price the customer sees; a manual estimate discount still applies on top."}
      </div>
      {lines.map((line) => (
        <LinePriceOverrideRow
          key={line.service}
          line={line}
          entry={drafts[line.service] || {}}
          raiseMode={raiseMode}
          onChange={(patch) => update(line, patch)}
        />
      ))}
      {hasPending && (
        <Button variant="secondary" size="sm" className="mt-2" disabled={generating} onClick={apply}>
          {raiseMode ? "Apply raises & regenerate" : "Apply overrides & regenerate"}
        </Button>
      )}
      {error && <div role="alert" className="text-14 text-alert-fg mt-2">{error}</div>}
    </div>
  );
}
