// admin-ui-standard: v1
import React, { useRef, useState } from "react";
import { Button } from "../ui";
import { adminFetch } from "../../utils/admin-fetch";

export function isInvoiceChemicalReviewHold(inv) {
  if (!inv || typeof inv !== "object") return false;
  if (inv.chemical_review_hold === true) return true;
  return /^chemical_addon_review:/.test(String(inv.scheduled_send_error || ""));
}

export function isBatchSendSelectableInvoice(row, sendableStatuses) {
  return sendableStatuses.has(row?.status) && !isInvoiceChemicalReviewHold(row);
}

export function chemicalReviewTimelineEvent(inv) {
  if (!isInvoiceChemicalReviewHold(inv)) return null;
  return {
    kind: "chemical_review_hold",
    at: inv.updated_at || inv.created_at,
    label: "Held for chemical add-on billing review",
    detail:
      "Verify chemical area add-on pricing, then release the hold before sending or charging.",
    tone: "alert",
  };
}

export default function ChemicalReviewHoldBanner({
  invoice,
  canCollect,
  isAdmin,
  onReleased,
  showToast,
}) {
  const [releasing, setReleasing] = useState(false);
  const busyRef = useRef(false);
  if (!canCollect || !isInvoiceChemicalReviewHold(invoice)) return null;

  const handleRelease = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setReleasing(true);
    try {
      await adminFetch(`/admin/invoices/${invoice.id}`, {
        method: "PUT",
        body: JSON.stringify({ releaseChemicalReviewHold: true }),
      });
      showToast?.("Chemical review hold released — ready to send or collect");
      onReleased?.();
    } catch (err) {
      showToast?.(`Could not release review hold: ${err.message}`, "error");
    } finally {
      busyRef.current = false;
      setReleasing(false);
    }
  };

  return (
    <div
      role="status"
      data-testid="chemical-review-hold-banner"
      className="mb-3 flex flex-wrap items-center justify-between gap-3 rounded-md border border-solid border-alert-fg bg-white px-3.5 py-2.5 text-14 text-zinc-900"
    >
      <div className="min-w-0 flex-1">
        <div className="font-semibold text-alert-fg">
          Held for chemical add-on billing review
        </div>
        <div className="mt-0.5 text-ink-secondary">
          Verify chemical area add-on pricing before sending or charging this invoice. Releasing this hold sends no message automatically.
        </div>
      </div>
      {isAdmin && (
        <Button disabled={releasing} onClick={handleRelease} className="w-full md:w-auto">
          {releasing ? "Releasing…" : "Release review hold"}
        </Button>
      )}
    </div>
  );
}
