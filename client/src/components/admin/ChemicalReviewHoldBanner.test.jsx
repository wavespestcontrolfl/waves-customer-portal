// @vitest-environment jsdom
import React from "react";
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import ChemicalReviewHoldBanner, {
  chemicalReviewTimelineEvent,
  isBatchSendSelectableInvoice,
  isInvoiceChemicalReviewHold,
} from "./ChemicalReviewHoldBanner";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("ChemicalReviewHoldBanner", () => {
  it("blocks batch-send selection on chemical review holds and releases hold via PUT /admin/invoices/:id", async () => {
    localStorage.setItem("waves_admin_token", "test-token");
    const putCalls = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url, opts = {}) => {
        putCalls.push({ url: String(url), method: opts.method, body: opts.body });
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: "inv-chem-1", chemical_review_hold: false }),
          text: async () => "{}",
          clone() { return this; },
        };
      }),
    );

    const heldInv = {
      id: "inv-chem-1",
      status: "draft",
      scheduled_send_error: "chemical_addon_review:svc-1",
      updated_at: "2026-12-19T10:00:00Z",
    };
    const sendable = new Set(["draft", "scheduled", "sent", "viewed", "overdue"]);
    expect(isInvoiceChemicalReviewHold(heldInv)).toBe(true);
    expect(isBatchSendSelectableInvoice(heldInv, sendable)).toBe(false);
    expect(chemicalReviewTimelineEvent(heldInv)).toMatchObject({
      kind: "chemical_review_hold",
      label: "Held for chemical add-on billing review",
    });

    const onReleased = vi.fn();
    const showToast = vi.fn();
    render(
      <ChemicalReviewHoldBanner
        invoice={heldInv}
        canCollect
        isAdmin
        onReleased={onReleased}
        showToast={showToast}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Release review hold" }));
    await waitFor(() => expect(onReleased).toHaveBeenCalledTimes(1));
    expect(putCalls).toHaveLength(1);
    expect(putCalls[0].method).toBe("PUT");
    expect(JSON.parse(putCalls[0].body)).toEqual({ releaseChemicalReviewHold: true });
  });
});
