import { describe, test, expect } from "vitest";
import { describeTurfProvenance } from "./turfProvenance";

describe("describeTurfProvenance", () => {
  test("labels Manatee pixel turf with imagery date, in-lot + curb strip breakdown, and large AI disagreement warning", () => {
    const prov = describeTurfProvenance({
      enrichedProfile: {
        turfMethod: "manatee_aerial_pixel",
        pixelTurf: {
          totalSf: 3995,
          inLotSf: 3802,
          stripSf: 193,
          aiTurfSf: 9000,
          flightYear: 2025,
          imageryWindow: "Dec 2024–Jan 2025",
        },
      },
      aiTurfSqFt: 3995,
      confirmedTurfSqFt: null,
      lotEstimateTurfSqFt: 4500,
    });

    expect(prov.pixelActive).toBe(true);
    expect(prov.badgeLabel).toBe("County aerial 3,995 sf");
    expect(prov.displaySource).toBe("County aerial");
    expect(prov.sourceDetail).toBe("Manatee County aerial (Dec 2024–Jan 2025) · 3,802 in-lot + 193 curb strip");
    expect(prov.disagreementWarning).toContain("3,995 sf");
    expect(prov.disagreementWarning).toContain("9,000 sf");
    expect(prov.disagreementWarning).toContain("5,005 sf");
    expect(prov.pendingNote).toBeNull();
  });

  test("suppresses disagreement warning when pixel and AI are within 15% or under 750 sf, or when staff confirmed", () => {
    const close = describeTurfProvenance({
      enrichedProfile: {
        turfMethod: "manatee_aerial_pixel",
        pixelTurf: { totalSf: 7450, inLotSf: 7354, stripSf: 96, aiTurfSf: 8100 },
      },
      aiTurfSqFt: 7450,
      confirmedTurfSqFt: null,
      lotEstimateTurfSqFt: null,
    });
    expect(close.disagreementWarning).toBeNull();

    const confirmed = describeTurfProvenance({
      enrichedProfile: {
        turfMethod: "manatee_aerial_pixel",
        pixelTurf: { totalSf: 3995, inLotSf: 3802, stripSf: 193, aiTurfSf: 9000 },
      },
      aiTurfSqFt: 3995,
      confirmedTurfSqFt: 4200,
      lotEstimateTurfSqFt: null,
    });
    expect(confirmed.displaySource).toBe("Confirmed");
    expect(confirmed.sourceDetail).toBe("Confirmed by staff");
    expect(confirmed.disagreementWarning).toBeNull();
  });

  test("shows pending background note when Manatee prefetch timed out and hides it when lookup is stale", () => {
    const pending = describeTurfProvenance({
      enrichedProfile: {
        turfSource: "vision",
        pixelTurfDiag: { status: "timeout_deferred", reason: "prefetch_tail_timeout" },
      },
      aiTurfSqFt: 5200,
      confirmedTurfSqFt: null,
      lotEstimateTurfSqFt: 4800,
    });
    expect(pending.pixelActive).toBe(false);
    expect(pending.badgeLabel).toBe("AI guess 5,200 sf");
    expect(pending.displaySource).toBe("Using AI");
    expect(pending.pendingNote).toContain("finishing in the background");

    const stale = describeTurfProvenance({
      enrichedProfile: {
        turfMethod: "manatee_aerial_pixel",
        pixelTurf: { totalSf: 3995, inLotSf: 3802, stripSf: 193, aiTurfSf: 9000 },
        pixelTurfDiag: { status: "timeout_deferred" },
      },
      aiTurfSqFt: null,
      confirmedTurfSqFt: null,
      lotEstimateTurfSqFt: 6000,
      lookupStale: true,
    });
    expect(stale.pixelActive).toBe(false);
    expect(stale.badgeLabel).toBe("Lot est. 6,000 sf");
    expect(stale.pendingNote).toBeNull();
  });
});
