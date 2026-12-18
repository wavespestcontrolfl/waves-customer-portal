// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, cleanup, render } from "@testing-library/react";
import useLawnFastDraft, {
  applyLawnProductDraft,
  clearLawnFastDraft,
  readLawnFastDraft,
  serializeLawnProductEdits,
} from "./useLawnFastDraft";

beforeEach(() => { localStorage.clear(); });
afterEach(() => { cleanup(); localStorage.clear(); });

const DEFAULTS = { note: "", condition: "", tipId: "", customTip: "", blogPost: null, customerHome: "home_spoke" };

function DraftHarness(props) {
  useLawnFastDraft(props);
  return null;
}

describe("useLawnFastDraft", () => {
  it("does not write defaults-only state, flushes dirty edits on unmount, and clears on saved", () => {
    const clean = render(
      <DraftHarness
        serviceId="svc-draft-1"
        defaults={DEFAULTS}
        form={DEFAULTS}
        gaugeHeightIn={null}
        weedArea=""
        weedPlaces=""
        visitArea={null}
        productEdits={null}
        saved={false}
      />
    );
    clean.unmount();
    expect(readLawnFastDraft("svc-draft-1")).toBeNull();

    const dirty = render(
      <DraftHarness
        serviceId="svc-draft-1"
        defaults={DEFAULTS}
        form={{ ...DEFAULTS, note: "Sprayed dollarweed by north fence", tipId: "mow_high" }}
        gaugeHeightIn={3.5}
        weedArea="500"
        weedPlaces=""
        visitArea={6200}
        productEdits={{ removedIds: ["p-old"], added: [], patches: {} }}
        saved={false}
      />
    );
    dirty.unmount();

    const restored = readLawnFastDraft("svc-draft-1");
    expect(restored).toMatchObject({
      form: { note: "Sprayed dollarweed by north fence", tipId: "mow_high" },
      gaugeHeightIn: 3.5,
      weedArea: "500",
      visitArea: 6200,
      productEdits: { removedIds: ["p-old"], added: [], patches: {} },
    });

    // Undo restore skips reading local draft.
    expect(readLawnFastDraft("svc-draft-1", { skip: true })).toBeNull();

    // Completion clears the saved draft immediately.
    const completed = render(
      <DraftHarness
        serviceId="svc-draft-1"
        defaults={DEFAULTS}
        form={{ ...DEFAULTS, note: "Sprayed dollarweed by north fence" }}
        gaugeHeightIn={3.5}
        weedArea=""
        weedPlaces=""
        visitArea={null}
        productEdits={null}
        saved
      />
    );
    act(() => {});
    completed.unmount();
    expect(readLawnFastDraft("svc-draft-1")).toBeNull();
    clearLawnFastDraft("svc-draft-1");
  });

  it("round-trips removed planned products, edited amounts, and added products", () => {
    const catalog = [
      { id: "p-fert", name: "Fertilizer" },
      { id: "p-iron", name: "Iron" },
      { id: "p-spot", name: "Celsius" },
    ];
    const base = [
      { productId: "p-fert", name: "Fertilizer", method: "granular_broadcast", totalAmount: "21", amountUnit: "lbs", added: false },
      { productId: "p-iron", name: "Iron", method: "broadcast_spray", totalAmount: "18", amountUnit: "fl_oz", added: false },
    ];
    const current = [
      { productId: "p-fert", name: "Fertilizer", method: "granular_broadcast", totalAmount: "24", amountUnit: "lbs", fromPlan: false, rateChanged: true, amountEntered: true, amountPicked: true, added: false },
      { productId: "p-spot", name: "Celsius", method: "spot_treatment", totalAmount: "0.25", amountUnit: "oz", spotSqft: "500", added: true, weedGroup: true },
    ];
    const touched = new Set(["p-fert", "p-iron", "p-spot"]);
    const edits = serializeLawnProductEdits(current, ["p-fert", "p-iron"], touched);
    expect(edits.removedIds).toEqual(["p-iron"]);
    expect(edits.added).toHaveLength(1);
    expect(edits.added[0].spotSqft).toBe("500");
    expect(edits.patches["p-fert"].totalAmount).toBe("24");
    expect(edits.patches["p-fert"].amountPicked).toBe(true);

    const nextTouched = new Set();
    const rehydrated = applyLawnProductDraft(base, edits, {
      catalog,
      buildAddedRow: (product, saved) => ({ productId: product.id, name: product.name, added: true, weedGroup: saved.weedGroup }),
      touchedSet: nextTouched,
    });
    expect(rehydrated.map((r) => [r.productId, r.totalAmount, r.amountPicked ?? false, r.spotSqft ?? null])).toEqual([
      ["p-fert", "24", true, null],
      ["p-spot", "0.25", false, "500"],
    ]);
    expect([...nextTouched].sort()).toEqual(["p-fert", "p-iron", "p-spot"]);
  });

  it("clears the stored form draft when edits return to defaults while preserving any score draft", () => {
    localStorage.setItem("waves_completion_draft_svc-revert_lawn_scores", JSON.stringify({ savedAt: Date.now(), typedKeys: ["turf_density"], scores: { turf_density: 88 } }));
    const view = render(
      <DraftHarness
        serviceId="svc-revert"
        defaults={DEFAULTS}
        form={{ ...DEFAULTS, note: "Temporary note" }}
        gaugeHeightIn={null}
        weedArea=""
        weedPlaces=""
        visitArea={null}
        productEdits={null}
        saved={false}
      />
    );
    // Revert note back to empty default: stored form draft must be removed, score draft stays intact.
    view.rerender(
      <DraftHarness
        serviceId="svc-revert"
        defaults={DEFAULTS}
        form={DEFAULTS}
        gaugeHeightIn={null}
        weedArea=""
        weedPlaces=""
        visitArea={null}
        productEdits={null}
        saved={false}
      />
    );
    view.unmount();
    expect(readLawnFastDraft("svc-revert")).toBeNull();
    expect(localStorage.getItem("waves_completion_draft_svc-revert_lawn_scores")).toBeTruthy();
  });
});
